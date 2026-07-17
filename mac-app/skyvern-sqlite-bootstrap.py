#!/usr/bin/env python3
"""Create or validate Nexus' pinned, local-only Skyvern SQLite schema.

Skyvern's PostgreSQL-first migration history contains operations that SQLite
cannot execute.  For a brand-new desktop database, create the schema from the
version-pinned SQLAlchemy metadata and stamp the exact Alembic head.  Existing
databases are validation-only: an unknown or older schema is never modified.
"""

from __future__ import annotations

import argparse
import hashlib
import importlib.metadata
import os
import sqlite3
import sys
from pathlib import Path


PINNED_SKYVERN = {
    "1.0.46": {
        "file_count": 233,
        "source_sha256": "277504b1a07785f77b3fd0ea88c86faa3aac10ea50d1d4b865f99cd2d7aef0c1",
        "heads": ("5b618ec6dce6",),
    },
}


class BootstrapError(RuntimeError):
    """A fail-closed bootstrap or validation error."""


def _sha256(path: Path) -> bytes:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.digest()


def _verified_skyvern_sources(expected_version: str) -> tuple[Path, tuple[str, ...]]:
    pin = PINNED_SKYVERN.get(expected_version)
    if pin is None:
        raise BootstrapError(f"unsupported Skyvern version: {expected_version}")

    actual_version = importlib.metadata.version("skyvern")
    if actual_version != expected_version:
        raise BootstrapError(
            f"Skyvern version mismatch: expected {expected_version}, got {actual_version}"
        )

    distribution = importlib.metadata.distribution("skyvern")
    site_root = Path(distribution.locate_file(".")).resolve()
    migration_root = Path(distribution.locate_file("alembic")).resolve()
    try:
        migration_root.relative_to(site_root)
    except ValueError as exc:
        raise BootstrapError("Skyvern migration root escapes site-packages") from exc

    selected = [
        migration_root / "env.py",
        *sorted((migration_root / "versions").glob("*.py")),
        Path(distribution.locate_file("skyvern/forge/sdk/db/models.py")).resolve(),
        Path(distribution.locate_file("skyvern/utils/__init__.py")).resolve(),
    ]
    if len(selected) != pin["file_count"]:
        raise BootstrapError(
            f"Skyvern source set mismatch: expected {pin['file_count']} files, got {len(selected)}"
        )

    aggregate = hashlib.sha256()
    for path in selected:
        if path.is_symlink() or not path.is_file():
            raise BootstrapError(f"missing or linked Skyvern source: {path}")
        try:
            relative = path.relative_to(site_root).as_posix()
        except ValueError as exc:
            raise BootstrapError(f"Skyvern source escapes site-packages: {path}") from exc
        aggregate.update(relative.encode("utf-8"))
        aggregate.update(b"\0")
        aggregate.update(_sha256(path))
        aggregate.update(b"\n")

    actual_source_hash = aggregate.hexdigest()
    if actual_source_hash != pin["source_sha256"]:
        raise BootstrapError(
            "Skyvern installed sources do not match the Nexus-pinned wheel "
            f"(expected {pin['source_sha256']}, got {actual_source_hash})"
        )

    from alembic.config import Config
    from alembic.script import ScriptDirectory

    config = Config()
    config.set_main_option("script_location", str(migration_root))
    actual_heads = tuple(sorted(ScriptDirectory.from_config(config).get_heads()))
    expected_heads = tuple(sorted(pin["heads"]))
    if actual_heads != expected_heads:
        raise BootstrapError(
            f"Skyvern migration head mismatch: expected {expected_heads}, got {actual_heads}"
        )
    return migration_root, expected_heads


def _database_state(path: Path) -> tuple[set[str], tuple[str, ...]]:
    try:
        connection = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    except sqlite3.Error as exc:
        raise BootstrapError(f"cannot open existing Skyvern database read-only: {exc}") from exc
    try:
        integrity = connection.execute("PRAGMA integrity_check").fetchone()
        if integrity != ("ok",):
            raise BootstrapError(f"Skyvern database integrity check failed: {integrity!r}")
        tables = {
            row[0]
            for row in connection.execute(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
            )
        }
        heads: tuple[str, ...] = ()
        if "alembic_version" in tables:
            heads = tuple(
                sorted(
                    row[0]
                    for row in connection.execute(
                        "SELECT version_num FROM alembic_version ORDER BY version_num"
                    )
                )
            )
        return tables, heads
    except sqlite3.Error as exc:
        raise BootstrapError(f"cannot validate existing Skyvern database: {exc}") from exc
    finally:
        connection.close()


def _metadata_tables() -> tuple[object, set[str]]:
    from skyvern.forge.sdk.db.models import Base

    return Base, set(Base.metadata.tables)


def _validate_current_database(path: Path, expected_heads: tuple[str, ...]) -> None:
    Base, expected_tables = _metadata_tables()
    del Base
    tables, actual_heads = _database_state(path)
    missing = sorted(expected_tables - tables)
    if actual_heads != expected_heads:
        raise BootstrapError(
            "existing Skyvern database is not at the pinned schema head; "
            f"expected {expected_heads}, got {actual_heads or ('<unstamped>',)}"
        )
    if missing:
        preview = ", ".join(missing[:8])
        suffix = "" if len(missing) <= 8 else f" (+{len(missing) - 8} more)"
        raise BootstrapError(f"existing Skyvern database is missing tables: {preview}{suffix}")


def _create_fresh_database(path: Path, expected_heads: tuple[str, ...]) -> None:
    from sqlalchemy import create_engine

    Base, expected_tables = _metadata_tables()
    temporary = path.with_name(f".{path.name}.nexus-bootstrap-{os.getpid()}")
    if temporary.exists():
        raise BootstrapError(f"bootstrap staging database already exists: {temporary}")

    engine = create_engine(f"sqlite:///{temporary}")
    try:
        Base.metadata.create_all(engine)
        with engine.begin() as connection:
            connection.exec_driver_sql(
                "CREATE TABLE alembic_version "
                "(version_num VARCHAR(32) NOT NULL PRIMARY KEY)"
            )
            for head in expected_heads:
                connection.exec_driver_sql(
                    "INSERT INTO alembic_version (version_num) VALUES (?)",
                    (head,),
                )
    except Exception:
        engine.dispose()
        temporary.unlink(missing_ok=True)
        raise
    finally:
        engine.dispose()

    try:
        tables, actual_heads = _database_state(temporary)
        missing = sorted(expected_tables - tables)
        if missing or actual_heads != expected_heads:
            raise BootstrapError(
                "fresh Skyvern database failed post-create validation: "
                f"missing={missing}, heads={actual_heads}"
            )
        os.chmod(temporary, 0o600)
        with temporary.open("rb") as handle:
            os.fsync(handle.fileno())
        try:
            os.link(temporary, path)
        except FileExistsError as exc:
            raise BootstrapError(
                "Skyvern database appeared during bootstrap; refusing to overwrite it"
            ) from exc
        finally:
            temporary.unlink(missing_ok=True)
        directory_fd = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(directory_fd)
        finally:
            os.close(directory_fd)
    except Exception:
        temporary.unlink(missing_ok=True)
        raise


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--database", required=True, type=Path)
    parser.add_argument("--skyvern-version", required=True)
    args = parser.parse_args()

    database = args.database.expanduser()
    if not database.is_absolute():
        raise BootstrapError("--database must be an absolute path")
    database.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    if database.is_symlink():
        raise BootstrapError("Skyvern database must not be a symbolic link")

    _, expected_heads = _verified_skyvern_sources(args.skyvern_version)
    if database.exists():
        if not database.is_file():
            raise BootstrapError("Skyvern database path is not a regular file")
        _validate_current_database(database, expected_heads)
        print(f"Validated Skyvern SQLite schema at {database}")
        return 0

    _create_fresh_database(database, expected_heads)
    print(f"Created Skyvern SQLite schema at {database}")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except BootstrapError as error:
        print(f"Skyvern SQLite bootstrap refused: {error}", file=sys.stderr)
        raise SystemExit(1) from error

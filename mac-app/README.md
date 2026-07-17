# Nexus Desktop runtime

The native SwiftUI shell embeds the local Next.js product over the `nexus://`
scheme. The service binds only to `127.0.0.1:3210` and supervises the UI,
browser worker and Telegram poller as independent processes.

## Local state

- Database: `~/.nexus-data/nexus-v3.db` (SQLite WAL)
- Backups: `~/.nexus-data/backups/sqlite/` (rotating, checksummed and drilled)
- Logs: `~/.nexus-data/*.log`
- Browser profile: `~/.nexus-data/worker-profile/`
- Runtime secrets: macOS Keychain service `com.nexus.desktop.secret`
- Non-secret settings: `.nexus-data/runtime.env`

No Docker database is required. Optional Skyvern is pinned in an isolated
Python environment and uses `~/.nexus-data/skyvern-home/.skyvern/data.db`.
It starts only for an explicit vision escalation and stops after five idle
minutes. The deterministic Playwright executor runs first; Stagehand and
Skyvern are prepare-only and share the same fenced CDP session sequentially.
Fresh Skyvern SQLite databases are created by the hash-pinned Nexus adapter
from the current model schema. An existing database at an older or unknown
schema head is backed up and rejected rather than rewritten by PostgreSQL-first
upstream migrations.

## Development build

```bash
./script/build_and_run.sh
./script/build_and_run.sh --verify
```

This script is development-only. It builds and ad-hoc signs `Nexus.app`, embeds
the current source checkout path, and installs it in
`~/Applications`, installs the `launchd` services, applies idempotent SQLite
migrations, builds Next.js when source changed, starts the runtime and checks
strict `/api/readiness`. `/api/health` is liveness only.

## Distribution release

```bash
DEVELOPER_ID_APPLICATION='Developer ID Application: …' \
NEXUS_NOTARY_KEYCHAIN_PROFILE='nexus-notary' \
./mac-app/package-release.sh --release
```

The release path fails closed unless the worktree is clean, `HEAD` is signed,
the pinned Node/Python/uv/Playwright/Skyvern versions match, and Apple signing
and notary credentials are available. It embeds the standalone API, worker,
Chromium, local Python runtime and the hash-locked offline Skyvern wheelhouse.
The resulting `Nexus.app` has no repository path or developer runtime/PII.
Signing verification, notarization, stapling and Gatekeeper assessment must all
succeed. `--assemble-only` creates an ad-hoc validation bundle clearly marked
`NOT_FOR_DISTRIBUTION`; it is never a release artifact.

Startup never removes `~/.nexus-data/paused`. Use
`mac-app/backup-local-data.sh`, `mac-app/restore-local-data.sh`, and the
explicitly confirmed `mac-app/upgrade-local-runtime.sh` for safe operations.

Use `mac-app/migrate-secrets-to-keychain.sh` for a legacy installation that
still has secrets in `runtime.env`. Use
`mac-app/migrate-postgres-to-sqlite.ts` only for one-time recovery from the
preserved Postgres schema/dump.

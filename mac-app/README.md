# Nexus Desktop runtime

The native SwiftUI shell embeds the local Next.js product over the `nexus://`
scheme. The service binds only to `127.0.0.1:3210` and supervises the UI,
browser worker and Telegram poller as independent processes.

## Local state

- Database: `.nexus-data/nexus-v3.db` (SQLite WAL)
- Backups: `.nexus-data/backups/sqlite/` (rotating, checksummed)
- Logs: `.nexus-data/*.log`
- Browser profile: `.nexus-data/`/configured worker profile
- Runtime secrets: macOS Keychain service `com.nexus.desktop.secret`
- Non-secret settings: `.nexus-data/runtime.env`

No Docker database is required. Optional Skyvern is pinned in an isolated
Python environment and uses `.nexus-data/skyvern-home/.skyvern/data.db`.
It starts only for an explicit vision escalation and stops after five idle
minutes. Stagehand owns the browser and Playwright/Skyvern receive the same
CDP session sequentially.

## Build and run

```bash
./script/build_and_run.sh
./script/build_and_run.sh --verify
```

The script builds and ad-hoc signs `Nexus.app`, installs it in
`~/Applications`, installs the `launchd` services, applies idempotent SQLite
migrations, builds Next.js when source changed, starts the runtime and checks
`/api/health`.

Use `mac-app/migrate-secrets-to-keychain.sh` for a legacy installation that
still has secrets in `runtime.env`. Use
`mac-app/migrate-postgres-to-sqlite.ts` only for one-time recovery from the
preserved Postgres schema/dump.

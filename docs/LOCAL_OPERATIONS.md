# Nexus Local Operations

## System of record

Nexus Desktop is local-first. User data lives in
`.nexus-data/nexus-v3.db`; provider secrets live in macOS Keychain or encrypted
database fields. Vercel, Supabase, Railway and Browserbase are not required by
the local runtime.

Before a rebuild, `mac-app/run-local-stack.sh` creates a checked SQLite backup
under `.nexus-data/backups/sqlite/`. Never replace the live database with an
empty file and never reset onboarding data to repair a service.

## Start and health

```bash
./script/build_and_run.sh --verify
curl -fsS http://127.0.0.1:3210/api/health
curl -fsS http://127.0.0.1:3210/api/readiness
curl -fsS http://127.0.0.1:3210/api/local/system
curl -fsS http://127.0.0.1:3210/api/gmail/status
curl -fsS http://127.0.0.1:3210/api/budget
```

`/api/health` is liveness. `/api/readiness` is the strict autonomy gate and
returns 503 unless the release/commit/schema/config/dependency identity matches,
worker and poller heartbeats are fresh, the browser and budget service are
safe, the latest drilled backup matches the active release and remains inside
the four-hour RPO, and there are no stale or uncertain side effects requiring
an operator.

The desktop service is `com.nexus.desktop.local`. The API, browser worker and
Telegram poller are independently observable in `.nexus-data/` logs.

## Cost guard

Local `.env.local` supplies the hard runtime limits:

```dotenv
NEXUS_DAILY_BUDGET_USD=0.03
NEXUS_RUN_BUDGET_USD=0.01
NEXUS_VISION_BUDGET_USD=0.005
```

The database reservation service is authoritative for day, mission, and vision
caps. Zero means disabled, never unlimited. Search and application workers fail
closed if reservation or reconciliation is unavailable.

## Pause, backup, and upgrade

Creating `$HOME/.nexus-data/paused` is the global kill-switch. Startup,
maintenance cron, sourcing, and the apply worker never remove it or begin new
external side effects while it exists.

```bash
printf 'operator pause\n' > "$HOME/.nexus-data/paused"
./mac-app/backup-local-data.sh
```

Use `docs/MIGRATION_ROLLBACK.md` for restore and upgrade procedures. Do not
delete the pause marker as part of ordinary startup; resume is a distinct,
intentional operator action. A failed backup creates
`$HOME/.nexus-data/backup.failed`; readiness remains closed until a later
verified backup succeeds and clears it.

## Gmail and identity

`GET /api/gmail/status` performs a live OAuth health check. A successful check
also synchronizes the connected Gmail address into the local user's
`preferences.google_profile` without overwriting unrelated preferences.

Healthy means all of the following:

- connected Gmail address matches the local Nexus user;
- read access is available for employer confirmation matching;
- send access is available for legitimate email applications;
- the user's CV and apply profile remain present in `/api/profile`.

## Safe verification

```bash
npm run verify
npm test
npm run test:worker
```

A search smoke may fetch and score jobs but must not create an APPLY command.
An application smoke must use the local test portal unless the operator
explicitly authorizes a real submission. `APPLIED` is reserved for portal or
employer-confirmed submissions; a click without evidence remains
`SUBMIT_UNVERIFIED`.

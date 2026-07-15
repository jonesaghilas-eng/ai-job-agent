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
curl -fsS http://127.0.0.1:3210/api/local/system
curl -fsS http://127.0.0.1:3210/api/gmail/status
curl -fsS http://127.0.0.1:3210/api/budget
```

The desktop service is `com.nexus.desktop.local`. The API, browser worker and
Telegram poller are independently observable in `.nexus-data/` logs.

## Cost guard

Local `.env.local` supplies the hard runtime limits:

```dotenv
NEXUS_RUN_USD_CAP=0.20
NEXUS_DAY_USD_CAP=0.50
NEXUS_OPENROUTER_MODE=economy
NEXUS_OPENROUTER_MAX_PRICE=0.60
NEXUS_OPENROUTER_MIN_INTEL=25
```

`/api/budget` is authoritative for the current day and run caps. Search and
application workers must stop or downgrade before exceeding them.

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

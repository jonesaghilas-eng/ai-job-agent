# Nexus Job Autopilot

Nexus is a local-first macOS job-search and application agent. It searches and
ranks roles from the user's profile and CV, prepares applications, drives real
browser forms, and records evidence for every submission. The product runs on
the user's Mac; Vercel, Railway, Supabase and Browserbase are not runtime
requirements.

## Production architecture

```text
SwiftUI Nexus.app
  -> local Next.js UI/API (127.0.0.1:3210)
     -> SQLite system of record (.nexus-data/nexus-v3.db)
     -> command API (SEARCH or APPLY mission)
     -> leased ApplyTask queue + immutable JobEvent audit log
     -> durable notification outbox (Telegram/email/webhook)
  -> local browser worker
     -> deterministic Playwright
     -> Stagehand + OpenRouter/DeepSeek when semantic action is needed
     -> optional local Skyvern escalation for a genuinely blocked page
```

- **One command surface:** `POST /api/v1/commands` starts SEARCH and APPLY
  missions. UI, scheduler and worker all use the same path.
- **Durable execution:** each application is an independently leased
  `ApplyTask`. A failed or blocked job cannot stop the rest of a batch.
- **Side-effect safety:** `SubmissionIntent` is the submit boundary. A crash
  after a click enters verification/recovery; it never blindly clicks submit
  again.
- **Evidence-based results:** `APPLIED` requires a verified portal signal or a
  strong employer confirmation match. An unverified click stays visibly
  `SUBMIT_UNVERIFIED`.
- **Local data:** SQLite uses WAL mode, foreign keys, integrity migrations and
  rotating checked backups. Historical Postgres tooling is retained only for
  one-time recovery/import.
- **Local secrets:** provider and OAuth secrets are stored in macOS Keychain.
  User-owned provider keys stored in the database remain AES-256-GCM encrypted.
- **Persistent browser state:** local Chromium profiles preserve legitimate
  sessions. CAPTCHA, BankID and unavailable 2FA are not bypassed.

See [NEXUS_V3_ARCHITECTURE.md](docs/NEXUS_V3_ARCHITECTURE.md) for invariants,
failure handling and operational details. See
[Local Operations](docs/LOCAL_OPERATIONS.md) for data locations, Gmail health,
budget guards and safe verification commands. The exact verified gates and
remaining external release evidence are tracked in
[Production Readiness](docs/PRODUCTION_READINESS.md).

## Start and verify

```bash
./script/build_and_run.sh # development only
curl -fsS http://127.0.0.1:3210/api/health
```

The development build installs an ad-hoc local bundle at
`~/Applications/Nexus.app`,
creates the `launchd` services, initializes or migrates SQLite, builds Next.js,
and starts the UI, worker and Telegram poller independently.

Production distribution uses `mac-app/package-release.sh --release`. It
requires a signed clean commit plus Developer ID and notary credentials, and
produces a repo-independent hardened/notarized bundle with pinned Node,
Chromium, Python and offline Skyvern dependencies.

Useful checks:

```bash
npm run lint
npx tsc --noEmit
npm run build
(cd worker && npx tsc --noEmit && npm test)
npm test
./script/build_and_run.sh --verify
```

Runtime logs and backups live in `.nexus-data/`. Open **Diagnostik** in the app
for service status. The SQLite database is backed up before upgrades and by the
local scheduled maintenance job.

## Repository map

```text
app/                 Next.js pages and API routes
app/api/v1/          canonical commands, missions, reports and event feed
components/app/      operational desktop UI
lib/apply/           apply-run, submit verification and Gmail confirmation
lib/sources/         job-source adapters
mac-app/             SwiftUI shell, Keychain, launchd, backup/migration scripts
worker/              local Playwright + Stagehand browser executor
prisma/              current SQLite schema and recovery schemas/migrations
skyvern-local/       optional local escalation runtime
```

## Security and autonomy boundary

Nexus may search and draft within the enabled autonomy policy. Candidate
accounts, document upload, portal terms, email and final submit each require a
separate version-bound opt-in and a short-lived side-effect grant. It does not
invent material personal facts, bypass access controls, defeat CAPTCHA, BankID
or 2FA, or label an application successful without evidence. Missing factual
data becomes a precise reusable profile question while the rest of the mission
continues.

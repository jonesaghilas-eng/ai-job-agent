<!-- BEGIN:nextjs-agent-rules -->
# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.
<!-- END:nextjs-agent-rules -->

<!-- BEGIN:macos-desktop-only -->
# This is a macOS desktop app — NOT a Vercel deployment

Nexus runs **entirely on the user's Mac**. The Next.js app is embedded in a
SwiftUI shell (`mac-app/`) and served from `127.0.0.1:3210` via `launchd`.

- **Never** add Vercel config (`vercel.json`, `.vercelignore`, `VERCEL_ENV`
  checks, Vercel Cron). Scheduling is handled by `launchd`
  (`mac-app/com.nexus.agent-cron.plist`).
- **Never** suggest deploying to Vercel, Railway, Fly.io, or any cloud. The
  app, worker, and database all run locally.
- Non-secret runtime settings live in `.nexus-data/runtime.env`. Secrets are
  loaded from macOS Keychain service `com.nexus.desktop.secret` by
  `mac-app/load-keychain-secrets.sh`.
- The build script is `mac-app/run-local-stack.sh` — it builds into
  `.next-local/` with `NEXUS_LOCAL_MODE=true` and starts the local server.
- `NEXUS_LOCAL_MODE=true` is the only deployment mode. Cloud auth is
  short-circuited; the local user is resolved by `lib/auth.ts` via
  `LOCAL_USER_EMAIL`.
- If you see stale references to Vercel/Supabase/Railway in comments or docs,
  treat them as legacy and prefer the local equivalents.
- The system of record is `.nexus-data/nexus-v3.db` (SQLite WAL). PostgreSQL
  files exist only for recovery/import and must not be reintroduced at runtime.
- SEARCH and APPLY are created through `/api/v1/commands`; do not add a second
  scheduler or workflow engine.
<!-- END:macos-desktop-only -->

<!-- BEGIN:openrouter-local-agent-rules -->
# Local agent cost/quality routing

- OpenRouter DeepSeek V4 Flash is the only normal model for search, scoring,
  strategy, cover letters, and Stagehand DOM work.
- Vision is an explicit escalation after a documented browser failure. The
  pinned default is `qwen/qwen3-vl-8b-instruct`; it must reserve budget before
  the call and may never be silently replaced by a more expensive model.
- Skyvern is a pinned local, on-demand fallback using SQLite. It must attach to
  the same paused Stagehand CDP session, run exclusively, and stop after idle.
- Do not add automatic provider/model fallback lists. A missing key, exhausted
  budget, or unavailable model is a visible degraded state.
<!-- END:openrouter-local-agent-rules -->

<!-- BEGIN:nexus-app-lookup -->
# Nexus app location, duplicates, and startup

The `com.nexus.desktop` macOS app is the Nexus Desktop shell. It embeds or launches the local Next.js stack on `127.0.0.1:3210`.

## App bundles found on this Mac

| Path | Size | Type | Bundle ID | Version/Schema | Notes |
|---|---|---|---|---|---|
| `/Users/zina/Applications/Nexus.app` | 2.8M | Dev (installed) | `com.nexus.desktop` | no version keys | Built from repo; `NexusRepositoryPath` = `/Users/zina/ai-job-agent` |
| `/Users/zina/Applications/Nexus.previous-beta.app` | 2.8M | Dev (backup) | `com.nexus.desktop` | no version keys | Older executable; same `Info.plist` as the installed app |
| `/Users/zina/ai-job-agent/mac-app/dist/Nexus.app` | 2.8M | Dev (build artifact) | `com.nexus.desktop` | no version keys | **Identical** to `/Users/zina/Applications/Nexus.app` |
| `/Users/zina/ai-job-agent/mac-app/dist/beta-final/Nexus.app` | 1.2G | Packaged release | `com.nexus.desktop` | 0.1.0 (55), schema `024_operational_beta_sessions.sql` | Self-contained runtime |
| `/Users/zina/ai-job-agent/mac-app/dist/release/Nexus.app` | 1.1G | Packaged release | `com.nexus.desktop` | 0.1.0 (55), schema `028_profile_section_state.sql` | Newest packaged release by schema version |
| `/Users/zina/ai-job-agent/mac-app/dist/release-clean/Nexus.app` | 1.2G | Packaged release | `com.nexus.desktop` | 0.1.0 (50), schema `018_raise_autopilot_budget_caps.sql` | Older packaged release |

## True duplicates

- `/Users/zina/Applications/Nexus.app` and `/Users/zina/ai-job-agent/mac-app/dist/Nexus.app` are byte-identical. Open the installed copy; the `dist` copy can be removed if it is not needed.
- The other four bundles are distinct (different executable, `Info.plist`, schema version, or runtime tree hash).

## How to start

### Development / current repo (rebuilds and opens)
```bash
cd /Users/zina/ai-job-agent
./script/build_and_run.sh        # also installs to ~/Applications/Nexus.app
./script/build_and_run.sh --verify  # isolated verification build
```

### Open the installed app without rebuilding
```bash
open /Users/zina/Applications/Nexus.app
```

### Start the local runtime without opening the UI shell
```bash
cd /Users/zina/ai-job-agent
./mac-app/run-local-stack.sh
```
This bootstraps `~/Library/LaunchAgents/com.nexus.desktop.local.plist` and kicks `com.nexus.desktop.local`, then waits for `/api/readiness` on `http://127.0.0.1:3210`.

### Resume from pause
```bash
NEXUS_RESUME_CONFIRMED=YES /Users/zina/ai-job-agent/mac-app/resume-nexus.sh
```

### Packaged release (no repo needed)
Newest packaged release:
```bash
open /Users/zina/ai-job-agent/mac-app/dist/release/Nexus.app
```
Other packaged releases are in `mac-app/dist/beta-final/Nexus.app` and `mac-app/dist/release-clean/Nexus.app`.

## State and data

- State dir: `~/.nexus-data`
- Logs: `~/.nexus-data/*.log`
- Database: `~/.nexus-data/nexus-v3.db`
- Launchd labels: `com.nexus.desktop.local`, `com.nexus.agent-cron`
- Current local build used at runtime: `/Users/zina/ai-job-agent/.next-local/standalone/server.js`
- Stale legacy local build: `~/.nexus-data/.next-local/` (older; not used by current repo start scripts)
<!-- END:nexus-app-lookup -->

<!-- BEGIN:g3-isolated-test -->
# G3 isolated form-fill test

Reproduces the multi-step test-portal `missing-fields` scenario against a fresh DB and app instance.

- Build the local standalone app: `NEXUS_LOCAL_MODE=true NEXT_PUBLIC_NEXUS_LOCAL_MODE=true npx next build`
- Run: `bash /tmp/run-g3-isolated-v2.sh` (created by prior work; spawns app + worker on a free port, seeds the test user, injects the scenario, polls until terminal).
- Expected end state: `Task status: BLOCKED_HUMAN`, `Task phase: CONFIRM_SUBMIT`, `Run status: PAUSED`, with the CV uploaded and all form fields filled.
- Cost target: under $0.001 per run (observed ~$0.0002–$0.0004).
- Worker source edits take effect immediately (tsx); Next.js server-side edits require the build step above before the isolated run picks them up.
<!-- END:g3-isolated-test -->

<!-- BEGIN:g5-scenario-harness -->
# G5 test-portal recovery/attack matrix (`scripts/run-scenarios.ts`)

Re-runs all seven `test-portal` failure scenarios against the live local DB with deterministic, $0 Playwright fills.

- Seed the test user: `USER_ID=<id> DATABASE_URL="file:$HOME/.nexus-data/nexus-v3.db" npx tsx scripts/seed-isolated.ts`
  - `USER_ID` can be an existing `test@example.com` user; it is useful for reusing the same keychain portal password.
- Rebuild the standalone Next.js app before running: `cd /Users/zina/ai-job-agent && ./mac-app/run-local-stack.sh`
  - The worker hot-reloads, but the `map-fields` route runs from `.next-local/`, so stale builds produce `MISSING_VERIFIED_FACT` errors.
- Run the matrix: `NEXUS_ALLOW_LIVE_DB_TESTS=1 npx tsx scripts/run-scenarios.ts`
  - Optional `SCENARIO=<name>` to run a single scenario.
- Expected end state for each scenario: `Task status: BLOCKED_HUMAN` / `Task phase: CONFIRM_SUBMIT` (or `CAPTCHA_HANDOFF` for `captcha`), `Run status: PAUSED`.
- Cost target: $0 per scenario (all seven latest runs reported `$0.000000` in `RunCost`).
<!-- END:g5-scenario-harness -->

<!-- BEGIN:g6-real-portal-prep -->
# G6 real ATS portal prepare-only (`scripts/run-real-portal-prep.ts`)

Runs the worker against one real public ATS form with `auto_submit=false` (no submission).

- Seed/update the test user: `USER_ID=<id> DATABASE_URL="file:$HOME/.nexus-data/nexus-v3.db" npx tsx scripts/seed-isolated.ts`
  - The current seed includes `country: 'Sweden'`, which Greenhouse/React-Select forms require.
- Rebuild the standalone Next.js app if `map-fields` or app-side code changed: `cd /Users/zina/ai-job-agent && ./mac-app/run-local-stack.sh`
- Run with the default Greenhouse demo board: `NEXUS_ALLOW_LIVE_DB_TESTS=1 npx tsx scripts/run-real-portal-prep.ts`
- Or pass a custom URL: `REAL_JOB_URL=<url> NEXUS_ALLOW_LIVE_DB_TESTS=1 npx tsx scripts/run-real-portal-prep.ts`
- Expected end state: `Task status: BLOCKED_HUMAN` / `Task phase: CONFIRM_SUBMIT`, `Run status: PAUSED`, CV uploaded.
- Cost target: $0 (no model calls; deterministic Playwright fills and file upload).
- Worker hot-reloads source changes; `run-real-portal-prep.ts` spawns a fresh worker with `STAGEHAND_ENABLED=false SKYVERN_ENABLED=false`.
<!-- END:g6-real-portal-prep -->

<!-- BEGIN:g7-g8-g9-and-verification -->
# G7 / G8 / G9 — supervised sandbox submit, one real application, and beta pilot

## Submission capability fix

- The worker and `claimSubmit` were disagreeing on `factHash` because the claim route uses `verifiedCandidateSnapshot()` (latest verified revision values) while `lib/apply/snapshot-hashes.ts::verifiedCandidateSnapshotHash()` read raw `candidateFact`/`candidateAnswer` rows. This caused `stale_snapshot` on every real submit.
- Fix: `lib/apply/snapshot-hashes.ts::verifiedCandidateSnapshotHash()` now delegates to `verifiedCandidateSnapshot(userId, tx)` and `hashVerifiedCandidateSnapshot(...)`, so `policyHash`, `factHash` and `documentHash` are consistent across the claim route, `claimSubmit`, and the worker.
- Final submit click reliability: `worker/src/modules/submit-auth.ts` now uses a real Playwright `candidate.click()` instead of a programmatic `evaluate(el => el.click())`, because the programmatic call did not reliably trigger the host form submission on the final review page.
- Host evidence collection: `worker/src/modules/verification.ts` now captures network-side `POST`/redirect evidence, more success phrases, significant-word matching using both job title and company, and treats a confirmation page that contains a provider reference as `STRONG` evidence.

## G7 — supervised sandbox submit

- Enable autonomy and auto-submit for the test user: `DATABASE_URL="file:$HOME/.nexus-data/nexus-v3.db" npx tsx scripts/set-test-autonomous.mjs test@example.com`
- Ensure the test-portal quota is reset if the daily cap was reached: `DATABASE_URL="file:$HOME/.nexus-data/nexus-v3.db" npx tsx scripts/reset-test-quota.mjs test@example.com`
- Run one test-portal scenario with submission enabled: `NEXUS_ALLOW_LIVE_DB_TESTS=1 SCENARIO=network npx tsx scripts/run-scenarios.ts`
- Expected end state: `Task status: SUBMITTED_VERIFIED`, `Run status: COMPLETED`.

## G8 — exactly one real application

- Target job: `be78771e-afb0-4ad0-89da-8717606ac25e` (Athletic Work Nordic AB / Teamtailor).
- Inspect the real user's autonomy state: `DATABASE_URL="file:$HOME/.nexus-data/nexus-v3.db" npx tsx scripts/user-autonomy.mjs jones.aghilas@gmail.com`
- If a prior attempt is `SUBMIT_UNVERIFIED`, reset its G8 state before retrying: `DATABASE_URL="file:$HOME/.nexus-data/nexus-v3.db" npx tsx scripts/reset-g8.mjs`
- To enable exactly one submit, set `auto_submit=true` for the target run:
  - `DATABASE_URL="file:$HOME/.nexus-data/nexus-v3.db" npx tsx scripts/set-test-autonomous.mjs jones.aghilas@gmail.com`
  - `NEXUS_ALLOW_LIVE_DB_TESTS=1 USER_EMAIL=jones.aghilas@gmail.com JOB_ID=be78771e-afb0-4ad0-89da-8717606ac25e npx tsx scripts/run-g8.ts`
  - `DATABASE_URL="file:$HOME/.nexus-data/nexus-v3.db" npx tsx scripts/set-test-autonomous.mjs jones.aghilas@gmail.com false`
- If a prior attempt is `BLOCKED_HUMAN` / `SUBMIT_AUTHORIZATION_DENIED`, requeue with `DATABASE_URL="file:$HOME/.nexus-data/nexus-v3.db" npx tsx scripts/requeue-task.mjs <taskId>` then start a worker.
- Current end state: `Task status: SUBMIT_UNVERIFIED` because the Teamtailor form has two required Yes/No questions and a privacy-policy consent that the worker could not answer from the stored profile. The submit click now dispatches correctly.

## G9 — beta pilot

- Open the installed Nexus app: `open /Users/zina/Applications/Nexus.app`
- Start a standalone worker when the launchd worker is not running:
  - `cd /Users/zina/ai-job-agent/worker && set -a && source .env && set +a && STAGEHAND_ENABLED=false SKYVERN_ENABLED=false NEXUS_LOCAL_MODE=true nohup node node_modules/tsx/dist/cli.mjs src/index.ts > /Users/zina/.nexus-data/worker.log 2>&1 &`
- Worker logs: `/Users/zina/.nexus-data/worker.log` and `/tmp/worker-*.log`
- App API health: `curl http://127.0.0.1:3210/api/health`

## Final verification

- `npm run typecheck` — must pass.
- `npm test` — must pass (526 tests at the time of writing).
- For server-side changes, rebuild the standalone bundle: `NEXUS_FORCE_BUILD=1 NEXUS_RESUME_CONFIRMED=YES ./mac-app/run-local-stack.sh`
<!-- END:g7-g8-g9-and-verification -->

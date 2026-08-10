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
| `/Users/zina/Applications/Nexus.app` | 1.2G | Packaged release (installed) | `com.nexus.desktop` | 0.1.0 (58), schema `028_profile_section_state.sql` | Installed packaged release; compare `dist/release` manifest before replacing |
| `/Users/zina/Applications/Nexus.previous-beta.app` | 2.8M | Dev (backup) | `com.nexus.desktop` | no version keys | Previous dev shell before packaged release install |
| `/Users/zina/ai-job-agent/mac-app/dist/Nexus.app` | 2.8M | Dev (build artifact) | `com.nexus.desktop` | no version keys | Built from repo by `script/build_and_run.sh` |
| `/Users/zina/ai-job-agent/mac-app/dist/release/Nexus.app` | 1.2G | Packaged release | `com.nexus.desktop` | 0.1.0, schema `028_profile_section_state.sql` | Latest `package-release.sh --assemble-only` output; `configHashMode=immutable-release-defaults-v1` |

## True duplicates

- `/Users/zina/Applications/Nexus.app` and `/Users/zina/ai-job-agent/mac-app/dist/release/Nexus.app` currently share bundle/schema versions but have different release-manifest and executable hashes. They are not byte-identical releases.
- The dev build (`mac-app/dist/Nexus.app`) and the packaged releases are distinct (different executable, `Info.plist`, schema version, or runtime tree hash).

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
Only the current packaged release is kept in `mac-app/dist/release/Nexus.app`; older `beta-final` and `release-clean` builds have been removed.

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

<!-- BEGIN:g5-g7-isolated-harness -->
# G5/G7 isolated recovery and submit matrix

All recovery and autonomous-submit verification must run against disposable
state and the local `test-portal`. The real `~/.nexus-data` database and the
global pause marker are never modified by this harness.

- Start the local `test-portal` on a dedicated loopback port.
- Run all prepare/failure scenarios with `scripts/run-isolated-matrix.sh`.
- Set `NEXUS_MATRIX_AUTONOMOUS=true` only for an isolated sandbox-submit run.
- Keep `STAGEHAND_ENABLED=false`, `SKYVERN_ENABLED=false`, and model access
  disabled unless a test explicitly verifies one of those engines with a fake
  provider.
- Expected prepare state: `BLOCKED_HUMAN` / `CONFIRM_SUBMIT`, or
  `CAPTCHA_HANDOFF` for CAPTCHA.
- Expected isolated autonomous state: `SUBMITTED_VERIFIED` with exactly one
  host-authorized final click and qualified host evidence.
- Expected cost: `$0`.

Do not use `NEXUS_ALLOW_LIVE_DB_TESTS`, a real user email, a real job URL, or
the real Nexus database for automated regression tests.
<!-- END:g5-g7-isolated-harness -->

<!-- BEGIN:g8-g9-and-verification -->
# G8 / G9 — real-portal gate and beta pilot

## Submission capability fix

- The worker and `claimSubmit` were disagreeing on `factHash` because the claim route uses `verifiedCandidateSnapshot()` (latest verified revision values) while `lib/apply/snapshot-hashes.ts::verifiedCandidateSnapshotHash()` read raw `candidateFact`/`candidateAnswer` rows. This caused `stale_snapshot` on every real submit.
- Fix: `lib/apply/snapshot-hashes.ts::verifiedCandidateSnapshotHash()` now delegates to `verifiedCandidateSnapshot(userId, tx)` and `hashVerifiedCandidateSnapshot(...)`, so `policyHash`, `factHash` and `documentHash` are consistent across the claim route, `claimSubmit`, and the worker.
- Final submit click reliability: `worker/src/modules/submit-auth.ts` now uses a real Playwright `candidate.click()` instead of a programmatic `evaluate(el => el.click())`, because the programmatic call did not reliably trigger the host form submission on the final review page.
- Host evidence collection: `worker/src/modules/verification.ts` now captures network-side `POST`/redirect evidence, more success phrases, significant-word matching using both job title and company, and treats a confirmation page that contains a provider reference as `STRONG` evidence.

## G8 — real portal gate

There is no unattended real-application command in repository instructions.
A real submission requires a separately approved supervised procedure, an
explicitly selected job, a verified fact snapshot, a current policy/grant,
qualified evidence, and confirmation that the global pause policy may be
changed for that one run. Never encode a real user, employer, job identifier,
answer, or consent into a reusable script.

## G9 — beta pilot

- Open the installed Nexus app: `open /Users/zina/Applications/Nexus.app`
- Start a standalone worker when the launchd worker is not running:
  - `cd /Users/zina/ai-job-agent/worker && set -a && source .env && set +a && STAGEHAND_ENABLED=false SKYVERN_ENABLED=false NEXUS_LOCAL_MODE=true nohup node node_modules/tsx/dist/cli.mjs src/index.ts > /Users/zina/.nexus-data/worker.log 2>&1 &`
- Worker logs: `/Users/zina/.nexus-data/worker.log` and `/tmp/worker-*.log`
- App API health: `curl http://127.0.0.1:3210/api/health`

## Final verification

- `npm run typecheck` — must pass.
- `npm run typecheck:worker` — must pass.
- `npm run lint` — must pass, 0 errors and 0 warnings.
- `git diff --check` — must pass.
- `npm test` — must pass (640 tests at the time of writing).
- `npm run test:worker` — must pass (115 tests at the time of writing).
- `bash scripts/run-isolated-matrix.sh` — must pass; all prepare scenarios end
  `BLOCKED_HUMAN` with zero RunCost, zero ModelCallAttempt, zero
  BudgetReservation and zero ExternalAgentRun rows.
- `NEXUS_MATRIX_AUTONOMOUS=true bash scripts/run-isolated-matrix.sh` — must
  pass; the single scenario ends `SUBMITTED_VERIFIED` with exactly one
  SubmissionIntent, one consumed/verified `FINAL_SUBMIT` grant, one portal
  submit, qualified host evidence, and zero cost/external runs.
- For server-side changes, rebuild the standalone bundle without resuming
  autonomy: `NEXUS_FORCE_BUILD=1 ./mac-app/run-local-stack.sh`.
<!-- END:g8-g9-and-verification -->

<!-- BEGIN:g10-independent-audit-guards -->
## Independent audit guards (P0)

- Budget reconciliation (`lib/budget-reconciliation.ts`) is dry-run only unless
  the `--apply --yes --reservation-id <id> --user-id <user> --confirm-plan <hash>`
  operator confirmation is supplied. The script is `scripts/reconcile-budget.ts`.
- Inventory and PII: `lib/ops/inventory.ts` redacts known-PII fields recursively;
  never persist raw PII in audit logs or test snapshots.
- Release identity (`lib/release-identity.ts`) loads `.nexus-release-build` in
  packaged mode and falls back to env-derived build/schema/dependency/config
  values. It no longer uses `NEXUS_RELEASE_MANIFEST_PATH` or reads
  `prisma/sqlite-migrations` at runtime; `deriveConfigHash` mirrors
  `mac-app/load-release-identity.sh`.
- Isolated scripts must call `assertDisposableTestDatabase` before any `prisma`,
  `tenant`, `crypto`, or `keychain` import; Prisma and tenant must be loaded via
  dynamic `await import(...)` after the guard passes.
- The isolated matrix (`scripts/run-isolated-matrix.sh`) checks that the real
  pause file is present before starting, asserts zero cost/external runs for
  prepare mode, and for autonomous mode checks exactly one SubmissionIntent,
  one verified FINAL_SUBMIT grant, one final portal receipt, and
  `ApplyTask=SUBMITTED_VERIFIED` with `ApplyRun=COMPLETED`.
- Browser resolver (`lib/playwright-resolver.ts`) verifies browser executable
  SHA-256 against `.nexus-browser-checksums.json` in the cache root when present;
  a mismatch makes the cache fall back or fail closed.
- Deleted/obsolete scripts should be removed from `scripts/` and any references
  in docs or imports should be cleaned; do not leave disabled or renamed scripts
  behind.
<!-- END:g10-independent-audit-guards -->

<!-- BEGIN:p0-p1-audit-changes -->
# P0/P1 audit changes

## Verification counts (verified in this session)

- `npm test` — 640 tests, 0 failures.
- `npm run test:worker` — 115 tests, 0 failures.
- `npm run typecheck` — pass.
- `npm run typecheck:worker` — pass.
- `npm run lint` — 0 errors, 0 warnings.
- `git diff --check` — pass.
- `mac-app/package-release.sh --assemble-only` — pass; `verify-release-artifact.sh --assemble-only` — pass.
- `bash scripts/run-isolated-matrix.sh` — 7/7 prepare scenarios end `BLOCKED_HUMAN` with zero cost/external runs.
- `NEXUS_MATRIX_AUTONOMOUS=true bash scripts/run-isolated-matrix.sh` — `missing-fields` ends `SUBMITTED_VERIFIED` / `COMPLETED` with one `SubmissionIntent`, one consumed/verified `FINAL_SUBMIT` grant, one portal receipt, qualified host evidence, and zero cost/external runs.

## Changed-file inventory

- 99 tracked files changed, 36 new untracked files.
- Breakdown by area: `app/` 16, `lib/` 48, `worker/` 33, `mac-app/` 11, `scripts/` 19, `prisma/` 1, docs/`.md` 3, other 4.
- This count includes product code, tests, the new isolated matrix harness, shell packaging scripts, and doc updates; deletions are intentional (see below).

## Intentionally deleted G8/G9 scripts

| File | Why it was removed |
|---|---|
| `scripts/reset-g8.mjs` | Reset real submission state against the production DB and a real user email. Replaced by `scripts/run-isolated-matrix.sh`, which creates disposable state per run and never mutates `~/.nexus-data` or real user records. |
| `scripts/run-confirm-submit.ts` | Drove a live `CONFIRM_SUBMIT` click against the real database with `NEXUS_ALLOW_LIVE_DB_TESTS`. The same behaviour is now exercised in the isolated `test-portal` by `run-scenarios.ts` / `set-test-autonomous.mjs`. |
| `scripts/run-g8.ts` | Ran a single real application against a real job URL. Replaced by the autonomous sandbox submit run inside the isolated matrix (`NEXUS_MATRIX_AUTONOMOUS=true`). |
| `scripts/test-confirm-submit.ts` | Test harness that used the real DB / real portal (`PORTAL_URL=localhost:3999`) and live Keychain secrets. Replaced by isolated `scripts/run-isolated-g3.ts` / `run-isolated-g4.sh` / `run-scenarios.ts` against the local `test-portal`. |

## Packaging / release-identity notes

- `mac-app/package-release.sh` now writes `configHashMode: "immutable-release-defaults-v1"` instead of the old `installation-runtime-bound`.
- `mac-app/verify-release-artifact.sh` validates the new `configHashMode`.
- The rsync source copy excludes `*.test.ts`, `*.test.mjs`, and `*.test.js` so unit and worker tests are not shipped inside `Nexus.app`.
- `mac-app/load-release-identity.sh` and `lib/release-identity.ts::deriveConfigHash()`/`deriveRuntimePolicyHash()` are kept identical (`mode=desktop` for the immutable config hash, runtime policy `mode=desktop`/`development`/`server`).
- `mac-app/provision-capability-key.mjs` and `mac-app/load-keychain-secrets.sh` handle first-launch Ed25519 capability key provisioning: the private key stays in the Keychain, the public key is exported to the shell environment, and `nexus-desktop-service.sh` unsets `NEXUS_CAPABILITY_PRIVATE_KEY` before starting worker or poller children.

## Known remaining warnings

- `next build` still emits a single Turbopack/NFT warning from `lib/release-identity.ts` (`process.execPath`/`process.cwd()` paths used for runtime root discovery). The comments `/*turbopackIgnore: true*/` are present; the warning is non-fatal and does not block packaging or the matrix. A structural fix (splitting filesystem discovery into a build-excluded loader) is the remaining P1-C item.
<!-- END:p0-p1-audit-changes -->

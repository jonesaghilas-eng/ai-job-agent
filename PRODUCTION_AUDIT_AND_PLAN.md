# Nexus Production Readiness Audit & Execution Plan

**Repository:** `/Users/zina/ai-job-agent`  
**Audit date:** 2026-07-13  
**Architecture:** local-first macOS desktop app (per `AGENTS.md`)  
**Scope:** audit only; no implementation changes made.

---

## 1. Executive Summary

Nexus has been successfully pivoted from a cloud/Vercel/Supabase architecture to a **local-first macOS desktop application**. The core runtime now works: a SwiftUI shell embeds a local Next.js server (`127.0.0.1:3210`), SQLite is the system of record, secrets are stored in the macOS Keychain, and a durable worker/queue model handles browser application tasks.

However, the repository is **not production-ready today**. There are **critical secrets and personal data in working files**, the worker TypeScript does not type-check, the project has no CI, tests are minimal, logging is unstructured, and several important subsystems are incomplete or only partially wired.

### Verdict

- **Production-readiness:** ~50–60%.
- **Core runtime confidence:** medium (builds, but worker has type errors and dead adapter code).
- **Security posture:** compromised until exposed secrets are rotated and personal identifiers are removed.
- **Estimated effort to production-ready:** 3–5 weeks of focused engineering (1 senior engineer).
- **Estimated cost:** low direct spend (fixes are local); optional model/provider testing may add ~$20–$50.

---

## 2. Current Architecture & Runtime Map

```text
┌─────────────────────────────────────────────────────────────────────────┐
│  macOS desktop (single-user, local only)                                │
│  ┌─────────────────┐  nexus://                                          │
│  │  Nexus.app      │ ────────────▶  LocalServerSchemeHandler            │
│  │  (SwiftUI +     │                (mac-app/Sources/...)              │
│  │   WKWebView)    │                                                   │
│  └─────────────────┘            ┌─────────────────────┐                 │
│                                 │ Next.js 16 API/UI   │                 │
│                                 │ 127.0.0.1:3210      │                 │
│                                 └─────────────────────┘                 │
│                                          │                              │
│                    ┌────────────┬────────┼──────────┬────────────┐      │
│                    ▼            ▼        ▼          ▼            ▼      │
│               SQLite      Browser Worker   Telegram   cron/      │      │
│          (.nexus-local/   (Playwright +   poller    maintenance  │      │
│           nexus-v3.db)    Stagehand)       │         (launchd)    │      │
│                           │                │                      │      │
│                           ▼                ▼                      │      │
│                    Optional Skyvern   macOS Keychain               │      │
│                    (local Docker)     (secrets)                   │      │
└─────────────────────────────────────────────────────────────────────────┘
```

### Key components

| Component | State | Notes |
|-----------|-------|-------|
| SwiftUI app | ✅ builds | `mac-app/Package.swift`, `script/build_and_run.sh` |
| Next.js build | ✅ passes | `npm run build` succeeds with `NEXUS_LOCAL_MODE=true` |
| Next.js typecheck | ✅ passes | `npx tsc --noEmit` exits 0 |
| Worker typecheck | ❌ fails | `npx tsc --noEmit` exits 2 in `worker/` |
| SQLite schema | ✅ present | `prisma/schema.prisma` |
| SQLite migrations | ⚠️ partial | `prisma/sqlite-migrations/` exists, `apply-local-migrations.sh` |
| Keychain loading | ✅ implemented | `mac-app/load-keychain-secrets.sh` |
| Worker auth | ✅ timing-safe | `lib/worker-auth.ts` |
| launchd plists | ⚠️ hardcoded | `com.nexus.agent-cron.plist` has `/Users/zina` |
| Process supervision | ✅ mostly | `mac-app/nexus-desktop-service.sh` |
| Budget controls | ✅ implemented | `lib/budget.ts` |
| Model routing | ✅ implemented | `lib/ai-tasks.ts`, `mac-app/openrouter-model-router.ts` |
| Command API | ✅ implemented | `app/api/v1/commands/route.ts` |
| Event system | ✅ implemented | `lib/events.ts`, `JobEvent` table |
| Apply state machine | ✅ implemented | `lib/apply/run.ts`, `lib/state-machine.ts` |
| Submission boundary | ✅ implemented | `lib/apply/submission.ts` |
| Worker queue/claim | ✅ implemented | `app/api/worker/apply-tasks/claim/route.ts` |
| Browser automation | ⚠️ partially wired | `worker/src/index.ts`, `worker/src/modules/`, dead `portal-adapters/` |
| Tests | ❌ minimal | 3 unit tests, 2 worker smoke scripts, no CI |
| Logging | ❌ unstructured | 151 `console.log/error/warn` statements, 66 files |
| CI/CD | ❌ none | No `.github/workflows/`, no lint/type enforcement in CI |

---

## 3. What Already Works

### 3.1 Architecture foundation
- **Local-only runtime:** The product correctly targets macOS desktop, uses SQLite, and binds to `127.0.0.1:3210`.
- **Command API:** `POST /api/v1/commands` is a single, unified entry point for `SEARCH` and `APPLY` missions.
- **Tenant isolation:** `lib/tenant.ts` + `lib/db.ts` Prisma extension auto-scopes queries by `user_id` and throws if no context is set.
- **macOS Keychain:** `mac-app/load-keychain-secrets.sh` and `mac-app/migrate-secrets-to-keychain.sh` load/store `WORKER_SECRET`, `APP_ENCRYPTION_KEY`, provider keys, etc.
- **AES-256-GCM encryption:** `lib/crypto.ts` encrypts `ApiKey.ciphertext`, `gmail_refresh_token`, and session cookies.
- **Worker auth:** `lib/worker-auth.ts` uses `crypto.timingSafeEqual()` for Bearer-token comparison.

### 3.2 Durable execution
- **ApplyTask queue:** leased, retried, has stale-lease sweep, max-attempt ceiling (`MAX_ATTEMPTS = 5`).
- **Submission boundary:** `lib/apply/submission.ts` uses `SubmissionIntent` with `PREPARED → IN_FLIGHT → VERIFIED` and verify-on-resume.
- **State machine:** `lib/state-machine.ts` enforces allowed transitions.
- **Dead-letter capture:** `app/api/worker/deadletter/route.ts` persists diagnostic snapshots.
- **Budget kill-switch:** `lib/budget.ts` tracks per-run and per-day spend and aborts when caps are reached.

### 3.3 AI/model routing
- **Provider registry:** `lib/providers.ts` covers Anthropic, OpenAI, xAI, DeepSeek, Alibaba, OpenRouter.
- **Task-aware routing:** `lib/ai-tasks.ts::resolveLlmForUser()` selects models per task (search, score, cover, browser).
- **OpenRouter dynamic model selection:** `mac-app/openrouter-model-router.ts` fetches live model lists, filters by Chinese-provider/vision/tool capability, and caches for 24h.
- **Run cost recording:** every model call writes to `RunCost` table.

### 3.4 Build/runtime
- `npm run build` succeeds (`.next` and `.next-local`).
- `swift build` in `mac-app/` succeeds.
- `app/api/health/route.ts` checks DB connectivity.
- SQLite WAL mode, foreign keys, and integrity migrations are configured.

---

## 4. Incomplete, Mocked, Placeholder or Unsafe Functionality

### 4.1 Secrets & personal data in repo/working tree
- **`.env.local`** contains `OPENROUTER_API_KEY=sk-or-v1-...` (exposed in working tree, gitignored).
- **`worker/.env`** contains a `SKYVERN_API_KEY` JWT token and `SKYVERN_ENABLED=true` (exposed in working tree, gitignored).
- **`lib/local-mode.ts`** hardcodes `LOCAL_USER_EMAIL = 'jonesaghilas@gmail.com'` and `LOCAL_USER_NAME = 'Jones Dabbab'`.
- **`mac-app/run-local-stack.sh`** hardcodes the same email/name defaults.
- **`mac-app/nexus-desktop-service.sh`** hardcodes the same email/name defaults.
- **`components/app/user-menu.tsx`** falls back to the same hardcoded email/name.
- **`mac-app/com.nexus.agent-cron.plist`** hardcodes `/Users/zina` as `HOME`.

### 4.2 Worker TypeScript is broken
- `worker/src/modules/portal-adapters/platsbanken.ts` and `teamtailor.ts` reference properties (`kind`, `detail`, `fieldType`, `filledAt`) that do not exist on `PageClassification`, `FieldAnswer`, or `FilledField` in `worker/src/modules/types.ts`.
- `worker/src/modules/portal-adapter.ts` returns `{ kind: 'unknown' }` which is also incompatible.
- `worker/src/modules/portal-adapters/registry.ts` is not imported anywhere, so the entire portal-adapter layer is **dead code**.
- `npx tsc --noEmit` in `worker/` exits **2**.

### 4.3 Code quality / lint
- `npm run lint` fails with **2 errors, 47 warnings**:
  - `app/applications/waitpoints-panel.tsx:151` — `setState` called synchronously inside `useEffect`.
  - `worker/src/modules/portal-adapters/platsbanken.ts:182` — explicit `any`.
  - 47 unused-variable warnings across `worker/src/`, `lib/`, `app/`.

### 4.4 API / security gaps
- `app/api/worker/gmail-debug/route.ts` implements its own Bearer-token comparison with a **string `===`**, not timing-safe. It should use `lib/worker-auth.ts`.
- `app/api/worker/queue/route.ts` and `app/api/worker/apply-tasks/claim/route.ts` expose `autoSubmit: true` / `readyToSubmit: true` hardcoded to the worker. There is no per-user or per-run toggle visible in the claim payload.
- No rate limiting on any local endpoint.
- `app/api/apply/connector-import/route.ts` uses CORS `*` and token-based auth; acceptable for a browser extension, but should be documented and the token should be generated with sufficient entropy.

### 4.5 Database / migrations
- `mac-app/apply-local-migrations.sh` has a **SQL injection vector**: it interpolates `basename "$migration"` directly into an SQL string without escaping.
- `prisma/local-migrations/001_queue_integrity.sql` is Postgres-only (`gen_random_uuid()`, `jsonb_build_object()`, `now()`). The script runs it only for non-SQLite `DATABASE_URL`, but the directory name is confusing and the migration is not portable.
- `prisma/schema.prisma` has `ApplyTask` `@@unique([apply_run_id, job_id])` but the documentation (`NEXUS_V3_ARCHITECTURE.md`) and the partial unique index `ApplyTask_one_active_per_user_job` both imply `user_id, job_id` uniqueness. The unique constraint is on the wrong columns.
- `prisma/schema.prisma` has no `User` relation on most tenant-scoped models; `user_id` defaults to `''` and relies on the extension. This is fragile.
- `prisma db push` is used in `run-local-stack.sh` to create a fresh DB; there is no deterministic migration baseline for clean installs.

### 4.6 Worker reliability gaps
- `skyvernLastRunAt` is hardcoded to `null` in `app/api/worker/apply-tasks/claim/route.ts` and `app/api/worker/queue/route.ts`, so the Skyvern credit-guard cooldown is effectively disabled.
- Provider-health state (`lib/provider-health.ts`) is in-memory only and lost on restart.
- Browserbase circuit-breaker (`worker/src/modules/browser-session.ts`) is in-memory only.
- No graceful shutdown drain in worker; `finally` closes resources but does not wait for in-flight submissions.
- `worker/src/index.ts` has 29 `console.log` statements and many `process.exit`/`throw` paths that are not logged to a structured sink.

### 4.7 Browser automation / Stagehand / Playwright
- Portal adapters are not wired into the main worker loop (`worker/src/index.ts` does not import `registry.ts`).
- The Platsbanken/Teamtailor adapters are half-implemented and type-broken.
- Stagehand CDP attach is disabled by default (`STAGEHAND_LOCAL_CDP` guarded); local DOM-assist uses `STAGEHAND_LOCAL_OWNED=true`.
- CV upload relies on detecting `<input type="file">`; drag-and-drop, multi-step, and portal-specific upload flows are not handled.
- Submit verification depends on URL patterns and text matching; no portal-specific confirmation patterns.

### 4.8 AI orchestration / budget
- `lib/budget.ts` uses hardcoded regex-based price lists. Prices are not refreshed from provider APIs.
- `lib/ai-tasks.ts` hardcodes intelligence estimates for model selection.
- `recordCost` and `persistLog` swallow errors with `console.error`, so cost/log gaps are silent.
- `app/api/v1/commands/route.ts` has minimal payload validation (no Zod schema).

### 4.9 Testing / CI
- Root `package.json` has **no `test` script**.
- Only 3 test files: `lib/apply/state-machine.test.ts`, `lib/apply/submit-idempotence.test.ts`, `lib/search-strategy.test.ts`.
- Worker only has manual smoke tests: `test:auth`, `test:stagehand`.
- No `.github/workflows/`, no CI, no pre-commit hooks, no secret scanning, no dependency auditing.
- No coverage tooling.

### 4.10 Logging / observability
- 151 `console.log/error/warn` calls across 66 files.
- No structured logger, no correlation IDs, no log rotation beyond launchd stdout/stderr.
- No metrics endpoint (Prometheus/StatsD), no error tracking (Sentry), no alerting.
- Health check only tests DB; no readiness/dependency check for worker, Keychain, or model providers.

### 4.11 Packaging / installation / docs
- No `.env.example` at root.
- No `.env.example` in `worker/`.
- `worker/README.md` references Railway deployment (legacy).
- `docs/NEXUS_V2_ARCHITECTURE.md` is legacy and still references Vercel/Supabase.
- No installation guide for end users.
- No automated release process or versioned releases.
- `mac-app/docker-compose.local.yml` still exists and references Postgres, causing confusion.

### 4.12 Ultron integration
- No references to `Ultron` exist in the Nexus codebase. The prompt instructs to assume it exists and use it, but there is no `import`, `exec`, API call, or documentation linking Nexus to `/Users/zina/ultron`. Treating it as an external autonomous orchestrator is not possible without a defined integration surface. This should be a separate decision: either integrate Ultron or remove it from scope.

---

## 5. Production Blockers

### 5.1 Critical

| # | Blocker | Evidence | Risk |
|---|---------|----------|------|
| C1 | **Exposed OpenRouter key in `.env.local`** | `OPENROUTER_API_KEY="sk-or-v1-..."` | Credential compromise; financial cost |
| C2 | **Exposed Skyvern JWT in `worker/.env`** | `SKYVERN_API_KEY=eyJhbGci...` | Credential compromise; Skyvern access |
| C3 | **Hardcoded personal email/name in source** | `lib/local-mode.ts:3-4`, `mac-app/run-local-stack.sh:10-11`, `mac-app/nexus-desktop-service.sh:13-14`, `components/app/user-menu.tsx:12-13` | Privacy leak; every install defaults to same user |
| C4 | **Worker TypeScript fails type-check** | `npx tsc --noEmit` in `worker/` exits 2 | Cannot build/verify worker; dead adapter code |
| C5 | **Lint errors block build quality** | `npm run lint` fails (2 errors) | CI cannot pass; React anti-pattern and explicit `any` |
| C6 | **No CI/CD pipeline** | No `.github/workflows/` | No automated validation, security scanning, or release gate |
| C7 | **Hardcoded `/Users/zina` in launchd cron plist** | `mac-app/com.nexus.agent-cron.plist:23` | launchd fails on any other Mac |
| C8 | **SQL injection in migration script** | `mac-app/apply-local-migrations.sh:14` interpolates `$name` into SQL | Migration script is unsafe |
| C9 | **Wrong unique constraint on `ApplyTask`** | `prisma/schema.prisma` `@@unique([apply_run_id, job_id])` vs partial index `ApplyTask_one_active_per_user_job` | Duplicate active tasks per user/job possible |

### 5.2 High

| # | Blocker | Evidence | Risk |
|---|---------|----------|------|
| H1 | Worker `gmail-debug` route uses non-timing-safe auth | `app/api/worker/gmail-debug/route.ts:10` | Timing attack on worker secret |
| H2 | `worker/.env` has `SKYVERN_ENABLED=true` by default | `worker/.env:3` | Skyvern Docker may start unexpectedly, exhausting 8 GB RAM |
| H3 | `autoSubmit`/`readyToSubmit` hardcoded to `true` in claim/queue | `app/api/worker/apply-tasks/claim/route.ts:374-375` | No user-controlled submit gate in claim payload |
| H4 | `skyvernLastRunAt` hardcoded to `null` | `app/api/worker/apply-tasks/claim/route.ts:380` | Skyvern credit-guard disabled |
| H5 | Portal adapter layer is dead/unwired | `registry.ts` not imported, `worker/src/index.ts` does not use `getAdapter` | Refactored abstraction is not used; old code path still dominates |
| H6 | No `.env.example` or environment variable documentation | Root and `worker/` lack templates | Users cannot install/configure |
| H7 | No integration/E2E tests for command API, worker queue, or browser | Only unit tests exist | Regressions likely; no confidence in releases |
| H8 | Unstructured logging (151 console calls) | 66 files with `console.log/error/warn` | Undebuggable in production; no alerting |
| H9 | No test runner in root `package.json` | `scripts` has no `test` | Cannot run tests in CI |

### 5.3 Medium

| # | Blocker | Evidence | Risk |
|---|---------|----------|------|
| M1 | `prisma db push` used for fresh DB setup | `mac-app/run-local-stack.sh:107` | No reproducible migration baseline |
| M2 | `apply-local-migrations.sh` does not validate migrations against schema | Missing `prisma migrate` integration | Schema vs migration drift |
| M3 | Provider health and Browserbase circuit breaker are in-memory | `lib/provider-health.ts`, `worker/src/modules/browser-session.ts` | Lost on restart, can burn quota |
| M4 | `recordCost`/`persistLog` swallow errors silently | `lib/budget.ts:102-105`, `lib/ai-tasks.ts:608-623` | Cost/log gaps hidden |
| M5 | Hardcoded model intelligence estimates and price regexes | `lib/ai-tasks.ts:84-101`, `lib/budget.ts:19-45` | Model selection and budget caps drift from reality |
| M6 | `lib/state-machine.ts` `handleJobError` creates `DeadLetter` without `user_id` and outside a tenant context | `lib/state-machine.ts:66-73` | May throw tenant-isolation error or create orphaned row |
| M7 | `ApplyTask` status `SUBMIT_UNVERIFIED` vs `VERIFYING` state mismatch | `prisma/schema.prisma` `ApplyTask.status` does not include `VERIFYING` | Documentation and schema disagree |
| M8 | `docs/NEXUS_V2_ARCHITECTURE.md` and `worker/README.md` still reference cloud/Railway | `docs/NEXUS_V2_ARCHITECTURE.md`, `worker/README.md` | Confuses operators |
| M9 | `mac-app/docker-compose.local.yml` still references Postgres | `mac-app/docker-compose.local.yml` | Risk of accidental Postgres usage |
| M10 | No rate limiting on local API | No middleware found | Local brute-force on worker auth / admin endpoints |

### 5.4 Low

| # | Blocker | Evidence | Risk |
|---|---------|----------|------|
| L1 | No readiness endpoint separate from health | Only `app/api/health/route.ts` | Cannot distinguish starting vs unhealthy |
| L2 | No CHANGELOG, LICENSE, or CONTRIBUTING | Missing files | Open-source/compliance friction |
| L3 | Outdated worker `Dockerfile` references Railway | `worker/Dockerfile` | Confusing artifact |
| L4 | `AUTO_SOURCE_ENABLED` referenced but not documented | `app/api/worker/trigger-agent/route.ts:37` | Dead env var behavior |
| L5 | `CRON_SECRET` referenced in comment only | `mac-app/nexus-agent-cron.sh:11` | Maintenance auth not implemented |

---

## 6. Execution Plan

### Phase 0 — Stop the bleeding (secrets & hardcoded data)
**Goal:** Remove exposed credentials and personal identifiers before any further work.
**Estimated effort:** 0.5–1 day.
**Files affected:**
- `.env.local`
- `worker/.env`
- `lib/local-mode.ts`
- `mac-app/run-local-stack.sh`
- `mac-app/nexus-desktop-service.sh`
- `components/app/user-menu.tsx`
- `mac-app/com.nexus.agent-cron.plist`

**Tasks:**
1. Delete `worker/.env` from working tree; add `worker/.env` to `.gitignore` explicitly.
2. Delete `.env.local` from working tree; ensure `OPENROUTER_API_KEY` is loaded only from Keychain/runtime.env.
3. Replace hardcoded email/name with `process.env.NEXUS_LOCAL_USER_EMAIL` and `NEXUS_LOCAL_USER_NAME` without defaults; fail startup if unset.
4. Replace `/Users/zina` in `mac-app/com.nexus.agent-cron.plist` with `$HOME` via `sed` at install time, or remove the `HOME` override (launchd sets `HOME` automatically).
5. Rotate exposed credentials:
   - OpenRouter key in `.env.local` (revoke/regenerate).
   - Skyvern JWT in `worker/.env` (revoke/regenerate).
6. Add `secretlint` or `gitleaks` pre-commit/CI check.

**Verification:**
- `git ls-files | grep -E '\.env|secret|token'` returns nothing.
- `grep -R "jonesaghilas\|Jones Dabbab\|/Users/zina" --include="*.ts" --include="*.tsx" --include="*.sh" --include="*.plist" .` returns nothing.
- `npm run build` still passes.
- `git status` shows no tracked secrets.

---

### Phase 1 — Fix worker type/lint errors and dead code
**Goal:** Make `worker/` type-check and lint-clean; remove or wire the portal-adapter layer.
**Estimated effort:** 1–2 days.
**Files affected:**
- `worker/src/modules/types.ts`
- `worker/src/modules/portal-adapter.ts`
- `worker/src/modules/portal-adapters/platsbanken.ts`
- `worker/src/modules/portal-adapters/teamtailor.ts`
- `worker/src/modules/portal-adapters/registry.ts`
- `worker/src/index.ts`
- `worker/tsconfig.json`
- `app/applications/waitpoints-panel.tsx`
- `worker/src/modules/portal-adapters/platsbanken.ts:182`

**Tasks:**
1. Decide: either (a) delete `portal-adapters/` entirely and use the existing form-filler path, or (b) fix `types.ts` and wire `registry.ts` into `worker/src/index.ts`.
2. **Recommended:** remove the broken portal-adapter layer for now. It adds type errors and is not used. Re-introduce a clean adapter interface later with tests.
3. Fix `app/applications/waitpoints-panel.tsx` setState-in-effect bug.
4. Fix `platsbanken.ts` explicit `any`.
5. Add `worker/package.json` script `"lint": "eslint"` and `"typecheck": "tsc --noEmit"`.

**Verification:**
- `cd worker && npx tsc --noEmit` exits 0.
- `npm run lint` exits 0.
- `cd worker && npm run typecheck` exits 0.
- `npm run build` exits 0.

---

### Phase 2 — CI/CD, tests, and quality gates
**Goal:** Introduce a minimal CI pipeline and expand the test pyramid.
**Estimated effort:** 2–3 days.
**Files affected:**
- `.github/workflows/ci.yml`
- `package.json`
- `worker/package.json`
- `package-lock.json`
- `lib/apply/state-machine.test.ts`
- `lib/apply/submit-idempotence.test.ts`
- `lib/search-strategy.test.ts`
- New test files under `lib/__tests__/`, `app/api/__tests__/`, `worker/src/__tests__/`

**Tasks:**
1. Add root `package.json` scripts:
   - `"test": "node --test lib/**/*.test.ts"`
   - `"test:integration": "..."`
   - `"typecheck": "tsc --noEmit"`
   - `"typecheck:worker": "cd worker && tsc --noEmit"`
2. Add `.github/workflows/ci.yml` with:
   - checkout
   - `npm ci`
   - `npm run typecheck`
   - `npm run typecheck:worker`
   - `npm run lint`
   - `npm run test`
   - `npm run build` with `NEXUS_LOCAL_MODE=true`
   - `npm audit --audit-level=moderate`
   - secret scanning (e.g., `secretlint` or `gitleaks --scan`)
3. Add tests:
   - Unit: `lib/crypto.ts`, `lib/budget.ts`, `lib/ai.ts` (mocked providers)
   - API auth: `lib/worker-auth.ts`, `app/api/worker/gmail-debug/route.ts` (timing-safe)
   - DB: migration idempotency, tenant isolation, duplicate-task prevention
   - Worker: restart/resume, duplicate worker protection, budget exhaustion
   - Secret scanning: test that `.env*` files cannot be staged
4. Add pre-commit hook (Husky + lint-staged) for lint and secret scanning.

**Verification:**
- `git commit` blocks staged `.env` files.
- CI passes on PR.
- Test coverage baseline is recorded (even if low).

---

### Phase 3 — Database integrity & migrations
**Goal:** Make SQLite migrations reproducible, safe, and tenant-isolated.
**Estimated effort:** 2–3 days.
**Files affected:**
- `prisma/schema.prisma`
- `prisma/sqlite-migrations/`
- `mac-app/apply-local-migrations.sh`
- `mac-app/backup-local-data.sh`
- `lib/state-machine.ts`

**Tasks:**
1. Fix `mac-app/apply-local-migrations.sh` SQL injection: use parameterized SQL or whitelist `basename`.
2. Remove or rename `prisma/local-migrations/` (Postgres-only) to avoid confusion.
3. Add `@@unique([user_id, job_id])` to `ApplyTask` schema and migrate. Keep the partial unique index for active states.
4. Add `User` relation to tenant-scoped models where missing, or at least ensure `user_id` is non-null and enforced by the extension.
5. Fix `lib/state-machine.ts` `DeadLetter` creation to include `user_id` and run inside `runWithTenant`.
6. Add a deterministic migration baseline script for clean installs (replace `npx prisma db push` with a first-run migration).
7. Test migration from clean DB and from existing `nexus-v3.db`.

**Verification:**
- `mac-app/apply-local-migrations.sh` runs without `npx prisma db push` on a fresh DB and produces a working schema.
- Existing DB backup → migrate → restore succeeds.
- `npx prisma validate` passes.
- Duplicate active task test passes.

---

### Phase 4 — Worker reliability, launchd, and crash recovery
**Goal:** Harden the worker for continuous local operation.
**Estimated effort:** 2–3 days.
**Files affected:**
- `worker/src/index.ts`
- `worker/src/modules/browser-session.ts`
- `app/api/worker/apply-tasks/claim/route.ts`
- `app/api/worker/queue/route.ts`
- `lib/provider-health.ts`
- `mac-app/nexus-desktop-service.sh`
- `mac-app/com.nexus.desktop.local.plist`

**Tasks:**
1. Persist `skyvernLastRunAt` per task in `ApplyTask` and pass it to the worker.
2. Persist provider-health state in `ProviderHealth` table (or extend `User.engine_stats_json`).
3. Persist Browserbase circuit breaker timestamp in DB.
4. Add graceful shutdown: worker stops claiming new tasks, finishes in-flight task, then exits.
5. Add `WORKER_CONCURRENCY` and memory-aware limits for 8 GB Mac (max 1 browser context, max 2 concurrent tasks, etc.).
6. Add worker heartbeat endpoint and `app/api/worker/health` route.
7. Add `autoSubmit`/`readyToSubmit` to `ApplyTask` or `ApplyRun` settings so the user can disable automatic submission.
8. Add `launchd` exit-code throttling and `ThrottleInterval` tuning.

**Verification:**
- Worker survives `SIGTERM` mid-task and resumes without re-submitting.
- Two workers cannot claim the same task (test).
- Worker stops at budget cap.
- Browser memory stays under ~2 GB on 8 GB Mac.

---

### Phase 5 — Browser automation and Playwright/Stagehand
**Goal:** Make the Swedish job-board application pipeline reliable and safe.
**Estimated effort:** 3–5 days.
**Files affected:**
- `worker/src/index.ts`
- `worker/src/modules/form-extractor.ts`
- `worker/src/modules/form-filler.ts`
- `worker/src/modules/verification.ts`
- `worker/src/modules/stagehand.ts`
- `worker/src/modules/browser-session.ts`
- `lib/forms.ts`
- `lib/browser-apply.ts`

**Tasks:**
1. Define the application state machine used by the worker:
   - `discovered → scored → approved → prepared → in_flight → probable_success → verified`
   - `failed`, `manual_intervention_required`, `unknown_final_state`
2. Default to **stopping before final submit** unless `autoSubmit` is explicitly enabled for the workflow.
3. Add human waitpoints for: CAPTCHA, MFA, login, ambiguous question, irreversible submit, uncertain final state.
4. Improve CV upload detection: drag-and-drop, multi-step, portal-specific (Teamtailor, Workday, Greenhouse).
5. Add portal-specific confirmation patterns (thank-you page, email, portal status).
6. Add fixtures/mocked tests for Platsbanken and Teamtailor HTML samples.
7. Ensure no custom CAPTCHA bypasses.

**Verification:**
- A mocked Playwright test reaches a submit waitpoint and stops.
- A real end-to-end test (opt-in, cheap model) applies to one controlled job and verifies `SubmissionIntent`.
- Uncertain submit results create `SUBMIT_UNVERIFIED` waitpoints, not `SUBMITTED_VERIFIED`.

---

### Phase 6 — AI orchestration, model routing, and budget controls
**Goal:** Make model selection and cost control observable, safe, and bounded.
**Estimated effort:** 2–3 days.
**Files affected:**
- `lib/ai.ts`
- `lib/ai-tasks.ts`
- `lib/providers.ts`
- `lib/budget.ts`
- `mac-app/openrouter-model-router.ts`
- `app/api/v1/commands/route.ts`

**Tasks:**
1. Add Zod schema validation for `app/api/v1/commands/route.ts`.
2. Add `AiLog` write failure and `recordCost` failure to a structured warn log (not silent swallow).
3. Refresh OpenRouter model prices/capabilities at least daily and cache in `.nexus-local/openrouter-prices.json`.
4. Add per-task, per-run, per-hour, per-day budget caps.
5. Add explicit `maxCost` per routing decision and abort on overrun.
6. Log every routing decision (model, provider, estimated cost, reason) to `AiLog`.
7. Add provider outage detection and fallback with cooldown.

**Verification:**
- Budget cap test stops a run before it exceeds $2.
- Provider outage test switches to a healthy provider.
- `lib/budget.ts` unit tests pass for cost estimation.

---

### Phase 7 — Observability and logging
**Goal:** Replace ad-hoc console logging with structured, searchable logs.
**Estimated effort:** 2–3 days.
**Files affected:**
- `lib/logger.ts` (new)
- `worker/src/index.ts`
- `worker/src/modules/*`
- `lib/ai-tasks.ts`
- `lib/events.ts`
- `lib/budget.ts`
- `app/api/health/route.ts`
- `app/api/ready/route.ts` (new)

**Tasks:**
1. Add a lightweight `lib/logger.ts` (pino or winston) with JSON output in `.nexus-local/`.
2. Add `correlationId`/`runId`/`taskId` to every log line.
3. Add `app/api/ready` route that checks DB, Keychain, and worker health.
4. Add metrics endpoint (`app/api/metrics`) or local file with queue depth, success/failure/retry rates, model costs, browser outcomes.
5. Add alerts for: crashed worker, stuck task >30 min, auth failure, unusual spending.
6. Redact secrets and personal data in logs.

**Verification:**
- `grep -R "console\." lib app worker/src components` returns 0.
- `curl /api/ready` returns healthy.
- Metrics file shows queue depth and spend.

---

### Phase 8 — Packaging, installation, and operations
**Goal:** Make installation, upgrade, and recovery reproducible.
**Estimated effort:** 2–3 days.
**Files affected:**
- `README.md`
- `docs/INSTALL.md` (new)
- `docs/TROUBLESHOOTING.md` (new)
- `docs/OPERATIONS.md` (new)
- `.env.example` (new)
- `worker/.env.example` (new)
- `mac-app/README.md`
- `script/build_and_run.sh`
- `mac-app/run-local-stack.sh`
- `mac-app/backup-local-data.sh`
- `mac-app/stop-local-stack.sh`

**Tasks:**
1. Create `.env.example` and `worker/.env.example` with all required/optional variables.
2. Document install steps: `git clone`, `npm install`, `mac-app/migrate-secrets-to-keychain.sh`, `./script/build_and_run.sh --verify`.
3. Document upgrade path: backup, build, restart, verify `/api/ready`.
4. Document rollback: restore from `.nexus-local/backups/`, revert `git` branch.
5. Document recovery: stuck task, worker crash, database repair, credential rotation.
6. Remove `mac-app/docker-compose.local.yml` or move to `docs/legacy/`.
7. Update `worker/README.md` to remove Railway references.
8. Add `CHANGELOG.md` and `LICENSE`.

**Verification:**
- A fresh macOS VM/user can install from README alone.
- Upgrade and rollback documented steps are tested on a backup.

---

### Phase 9 — Product readiness and UX
**Goal:** Remove dead controls, dummy data, and unconnected UI.
**Estimated effort:** 1–2 days.
**Files affected:**
- `app/onboarding/page.tsx`
- `app/profile/page.tsx`
- `app/applications/page.tsx`
- `app/settings/page.tsx`
- `app/session/page.tsx`
- `app/waitpoints/page.tsx`

**Tasks:**
1. Audit every page for controls that do not call a real API route.
2. Remove or disable dead controls.
3. Ensure onboarding, auth, profile/CV, provider-key, job-search, discovery, ranking, approval, preparation, waitpoints, and history flows are wired end-to-end.
4. Ensure error messages include recovery guidance.
5. Verify `NEXUS_LOCAL_USER_EMAIL`/`NAME` are shown and editable.

**Verification:**
- Manual smoke test of every page in local build.
- No `TODO`/`FIXME` or dead `onClick` handlers.

---

## 7. Task Graph & Dependencies

```text
Phase 0 (Secrets/Hardcoded data)
    │
    ▼
Phase 1 (Worker type/lint) ──────▶ Phase 2 (CI/tests)
    │                                    │
    ▼                                    ▼
Phase 3 (DB/migrations) ◄────────── Phase 2 (continued)
    │
    ▼
Phase 4 (Worker reliability)
    │
    ▼
Phase 5 (Browser automation) ──────▶ Phase 6 (AI/budget)
    │                                    │
    ▼                                    ▼
Phase 7 (Observability) ◄────────── Phase 6 (continued)
    │
    ▼
Phase 8 (Packaging/docs)
    │
    ▼
Phase 9 (UX polish)
    │
    ▼
Final acceptance
```

**Critical path:** Phase 0 → Phase 1 → Phase 2 → Phase 4 → Phase 5 → Final acceptance.

---

## 8. Expected Files & Systems Affected

### Secrets & hardcoded data
- `.env.local`, `worker/.env`, `.gitignore`
- `lib/local-mode.ts`
- `mac-app/run-local-stack.sh`, `mac-app/nexus-desktop-service.sh`
- `components/app/user-menu.tsx`
- `mac-app/com.nexus.agent-cron.plist`

### Worker
- `worker/src/modules/types.ts`
- `worker/src/modules/portal-adapter.ts`
- `worker/src/modules/portal-adapters/*`
- `worker/src/index.ts`
- `worker/src/modules/browser-session.ts`
- `worker/src/modules/stagehand.ts`
- `worker/src/modules/skyvern.ts`
- `worker/src/modules/form-extractor.ts`
- `worker/src/modules/form-filler.ts`
- `worker/src/modules/verification.ts`
- `worker/package.json`, `worker/tsconfig.json`

### Database
- `prisma/schema.prisma`
- `prisma/sqlite-migrations/*`
- `prisma/local-migrations/*`
- `mac-app/apply-local-migrations.sh`
- `lib/state-machine.ts`

### API
- `app/api/v1/commands/route.ts`
- `app/api/worker/apply-tasks/claim/route.ts`
- `app/api/worker/queue/route.ts`
- `app/api/worker/gmail-debug/route.ts`
- `app/api/worker/maintenance/route.ts`
- `app/api/health/route.ts`
- `app/api/ready/route.ts` (new)
- `app/api/metrics/route.ts` (new)

### AI/budget
- `lib/ai.ts`, `lib/ai-tasks.ts`, `lib/providers.ts`, `lib/budget.ts`
- `mac-app/openrouter-model-router.ts`

### CI/tests/docs
- `.github/workflows/ci.yml` (new)
- `package.json`, `worker/package.json`
- New test files
- `README.md`, `docs/INSTALL.md`, `docs/TROUBLESHOOTING.md`, `docs/OPERATIONS.md`, `CHANGELOG.md`, `LICENSE`

---

## 9. Estimated Execution Time & Cost

| Phase | Effort | Direct Cost |
|-------|--------|-------------|
| 0 | 0.5–1 day | $0 (credential rotation is free) |
| 1 | 1–2 days | $0 |
| 2 | 2–3 days | $0 |
| 3 | 2–3 days | $0 |
| 4 | 2–3 days | $0 |
| 5 | 3–5 days | $0–$30 (optional real browser tests) |
| 6 | 2–3 days | $0–$20 (model API calls for tests) |
| 7 | 2–3 days | $0 |
| 8 | 2–3 days | $0 |
| 9 | 1–2 days | $0 |
| **Total** | **18–28 days** | **$0–$50** |

With one senior engineer, **3–5 weeks** is realistic. Parallel work on Phases 2, 3, 6, 7 can reduce this to **2–3 weeks** if two engineers are available.

---

## 10. Verification Criteria for Every Milestone

### Phase 0
- [ ] No tracked secrets.
- [ ] No hardcoded email/name/path.
- [ ] Exposed credentials rotated.

### Phase 1
- [ ] `cd worker && npx tsc --noEmit` exits 0.
- [ ] `npm run lint` exits 0.
- [ ] Dead portal-adapter code removed or wired.

### Phase 2
- [ ] CI runs on every PR.
- [ ] All quality gates (typecheck, lint, test, build, audit, secret scan) pass.
- [ ] Test coverage baseline recorded.

### Phase 3
- [ ] Clean install creates a working DB.
- [ ] Existing DB migrates without data loss.
- [ ] `prisma validate` passes.
- [ ] Duplicate active task test passes.

### Phase 4
- [ ] Worker survives `kill -TERM` and resumes.
- [ ] Two concurrent workers do not claim the same task.
- [ ] Worker stops at budget cap.
- [ ] Memory stays under ~2 GB on 8 GB Mac.

### Phase 5
- [ ] Mocked browser test stops at submit waitpoint.
- [ ] Opt-in real E2E applies to one job and verifies.
- [ ] Uncertain submit becomes `SUBMIT_UNVERIFIED` waitpoint.

### Phase 6
- [ ] Budget cap test passes.
- [ ] Provider outage fallback test passes.
- [ ] Command API validation rejects invalid payloads.

### Phase 7
- [ ] No `console.log` in source.
- [ ] `/api/ready` and `/api/metrics` return correct data.
- [ ] Alert conditions are documented.

### Phase 8
- [ ] Fresh install from README works.
- [ ] Upgrade and rollback procedures tested.
- [ ] No Railway/Postgres/Vercel references in active docs.

### Phase 9
- [ ] All UI pages smoke-tested.
- [ ] No dead controls.
- [ ] Error states include recovery guidance.

---

## 11. Rollback Strategy

1. **Code rollback:**
   - Work in a feature branch (`production-hardening/2026-07`).
   - Do not merge to `main`.
   - Use `git checkout` or `git reset --hard` to revert.

2. **Database rollback:**
   - `mac-app/backup-local-data.sh` creates timestamped SQLite backups before every build.
   - Restore: `cp .nexus-local/backups/sqlite/<timestamp>/nexus-v3.db .nexus-local/nexus-v3.db`.
   - Test restores on a copy before relying on them.

3. **launchd rollback:**
   - `mac-app/stop-local-stack.sh` unloads launchd agents.
   - `launchctl bootout gui/$(id -u) com.nexus.desktop.local` stops the service.

4. **Secrets rollback:**
   - Keychain secrets are versioned by replacement; previous values are not kept by default.
   - Document any rotation in a local secure note.

---

## 12. Definition of Production Ready

Nexus is production-ready for the local macOS architecture when **all** of the following are true:

1. **Clean installation** succeeds from documented steps on a fresh Mac.
2. **`npm run lint`**, `npx tsc --noEmit` (root), `cd worker && npx tsc --noEmit`, and `npm run build` all pass.
3. **CI passes** on every PR and includes typecheck, lint, tests, build, migration validation, secret scanning, and `npm audit`.
4. **No exposed or committed secrets** remain; no hardcoded personal data.
5. **macOS Keychain** is the sole source for runtime secrets.
6. **Database migrations** work from a clean DB and from an existing DB.
7. **Worker survives interruption** and resumes without duplicate submission.
8. **Duplicate task protection** is enforced at the database level.
9. **Job discovery and ranking** operate on real sources (Platsbanken/Adzuna) with deduplication.
10. **At least one controlled end-to-end application workflow** succeeds (or safely stops at a waitpoint).
11. **Uncertain browser outcomes** create `SUBMIT_UNVERIFIED` / human waitpoints, not false success.
12. **Costs and model routing** are observable and bounded per run/day/hour.
13. **Staging/smoke tests** pass on local build.
14. **Rollback and recovery** procedures are documented and tested.
15. **Final diff, risks, and remaining limitations** are presented for human review.

---

## 13. Risks & Remaining Limitations

| Risk | Likelihood | Impact | Mitigation |
|------|------------|--------|------------|
| Browser automation fails on real Swedish portals | High | Medium | Add portal-specific fixtures and human waitpoints; keep `SUBMIT_UNVERIFIED` as safe default. |
| 8 GB Mac runs out of memory with Playwright/Stagehand | Medium | High | Limit concurrency to 1; disable Skyvern by default; monitor memory. |
| Provider key or API changes break model routing | Medium | Medium | Daily refresh of OpenRouter model list; hardcoded fallbacks. |
| User accidentally enables auto-submit and applies to wrong jobs | Medium | High | Default `autoSubmit=false` per workflow; explicit waitpoint for final submit. |
| SQLite corruption on abrupt shutdown | Low | High | WAL mode + rotating backups; run `PRAGMA integrity_check` on startup. |
| Credential rotation forgotten | Medium | Medium | Add secret scanning to CI; document rotation checklist. |
| No Ultron integration defined | Medium | Low | Explicit decision: integrate in separate phase or remove from scope. |

---

## 14. Immediate Next Steps (if approved)

1. **Create a branch:** `git checkout -b production-hardening/2026-07`.
2. **Run Phase 0:** remove exposed secrets, rotate credentials, remove hardcoded personal data/path.
3. **Commit:** `git commit -m "security: remove exposed secrets and hardcoded local identity"`.
4. **Run Phase 1:** fix worker type/lint errors and remove dead adapter code.
5. **Commit:** `git commit -m "fix(worker): type-check and lint clean"`.
6. **Proceed to Phase 2** (CI/tests).

---

## 15. Questions for Approval

Before starting material changes, I need confirmation on:

1. **Credential rotation:** May I rotate/revoke the OpenRouter key in `.env.local` and the Skyvern JWT in `worker/.env`? (I will not do this automatically.)
2. **Portal adapters:** Should I remove the broken `worker/src/modules/portal-adapters/` layer now and reintroduce it later with tests, or invest time in fixing and wiring it immediately?
3. **Ultron:** Is there an existing Ultron integration spec/API I should use, or should I remove Ultron from this phase?
4. **Auto-submit default:** Should the default be `autoSubmit=false` (stop before final submit) for all workflows until explicitly enabled?
5. **Scope:** Should I implement all 9 phases, or prioritize a subset for an MVP production-ready release?

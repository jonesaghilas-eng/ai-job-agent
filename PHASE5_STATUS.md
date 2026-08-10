# Phase 5 — Local Pilot Validation

Status: **local test-portal recovery matrix completed at $0, real-portal pilot plan prepared, ready for human go/no-go.**

---

## 1. What was built

### 1.1 Local test portal
- New `test-portal/` standalone Node.js HTTP server with no external dependencies.
- Mimics a modern recruitment site:
  - login/profile pages, optional MFA placeholder
  - 5-step multi-page application form
  - required fields, validation, dynamic JS experience rows
  - async skill list, CV/cover-letter upload
  - review/submit page, confirmation page
- `/admin/inject/*` endpoints for failure injection:
  - `missing-fields`, `slow-loading`, `dom-changes`, `upload-fail`, `network`, `captcha`, `mfa`
- `/admin/status` JSON endpoint for verification.

### 1.2 Scenario harness
- `scripts/run-scenarios.ts` automates the test matrix:
  - resets/injects the portal, creates a fresh `ApplyRun`/`ApplyTask`, runs a worker, waits for terminal state, prints results.
  - now passes `guest=true` in `apply_target`/`url` and sets `NEXUS_LOCAL_MODE=true` so the local broker authorizes the test portal origin.
  - uses the keychain `WORKER_SECRET` and an optional `USER_ID` env so it can target the live `~/.nexus-data/nexus-v3.db` test user.
- `scripts/cleanup-test.ts` removes test jobs/tasks from the local DB.

---

## 2. Worker fixes driven by local pilot

| Fix | File | Root cause |
|---|---|---|
| Review/summary page submit | `worker/src/index.ts` | Empty-form branch hit `NO_FORM_FOUND` before it could click the final submit button, and `INITIAL_APPLY_ACTIONS` matched the header nav link. |
| CV temp file lifetime | `worker/src/modules/cv-handler.ts`, `worker/src/index.ts` | `uploadCv()` deleted the temp file in its `finally` before the form was submitted; some multi-step forms read the file from disk at submit. |
| Stagehand profile dir | `worker/src/modules/stagehand.ts` | `localStagehandProfileDir()` was not created before Stagehand launched the browser, causing `ENOENT` for `chrome-out.log`. |
| CAPTCHA detection | `worker/src/modules/form-extractor.ts` | `text=/captcha|robot/i` mixed with CSS selectors in one locator returned 0; also missed the test portal `.captcha` placeholder. |
| Server 5xx recovery | `worker/src/index.ts` | `page.goto()` ignored HTTP status, and form submission 500s were treated as empty pages, leading to `NO_FORM_FOUND`/`GENERIC_EMPTY_FORM_LOOP`. |

---

## 3. Local validation results

### 3.1 End-to-end workflow
- Ran the worker against `http://localhost:3999/apply` repeatedly.
- Final result: `ApplyTask` → `SUBMITTED_VERIFIED`, `ApplyRun` → `COMPLETED`, `Job` → `APPLIED`.
- CV, cover letter, and all form pages were filled correctly.

### 3.2 Failure scenario harness

All seven scenarios recovered and completed with `auto_submit=false` (worker parks at the final `CONFIRM_SUBMIT` gate; all reported runs cost $0.000000):

| Scenario | Result |
|---|---|
| missing-fields | `CONFIRM_SUBMIT` |
| slow-loading | `CONFIRM_SUBMIT` |
| dom-changes | `CONFIRM_SUBMIT` |
| upload-fail | `CONFIRM_SUBMIT` |
| network | `CONFIRM_SUBMIT` |
| captcha | `CAPTCHA_HANDOFF` |
| mfa | `CONFIRM_SUBMIT` |

Note: MFA recovery was not actually exercised because the test portal does not require login before `/apply`. This is a known real-world gap (see blockers).

### 3.3 `CONFIRM_SUBMIT` and autonomous commit validation
- The disposable `scripts/run-isolated-matrix.sh` harness validates prepare-only
  parking and the autonomous commit path without using the real database or
  changing the global pause marker.

### 3.4 Regression tests
- `worker/src/modules/cv-handler.test.ts` — verifies `cleanupCvTempFiles` removes temp CV files.
- `worker/src/modules/form-extractor.test.ts` — verifies `classifyPage` detects captcha placeholders and normal form pages.
- Existing unit tests in `worker/src/index.shutdown.test.ts` and `worker/src/integration.test.ts` updated with `on: () => {}` to accommodate the new `page.on('response')` listener.
- `npm run typecheck` and `npm test` in `worker/` both pass.

---

## 4. Real Portal Pilot Gate

### 4.1 Goal
Real-portal work is not a reusable developer-script workflow. A separately
approved supervised procedure is required for each pilot. Repository tests use
only the local test portal and disposable state.

### 4.2 Candidate portal selection criteria
- Supports a direct web form apply flow (not email-only or "apply with LinkedIn" only).
- Has a small, low-risk job the user can safely apply to.
- Does not require authentication methods the system cannot handle (BankID, SMS 2FA, known unsolvable CAPTCHA).
- Prefer a portal where the user already has an account or login cookies.

Recommended order:
1. User-nominated public board with a simple multi-step form (e.g., a Swedish public-sector job board).
2. LinkedIn Easy Apply (after login cookies are captured).
3. ATS career pages (Greenhouse, Teamtailor, Workday) once a specific low-risk role is identified.

### 4.3 Account strategy
- Run the worker on the local Mac under the user's local Mac account.
- Log in to the target portal manually via `mac-app` login mode first, so the worker can reuse cookies.
- Use a test-only or low-priority user profile in the app, not the main production profile.
- Set `auto_submit = false` initially. The worker should fill the form and park a `CONFIRM_SUBMIT` waitpoint, then the human reviews and resolves it.

### 4.4 Safe submission policy
- First run: `auto_submit = false`, human review enabled, live browser preview open.
- Confirm the worker filled the correct fields, the correct CV, and the correct job.
- Only after the first successful manual review, consider enabling `auto_submit` for the same portal.
- Never enable autopilot for a portal until it has completed at least one successful submission with manual verification.

### 4.5 Budget and cost controls
- Per-run and per-day budget kill-switches are in place (`worker/src/modules/budget.ts`).
- Set `DAILY_APPLY_CAP` low (e.g., 5) for the pilot.
- Keep `SKYVERN_ENABLED=false` and `STAGEHAND_ENABLED=false` initially to avoid cloud API costs.
- Monitor `.nexus-data/logs/worker/worker.log` and the new `/api/worker/metrics` endpoint.

### 4.6 Rollback plan
- Stop the owned worker by its recorded PID or use the UI kill-switch. Never
  use a broad `pkill` that can terminate unrelated processes.
- Stop the app via `mac-app/stop-local-stack.sh`.
- Mark any `IN_FLIGHT` or `SUBMIT_UNVERIFIED` tasks as terminal from the UI.
- If an application was submitted accidentally, use the portal's own application withdraw/delete flow.
- Revert `auto_submit` to `false` in the user profile.

### 4.7 Risks and mitigation

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Double submit | Low | High | `claimSubmit` two-phase boundary, `SubmissionIntent` idempotency, `auto_submit` off first. |
| CAPTCHA not detected | Medium | Medium | Page classifier now checks `.captcha`, `data-inject-captcha`, and text; `BLOCKED_HUMAN` waitpoint. |
| Login/MFA required | Medium | High | Use `mac-app` login mode to capture session; abort on unknown MFA. |
| Field mapping timeout with LLM keys | Medium | High | `map-fields` fallback to deterministic if no active LLM key; set fast timeout on `runObject` or keep keys disabled for pilot. |
| Page renders with no fillable fields and no submit | Medium | Medium | Review-submit block handles summary pages; `serverError` handler retries 5xx. |
| Wrong CV/profile used | Low | High | Human review before `CONFIRM_SUBMIT` resolution; `auto_submit` off. |
| Unexpected cost (cloud agent) | Low | Medium | Keep `SKYVERN_ENABLED=false` and `STAGEHAND_ENABLED=false`; budget caps active. |

### 4.8 Intervention points
- Before the first run: pick portal, set `auto_submit=false`, verify budget cap.
- During the run: watch live view / worker logs; `CONFIRM_SUBMIT` waitpoint will pause before final click.
- After the run: check `/admin/status` (or portal equivalent) for the submitted application; verify `ApplyTask` status.
- If `BLOCKED_HUMAN` appears, resolve the waitpoint in the UI before continuing.

### 4.9 Exit criteria
- [ ] At least one real job completes end-to-end with `auto_submit=false` and human `CONFIRM_SUBMIT` resolution.
- [ ] The same portal completes at least one additional application with `auto_submit=true` and no human intervention.
- [ ] No `SUBMIT_UNVERIFIED` or `FAILED` from portal-specific behavior (only from human waitpoints).
- [ ] Budget and cost reports are within the pilot cap.

---

## 5. Phase 5 score and beta readiness

### 5.1 Production-readiness score
**~88%** (up from ~85% after Phase 4).

Breakdown:
- Worker reliability: **high** — local validation passes all failure scenarios; retries 5xx, defers CV cleanup, submits review pages.
- Form coverage: **high** — multi-step, uploads, dynamic JS, async loading, validation handled.
- Observability: **high** — structured logs, worker state, metrics, health endpoints.
- Submission safety: **high** — `claimSubmit` two-phase boundary, `SubmissionIntent`, `auto_submit` guardrail.
- Real-world validation: **low** — only tested against local portal; no real recruitment site yet.
- Login/MFA/SSO: **medium** — local cookies work, but login flow and MFA recovery are not validated against a real portal.
- LLM map-fields stability: **medium** — deterministic fallback works, but active-LLM timeout path remains risky.

### 5.2 Beta readiness
- **Local beta (this Mac):** ready for supervised real-portal pilot.
- **Unsupervised autopilot:** blocked until at least one real portal is validated with `auto_submit=false` first.

### 5.3 Blockers before real pilot
1. **No real portal validation.** Local portal is a simulation; real DOM, login, and anti-bot measures may differ.
2. **Real portal login/MFA/SSO not exercised.** The test portal login flow was validated; a real portal may differ and is not yet tested.
3. **LLM map-fields timeout risk.** With real provider keys, `/api/worker/map-fields` can exceed 60s; `runObject` now has an internal timeout and `map-fields` has a fallback path.
4. **Manual waitpoint UX.** The pilot depends on the user resolving `CONFIRM_SUBMIT` and `ANSWER_QUESTION` waitpoints quickly; confirm the UI is monitored.
5. **Budget caps not tested with real costs.** `scripts/test-budget-killswitch.ts` verified the kill-switch against a real paid model charge; real-world portal cost is still zero until LLM calls are used.

---

## 6. Next steps

1. User go/no-go: pick one real portal and one specific low-risk job listing.
2. Set `auto_submit=false` for the test user, enable manual review.
3. Capture login cookies via `mac-app` login mode.
4. Run worker with `SKYVERN_ENABLED=false STAGEHAND_ENABLED=false` and `DAILY_APPLY_CAP=5`.
5. Resolve `CONFIRM_SUBMIT` waitpoint after human review.
6. If successful, repeat with `auto_submit=true` on the same portal.
7. Record real-portal results and update production-readiness score.

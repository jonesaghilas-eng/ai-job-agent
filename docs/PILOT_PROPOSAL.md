# Nexus Apply Pilot Proposal

## 1. Scope
Run a **small, controlled pilot** where the local worker applies to a live job listing through one public job portal, with a human confirmation gate at `CONFIRM_SUBMIT`.

## 2. Target Portal & Listing
- **Portal:** One of the supported, locally-tested ATS/portals (e.g. LinkedIn Easy Apply, Indeed, Workday, Greenhouse, Teamtailor). Choose a portal that requires only username/password and does **not** use a CAPTCHA on every login.
- **Listing:** A real, currently open job that the pilot user genuinely wants or is neutral to. Start with **one job** and one run.
- **Profile:** The pilot account must have `auto_submit = false` so the worker pauses at the `CONFIRM_SUBMIT` waitpoint before any final submit.

## 3. Controls
| Control | Setting |
|---------|---------|
| `auto_submit` preference | `false` for the pilot user |
| `CONFIRM_SUBMIT` waitpoint | `OPEN` per apply run; user resolves only after reviewing the filled form in the live preview |
| Budget kill-switch | `NEXUS_BUDGET_RUN_CAP_USD` set to a small cap, e.g. `$0.10` per run |
| Daily apply cap | `DAILY_APPLY_CAP=1` during the pilot |
| Browser mode | `local` (default); escalate to `browserbase` only if a local attempt fails |
| Worker concurrency | `WORKER_CONCURRENCY=1` |
| `apply_account` credentials | Pre-filled in Profile → Apply account for the target portal |

## 4. Cost
- **LLM mapping:** One `map-fields` call per form step. With `auto_submit=false` the worker still fills the form; each step calls the user’s configured cheapest capable model.
- **Hard cap:** The `NEXUS_BUDGET_RUN_CAP_USD` will abort the run if exceeded.
- **Estimated cost per run:** well under `$0.05` if using a cheap OpenRouter/Qwen/DeepSeek model.
- **No duplicate submission risk:** `claimSubmit`/`SubmissionIntent` two-phase commit prevents double-submit across retries.

## 5. Human Interventions
The worker will pause and ask for help in the following cases:
1. `CONFIRM_SUBMIT` waitpoint — the user taps “Approve” only after reviewing the portal state.
2. `CAPTCHA_HANDOFF` — rare; if the portal shows a CAPTCHA, the user resolves it.
3. `LOGIN_HANDOFF` — if the portal rejects automatic login or demands MFA.
4. `MISSING_REQUIRED_FIELDS` / `ANSWER_QUESTION` — if the portal asks for a field not in the profile.

## 6. Rollback Plan
- **Stop the worker:** `launchctl bootout gui/$(id -u) com.nexus.agent-cron` or pause the apply queue.
- **Cancel a run:** Set the apply run to `PAUSED` or resolve the `CONFIRM_SUBMIT` waitpoint with `confirmed=false`.
- **Undo a submit:** If a submit is accidentally approved, the user should manually contact the portal/employer; the worker does not send follow-up emails.
- **Database safety:** SQLite snapshot is in `.nexus-local/nexus-v3.db`; the user can copy it before the pilot.

## 7. Success Criteria
- [ ] Worker claims the job, logs in, and fills all required fields without error.
- [ ] Worker pauses at `BLOCKED_HUMAN` / `CONFIRM_SUBMIT` before clicking the final submit button.
- [ ] User resolves the `CONFIRM_SUBMIT` waitpoint.
- [ ] Worker resumes and reaches `SUBMITTED_VERIFIED`.
- [ ] No duplicate `FORM_MAP` / `RunCost` rows are created during the resume (no replay of completed steps).
- [ ] Total run cost stays under the configured cap.
- [ ] No unverified `SUBMIT_UNVERIFIED` or `FAILED` state.

## 8. Pre-Pilot Checklist
- [ ] User confirms the target portal and exact job URL.
- [ ] Apply account credentials are saved and the portal login works manually in a browser.
- [ ] `auto_submit` is set to `false` for the pilot user.
- [ ] `NEXUS_BUDGET_RUN_CAP_USD` is set and a payment key is loaded.
- [ ] The user is available to resolve the `CONFIRM_SUBMIT` waitpoint within the pilot window.

## 9. Approval Request
**Once this proposal is approved, the next step is to create one `ApplyRun` for the chosen real job, start the worker, and wait for the `CONFIRM_SUBMIT` waitpoint.** Do not proceed until the user approves the portal and listing.

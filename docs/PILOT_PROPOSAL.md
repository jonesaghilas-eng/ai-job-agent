# Nexus Apply Pilot Proposal

## 1. Scope
Run a **small, controlled pilot** where the local worker applies to a live job listing through one public job portal, with a human confirmation gate at `CONFIRM_SUBMIT`.

## 2. Profile Readiness
Profile Management is now implemented and the profile is the single source of truth for the worker.
- Personal information, contact details, education, work experience, skills, languages, links, documents, cover-letter templates, and reusable application answers are stored in `ProfileNode` + `User`.
- The worker reads `getApplyProfile()` from the profile instead of placeholders or `Preferences.apply_profile`.
- A Profile Completeness Report is available in the UI (`/profile`) and via `/api/profile/completeness`.

## 3. Target Portal & Listing
- **Portal:** One supported portal with a documented sandbox/test flow first (Workday, Teamtailor, Greenhouse/Lever or the Nexus test portal). Nexus v1 uses only its locally managed browser and local Skyvern runtime; Browserbase and external Skyvern services are not supported.
- **Listing:** A real, currently open job that the pilot user genuinely wants or is neutral to. Start with **one job** and one run.
- **Profile:** The pilot account must have `auto_submit = false` so the worker pauses at the `CONFIRM_SUBMIT` waitpoint before any final submit.

## 4. Controls
| Control | Setting |
|---------|---------|
| `auto_submit` preference | `false` for the pilot user |
| `CONFIRM_SUBMIT` waitpoint | `OPEN` per apply run; user resolves only after reviewing the filled form in the live preview |
| Installation/day budget | `$0.01` for the first supervised test session; hard product maximum remains `$0.03` per Stockholm day |
| Mission budget | `$0.003` for the first supervised test mission; hard product maximum `$0.01` |
| Vision budget | `$0.0015` for the first supervised test mission; hard product maximum `$0.005` |
| Daily apply cap | `DAILY_APPLY_CAP=1` during the pilot |
| Browser mode | One locally managed browser only; Playwright → Stagehand prepare-only → local Skyvern prepare-only |
| Worker concurrency | `WORKER_CONCURRENCY=1` |
| `apply_account` credentials | Pre-filled in Profile → Apply account for the target portal |

## 5. Cost
- **LLM mapping:** Every model dispatch receives its own durable reservation and a pinned model. Text uses DeepSeek V4 Flash; vision uses Qwen3 VL 8B only through the local Skyvern gateway.
- **Hard cap:** Installation, profile, mission and vision caps are checked atomically before every dispatch. Unknown provider outcomes retain their reservation and halt further paid work.
- **Estimated cost per first supervised run:** at most `$0.003` text and `$0.0015` vision by policy; no automatic model fallback or retry is allowed.
- **No duplicate submission risk:** `claimSubmit`/`SubmissionIntent` two-phase commit prevents double-submit across retries.

## 6. Human Interventions
The worker will pause and ask for help in the following cases:
1. `CONFIRM_SUBMIT` waitpoint — the user taps “Approve” only after reviewing the portal state.
2. `CAPTCHA_HANDOFF` — rare; if the portal shows a CAPTCHA, the user resolves it.
3. `LOGIN_HANDOFF` — if the portal rejects automatic login or demands MFA.
4. `MISSING_REQUIRED_FIELDS` / `ANSWER_QUESTION` — if the portal asks for a field not in the profile.

## 7. Rollback Plan
- **Stop the worker:** `launchctl bootout gui/$(id -u) com.nexus.agent-cron` or pause the apply queue.
- **Cancel a run:** Set the apply run to `PAUSED` or resolve the `CONFIRM_SUBMIT` waitpoint with `confirmed=false`.
- **Undo a submit:** If a submit is accidentally approved, the user should manually contact the portal/employer; the worker does not send follow-up emails.
- **Database safety:** SQLite snapshot is in `.nexus-data/nexus-v3.db`; the user can copy it before the pilot.

## 8. Success Criteria
- [ ] Worker claims the job, logs in, and fills all required fields without error.
- [ ] Worker pauses at `BLOCKED_HUMAN` / `CONFIRM_SUBMIT` before clicking the final submit button.
- [ ] User resolves the `CONFIRM_SUBMIT` waitpoint.
- [ ] Worker resumes and reaches `SUBMITTED_VERIFIED`.
- [ ] No duplicate `FORM_MAP` / `RunCost` rows are created during the resume (no replay of completed steps).
- [ ] Total run cost stays under the configured cap.
- [ ] No unverified `SUBMIT_UNVERIFIED` or `FAILED` state.

## 9. Pre-Pilot Checklist
- [ ] User confirms the target portal and exact job URL.
- [ ] Apply account credentials are saved and the portal login works manually in a browser.
- [ ] `auto_submit` is set to `false` for the pilot user.
- [ ] The policy shows `$0.01` daily / `$0.003` mission / `$0.0015` vision and the OpenRouter key metadata check succeeds.
- [ ] The user is available to resolve the `CONFIRM_SUBMIT` waitpoint within the pilot window.

## 10. Execution Receipt (pre-flight)

| Item | Value |
|------|-------|
| **Pilot mode** | Single supervised run, `auto_submit=false` |
| **Local identity** | `test@example.com` / `Test User` (set in `.env.local`) — replace with real identity before a real application |
| **Portal** | *[to be confirmed by user]* |
| **Exact job URL** | *[to be confirmed by user]* |
| **Estimated runtime** | 2–5 minutes for a 3–5 step form; up to 10 minutes if login/MFA/CAPTCHA is encountered |
| **Estimated cost** | First supervised session: at most `$0.003` text + `$0.0015` vision, subject to the stricter live reservation checks |
| **Expected manual interventions** | `CONFIRM_SUBMIT` pause (required before Submit), `LOGIN_HANDOFF`, `CAPTCHA_HANDOFF`, `ANSWER_QUESTION` / missing required fields |
| **Rollback conditions** | Stop on duplicate-submit risk, `SUBMITTED_UNVERIFIED`, budget cap, any irreversible or unclear step, or user request |
| **Success criteria** | Worker reaches `BLOCKED_HUMAN` / `CONFIRM_SUBMIT` with all required fields correctly filled, no duplicates, no invented data, cost within cap, all milestones logged/screenshotted, then `SUBMITTED_VERIFIED` after explicit approval |

## 11. Approval Request
**Once this proposal is approved, the next step is to create one `ApplyRun` for the chosen real job, start the worker, and wait for the `CONFIRM_SUBMIT` waitpoint.** Do not proceed until the user approves the portal and listing.

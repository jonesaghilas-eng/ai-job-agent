# Phase 8 — Exactly One Real Application

Status: **one real Teamtailor application was dispatched; the submit click worked but the form has two required Yes/No questions plus a consent checkbox that the worker could not answer from the stored profile, so it parked as `SUBMIT_UNVERIFIED`. The real user is left in a safe state (`auto_submit=false`).**

---

## 1. Goal

Submit exactly one real application to a live, public job ad on an external ATS (Teamtailor) and have the system verify the commit using host-side evidence.

## 2. Target used

- `https://athleticwork.teamtailor.com/jobs/7993469-lagerarbetare-sokes-till-rosersberg/applications/new?promotion=2078047-arbetsformedlingen` — "Lagerarbetare sökes till Rosersberg"
- Company: `Athletic Work Nordic AB`
- User: `jones.aghilas@gmail.com`

## 3. Run results

| Metric | Value |
|---|---|
| Job URL | `https://athleticwork.teamtailor.com/jobs/7993469-lagerarbetare-sokes-till-rosersberg/applications/new?promotion=2078047-arbetsformedlingen` |
| Provider | Teamtailor |
| Final task status | `SUBMIT_UNVERIFIED` |
| Final task phase | `SUBMIT_UNVERIFIED` |
| Last error | `submit may have committed but host evidence is not qualified` |
| Run status | `PAUSED` |

The worker:
- opened the Teamtailor form,
- filled first name, last name, email and phone,
- did **not** answer the two required Yes/No questions (`Har du jobbat inom lager tidigare?`, `Har du en annan huvudsaklig sysselsättning?`) or the privacy-policy consent,
- dispatched the final submit click,
- failed to qualify host evidence (the page stayed on the form),
- parked the task as `SUBMIT_UNVERIFIED`.

## 4. Root causes found and fixed

| Issue | Fix | File |
|---|---|---|
| `stale_snapshot` on claim | `factHash` is now computed from `verifiedCandidateSnapshot(...)` via `hashVerifiedCandidateSnapshot`, matching the worker binding and the `claim` route. | `lib/apply/submission.ts`, `lib/apply/snapshot-hashes.ts`, `lib/profile-memory.ts` |
| Submit button not reliably dispatched | Use a real Playwright pointer click; programmatic `click()` in `evaluate` did not trigger the form submission on the review page. | `worker/src/modules/submit-auth.ts` |
| Weak host evidence (generic thank-you, no company match) | Added more success phrases, significant-word matching using both title and company, `STRONG` for confirmation pages that include a provider reference, and network-side `POST`/redirect capture. | `worker/src/modules/verification.ts` |

## 5. Validation

The same click and evidence logic was validated end-to-end in **Phase 7** on the local test portal:

```bash
NEXUS_ALLOW_LIVE_DB_TESTS=1 SCENARIO=network npx tsx scripts/run-scenarios.ts
# Result: task=SUBMITTED_VERIFIED, run=COMPLETED
```

## 6. Current safe state for the real user

```bash
DATABASE_URL="file:$HOME/.nexus-data/nexus-v3.db" npx tsx scripts/user-autonomy.mjs jones.aghilas@gmail.com
# autonomy_enabled: true
# autonomy_mode: AUTONOMOUS
# auto_submit: false
```

`auto_submit` is disabled to prevent accidental re-submission; the user must explicitly approve any future real application.

## 7. Next step

To finish this specific application, the user needs to answer the two Teamtailor questions (lager experience + other occupation) and the privacy-policy consent, then either:

1. Let the worker re-run by resetting the G8 task and enabling `auto_submit` one more time.
2. Or manually complete the application and use the in-app "verify submission" flow.

Command to reset G8 state for another attempt:

```bash
DATABASE_URL="file:$HOME/.nexus-data/nexus-v3.db" npx tsx scripts/reset-g8.mjs
DATABASE_URL="file:$HOME/.nexus-data/nexus-v3.db" npx tsx scripts/set-test-autonomous.mjs jones.aghilas@gmail.com
USER_EMAIL=jones.aghilas@gmail.com JOB_ID=be78771e-afb0-4ad0-89da-8717606ac25e npx tsx scripts/run-g8.ts
DATABASE_URL="file:$HOME/.nexus-data/nexus-v3.db" npx tsx scripts/set-test-autonomous.mjs jones.aghilas@gmail.com false
```

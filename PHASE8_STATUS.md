# Phase 8 — Real-portal incident record

Status: **A historical supervised portal attempt ended in
`SUBMIT_UNVERIFIED`. Its external state is uncertain, so Nexus must never reset
or retry-submit it automatically. The global pause and normal commit safety
rules remain authoritative.**

---

## 1. Goal

Submit exactly one real application to a live, public job ad on an external ATS (Teamtailor) and have the system verify the commit using host-side evidence.

## 2. Data handling

The real user, employer, job identifier, URL, and answers are intentionally not
stored in this repository. Operational evidence belongs in the tenant-bound
local audit store.

## 3. Run results

| Metric | Value |
|---|---|
| Job URL | Redacted from source control; retained only in the tenant audit store |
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

## 6. Current safe state

The global pause marker must remain present. No reusable script may enable a
real user's autonomy, resolve a real submit waitpoint, delete an uncertain
submission intent, or requeue an uncertain task.

## 7. Next step

Reconcile the external portal manually. If no strong evidence can establish
the result, preserve `SUBMIT_UNVERIFIED` as terminal and create no replacement
attempt for the same job.

# Phase 7 — Supervised Sandbox Submit

Status: **SUBMITTED_VERIFIED reached on the local test portal under the `network` scenario (and other green-path scenarios) after a submit-click reliability fix and stronger host evidence collection.**

---

## 1. Goal

Run the supervised sandbox end-to-end: the worker fills the local test portal, clicks the final "Submit application" button, and the submission is verified as committed using only host-observed evidence.

## 2. Target used

- `http://localhost:3999/apply?guest=true`
- The `network` scenario injects one transient `503` on a `GET`, verifying that the worker retries and still reaches a verified submit.

## 3. Results

| Metric | Value |
|---|---|
| Job URL | `http://localhost:3999/apply?guest=true` |
| Provider | Generic (local test portal) |
| Scenarios | `network` succeeded |
| Final task status | `SUBMITTED_VERIFIED` |
| Final task phase | `SUBMITTED_VERIFIED` |
| Run status | `COMPLETED` |

## 4. Key fixes driven by G7 validation

| Fix | File | Root cause |
|---|---|---|
| Use a real Playwright pointer click for the final submit | `worker/src/modules/submit-auth.ts` | A programmatic `element.click()` in an `evaluate()` call did not trigger the form submission on the review page; a real `candidate.click()` does. |
| Stronger DOM thank-you evidence | `worker/src/modules/verification.ts` | Added more Swedish/English success phrases, significant-word matching from both job title and company, and upgraded a `THANK_YOU_PAGE` with a provider reference to `STRONG`. |
| Network-side evidence | `worker/src/modules/verification.ts` | Capture `POST`/`PUT`/PATCH submission dispatches, `Location` headers, and HTML response snippets, not just JSON bodies. |
| Pass company into evidence collection | `worker/src/modules/verification.ts`, `worker/src/modules/submit-executor.ts` | Company name improves significant-word matching on the confirmation page. |

## 5. How to reproduce

Reset the test quota, then run:

```bash
cd /Users/zina/ai-job-agent
DATABASE_URL="file:$HOME/.nexus-data/nexus-v3.db" npx tsx scripts/reset-test-quota.mjs test@example.com
NEXUS_ALLOW_LIVE_DB_TESTS=1 SCENARIO=network npx tsx scripts/run-scenarios.ts
```

The test user must have `auto_submit=true`. The standalone local portal server is expected on port `3999`.

## 6. Next step

G8 — **Exactly one real application on a live ATS**. The submit-click and evidence improvements are applied; the remaining risk is real-portal consent/field handling and host-evidence on third-party ATS thank-you pages.

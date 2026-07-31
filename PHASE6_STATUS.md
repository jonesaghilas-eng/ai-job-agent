# Phase 6 — Real ATS Portal Prepare-Only

Status: **prepare-only real-portal validation completed on a Greenhouse demo job; worker fills the form, uploads CV, and parks at `CONFIRM_SUBMIT` with $0 cost.**

---

## 1. Goal

Validate the worker against a real-world ATS form (not the local test portal) without actually submitting. The worker should:

- Navigate to a public HTTPS job application URL.
- Classify the provider (Greenhouse).
- Extract fillable fields.
- Fill first/last name, email, phone, country, school, degree, etc. from verified facts.
- Attach the candidate's CV to the resume upload slot.
- Stop at `CONFIRM_SUBMIT` (`BLOCKED_HUMAN` / `PAUSED`) because `auto_submit=false`.
- Incur $0 model cost.

---

## 2. Target used

- `https://job-boards.greenhouse.io/simplifyjobsintegrationsandbox/jobs/5851707003`
- This is a Greenhouse-hosted demo board explicitly labeled "Not a Real Job Application". It is a realistic ATS form but not a real job.

---

## 3. Results

| Metric | Value |
|---|---|
| Job URL | `https://job-boards.greenhouse.io/simplifyjobsintegrationsandbox/jobs/5851707003` |
| Provider | Greenhouse |
| Page kind | form |
| Fields detected | 18 |
| CV uploaded | yes (1/1) |
| Fields filled | 17 of 18 |
| Final task status | `BLOCKED_HUMAN` |
| Final task phase | `CONFIRM_SUBMIT` |
| Apply run status | `PAUSED` |
| Model cost | $0.000000 |

The remaining field is the hidden React-Select validation input (already covered by the visible combobox value). The worker now ignores `aria-hidden` / `opacity:0` / `pointer-events:none` form controls so it does not get blocked by hidden required placeholders.

---

## 4. Worker fixes driven by real-portal validation

| Fix | File | Root cause |
|---|---|---|
| Ignore hidden/ARIA-hidden form controls | `worker/src/modules/form-extractor.ts`, `worker/src/modules/form-filler.ts` | Greenhouse/React-Select places a hidden `input[required][aria-hidden="true"]` next to each combobox; the extractor and missing-field gate treated it as a real required field. |
| Recognize resume by input `id`/`name` | `worker/src/modules/form-extractor.ts`, `worker/src/modules/cv-handler.ts` | Greenhouse file inputs are labeled only "Attach"; the only reliable signal is `id="resume"` / `id="cover_letter"`. |
| Add `country` to test seed | `scripts/seed-isolated.ts` | Greenhouse requires a country; the test user previously had no verified country fact. |
| Type error in `form-filler.ts` logging | `worker/src/modules/form-filler.ts` | `log.warn` / `log.info` used `label` as a top-level `LogEntry` key; moved into `metadata`. |

---

## 5. How to reproduce

Run:

```bash
cd /Users/zina/ai-job-agent
NEXUS_ALLOW_LIVE_DB_TESTS=1 npx tsx scripts/run-real-portal-prep.ts
```

Optional with a custom real URL:

```bash
REAL_JOB_URL=https://job-boards.greenhouse.io/simplifyjobsintegrationsandbox/jobs/5851707003 \
  NEXUS_ALLOW_LIVE_DB_TESTS=1 npx tsx scripts/run-real-portal-prep.ts
```

The script:

- Uses the live `~/.nexus-data/nexus-v3.db` test user (seeded with `scripts/seed-isolated.ts`).
- Creates a `Job` with `apply_method: 'FORM'` and the real URL.
- Creates an `ApplyRun` with `FULL_AUTOPILOT`.
- Spawns a worker with `STAGEHAND_ENABLED=false SKYVERN_ENABLED=false`.
- Waits for a terminal task state and prints status/cost.

---

## 6. Next step

G7 — **Supervised sandbox submit**. The worker is parked at `CONFIRM_SUBMIT`. A human can review the filled Greenhouse demo form in the UI, then resolve the waitpoint. After that the worker can resume and click the final "Submit application" button on the demo board.

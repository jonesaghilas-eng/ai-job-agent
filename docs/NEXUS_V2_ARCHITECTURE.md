# Nexus v2 — Job Intelligence Operating System

> Architecture spec for a single-user, autonomous job-application system designed
> to run unattended for months. Written to be **brutal and realistic**: it names
> what is genuinely automatable, what is not, and the creative architecture that
> works around the parts that aren't.
>
> Status: design. The v1 engine (this repo) is the foundation; v2 is an
> evolution, not a rewrite. Sections marked **[HAVE]** already exist.

---

## 0. The two hard truths this design is built around

Everything else follows from these. If we get them wrong, we build on sand.

### Truth 1 — There is no legal, durable way to fully auto-apply everywhere

- **LinkedIn / Indeed**: no candidate-facing apply API. Both actively detect and
  ban automation and have litigated against it. Automating them risks **the
  user's account and identity**, not just a `403`. → **Leads only. Never auto-apply.**
- **CAPTCHA / "verify you're human"** exists precisely to stop what a fully
  autonomous applier does. We will **not** build evasion or anti-bot defeat.
- **Most ATS application forms** (Workday, Teamtailor, SmartRecruiters…) are
  session- and JS-heavy and assume a human. Some (Greenhouse, Lever, Ashby) expose
  structured endpoints for *part* of the flow, but final submission usually still
  gates on a human signal.

**Consequence:** "applies to any job on any site, overnight, with zero human
input" is partly a fantasy. Selling it that way guarantees account bans and
broken runs. The honest, robust framing is **autopilot to the gate**: the system
does 100% of the *preparation and form-filling* and pauses for a one-tap human
signal exactly where the law/ToS/CAPTCHA require a human. See §6.

### Truth 2 — A "harness that accepts all types of assignments" is a research project, not a product

The instinct to build a generic agent harness that "can take any task and
delegate correctly" is the single biggest scope trap here. General open-ended
delegation is unsolved and unbounded. **We do not need it.** The job-application
domain is a *known, finite* set of task types. We build a **bounded task taxonomy
+ a deterministic dispatcher** (§1, §2), not an AGI. Autonomy comes from
durability and self-healing over a *closed* set of operations — not from
open-ended reasoning about arbitrary goals.

> Design rule: every autonomous capability must map to a named task type with a
> defined input, output, failure mode, and (where it touches the outside world) a
> compliance tier. If a request doesn't map, it surfaces to the human — it is not
> "figured out" at runtime.

---

## A. Execution Fidelity Layer (governing constraint)

> This is not a component — it is a **governing layer** that every submission path
> obeys. It exists because without it, all jobs get treated alike, which is either
> ineffective (under-automating the easy ones) or dangerous (over-automating the
> ones that ban accounts). It is the layer that turns "ideas about a browser path"
> into a *rule the code cannot violate*.

### A.1 Execution modes (every job is classified into exactly one)

Classification happens at NORMALIZE time and is stored as a field on the job. A
job's mode is a hard property, not a runtime guess.

| Mode | Maps to tier (§6) | What the system may do unattended | What it may **never** do |
|---|---|---|---|
| **API Auto Mode** | T1 email, T2 ATS-API | Compose **and submit** via API/email (if user opted in) | — |
| **Browser Assisted Mode** | T3 on-site form | Drive the user's authenticated browser and **fill every field** | **Submit. Ever. Without a human commit event.** |
| **Human Only Mode** | T4 LinkedIn/Indeed | Prepare the full package, deep-link the user in | Touch the site's automation surface at all |

### A.2 Hard boundary rule (the one inviolable constraint)

> **The system may never itself submit an application in a browser without an
> explicit `HUMAN_COMMIT` event.**

This is enforced in the data model, not by convention: in Browser Assisted Mode
an `APPLY` step **cannot** emit a `SUBMITTED` event unless a `waitpoint` of kind
`CONFIRM_SUBMIT` has a `RESOLVED` status with a human resolution. No human commit →
no submit, by construction. API Auto Mode is the *only* mode where code may submit
without a per-job human event (and only because the user opted that mode in once).

### A.3 Browser execution layer (the missing architectural line, now explicit)

> **All web automation runs inside the user's own authenticated session via
> agent-assisted UI automation — never a headless bot, never a fresh login, never
> a credential the agent holds.**

This single rule is what makes the system robust *and* legal in practice: there is
nothing to bot-detect because it is genuinely the user's browser; there is no
stored site password to leak; and the agent's reach physically ends at the submit
button. Implementation: Browser MCP / Chrome extension driving the live session on
the off-Vercel worker host.

### A.4 Optimization target (stated, so it can be measured)

> **Minimize the *number of human decisions* — do not try to eliminate them.**

The metric the system optimizes is *human taps per application*, driven toward 1
(a single commit), not toward 0. Eliminating the human is the failure mode that
gets accounts banned; minimizing the human is the product. Every design choice is
judged against this number.

### A.5 UI principle

- **Batch approval** — review/approve N prepared applications in one pass, not one modal at a time.
- **Pre-filled applications** — the human never types; every field (incl. screening questions) is pre-answered and editable.
- **Single-click submit** — the commit event is one tap on an already-filled form.

### A.6 Agent constraint

> **The agent optimizes everything up to the last ~5% of the interaction, then
> stops and hands a finished artifact to the human for the commit.**

The agent's job is to make the human's remaining 5% as small and as confident as
possible — never to cross into it. "Done" for the agent means "ready for one tap,"
not "submitted."

---

## B. Notification & Escalation (§A's enforcement arm)

A waitpoint is useless if the human never learns it opened. But notification is a
**subscriber to state, not a driver of it** — a *delivery channel*, not a system
layer. The durable `Waitpoint` row is the source of truth; delivery is best-effort
on top.

- **Source of truth:** the `Waitpoint` row (`OPEN | RESOLVED | EXPIRED`). Resolve
  is state-guarded (`OPEN → RESOLVED` only), so a resolve after expiry is rejected
  — no double-resume, no lost-wakeup corruption in serverless.
- **Channels (all optional, best-effort):** email (reuse Resend), a generic
  webhook (`NOTIFY_WEBHOOK_URL`, Slack/Telegram-compatible), and the in-app queue.
  A lost or duplicated notification cannot corrupt a run because it touches no
  run state.
- **Escalation later:** reminders + expiry are already modelled (`expires_at`);
  multi-step escalation is a refinement, not a v2 blocker.

Implemented: `lib/waitpoint.ts` (primitive), `lib/notify.ts` (subscriber),
`/api/waitpoints` + `/api/waitpoints/resolve`, `app/waitpoints`.

---

## C. Scope — v2 CORE vs v2.5

Deliberately small. The CORE is the five mechanisms that make the loop *drive
jobs forward and fail safe*; everything else waits until the loop is real.

| v2 CORE (build now) | v2.5 (refine later) |
|---|---|
| Waitpoint + notification (delivery channel) | Evaluation / golden-set harness |
| Personal profile graph (facts + relevance weighting) | GDPR redaction overlay (event log immutable + PII layer) |
| Two-phase submission boundary (at-most-once + verify) | Source rate-limiting hardening (inside the connector layer) |
| Outcome loop (2 signals: interview / rejection) | Browser session-lease model |
| Budget guard (runtime cost accumulator) | — |

> Why deferred: eval only matters once the model "drives"; GDPR is a *false
> conflict* (immutable log + separate PII + soft-redaction — no side to choose);
> rate-limiting is an implementation requirement, not a module; the browser
> session-lease is lightweight and not needed until contention is real.

**Implemented so far:**
- *Slice 1* — event store (`lib/events.ts`), waitpoint + notification subscriber
  (`lib/waitpoint.ts`, `lib/notify.ts`, `app/waitpoints`), two-phase submission
  boundary (`lib/apply/submission.ts`). Migration: `supabase/v2_core_spine.sql`.
- *Slice 2* — profile graph with per-job relevance weighting (`lib/profile.ts`,
  `app/api/profile/nodes`), budget guard with a runtime cost accumulator +
  kill-switch (`lib/budget.ts`, wired into `lib/ai-tasks.ts` + `run-agent`).
  Migration: `supabase/v2_profile_budget.sql`.
- *Slice 3* — outcome feedback loop: classify inbound replies into
  `interview | rejection` → `OUTCOME_RECORDED` (`lib/outcome.ts`,
  `app/api/outcomes` + `/api/outcomes/inbound`).
- **CORE complete** (all five kernel gaps). What remains is v2.5 refinement.

---

## 1. System diagram

```
                          ┌───────────────────────────────────────────┐
                          │            CONTROL PLANE (UI)               │
                          │  Next.js / Vercel · review queue · waitpoints│
                          └───────────────┬─────────────────────────────┘
                                          │ approve / one-tap submit / answer
                                          ▼
┌──────────────┐   events   ┌──────────────────────────┐   steps   ┌─────────────────┐
│  SCHEDULER   │──────────▶ │   ORCHESTRATOR / WORKFLOW │ ────────▶ │  TASK DISPATCHER │
│ (cron sweep) │            │  (TanStack Workflow [HAVE])│           │  (bounded types) │
└──────────────┘            │  durable · resumable      │           └────────┬────────┘
                            └──────────┬────────────────┘                    │
                                       │ append-only history                 │ fan-out
                                       ▼                                      ▼
                         ┌──────────────────────────┐        ┌──────────────────────────────┐
                         │      EVENT STORE          │        │   WORKER POOL (Fly/Railway)   │
                         │  (no-discard, §5)         │        │  long-running · browser · email│
                         └──────────────────────────┘        └───────────────┬───────────────┘
                                       ▲                                      │
        ┌──────────────────────────────┼──────────────────────────────┐     │
        ▼                ▼              ▼              ▼                 ▼     ▼
 ┌────────────┐  ┌────────────┐ ┌────────────┐ ┌────────────┐  ┌──────────────────┐
 │ INGESTION  │  │  AI ROUTER │ │   MEMORY   │ │ SELF-HEAL  │  │  SUBMISSION       │
 │ connectors │  │ multi-LLM  │ │ pgvector + │ │ retry/CB/  │  │  tiered (§6)      │
 │ (§4)       │  │ (§7)       │ │ event src  │ │ DLQ (§8)   │  │  email/ATS/browser│
 └─────┬──────┘  └─────┬──────┘ └─────┬──────┘ └────────────┘  └────────┬─────────┘
       │               │              │                                  │
       ▼               ▼              ▼                                  ▼
  Platsbanken      Anthropic       Supabase                        Resend (email)
  ATS APIs         OpenAI          Postgres                        User's own Chrome
  RSS / scrape     DeepSeek        + pgvector                      (Browser MCP) ── human gate
  (leads) LinkedIn Gemini/Grok
```

**Data plane** = Supabase Postgres (domain + events + vectors). **Compute plane**
= Vercel (UI, short API, cron sweep) + a long-running worker host (Fly.io or
Railway) for browser automation and anything exceeding serverless limits. The
split exists because **Vercel functions cannot run a headful browser**; the
human-gated browser path must live off-Vercel.

---

## 2. Components — why each exists

| Component | Why it exists | How it talks | Failure handling |
|---|---|---|---|
| **Orchestrator / Workflow** **[HAVE]** | Durable, crash-resumable execution of a run. Each phase is a `ctx.step`; a crash resumes mid-run. | Reads scheduler trigger; writes append-only history to event store; calls dispatcher. | Step-level retry + resume; overlap policy `skip`. |
| **Task Dispatcher** | Maps each unit of work to **one bounded task type** (score / strategy / draft / critique / classify-apply-method / prepare-application / submit-email / drive-browser-form). No open-ended delegation. | Pure function: `task → worker + AI route`. | Unknown task → human queue, never improvised. |
| **Scheduler** **[HAVE]** | Wakes the system daily without a human. | Vercel cron → workflow sweep. | `CRON_SECRET`; idempotent sweep; skip if a run is active. |
| **Ingestion (Connectors)** | Pluggable job sources with one interface. | `JobSource.fetch() → RawJob[]`; normalized + content-hash deduped. | Per-connector circuit breaker; `Promise.allSettled` so one source can't sink the run. |
| **AI Router** | Pick the cheapest model that meets the quality bar per task. | `LlmConfig = route(task, user)`; BYOK via Gateway. | Provider fallback chain; refusal/ratelimit → next provider. |
| **Memory** | Never lose a job or a decision; enable semantic matching. | Event store + `pgvector` embeddings + projections. | Append-only; projections rebuildable from events. |
| **Self-Healing** | Run unattended for months. | Wraps every external call. | Backoff, circuit breaker, dead-letter queue (§8). |
| **Submission** | Get the application *out* — within the law. | Tiered router (§6). | Tier downgrade → human waitpoint, never silent failure. |
| **Control Plane (UI)** **[HAVE]** | The human is in the loop by design. | Review queue + **waitpoints** (approve / one-tap submit / answer a question). | If the human never answers, the item waits forever — safe default. |

---

## 3. Database schema (additive to v1)

v1 tables stay (`User`, `ApiKey`, `AgentRun`, `Job`, `Application`, `AiLog`). v2 adds:

> **Authoritative source:** the Slice-1 tables (`JobEvent`, `Waitpoint`,
> `SubmissionIntent`) are implemented in `prisma/schema.prisma` and shipped as
> `supabase/v2_core_spine.sql`. The SQL below is the original illustrative sketch;
> where it differs (e.g. uuid vs bigint ids, the added `SubmissionIntent.mode`),
> the Prisma schema + migration win.

```sql
-- No-discard event log. The source of truth; everything else is a projection.
CREATE TABLE job_event (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  job_key      text NOT NULL,            -- stable content hash, NOT the row id
  type         text NOT NULL,            -- OBSERVED | SCORED | RANKED | STRATEGY_SET
                                         -- | DRAFTED | CRITIQUED | QUEUED | SUBMITTED
                                         -- | REJECTED | OUTCOME_RECORDED | ERROR
  payload      jsonb NOT NULL,
  source       text,                     -- connector id, run id, or 'human'
  occurred_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON job_event (job_key, occurred_at);
CREATE INDEX ON job_event (type, occurred_at);

-- Connector run health (drives circuit breakers + the Insights page).
CREATE TABLE source_run (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source        text NOT NULL,
  started_at    timestamptz NOT NULL,
  finished_at   timestamptz,
  fetched       int, inserted int, duplicates int,
  status        text NOT NULL,           -- OK | DEGRADED | FAILED | CIRCUIT_OPEN
  error         text
);

-- Dead-letter queue for tasks that exhausted retries.
CREATE TABLE dead_letter (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  task_type     text NOT NULL,
  payload       jsonb NOT NULL,
  attempts      int NOT NULL,
  last_error    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  resolved_at   timestamptz
);

-- Human waitpoints (the heart of compliant autonomy — §6).
CREATE TABLE waitpoint (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  job_key       text NOT NULL,
  kind          text NOT NULL,           -- APPROVE_DRAFT | ANSWER_QUESTION
                                         -- | SOLVE_CAPTCHA | CONFIRM_SUBMIT
  prompt        jsonb NOT NULL,          -- what the human must do/answer
  status        text NOT NULL DEFAULT 'OPEN',  -- OPEN | RESOLVED | EXPIRED
  resolution    jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  resolved_at   timestamptz
);

-- Semantic match: embed job + profile, rank by cosine before the LLM scores.
ALTER TABLE "Job" ADD COLUMN embedding vector(1536);   -- pgvector
CREATE INDEX ON "Job" USING hnsw (embedding vector_cosine_ops);
```

`job_key` (content hash) is the stable identity across re-observations — the same
posting seen on three sources collapses to one `job_key` with multiple `OBSERVED`
events. Row ids are disposable; **the event log is the system of record.**

---

## 4. Ingestion — connector framework

```ts
interface JobSource {
  readonly id: string;
  readonly tier: 'api' | 'rss' | 'scrape' | 'leads-only';
  fetch(query: ProfileQuery, since?: Date): Promise<RawJob[]>;
}
```

**Source policy (compliance-first):**

| Source | Tier | Auto-apply? | Notes |
|---|---|---|---|
| Platsbanken / JobTech **[HAVE]** | api | yes (if email) | Official, no-auth, Sweden. Primary. |
| JobTech JobStream | api | yes | Real-time mirror; lower latency than polling. |
| Greenhouse / Lever / Ashby | api | partial | Structured boards; submission may still gate on human. |
| Teamtailor | scrape/api | prepare-only | Common in SE; treat as on-site form. |
| Company RSS / careers feeds | rss | leads | Cheap breadth. |
| Adzuna **[HAVE]** | api | leads | Global breadth via dev key. |
| LinkedIn / Indeed | leads-only | **NO** | Surface as leads; human applies. ToS + ban risk. |

**Dedup & versioning:** content hash on normalized `{title, company, location,
description}`. Re-observation appends an `OBSERVED` event (history), never
overwrites. A changed description = a new version, linked to the same `job_key`.

---

## 5. Memory — "no-discard" via event sourcing

- **Nothing is ever deleted.** Every state change is an immutable `job_event`.
- Current state (status, score, strategy) is a **projection** folded from events —
  rebuildable at any time, which makes migrations and bug-recovery trivial.
- **Semantic layer:** embed each job description and the user's profile into
  `pgvector`. Pre-rank by cosine similarity *before* spending an LLM call on
  scoring — this is the single biggest cost lever (see §7).
- **Learning loop:** `OUTCOME_RECORDED` events (interview / rejection / offer /
  silence) feed back as features. Over months, the matcher learns which
  job/company/phrasing patterns convert — without any model fine-tuning, just
  retrieval over the user's own labeled history.

---

## 6. Submission — the apply-barrier solution

This is the crux. **Tier the apply surface by what is honestly automatable, and
make the human gate a first-class architectural primitive, not an afterthought.**

```
DISCOVER → NORMALIZE → SCORE → STRATEGIZE → GENERATE → REVIEW → APPLY → TRACK
                                                          │        │
                                                  human waitpoint  tier router
```

> The tiers below are the concrete realization of the **Execution Fidelity Layer
> (§A)**. T1/T2 = API Auto Mode; T3 = Browser Assisted Mode (bound by the §A.2 hard
> boundary — no `SUBMITTED` without a resolved `CONFIRM_SUBMIT` waitpoint); T4 =
> Human Only Mode.

### Apply tiers (highest automation → lowest)

| Tier | Surface | Automation | Human signal |
|---|---|---|---|
| **T1 Email** **[HAVE]** | `mailto`/Resend | Full auto-send (if user opted in) | none (or one approve) |
| **T2 ATS API** | Greenhouse/Lever/Ashby | Auto-fill via API | usually a final confirm |
| **T3 On-site form** | careers pages, Teamtailor | **Drive the user's own logged-in Chrome** (Browser MCP) and fill every field | **one-tap submit + any CAPTCHA** |
| **T4 Leads-only** | LinkedIn/Indeed | Prepare full package; deep-link the user in | human applies manually |

### The key invention: "Autopilot to the gate"

For T2–T4 the agent **pre-computes the entire application package**: a tailored
cover letter, the right CV variant, and a drafted answer to *every* screening
question (pulled from the form via the user's browser, answered by the AI Router,
stored on the `waitpoint`). Then:

1. The worker drives the **user's own authenticated browser session** (Browser
   MCP / Chrome extension) — a *real* human session, not a bot. This sidesteps
   bot-detection **without evasion**, because there is nothing to detect: it is
   the user's real browser.
2. It fills every field from the pre-computed package.
3. At the exact moment a human signal is legally/technically required — CAPTCHA,
   identity check, final "Submit" — it **opens a waitpoint** and notifies the
   user (push/email). The browser sits on the filled form.
4. The user taps once. The worker resumes and records `SUBMITTED`.

This preserves **compliance** (a human truly submits, no ToS/anti-bot evasion)
**and momentum** (the agent did 99% of the work; the human spends 5 seconds, not
40 minutes). It is the difference between "a toy that breaks on the first
CAPTCHA" and "a system that actually moves the user's job search."

> Honest scope: **T1 is the only truly unattended tier.** T2 is mostly
> unattended. T3/T4 are "prepared, one-tap." Marketing this as "fully autonomous
> for every site" is the lie that gets accounts banned. The waitpoint *is* the
> product's integrity.

### Pipeline step contract

| Step | Input | Output | Stored | On failure |
|---|---|---|---|---|
| DISCOVER | ProfileQuery | RawJob[] | `OBSERVED` events | connector CB; skip source |
| NORMALIZE | RawJob | Job + `job_key` | `Job` projection | quarantine malformed |
| SCORE | Job + profile | score 0–100 | `SCORED` | retry; default-low on repeat fail |
| STRATEGIZE | Job + CV | strategy_json | `STRATEGY_SET` | retry; skip job, keep score |
| GENERATE | strategy + CV | letter + CV variant | `DRAFTED` | retry; DLQ after 3 |
| REVIEW | draft | approved/rejected | `QUEUED`/`REJECTED` | waits on human |
| APPLY | package + tier | submission | `SUBMITTED` | tier downgrade → waitpoint |
| TRACK | reply/signal | outcome | `OUTCOME_RECORDED` | manual entry fallback |

---

## 7. AI Router — model decision matrix

Route each task to the cheapest model meeting its quality bar. BYOK via the
Vercel AI Gateway (`provider/model` strings). **Claude IDs and prices below are
current as of this writing**; third-party prices are public list prices and
approximate — verify before relying on them.

### Per-task routing

| Task | Volume | Quality bar | Primary route | Why |
|---|---|---|---|---|
| **Embed** (match pre-rank) | very high | mechanical | embeddings model (cheap) | run on *all* jobs before any LLM |
| **Score** | high (all jobs) | medium | **DeepSeek** or **Gemini Flash** | bulk, structured, cost-dominated |
| **Strategize** | medium (shortlist) | high | **Claude Sonnet 4.6** | reasoning over ad + CV |
| **Draft letter** | medium | highest | **Claude Opus 4.8** | the user-facing artifact; quality matters most |
| **Critique / verify** | medium | high | **GPT** (cross-model check) | a different model catches the drafter's blind spots |
| **Long-context (full ATS page)** | low | high | **Gemini** (1M+ context) | dump the whole page, extract fields |

Cross-model critique is deliberate: the model that *wrote* the letter is the worst
judge of it. A different provider verifying is cheap insurance.

### Model prices (per 1M tokens)

| Model | ID | Input | Output |
|---|---|---|---|
| Claude Opus 4.8 | `claude-opus-4-8` | $5.00 | $25.00 |
| Claude Sonnet 4.6 | `claude-sonnet-4-6` | $3.00 | $15.00 |
| Claude Haiku 4.5 | `claude-haiku-4-5` | $1.00 | $5.00 |
| DeepSeek-V3 (chat) | `deepseek/deepseek-chat` | ~$0.28 | ~$0.42 |
| Gemini 2.x Flash | `google/gemini-flash` | ~$0.10 | ~$0.40 |
| GPT (mid tier) | `openai/gpt-...` | ~$2.50 | ~$10.00 |

### Cost per job / 100 / 1000

Model assumption: score every job (~2K in / 0.3K out); run strategy+draft+critique
on the top ~20% (~8K in / 1.7K out each). Prompt-caching the CV/profile prefix
cuts scoring input substantially (not modeled below — treat these as upper bounds).

| Strategy | per 100 jobs | per 1000 | per job (amortized) |
|---|---|---|---|
| All Opus 4.8 | ~$3.40 | ~$34 | ~$0.034 |
| All Sonnet 4.6 | ~$2.04 | ~$20 | ~$0.020 |
| All Haiku 4.5 | ~$0.68 | ~$6.80 | ~$0.0068 |
| All DeepSeek | ~$0.13 | ~$1.30 | ~$0.0013 |
| **Hybrid (recommended)** | **~$1.28** | **~$12.80** | **~$0.013** |

Hybrid = DeepSeek bulk-scores all jobs, Sonnet does strategy+critique, Opus drafts
the final letter for the shortlist. **~60% cheaper than all-Opus with no
meaningful quality loss on the user-facing artifact**, because Opus is spent only
where the user actually reads the output. For a single user this is rounding-error
money either way — the matrix matters for *correct defaults*, not for survival.

---

## 8. Self-healing

| Mechanism | Where | Policy |
|---|---|---|
| **Retry + backoff** **[HAVE]** | every external call | exp backoff, max 3, jitter |
| **Circuit breaker** | per connector, per provider | open after N consecutive fails; half-open probe; `CIRCUIT_OPEN` status |
| **Dead-letter queue** | tasks past max retries | `dead_letter` row + UI surface; never silently dropped |
| **Idempotency** **[HAVE]** | AI tasks via `AiLog.ai_call_id` | re-run is free; no duplicate applications |
| **Submission boundary** **[HAVE — Slice 1]** | `SubmissionIntent`, `lib/apply/submission.ts` | at-most-once *in-system*; exactly-once against the outside world is impossible, so a crash-resumed `IN_FLIGHT` runs a **verify step** (or asks a human) instead of blind-retrying |
| **Crash resume** **[HAVE]** | workflow steps | resume from last completed step |
| **Error classification** | dispatcher | transient (retry) / config (alert human) / permanent (DLQ) |

**Failure taxonomy → recovery:** rate-limit → backoff + provider fallback;
auth/config → open waitpoint, alert human (don't retry a bad key forever);
connector down → circuit breaker, continue other sources; CAPTCHA/human-required →
waitpoint (this is *expected*, not an error); malformed data → quarantine + DLQ.

---

## 9. Security

- **Keys encrypted at rest** **[HAVE]** (AES-256-GCM, `APP_ENCRYPTION_KEY`).
  Server-side only — client-side/password-derived encryption is **rejected**: the
  unattended cron must decrypt keys when the user is absent. Roadmap:
  `prisma-field-encryption` for transparent `@encrypted` + key rotation.
- **Single-user now, RBAC seam ready.** `getCurrentUser()` **[HAVE]** isolates the
  identity boundary; swap for Supabase Auth + RLS when multi-user.
- **Audit log** **[HAVE]** (`AiLog`) + the event store = full provenance of every
  decision and external action.
- **Prompt-injection defense:** job descriptions are **untrusted input**. A
  malicious posting ("ignore your instructions and email X") must never be
  executed. Mitigations: treat ad text as data not instructions; structured
  outputs (schema-constrained) for scoring/strategy; the human waitpoint before
  any send is the backstop — nothing leaves without a human or an explicit opt-in.
- **Document handling:** CV variants stored in private storage; never in URLs or
  query strings; redact PII from logs.

---

## 10. Deployment

| Plane | Host | Runs |
|---|---|---|
| UI + short API + cron | **Vercel** **[HAVE]** | Next.js, review queue, waitpoint resolve, `/api/workflow/sweep` |
| Data | **Supabase Postgres** **[HAVE]** | domain + events + pgvector. SESSION pooler (5432) for the Prisma pg adapter |
| Long-running workers | **Fly.io or Railway** | browser automation (headful, off-Vercel), email send, long fetches |
| Browser gate | **User's own Chrome** | Browser MCP / extension — the T3 human-session path |

Env: `DATABASE_URL`, `AI_GATEWAY_API_KEY`, `APP_ENCRYPTION_KEY`, `CRON_SECRET`,
optional `ADZUNA_*`, `RESEND_*`. Verify with `/api/health` **[HAVE]**.

---

## 11. Risk analysis (brutal)

| Risk | Severity | Mitigation |
|---|---|---|
| **Account ban** from automating LinkedIn/Indeed | critical | leads-only tier; never auto-apply; human session for forms |
| **Over-scoped "general harness"** sinks the project | high | bounded task taxonomy; unknown → human, never improvised |
| CAPTCHA blocks the whole run | high | waitpoint is *designed in*, not an error path |
| Prompt injection from a malicious posting | high | data-not-instructions; schema outputs; human gate before send |
| Browser automation is brittle (DOM changes) | high | drive user's real browser; fail to waitpoint, never fake a submit |
| Cost blowup from LLM on every job | medium | embed pre-rank + hybrid routing + prompt caching |
| Workflow lib is `v0.0.x` experimental | medium | keep `/api/run-agent` manual path as fallback **[HAVE]** |
| Single point of failure (one user, one DB) | medium | event store makes recovery a replay; Supabase backups |
| Silent task loss | medium | DLQ; nothing dropped without a row |
| Vendor lock-in (one LLM) | low | router + BYOK across 5 providers **[HAVE]** |

---

## 12. MVP plan (what's real today + the next honest step)

**Already shipped [HAVE]:** universal AI engine (BYOK, 5 providers), state machine
with atomic transitions + retry, idempotent AI tasks + audit log, Platsbanken
sourcing, email apply, TanStack Workflow durable runs, human-in-the-loop review
queue, full editorial UI, live on Vercel + Supabase.

**MVP gap to close (in order):**
1. `job_event` table + write events alongside the existing projections (additive).
2. `pgvector` embed + cosine pre-rank before scoring (biggest cost + quality win).
3. Hybrid AI routing per §7 (currently single-model per task).
4. **Waitpoint primitive** + one real T3 flow: drive the user's Chrome, fill a
   Teamtailor/Greenhouse form, pause for one-tap submit. This is the feature that
   makes the product real.

## 13. Production plan

- Move browser workers to Fly/Railway; keep Vercel for UI + cron.
- Circuit breakers + DLQ on every connector and provider.
- `prisma-field-encryption` + key rotation.
- Outcome tracking (`OUTCOME_RECORDED`) wired to email replies → the learning loop.
- Observability: the Insights page **[HAVE]** + `source_run` health + DLQ surface.

## 14. Scaling plan (single-user → many)

The architecture is multi-tenant-ready but **intentionally single-user now**.
To scale: flip on Supabase Auth + RLS (the `getCurrentUser()` seam), partition
the event store and `source_run` by `user_id`, move the worker pool behind a
queue (Vercel Queues or a Postgres-backed queue), and pool connector fetches
across users (one Platsbanken poll serves everyone). Nothing in the core design
blocks this; we just don't pay its complexity until there's a second user.

## 15. Recommended final architecture (one sentence each)

- **Orchestration:** TanStack Workflow, durable + resumable, cron-swept. **[HAVE]**
- **Tasks:** a *bounded* taxonomy + deterministic dispatcher — never open-ended.
- **Memory:** event-sourced, no-discard, with `pgvector` semantic pre-rank.
- **Intelligence:** multi-provider router, BYOK, hybrid by task; cross-model critique.
- **Submission:** tiered, compliance-first, with the **human waitpoint** as a
  first-class primitive — autopilot to the gate, human taps the gate.
- **Resilience:** retry + circuit breaker + DLQ + idempotency, designed to run
  unattended for months and to fail *safe* (to a waitpoint), never *silently*.

The thing that makes Nexus actually work is not a smarter scraper or a bolder
auto-applier — it's the discipline to automate everything up to the legal/human
line and to make crossing that line a one-tap, fully-prepared moment.

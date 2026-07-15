# Nexus v3 architecture

## Product boundary

Nexus is a single-Mac, multi-profile-ready desktop product. Every persisted
domain row is tenant-owned. The active local identity is resolved once and is
carried through commands, jobs, tasks, events, reports, Gmail and notifications.
No operation may read or mutate another profile's rows.

## Control plane

`POST /api/v1/commands` is the only mission entry point:

1. `SEARCH` compiles onboarding, CV facts and optional session instructions.
2. Source adapters fetch until the time budget ends, with source-level circuit
   breakers and content deduplication.
3. AI ranking uses task-aware OpenRouter routing and stores every call/cost.
4. `APPLY` creates an `ApplyRun` and one independently leased `ApplyTask` per
   selected job.
5. `/api/v1/missions/:id`, `/api/v1/events/stream` and job reports project the
   same stored truth into the UI and Telegram.

There is no parallel cron-only workflow engine. `launchd` calls maintenance and
the same command/worker routes used by the UI.

## Apply state machine

```text
QUEUED -> PREPARING -> BROWSER_RUNNING
                         |-> RETRY_SCHEDULED
                         |-> BLOCKED_HUMAN
                         |-> SUBMIT_UNVERIFIED -> VERIFYING -> SUBMITTED_VERIFIED
                         |-> FAILED / SKIPPED
```

Leases expire safely and are reclaimed. Retry budgets are phase-specific. A
task failure never terminates its `ApplyRun`; the runner advances to the next
job. The partial unique index on `(user_id, job_id)` prevents two active tasks
from applying to the same job concurrently.

`SubmissionIntent` protects the irreversible boundary. Before submit it is
`PREPARED`; during the action it is `IN_FLIGHT`. Any ambiguous exception becomes
`RECOVERING`, and recovery verifies portal/email state instead of repeating the
click. Only `VERIFIED` may project the job/application as applied.

## Browser execution

1. Deterministic Playwright handles known controls, uploads and validation.
2. Local Stagehand handles semantic widgets and unfamiliar DOM using the same
   model resolver covered by `worker/src/stagehand-smoke.ts`.
3. Optional local Skyvern is an escalation for a page that is still blocked
   before the submit boundary. Browserbase is disabled by default and never a
   production dependency.

Persistent local browser profiles retain legitimate login state. CAPTCHA,
BankID and inaccessible 2FA are explicit hard boundaries; Nexus does not bypass
them. A missing true profile fact creates a concrete question and reusable
profile answer rather than an empty confirmation prompt.

## Storage and delivery

SQLite in WAL mode is the system of record. Local migrations are idempotent;
rotating backups are created before upgrade and by maintenance. The historical
Postgres schema and dump are recovery assets only.

`JobEvent` is the append-only operational audit. Domain tables are current-state
projections. `DeliveryOutbox` makes Telegram/email/webhook delivery durable:
rows are deduplicated, leased, retried with backoff and marked sent only after
the transport succeeds. Gmail scanning is batched and confirmation matching
requires job identity evidence, not a generic employer reply.

Secrets are loaded from macOS Keychain. Database provider keys are encrypted
with the Keychain-held application encryption key. Logs and APIs must never
return raw secrets.

## Operational invariants

- No `APPLIED` job without a verified submission intent.
- No blind submit retry after an ambiguous external side effect.
- No more than one active task per user and job.
- No destructive reset from onboarding or strategy updates.
- A worker/poller crash does not restart or blank the UI process.
- A single blocked application cannot stop a batch.
- Every completed job has a report of fields, files, engines, submit evidence
  and errors.
- UI status comes from stored commands, tasks and events, never decorative text.

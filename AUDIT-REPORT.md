# Nexus local system audit

Date: 2026-07-10

## Outcome

The local app and PostgreSQL database are healthy, and the migrated Jones data is present. The browser-application pipeline was not healthy before this audit. Its failures were caused by configuration and process ownership, not by a single weak prompt.

Verified local data:

- 741 jobs
- 41 applications
- 15 historical agent runs
- 711 local worker events at audit time
- Jones and Zina remain separate local users
- Jones owns the migrated job/application rows

## Critical findings

### 1. Stagehand received no usable model

The database contained decryptable DeepSeek, Google and OpenAI keys. `resolveLlmForUser()` selected the newest key instead of the provider selected in the profile. Because the newest key was OpenAI while the worker queue only forwarded DeepSeek/Alibaba to Stagehand, every queue item received `stagehandLlm: null`.

Fix:

- Provider resolution now prefers `User.default_provider`.
- Structured scoring never selects a reasoner-only model.
- Worker queue plumbing now supports Google/Gemini in addition to DeepSeek and Alibaba.
- Local profile uses the tested Google route while the DeepSeek account has insufficient balance.

### 2. DeepSeek is authenticated but has no balance

A direct `deepseek-chat` smoke call returned HTTP 402 `Insufficient Balance`. This is why Stagehand failed immediately after its key-plumbing bug was fixed.

Current route:

- Search/scoring: Gemini 2.5 Flash
- Stronger writing: Gemini 2.5 Pro
- Stagehand browser agent: Gemini 2.5 Flash
- DeepSeek remains stored, encrypted and available after the account is funded

### 3. Skyvern used an unpurchased Qwen model

The Alibaba key authenticated and listed models, but chat calls to Qwen vision returned HTTP 403 `AccessDenied.Unpurchased`. Skyvern therefore created runs and failed on the first LLM action.

Fix:

- Skyvern is synchronized from an encrypted local Gemini key.
- Skyvern now uses `GEMINI_2.5_FLASH` with vision.
- A real local Skyvern run against `example.com` completed in two steps and extracted `Example Domain`.

### 4. Skyvern exhausted an 8 GB Mac

Skyvern consumed about 3.1 GB inside Docker while permanently idle. The Mac was heavily compressed and swapping.

Fix:

- Skyvern no longer starts with the desktop stack.
- The worker starts Skyvern only when the Stagehand/Playwright path escalates.
- The UI container stays off during autonomous runs.
- Skyvern and its PostgreSQL container stop after five idle minutes.
- The main Nexus PostgreSQL container remains running and used about 26 MB during the audit.

### 5. launchd left orphan workers

The service launched the worker through `npm start`. Killing the npm process did not kill its TSX child, leaving two workers to consume the same queue after a restart.

Fix:

- launchd now owns the real Next and TSX processes directly.
- Startup removes stale worker children scoped to this repository.
- Shutdown terminates descendants before the parent.
- Exactly one worker and one Next server were verified after cleanup.

### 6. Gmail OAuth was configured but not connected

The Google OAuth client id and secret are present, but Jones has no encrypted Gmail refresh token in the local database. The worker therefore reports `gmail_not_connected` and cannot read account codes or employer confirmations.

Fix:

- Local HTTP OAuth state cookies no longer incorrectly require HTTPS.
- The Google profile identity (name, avatar and canonical Gmail alias) is stored locally.
- The Profile page reports Gmail as `needs_consent` until the user completes the one-time Google consent screen.

This refresh token cannot be copied from the Codex Gmail connector. Google deliberately requires the local OAuth client to receive its own consent and token.

### 7. Migrated `APPLIED` did not mean verified

The legacy database contains 37 `Job.status=APPLIED` rows and 27 submitted applications, while durable local `ApplyRun`/`ApplyTask` proof was absent after the first export. Those statuses cannot be treated as portal-confirmed submissions.

Fix:

- Jobs now expose `submission_verification`.
- The UI distinguishes `verifierat skickad` from `historiskt markerad`.
- Only a verified submission intent, verified apply task, submitted event or Gmail confirmation counts as verified.

## Data and memory

The memory model has three layers:

1. `User.preferences_json`: current search strategy, apply profile, account policy, browser health and per-provider engine statistics.
2. `ProfileNode`: reusable facts, experiences, constraints and learned answers.
3. `JobEvent`: append-only operational history and per-job reports.

Current profile coverage includes email, address, postal code, city, phone, country, municipality, date of birth, personal number, citizenship, work authorization and availability. The apply account is configured for automatic account creation.

The JSON export importer now supports User, AgentRun, Job, Application, AiLog, JobEvent, Waitpoint, SubmissionIntent, ApplyRun, ApplyTask, ProfileNode, RunCost, DeadLetter and SourceRun. Encrypted cloud secrets are intentionally not imported without the source encryption key; locally imported keys are already encrypted with the local key.

## Runtime architecture

```text
Nexus.app
  -> local Next.js UI/API :3210
  -> local PostgreSQL :54329
  -> one launchd-owned worker
       -> deterministic Playwright
       -> Stagehand + Gemini 2.5 Flash
       -> on-demand Skyvern + Gemini vision
       -> Gmail verification/confirmation when local OAuth is connected
```

Browser sessions are kept under `.nexus-local/worker-profile`. Provider cookies and account secrets remain per local user and are encrypted at rest where stored in PostgreSQL.

## Remaining external dependency

One user action remains: complete the local Gmail OAuth consent from Profile. Everything else in this report was configured or verified locally. The old Supabase database stays read-only and untouched; additional historical event exports can be rerun through the expanded importer if a direct source connection or new SQL export is supplied.

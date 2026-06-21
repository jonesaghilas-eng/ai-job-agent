# Nexus — AI Job Agent

An autonomous, provider-agnostic job-application agent. It sources roles, scores
them against your CV, forms a per-ad strategy, drafts a tailored cover letter,
self-critiques it, and queues everything for your one-click approval — runnable
on a daily schedule.

Built with Next.js 16 (App Router) · React 19 · TypeScript · Tailwind v4 ·
Prisma · Postgres (Supabase) · shadcn/ui (Base UI) · TanStack Query/Table ·
Recharts · Framer Motion · the Vercel AI Gateway.

## How it works

```
Sourcing → Scoring → Strategy → Draft → Self-critique → Review queue → Apply
```

- **Universal AI engine** — bring a key from any provider (Anthropic, OpenAI,
  xAI/Grok, DeepSeek). Keys are encrypted at rest (AES-256-GCM) and used via the
  Vercel AI Gateway as request-scoped BYOK; the rest of the app is provider-
  agnostic (`lib/ai.ts`, `lib/providers.ts`, `lib/ai-tasks.ts`).
- **Sourcing** — pluggable `JobSource` adapters (Platsbanken/JobTech, optional
  Adzuna) with parallel fetch + content-hash dedupe (`lib/sources/`).
- **Intelligence** — score → strategy → draft → critique, each idempotent and
  fully audited in `AiLog` (`lib/ai-tasks.ts`).
- **Submission** — tiered: email apply (Resend, or a one-click `mailto:`) and a
  link/handoff for on-site forms (`lib/apply/`). Human confirms before anything
  is sent — no CAPTCHA/anti-bot evasion.
- **Durable orchestration** — the run is also a TanStack Workflow: each phase is
  a `ctx.step`, so a crash resumes where it left off (`lib/workflow/`). The legacy
  `/api/run-agent` route stays as the manual trigger.

## UI

Light, editorial, typography-led (Fraunces display + Geist). Pages: **Overview**
(KPIs, trend, review queue, recent runs), **Applications** (sortable/searchable
table + detail drawer), **Runs** (history), **Insights** (AI audit: calls,
latency, score distribution), **Profile**, **Settings**. Command palette (⌘K),
toasts, accessible components throughout.

## Local development

```bash
npm install
# DATABASE_URL must be a standard Postgres URL (the app uses Prisma + node-postgres).
# e.g. a Supabase pooler URI, or `npx prisma dev` + its postgres:// URL.
npx prisma db push          # apply the schema
npm run dev
```

## Deploy (Vercel)

The app is on GitHub + Vercel and auto-deploys from `main`. To make a deployment
functional, set these in **Vercel → Settings → Environment Variables**:

| Variable | Required for | Notes |
|---|---|---|
| `DATABASE_URL` | everything | Supabase **Session pooler** URI (Connect → Session pooler, port 5432). The app uses the Prisma pg adapter, so avoid the 6543 transaction pooler. Never a `localhost` URL. |
| `APP_ENCRYPTION_KEY` | saving provider keys | `openssl rand -base64 32` |
| `AI_GATEWAY_API_KEY` | running the agent | Vercel → AI Gateway → API Keys |
| `CRON_SECRET` | scheduled runs | protects the cron/sweep routes |
| `ADZUNA_APP_ID` / `_KEY` / `_COUNTRY` | extra sourcing (optional) | developer.adzuna.com |
| `RESEND_API_KEY` / `APPLY_FROM_EMAIL` | auto-send email apps (optional) | otherwise a `mailto:` draft is used |

Apply the schema to the database once: run `supabase/init.sql`, or
`prisma db push` against `DATABASE_URL`. The TanStack Workflow store tables ship
in `node_modules/@tanstack/workflow-store-drizzle-postgres/migrations/`.

**Verify:** after setting `DATABASE_URL`, hit `/api/health`. `{"ok":true,"db":"connected"}`
means production is wired and ready to test; `503 {"ok":false,…}` means the URL is
wrong/unreachable.

### Scheduling

`vercel.json` runs `/api/run-agent` daily. To use the **durable** workflow
instead, point the cron at `/api/workflow/sweep` (protected by `CRON_SECRET`).

## Demo data

Sample jobs/applications/runs/AI-logs (ids prefixed `demo-`) can be seeded to
preview the UI. Remove them anytime:

```sql
DELETE FROM "AiLog" WHERE id LIKE 'demo-%';
DELETE FROM "Application" WHERE id LIKE 'demo-%';
DELETE FROM "Job" WHERE id LIKE 'demo-%';
DELETE FROM "AgentRun" WHERE id LIKE 'demo-%';
```

## Project layout

```
app/                routes + pages (Overview, Applications, Runs, Insights, Profile, Settings)
app/api/            jobs, keys, profile, apply, run-agent, runs, insights, workflow/sweep
components/         app shell, command palette, charts, shadcn/ui primitives
lib/ai*.ts          universal AI engine + provider-agnostic tasks
lib/sources/        pluggable job sources
lib/apply/          submission adapters
lib/workflow/       durable TanStack Workflow orchestration
prisma/             schema  ·  supabase/init.sql  schema SQL
```

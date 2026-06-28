# Nexus apply worker (Railway)

The off-Vercel browser worker for **compliant** auto-apply. Vercel can't run a
headful browser, so the form-filling runs here. This service does **browser
mechanics only** — it never holds your provider keys or CV; it calls back to the
app for the AI field-mapping, so secrets stay on Vercel/Supabase.

## What it does (autopilot to the gate)

For each job the app marks ready (`apply_method` = FORM/EXTERNAL, drafted):

1. Open the application page, read the form fields.
2. Ask the app to map fields → answers (grounded in your profile graph + CV).
3. Fill the form.
4. Open a **CONFIRM_SUBMIT waitpoint** — you get notified and review it on the
   app's **Waitpoints** page.
5. Only after you resolve the waitpoint does the app authorize a submit
   (`claim-submit`, which writes the at-most-once marker), and only then does the
   worker click submit.

Nothing is ever submitted without your one-tap commit. If the fill is imperfect,
you edit before confirming.

Login-gated sites (LinkedIn/Indeed) **are** supported when you use a cloud browser
with a persistent context (below) and sign in once; without that they stay
human-only.

## Cloud browser (Browserbase) — the agent's own logged-in browser

Give the agent its own persistent, anti-bot browser so logins stick and it isn't a
fresh bot each run. Set on the worker:
- `BROWSERBASE_API_KEY`, `BROWSERBASE_PROJECT_ID` (from your Browserbase account)
- `BROWSERBASE_CONTEXT_ID` (after the one-time login below)

When `BROWSERBASE_API_KEY` + `BROWSERBASE_PROJECT_ID` are set, the worker drives a
Browserbase cloud browser instead of a local one. Leave them unset to use a local
persistent profile (`USER_DATA_DIR`).

### One-time login (so the agent stays signed in)
```bash
cd worker && npm install
BROWSERBASE_API_KEY=... BROWSERBASE_PROJECT_ID=... npm start -- --login
```
It prints a **live-view URL** — open it, sign in to LinkedIn etc., then Ctrl-C. It
also prints a `BROWSERBASE_CONTEXT_ID`; set that env on the worker so the logins
persist across runs.

## Deploy on Railway

1. Push this repo to GitHub (already done).
2. Railway → **New Project → Deploy from GitHub repo** → pick this repo.
3. Set the **Root Directory** to `worker` (Settings → Source).
   Railway will use `worker/Dockerfile` automatically.
4. Add variables (Settings → Variables), see `.env.example`:
   - `APP_URL` — your Vercel app URL
   - `WORKER_SECRET` — a long random string
5. In **Vercel**, add the same `WORKER_SECRET` to the app's env (this opens the
   worker channel; without it the worker endpoints return 503).
6. Deploy. Watch logs — it polls the queue every `POLL_INTERVAL_MS`.

## Local run

```bash
cd worker
cp .env.example .env   # fill APP_URL + WORKER_SECRET
npm install
npx playwright install chromium
HEADLESS=false npm start   # headful so you can watch it fill
```

## Limitations (v1)

- Form-field detection is heuristic; complex multi-step ATS flows may need manual
  help. The human-commit gate makes this safe — worst case you finish the form.
- One process handles fill→commit→submit per job; if the worker restarts while
  waiting for a commit, the parked job is left for you to submit manually (the
  app won't double-submit — `claim-submit` refuses an in-flight intent).
- No CAPTCHA solving — by design. A CAPTCHA becomes part of your commit step.

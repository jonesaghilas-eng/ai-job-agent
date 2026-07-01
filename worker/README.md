# Nexus apply worker (Railway)

The off-Vercel browser worker for durable auto-apply. Vercel can't run a
full browser, so form reading, filling, account/login attempts, document upload,
and final submit happen here. The worker does **browser mechanics only**: it
does not hold provider keys, and it calls the app for grounded field-mapping,
CV retrieval, submit authorization, and status writes.

## What it does (full autopilot with verification)

For each job the app marks ready (`apply_method` = FORM/EXTERNAL, drafted):

1. Open the application page, read the form fields.
2. Ask the app to map fields → answers (grounded in your profile graph + CV).
3. Fill the form, upload CV, accept required terms/privacy boxes, and choose
   conservative neutral options when a field can be answered safely.
4. If ordinary DOM selectors fail, call the Browserbase Playground/Stagehand
   assist layer on the same page/session to find the form, fill missing fields,
   advance steps, or click the authorized submit button.
5. Submit when the app has given an autopilot/ready mandate.
6. Mark `APPLIED` only after a real portal/employer confirmation signal. A click
   without proof becomes `SUBMIT_UNVERIFIED`, not a fake success.

One blocked job does not stop the run. It is retried or moved to the appropriate
blocked state while the worker continues with the rest of the queue.

Login-gated sites are supported when you use Browserbase persistent contexts and
an apply account email/password. The worker attempts login/signup automatically
where it can do so truthfully.

## Cloud browser (Browserbase) — the agent's own logged-in browser

Give the agent its own persistent cloud browser so logins stick and it isn't a
fresh bot each run. Set on the worker:
- `BROWSERBASE_API_KEY` (from your Browserbase account)
- `BROWSERBASE_PROJECT_ID` is optional compatibility only; current Browserbase sessions can infer the project from the API key
- `BROWSERBASE_CONTEXT_ID` (after the one-time login below)

When `BROWSERBASE_API_KEY` is set, the worker drives a
Browserbase cloud browser instead of a local one. Leave them unset to use a local
persistent profile (`USER_DATA_DIR`).

## Browserbase Playground / Stagehand assist

The worker has a Stagehand assist layer that connects to the same Browserbase
session over CDP. It is used as an escalation path when deterministic Playwright
logic gets stuck:

- `NO_FORM_FOUND`: ask Stagehand to find the actual application form/apply path.
- Missing required fields: ask Stagehand to fill the remaining safe fields.
- No next/submit selector: ask Stagehand to advance the current application step.
- Authorized submit selector missing: ask Stagehand to find and click the final
  submit button, then the worker performs normal portal-confirmation checks.

Tuning:

- `STAGEHAND_ENABLED=false` disables the assist layer.
- `STAGEHAND_MODEL` defaults to `openai/gpt-5`.
- `STAGEHAND_MODE` defaults to `hybrid`.
- `BROWSERBASE_CAPTCHA_WAIT_MS` gives Browserbase time to clear supported
  CAPTCHA challenges before a human handoff is created.

### One-time login (so the agent stays signed in)
```bash
cd worker && npm install
BROWSERBASE_API_KEY=... npm start -- --login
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

## Hard blockers

CAPTCHA, BankID, 2FA, and verification-code challenges are never fabricated. The
worker gives Browserbase cloud sessions time to handle supported CAPTCHA cases,
then creates a live-browser handoff if the challenge remains. BankID, 2FA, and
email/SMS codes still require legitimate access or a saved inbox integration.

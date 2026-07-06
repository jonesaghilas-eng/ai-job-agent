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

The worker is local-first. Browserbase is kept as an explicit opt-in escape
path, because cloud quota must never stop the apply queue. Set
`BROWSERBASE_WORKER_ENABLED=true` only when you intentionally want Browserbase
runtime again. Otherwise the worker uses a local persistent profile
(`USER_DATA_DIR`).

## Stagehand escalation

The worker first uses deterministic Playwright, then local Stagehand when normal
selectors are not enough. This keeps normal Swedish job forms cheap, fast, and
predictable without burning cloud-agent quota.

- `NO_FORM_FOUND`: ask Stagehand to find the actual application form/apply path.
- Missing required fields: ask Stagehand to fill the remaining safe fields.
- No next/submit selector: ask Stagehand to advance the current application step.
- Authorized submit selector missing or submit unverified: ask Stagehand to
  repair/finalize the application. The app is marked applied only after
  portal/employer confirmation is detected.

Tuning:

- `STAGEHAND_ENABLED=false` disables the assist layer.
- `STAGEHAND_LOCAL=false` disables local Stagehand.
- `STAGEHAND_MODE` defaults to `dom`.
- `STAGEHAND_LOCAL_OWNED=false` disables the Stagehand-owned local browser fallback.
- Skyvern is disabled by default. To enable, set `SKYVERN_ENABLED=true` plus
  `SKYVERN_API_KEY`.
  - **Self-hosted (local) Skyvern with Qwen:** see [`../skyvern-local`](../skyvern-local/README.md).
    Run it locally, then set `SKYVERN_BASE_URL=http://<host>:8000` — no
    suffix; self-host serves the modern run API at the root (`/v1/run/tasks`),
    same shape as cloud.
- `BROWSERBASE_CAPTCHA_WAIT_MS` gives Browserbase time to clear supported
  CAPTCHA challenges only when Browserbase runtime is explicitly enabled.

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

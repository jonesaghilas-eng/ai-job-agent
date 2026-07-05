# Kör workern på din Mac (spara Railway-kostnad)

Kör Nexus **apply-workern** på din egen Mac istället för Railway. Workern pratar
bara med Vercel-appen över HTTP (`APP_URL` + `WORKER_SECRET`) — **ingen databas,
ingen Supabase lokalt**, precis som skissen:

```
Vercel Nexus-app  →  Supabase (state/tasks)
        ▲   │
        │   ▼  (HTTP, WORKER_SECRET)
   din Mac-worker
        ├─ Playwright/Chromium      (standard)
        ├─ Stagehand (DOM)          (svårare fält)
        ├─ Skyvern lokalt + Qwen-VL (svåra formulär)   ← ../skyvern-local
        └─ Browserbase              (bara CAPTCHA/proxy, valfritt)
```

**Fallback-ordning (redan inbyggd):** Playwright → lokal Stagehand → lokal
Skyvern → (Browserbase vid CAPTCHA, valfritt) → mänsklig waitpoint.

> **M1 Air 8 GB:** kör **en** worker (`WORKER_CONCURRENCY=1`, standard lokalt) och
> låt Skyvern använda **Qwen via API** (ingen stor lokal visionsmodell — så är
> `../skyvern-local/.env.example` redan satt). Inga parallella browserjobb.

---

## Steg 0 — förutsättningar
- Node 20+, det här repot klonat, **Docker Desktop** (för Skyvern).
- Macen **inkopplad i ström** (annars somnar den / drar slut på batteri).

## Steg 1 — starta Skyvern lokalt
Följ [`../skyvern-local/README.md`](../skyvern-local/README.md) (klistra in Qwen-nyckeln,
`docker compose up -d`). Hämta Skyverns API-nyckel från dashboarden på :8080.

## Steg 2 — konfigurera workern
```bash
cd worker
cp .env.example .env
npm install
npx playwright install chromium
```
Fyll i `.env`:
```
APP_URL=https://ai-job-agent-jones-projectsab.vercel.app
WORKER_SECRET=<SAMMA värde som redan står i Vercel + Railway-workern>
APPLY_BROWSER_MODE=local

# Lokal Skyvern (samma Mac → localhost, ingen tunnel):
SKYVERN_ENABLED=true
SKYVERN_API_KEY=<Skyverns API-nyckel från steg 1>
SKYVERN_BASE_URL=http://localhost:8000/api
SKYVERN_PROXY_LOCATION=            # tomt: självhost har inga residential-proxyer
```
> `WORKER_SECRET` MÅSTE matcha appens värde i Vercel, annars svarar
> worker-endpointsen 503. Kopiera exakt samma sträng från Railway-workerns
> Variables.
>
> Lokal Stagehand kör på **din inloggade LLM-nyckel** (Qwen eller DeepSeek) —
> appen skickar den per jobb, du behöver inte sätta någon LLM-nyckel här.

## Steg 3 — starta workern (och håll Macen vaken)
```bash
caffeinate -dimsu npm start
```
`caffeinate -dimsu` hindrar Macen från att somna (`d` display, `i` idle,
`m` disk, `s` system) så länge workern kör. Avsluta med Ctrl-C.

Vill du se den fylla formulär första gången: `HEADLESS=false npm start`.

## Steg 4 — stäng av Railway-workern
Kör **inte** workern på Railway och Macen samtidigt. Låsen (leases) skyddar mot
dubbelansökan, men det är onödigt att betala för båda. I Railway: pausa/stoppa
worker-tjänsten medan Macen kör. (Skyvern-molnet behövs inte alls längre.)

---

## Clamshell (locket stängt)
Locket-stängt-läge på Mac kräver normalt **extern skärm + ström**. Enklast:
lämna **locket öppet**, inkopplat, med `caffeinate` igång — då sover den inte.

## CAPTCHA — viktigt
Macen + Skyvern löser **inte** CAPTCHA magiskt. Skyvern hjälper med flersidiga
formulär, konstiga knappar, dropdowns, screeningfrågor och CV-upload. För CAPTCHA
krävs fortfarande Browserbase (valfritt: `BROWSERBASE_WORKER_ENABLED=true` +
nycklar) eller en mänsklig waitpoint. Utan det parkeras CAPTCHA-jobb som blocker
— inget fejkas.

## Felsökning
- **503 från worker-anrop:** `WORKER_SECRET` matchar inte appens värde.
- **Skyvern nås inte:** kör `curl http://localhost:8000/api/v1/heartbeat`; starta
  compose i steg 1.
- **Segt / minnesbrist:** håll `WORKER_CONCURRENCY=1`, kör inte flera jobb
  parallellt, och låt Skyvern använda Qwen-API (inte lokal modell).
- **Loggar:** workern skriver till stdout; Skyvern: `docker compose logs -f skyvern`.

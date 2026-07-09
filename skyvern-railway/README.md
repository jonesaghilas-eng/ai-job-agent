# Skyvern på Railway (med Qwen) — hostad reserv-motor för Nexus

Kör Skyvern (öppen källkod) som en **egen tjänst på Railway**, bredvid Nexus-workern.
Då når workern Skyvern via Railways **privata nätverk** — ingen tunnel, ingen
localhost, och du slipper Skyvern-molnets krediter.

> **Varför inte Vercel?** Vercel är serverless (korta funktioner, ingen kvarvarande
> webbläsare, ingen Postgres). Skyvern är en långkörande server med en riktig
> Chromium som kör flera minuter per jobb — det passar Railway/VPS, inte Vercel.
> Nexus-**appen** ligger kvar på Vercel; bara Skyvern-motorn flyttar hit.

För helt lokal testning finns istället [`../skyvern-local`](../skyvern-local/README.md).

---

## Vad du behöver
- Ditt befintliga **Railway-projekt** (där workern redan körs).
- Din **Qwen-nyckel** (DashScope, `sk-...`).
- Räkna med ~2–4 GB RAM för Skyvern-tjänsten (den kör en webbläsare).

---

## Steg 1 — Postgres åt Skyvern
I Railway-projektet: **New → Database → Add PostgreSQL**. (Egen DB, inte appens.)

## Steg 2 — Skyvern-tjänsten
**New → Empty Service → Deploy from Docker image** och ange:
```
public.ecr.aws/skyvern/skyvern:latest
```
Sätt sedan i tjänstens **Variables** (LLM = Qwen, samma värden som lokalt):
```
ENABLE_OPENAI_COMPATIBLE=true
OPENAI_COMPATIBLE_MODEL_KEY=OPENAI_COMPATIBLE
OPENAI_COMPATIBLE_MODEL_NAME=qwen-vl-max
OPENAI_COMPATIBLE_API_KEY=sk-DIN_QWEN_NYCKEL
OPENAI_COMPATIBLE_API_BASE=https://dashscope-intl.aliyuncs.com/compatible-mode/v1
OPENAI_COMPATIBLE_SUPPORTS_VISION=true
LLM_KEY=OPENAI_COMPATIBLE
SECONDARY_LLM_KEY=OPENAI_COMPATIBLE

BROWSER_TYPE=chromium-headful
PORT=8000

# Bygg DB-strängen från din Railway-Postgres (referera dess variabler):
DATABASE_STRING=postgresql+psycopg://${{Postgres.PGUSER}}:${{Postgres.PGPASSWORD}}@${{Postgres.RAILWAY_PRIVATE_DOMAIN}}:5432/${{Postgres.PGDATABASE}}
```
> Byt `Postgres` mot exakt namnet på din Postgres-tjänst om det heter något annat.

## Steg 3 — Volym (så nyckeln + sessioner överlever omstarter)
Lägg till en **Volume** på Skyvern-tjänsten, monterad på:
```
/app/.skyvern
```
Här sparas den API-nyckel Skyvern skapar (annars byts den vid varje omstart).

## Steg 4 — Hämta Skyverns API-nyckel
Enklast: deploya även dashboarden tillfälligt — **New → Docker image**
`public.ecr.aws/skyvern/skyvern-ui:latest`, ge den en publik domän, sätt
`VITE_API_BASE_URL=https://<skyvern-publik-domän>/api/v1`, öppna den → **Settings**
→ kopiera **API Key**. (Du kan stänga av UI-tjänsten efteråt.)

Alternativt: öppna en shell mot Skyvern-tjänsten och läs nyckeln ur `/app/.skyvern`.

## Steg 5 — Koppla workern till Skyvern (privat nätverk)
På **worker-tjänsten** i samma projekt, sätt:
```
SKYVERN_ENABLED=true
SKYVERN_API_KEY=<nyckeln från steg 4>
SKYVERN_BASE_URL=http://<skyvern-tjänstens-namn>.railway.internal:8000
SKYVERN_PROXY_LOCATION=         # tomt: självhost har inga residential-proxyer
```
> `.railway.internal` = gratis privat trafik mellan dina tjänster. Vill du hellre
> nå den utifrån: ge Skyvern en publik domän och använd `https://<domän>`.
> **Viktigt:** använd tjänstens rotadress. Nexus lägger själv på Skyverns
> installerade `/v1/...`-rutter.

## Steg 6 — Testa
- Skyvern frisk: öppna `https://<skyvern-domän>/api/v1/heartbeat` (om publik), eller
  kolla tjänstens loggar för "Skyvern is up".
- Kör ett svårt jobb i Nexus → det ska dyka upp som en Skyvern-körning, och
  workern loggar `Skyvern run skapad`.

---

## Alternativ till Railway
- **Fly.io** — bra för Docker + webbläsar-workloads, betala per användning.
- **VPS (Hetzner/DigitalOcean)** — kör [`../skyvern-local`](../skyvern-local)-composen
  rakt av på en liten server; mest kontroll, fast IP.

## Felsökning
- **Skyvern startar inte / kraschar:** oftast för lite RAM — höj tjänstens minne.
- **Worker får 403:** fel/saknad `SKYVERN_API_KEY`.
- **Worker når inte servern:** kontrollera `.railway.internal`-namnet och att båda
  ligger i samma projekt; annars använd den publika domänen.
- **"model not found":** kolla Qwen-nyckeln och att modellen är `qwen-vl-max`.

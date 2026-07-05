# Skyvern lokalt (med Qwen) för Nexus

Kör Skyvern (öppen källkod) **på din egen dator** med **Qwen** som modell,
istället för Skyvern-molnet som kostar krediter. Nexus-workern använder den här
lokala servern som sin reserv-motor (fallback) för de svåra formulären som den
lokala Stagehand-agenten inte klarar själv.

Qwen-VL kan **se** skärmbilder — det är därför den funkar för Skyvern, och det är
den "synen" som DeepSeek saknar och som gjorde att svåra formulär fastnade.

> **Obs om Qwen-nyckeln:** för den här lösningen ska nyckeln INTE ligga i appens
> Inställningar. Den hör hemma i Skyverns egen `.env` (steg 1 nedan). Det var
> därför den kändes som att den "inte gick igenom" i appen — appen behöver den
> inte för Skyvern.

---

## Vad du behöver först

- **Docker Desktop** installerat och igång.
- Din **Qwen-nyckel** (DashScope), den som börjar på `sk-...`.

---

## Steg 1 — lägg in din Qwen-nyckel

```bash
cd skyvern-local
cp .env.example .env
```

Öppna `.env` och byt ut `sk-REPLACE_WITH_YOUR_QWEN_KEY` mot din riktiga Qwen-nyckel.
Spara filen.

## Steg 2 — starta Skyvern

```bash
docker compose up -d
```

Första starten laddar ner en webbläsare och kan ta några minuter. Kolla att den
blivit frisk:

```bash
curl http://localhost:8000/api/v1/heartbeat
```

När den svarar OK är servern uppe. Dashboarden finns på http://localhost:8080.

## Steg 3 — hämta Skyverns API-nyckel

Workern loggar in på Skyvern med en egen nyckel som Skyvern skapar åt dig:

- Öppna dashboarden **http://localhost:8080** → **Settings** → kopiera **API Key**.
- (Alternativt ligger den i filen `./data/.skyvern/` som skapades vid start.)

Spara den — vi kallar den `SKYVERN_API_KEY` i nästa steg.

## Steg 4 — koppla Nexus-workern till din lokala Skyvern

Workern behöver **ingen kodändring** — bara tre miljövariabler. Vilka värden
beror på **var workern körs**:

### A) Workern körs på SAMMA dator som Skyvern
```
SKYVERN_ENABLED=true
SKYVERN_API_KEY=<nyckeln från steg 3>
SKYVERN_BASE_URL=http://localhost:8000/api
```
> Kör du workern i en egen Docker-container: byt `localhost` mot
> `host.docker.internal` → `SKYVERN_BASE_URL=http://host.docker.internal:8000/api`

### B) Workern körs på Railway (molnet)
Railway når inte din `localhost`. Öppna en säker tunnel till din lokala Skyvern
och peka workern på tunnel-adressen istället:

```bash
# engångsinstallation av cloudflared, sen:
cloudflared tunnel --url http://localhost:8000
```
Det skriver ut en publik `https://....trycloudflare.com`-adress. Sätt då i
Railway:
```
SKYVERN_ENABLED=true
SKYVERN_API_KEY=<nyckeln från steg 3>
SKYVERN_BASE_URL=https://<din-tunnel>.trycloudflare.com/api
```

> **Viktigt:** `SKYVERN_BASE_URL` ska sluta på **`/api`** (självhostad Skyvern
> ligger på `/api/v1/...`, till skillnad från molnet). Workern lägger själv på
> resten (`/v1/run/tasks` osv).

## Steg 5 — testa att kopplingen funkar

```bash
curl -s http://localhost:8000/api/v1/heartbeat \
  -H "x-api-key: <SKYVERN_API_KEY>"
```
Om du får ett OK-svar är allt kopplat. När workern sen kör ett svårt jobb dyker
det upp som en Skyvern-körning i dashboarden på :8080.

---

## Stänga av / starta om

```bash
docker compose down       # stoppar
docker compose up -d      # startar igen (datan ligger kvar i ./data)
```

## Felsökning

- **Porten 8000 upptagen?** Ändra `"8000:8000"` till t.ex. `"8010:8000"` i
  `docker-compose.yml` och sätt `SKYVERN_BASE_URL` till `...:8010/api`.
- **LLM-fel / "model not found":** kontrollera att Qwen-nyckeln är rätt och att
  `OPENAI_COMPATIBLE_MODEL_NAME=qwen-vl-max` (en vision-modell) i `.env`.
- **403 från workern:** fel eller saknad `SKYVERN_API_KEY`.
- **Loggar:** `docker compose logs -f skyvern`

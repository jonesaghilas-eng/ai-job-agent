# Installera Nexus Job Agent

Nexus är en macOS-app som körs helt lokalt på din dator. Inga molntjänster krävs.

## Systemkrav

- macOS 14 (Sonoma) eller senare
- Node.js 22+
- Python 3.11+ (för Skyvern-fallback)
- Minst 8 GB RAM, 2 GB ledigt diskutrymme
- OpenRouter-konto (för AI-modeller) — https://openrouter.ai

## Installation

### 1. Klona repot

```bash
git clone https://github.com/your-org/ai-job-agent.git
cd ai-job-agent
```

### 2. Installera beroenden

```bash
npm install
cd worker && npm install && cd ..
```

### 3. Konfigurera miljövariabler

Kopiera exempelfilerna och fyll i dina värden:

```bash
cp .env.example .env
cp worker/.env.example worker/.env
```

**Obligatoriska variabler:**

| Variabel | Beskrivning |
|----------|-------------|
| `NEXUS_LOCAL_USER_EMAIL` | Din e-postadress |
| `NEXUS_LOCAL_USER_NAME` | Ditt namn |
| `OPENROUTER_API_KEY` | Din OpenRouter API-nyckel |
| `NEXUS_DESKTOP_BOOTSTRAP_TOKEN` | En slumpmässig sträng (minst 32 tecken) för lokal autentisering |

**Rekommenderade variabler:**

| Variabel | Standard | Beskrivning |
|----------|----------|-------------|
| `NEXUS_DAILY_BUDGET_USD` | `0.03` | Max dagskostnad i USD |
| `NEXUS_RUN_BUDGET_USD` | `0.01` | Max kostnad per uppdrag |
| `NEXUS_VISION_BUDGET_USD` | `0.005` | Max kostnad för vision-modellen |
| `NEXUS_NORMAL_MODEL` | `deepseek/deepseek-v4-flash` | Textmodell |
| `NEXUS_VISION_MODEL` | `qwen/qwen3-vl-8b-instruct` | Visionmodell |

### 4. Starta Nexus

```bash
./mac-app/run-local-stack.sh
```

Första gången körs databasmigreringar automatiskt. Öppna http://127.0.0.1:3210 i din webbläsare.

### 5. (Valfritt) Installera som bakgrundstjänst

```bash
# Kopiera launchd-plist och ladda
cp mac-app/com.nexus.desktop-service.plist ~/Library/LaunchAgents/
launchctl load ~/Library/LaunchAgents/com.nexus.desktop-service.plist
```

Nexus startar då automatiskt vid inloggning och körs i bakgrunden.

## Uppdatering

```bash
git pull
npm install
cd worker && npm install && cd ..
./mac-app/run-local-stack.sh
```

Migreringar körs automatiskt. Backup tas före varje migrering.

## Avinstallation

```bash
# Stoppa bakgrundstjänsten
launchctl unload ~/Library/LaunchAgents/com.nexus.desktop-service.plist
rm ~/Library/LaunchAgents/com.nexus.desktop-service.plist

# Radera repot
rm -rf ai-job-agent

# Data sparas i ~/.nexus-data/ — radera vid behov
rm -rf ~/.nexus-data
```

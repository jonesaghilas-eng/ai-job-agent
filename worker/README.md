# Nexus apply worker (lokal)

Den lokala browser-workern för Nexus autopilot. Workern kör formulärifyllnad,
CV-uppladdning och submit-verifiering via Playwright → Stagehand → Skyvern i
fallande ordning. All körning sker lokalt på din Mac — inga molntjänster.

## Vad den gör

För varje jobb som appen markerar redo:

1. Öppna ansökningssidan, läs formulärfälten.
2. Fråga appen efter fältmappning → svar (baserat på din profilgraf + CV).
3. Fyll formuläret, ladda upp CV, acceptera obligatoriska villkor.
4. Om vanliga DOM-selectors misslyckas, eskalera till Stagehand (lokal).
5. Om Stagehand inte räcker, eskalera till Skyvern (lokal, Qwen-baserad).
6. Submit sker ENDAST via den centrala SubmitExecutor med engångsgrant.
7. Markera `VERIFIED` endast efter portal-/arbetsgivarbekräftelse.

Ett blockerat jobb stoppar aldrig resten av uppdraget.

## Motorordning

1. **Playwright** — deterministisk, snabb, billig. Används först.
2. **Stagehand** — lokal AI-assisterad DOM-navigering. Används när Playwrights selectors inte räcker.
3. **Skyvern** — lokal vision-baserad fallback (Qwen3 VL 8B). Endast vid behov.

## Konfiguration

Se `worker/.env.example` för alla variabler. De viktigaste:

| Variabel | Standard | Beskrivning |
|----------|----------|-------------|
| `APP_URL` | `http://127.0.0.1:3210` | Nexus API-adress |
| `WORKER_SECRET` | (krävs) | Delad hemlighet för worker-autentisering |
| `HEADLESS` | `true` | Kör browser i headless-läge |
| `STAGEHAND_ENABLED` | `false` | Aktivera den prepare-only Stagehand-escalering som uttryckligen godkänts för pilot |
| `SKYVERN_ENABLED` | `false` | Aktivera Skyvern-fallback |

## Lokal körning

```bash
cd worker
cp .env.example .env   # fyll i WORKER_SECRET
npm install
npx playwright install chromium
HEADLESS=false npm start   # headful för att se vad som händer
```

## Hårda blockeringar

CAPTCHA, BankID, 2FA och verifieringskoder fabriceras aldrig. De skapar
väntpunkter (`BLOCKED_HUMAN`) som kräver manuell åtgärd.

## Tester

```bash
npm test
```

## Arkitektur

- `BrowserActionBroker` — auktoriserar alla browserhandlingar
- `SubmitExecutor` — deterministiskt slutklick med engångsgrant
- `ExternalAgentRun` — lease/fence/handoff mellan motorer
- `AutonomyPolicy` — versionsbunden policy för alla irreversibla åtgärder

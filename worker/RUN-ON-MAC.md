# Kör Nexus-workern lokalt på macOS

Nexus är en lokal macOS-produkt. UI/API, SQLite, worker, Stagehand och den
valfria Skyvern-processen körs på samma Mac. Vercel, Railway, Supabase,
Browserbase och extern Skyvern är inte delar av v1-runtime.

Normalt startas workern av `Nexus.app` via den övervakade launchd-tjänsten.
Manuell körning är endast avsedd för utveckling och test.

## Säker motorordning

1. Playwright utför deterministisk navigation och formulärifyllnad.
2. Stagehand är prepare-only och lämnar read-only actionförslag till
   `BrowserActionBroker`.
3. Lokal Skyvern är en valfri prepare-only visionseskalering. Varje föreslagen
   action måste avlyssnas av Nexus-adaptern.
4. Endast Nexus `SubmitExecutor` får utföra ett slutklick med en 45 sekunder
   giltig, engångsbaserad `FINAL_SUBMIT`-grant.

CAPTCHA, BankID och 2FA kringgås aldrig. Det enskilda jobbet parkeras som
`BLOCKED_HUMAN` medan övriga jobb fortsätter.

## Utvecklingskörning

Från reporoten:

```bash
npm ci
(cd worker && npm ci)
npx playwright install chromium
./script/build_and_run.sh --verify
```

Verifieringsläget använder en isolerad temporär databas, en egen port och egna
launchd-labels. Det läser eller ändrar inte den riktiga
`~/.nexus-data/paused`.

Om workern behöver köras fristående mot en isolerad utvecklingsinstans:

```bash
cd worker
APP_URL=http://127.0.0.1:43210 \
WORKER_SECRET='<testinstansens worker-hemlighet>' \
NEXUS_STATE_DIR='<isolerad state-katalog>' \
STAGEHAND_ENABLED=true \
SKYVERN_ENABLED=false \
npm start
```

Använd aldrig produktionshemligheter i `worker/.env`. Desktop-runtime hämtar
hemligheter från macOS Keychain.

## Lokal Skyvern

Skyvern installeras från det hash-låsta offline-wheelhouset av
`mac-app/setup-local-skyvern.sh`. Desktop-profilen accepterar inte en
användarstyrd eller extern `SKYVERN_BASE_URL`; Nexus startar en verifierad
ASGI-process på en slumpad port på `127.0.0.1`.

Skyvern är av som standard och ska bara aktiveras efter att adapter-, action-,
cancellation- och orphan-recovery-testerna är gröna:

```dotenv
SKYVERN_ENABLED=true
SKYVERN_MANAGED_LOCAL=true
```

Ingen återanvändbar CV-URL eller rå credential skickas till Skyvern eller
modellen. CV-uppladdning och secretfält hanteras av hosten.

## Driftgränser

- En browser och högst en Skyvern-eskalering per jobb.
- Högst tre submissions per Stockholmsdygn.
- `$0.03` per dag, `$0.01` per mission och `$0.005` för vision.
- Värdet noll betyder avstängt.
- Pause-/drain-markör, förlorad lease, budgetfel eller okänd extern status
  stoppar workern fail-closed.

Se [Local Operations](../docs/LOCAL_OPERATIONS.md) för backup, readiness,
uppgradering och felsökning.

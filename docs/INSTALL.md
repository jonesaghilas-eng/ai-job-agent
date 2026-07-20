# Installera Nexus Job Agent

Nexus v1 är en single-user macOS-app som kör UI, API, SQLite, browserworker,
Stagehand och valfri lokal Skyvern på samma Mac.

## Systemkrav

- Apple Silicon Mac med macOS 14 eller senare.
- Minst 8 GB RAM och 4 GB ledigt utrymme.
- För utvecklingsbygge: Xcode Command Line Tools, Node och övriga exakt låsta
  versioner i `mac-app/runtime-versions.env`.
- OpenRouter är valfritt tills användaren uttryckligen aktiverar den redigerade
  modellpolicyn i appen.

## Installerbar produkt

Den distribuerbara artefakten är `Nexus.app` från den signerade och
notariserade releasekedjan. Dra appen till `/Applications` och öppna den.
Runtime skapar:

- data och loggar under `~/.nexus-data/`;
- hemligheter i macOS Keychain (standardtjänsten är
  `com.nexus.desktop.secret`; uttryckligen konfigurerade och isolerade
  verifieringskörningar kan använda en separat tjänst);
- launchd-tjänsterna `com.nexus.desktop.local` och
  `com.nexus.agent-cron`.

Inga `.env`-filer med produktionshemligheter ska skapas.

## Första start

Nexus startar fail-closed. Följ onboarding i appen:

1. Bekräfta kandidatfakta och kontaktuppgifter.
2. Lägg till original-CV; extraherade påståenden är overifierade tills de
   bekräftats.
3. Lägg OpenRouter-nyckeln i Keychain via appens inställningar och godkänn den
   redigerade externa modellpolicyn om Stagehand/Skyvern ska användas.
4. Aktivera irreversibla rättigheter separat: CV-uppladdning, portalvillkor,
   konto, e-post och slutlig submit.
5. Återuppta autonom drift uttryckligen när Diagnostik visar full readiness.

CAPTCHA, BankID, 2FA och saknade sanna uppgifter isolerar endast det berörda
jobbet.

## Utvecklingsinstallation

Utvecklingsvägen är inte en distributionsartefakt:

```bash
git clone <repository-url>
cd ai-job-agent
npm ci
(cd worker && npm ci)
npx playwright install chromium
./script/build_and_run.sh --verify
./script/build_and_run.sh run
```

`--verify` använder isolerad temporär state, port och launchd-labels. `run`
bygger en ad-hoc-signerad utvecklingsapp i `~/Applications/Nexus.app`.

## Säker uppgradering

Använd den paketerade `upgrade-local-runtime.sh` eller motsvarande knapp i
appen. Uppgraderingen dränerar workern, verifierar backup, kör
checksummeförseglade migreringar, startar den nya versionen och kräver full
readiness; annars återställs föregående runtime automatiskt.

Radera aldrig databasen eller pause-markören som reparationsmetod. Se
[Migration och rollback](MIGRATION_ROLLBACK.md).

## Avinstallation

Stoppa tjänsterna med den paketerade `stop-local-stack.sh` och flytta
`Nexus.app` till papperskorgen. Datamappen `~/.nexus-data/` (i användarens
hemkatalog) och Keychain-poster lämnas
avsiktligt kvar så att avinstallation inte förstör data. Radering av dem är en
separat, uttrycklig dataåtgärd efter verifierad backup.

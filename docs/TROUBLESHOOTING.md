# Felsökning

## Nexus startar inte

### `http://127.0.0.1:3210` svarar inte

1. Kontrollera att ingen annan process använder port 3210:
   ```bash
   lsof -i :3210
   ```

2. Kör byggscriptet manuellt och se felloggen:
   ```bash
   ./mac-app/run-local-stack.sh
   ```

3. Kontrollera att `.env` och `worker/.env` finns och har korrekta värden.

4. Kontrollera worker-loggen:
   ```bash
   tail -100 .nexus-local/desktop-service.err.log
   ```

### `Error: Cannot find module`

Kör `npm install` i både rotkatalogen och `worker/`:
```bash
npm install && cd worker && npm install && cd ..
```

### Databasfel

```bash
# Verifiera databasintegritet
sqlite3 ~/.nexus-data/nexus-v3.db "PRAGMA integrity_check;"

# Återställ från senaste backup
ls ~/.nexus-data/backups/sqlite/
cp ~/.nexus-data/backups/sqlite/nexus-v3-SENASTE.db ~/.nexus-data/nexus-v3.db
```

## OpenRouter / AI-modeller

### "OpenRouter har slut på credits"

1. Gå till https://openrouter.ai/settings/credits
2. Ladda på credits (minimum $5 rekommenderas)
3. Stoppa det pågående uppdraget i Nexus UI och starta ett nytt

### Modellen svarar inte

1. Kontrollera din API-nyckel: https://openrouter.ai/settings/keys
2. Kontrollera att modellen är tillgänglig: https://openrouter.ai/models
3. Kontrollera worker-loggen för detaljerade fel

## Browser / Stagehand / Skyvern

### Browser startar inte

1. Kontrollera att Chromium är installerat:
   ```bash
   npx playwright install chromium
   ```

2. Kontrollera att ingen annan Chromium-instans blockerar profilen:
   ```bash
   pkill -f "chromium"
   ```

### Skyvern-problem

Skyvern kräver Python 3.11+ och ett separat `venv`:
```bash
cd skyvern
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
```

## Backup och återställning

### Ta manuell backup

```bash
./mac-app/backup-local-data.sh
```

Backuper sparas i `~/.nexus-data/backups/sqlite/`.

### Återställ från backup

```bash
# Stoppa Nexus först
cp ~/.nexus-data/backups/sqlite/nexus-v3-DATUM.db ~/.nexus-data/nexus-v3.db
# Starta Nexus igen
```

## Kontrollera systemstatus

```bash
# Hälsokontroll
curl http://127.0.0.1:3210/api/health

# Fullständig beredskapskontroll
curl http://127.0.0.1:3210/api/readiness | python3 -m json.tool
```

`ready: true` betyder att alla komponenter är friska.

## Återställ till fabriksinställningar

```bash
# Stoppa Nexus
launchctl unload ~/Library/LaunchAgents/com.nexus.desktop-service.plist

# Radera all data (OBS: förstör alla jobb, profiler och inställningar)
rm -rf ~/.nexus-data

# Starta om — Nexus skapar en ny tom databas
./mac-app/run-local-stack.sh
```

## Loggar

| Komponent | Loggfil |
|-----------|---------|
| Huvudserver | `.nexus-local/runtime.log` |
| Worker | `.nexus-local/desktop-service.out.log` |
| Worker-fel | `.nexus-local/desktop-service.err.log` |
| Cron-jobb | `.nexus-local/cron-stdout.log` |
| Cron-fel | `.nexus-local/cron-stderr.log` |

## Support

Om ingen av ovanstående lösningar fungerar, kontrollera:
1. Att alla miljövariabler i `.env` är korrekt ifyllda
2. Att `npm run typecheck` och `npm test` passerar
3. Att din macOS-version är kompatibel (14+)

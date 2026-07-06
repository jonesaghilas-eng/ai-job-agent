#!/bin/bash
# Nexus Mac-hub: startar lokal Skyvern och kör sedan apply-workern, hållen vaken
# (även med locket stängt på ström) via caffeinate. Övervakas av launchd
# (com.nexus.hub.plist) som startar om den vid krasch/omstart.
set -uo pipefail

# launchd ger en minimal PATH — lägg till vanliga platser för node/npm/docker.
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:/Applications/Docker.app/Contents/Resources/bin:$PATH"
# Om du använder nvm: avkommentera och peka på din node-version.
# export PATH="$HOME/.nvm/versions/node/$(cat "$HOME/.nvm/alias/default" 2>/dev/null)/bin:$PATH"

REPO="${NEXUS_REPO:-$HOME/OpenClaw-Controlled/ai-job-agent}"
cd "$REPO" || { echo "[hub] hittar inte repot: $REPO"; exit 1; }

echo "[hub] $(date '+%F %T') startar — repo=$REPO"

# 1) Se till att lokal Skyvern är uppe (idempotent — gör inget om den redan kör).
if command -v docker >/dev/null 2>&1; then
  ( cd skyvern-local && docker compose up -d ) \
    || echo "[hub] varning: kunde inte starta Skyvern (fortsätter — Stagehand funkar ändå)"
  # Städrutin: Skyvern sparar inspelningar/skärmdumpar per körning — rensa
  # artefakter äldre än 7 dagar så disken inte fylls över tid.
  find skyvern-local/data/artifacts skyvern-local/data/videos skyvern-local/data/har skyvern-local/data/log \
    -type f -mtime +7 -delete 2>/dev/null
  find skyvern-local/data -type d -empty -mindepth 2 -delete 2>/dev/null
else
  echo "[hub] docker saknas i PATH — hoppar över Skyvern (Stagehand-only)"
fi

# 2) Kör workern, håll Macen vaken så länge den kör (även clamshell på ström).
#    caffeinate: d=display i=idle m=disk s=system. När workern avslutas släpper
#    caffeinate, och launchd (KeepAlive) startar hela skriptet på nytt.
cd worker || { echo "[hub] hittar inte worker/"; exit 1; }

# Workern läser process.env direkt (ingen dotenv) — på Railway injiceras variablerna
# av plattformen, men lokalt måste vi ladda in worker/.env i miljön själva.
if [ -f .env ]; then
  set -a
  # shellcheck disable=SC1091
  . ./.env
  set +a
else
  echo "[hub] VARNING: worker/.env saknas — workern kommer sakna APP_URL/WORKER_SECRET"
fi

exec caffeinate -dimsu npm start

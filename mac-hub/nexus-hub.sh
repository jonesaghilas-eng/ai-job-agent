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
  # Docker Desktop can expose its CLI a few seconds before the daemon is ready
  # after login/reboot. Retry the idempotent start instead of silently losing the
  # Skyvern fallback for the entire worker lifetime.
  skyvern_started=false
  for attempt in 1 2 3; do
    if ( cd skyvern-local && docker compose up -d ); then
      skyvern_started=true
      break
    fi
    sleep 5
  done
  if [ "$skyvern_started" != true ]; then
    echo "[hub] varning: kunde inte starta Skyvern efter 3 försök (fortsätter — Stagehand funkar ändå)"
  fi
  # Städrutin: Skyvern sparar inspelningar/skärmdumpar per körning — rensa
  # artefakter äldre än 7 dagar så disken inte fylls över tid.
  # Only prune generated agent artifacts. Never walk all of `data`: PostgreSQL
  # intentionally contains empty runtime directories (for example pg_notify),
  # and deleting them corrupts the local Skyvern database on the next restart.
  for dir in skyvern-local/data/artifacts skyvern-local/data/videos skyvern-local/data/har skyvern-local/data/log; do
    find "$dir" -type f -mtime +7 -delete 2>/dev/null
    find "$dir" -type d -empty -mindepth 1 -delete 2>/dev/null
  done
else
  echo "[hub] docker saknas i PATH — hoppar över Skyvern (Stagehand-only)"
fi

# 2) Kör workern, håll Macen vaken så länge den kör (även clamshell på ström).
#    caffeinate: i=idle m=disk s=system. Deliberately omit `d` so macOS may turn
#    the display off normally; browser automation continues in the background.
#    När workern avslutas släpper caffeinate, och launchd (KeepAlive) startar
#    hela skriptet på nytt.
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

exec caffeinate -imsu npm start

#!/bin/bash
# ─────────────────────────────────────────────────────────────────────────────
#  KOPPLA INLOGGNINGAR — dubbelklicka på den här filen.
#
#  En webbläsare öppnas (agentens EGEN — inte din vanliga Chrome).
#  1. Logga in på jobbportalerna i flikarna (och gärna LinkedIn).
#     Du kan öppna fler portaler i samma fönster och logga in där också.
#  2. STÄNG webbläsarfönstret när du är klar.
#  Sen sköter skriptet resten: låser upp parkerade jobb + startar agenten igen.
#
#  Inloggningarna sparas i agentens egen profil (nexus-profile) — den ansöker
#  som du på de portalerna framöver. Inga cookies kopieras någonstans.
# ─────────────────────────────────────────────────────────────────────────────
set -u
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:$PATH"
REPO="$HOME/OpenClaw-Controlled/ai-job-agent"
cd "$REPO/worker" || { echo "Hittar inte $REPO/worker"; read -r -p "Enter för att stänga"; exit 1; }

echo "⏸  Pausar bakgrunds-agenten (så webbläsarprofilen blir ledig)…"
launchctl unload ~/Library/LaunchAgents/com.nexus.hub.plist 2>/dev/null

set -a; . ./.env 2>/dev/null; set +a

# Portalerna som väntar på din inloggning + LinkedIn. Lägg till fler i listan
# vid behov — eller öppna dem själv i webbläsaren som kommer upp.
export LOGIN_URLS="https://ppg.wd5.myworkdayjobs.com/sv-SE/PPG_CAREERS,https://www.linkedin.com/login"

echo "🌐  Öppnar agentens webbläsare — logga in, STÄNG sedan fönstret…"
HEADLESS=false npm start -- --login

echo "🔓  Låser upp jobb som väntade på din inloggning…"
curl -s --max-time 30 -X POST "$APP_URL/api/worker/session-connected" \
  -H "Authorization: Bearer $WORKER_SECRET" | head -c 200; echo

echo "▶️  Startar bakgrunds-agenten igen…"
launchctl load -w ~/Library/LaunchAgents/com.nexus.hub.plist
echo
echo "✅ Klart! Agenten är igång och ansöker nu som dig på portalerna du loggade in på."
read -r -p "Tryck Enter för att stänga det här fönstret."

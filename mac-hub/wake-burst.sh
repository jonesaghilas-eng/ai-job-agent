#!/bin/bash
# TILLVAL: "äkta sömn"-läge. Macen sover, väcks på schema, jobbar en tidsbegränsad
# burst, schemalägger nästa väckning och somnar igen. Kräver passwordless sudo för
# pmset (se TRUE-SLEEP.md) och en wake-trigger (sleepwatcher).
#
# OBS: mindre driftsäkert än clamshell-awake. Varje uppvaknande har spin-up-kostnad
# (Docker/Chromium), och långa formulärjobb kan behöva flera bursts. För de flesta
# är clamshell-awake (nexus-hub.sh) bättre.
set -uo pipefail
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:$PATH"

REPO="${NEXUS_REPO:-$HOME/OpenClaw-Controlled/ai-job-agent}"
BURST_MIN="${NEXUS_BURST_MIN:-20}"        # hur länge den jobbar per uppvaknande
INTERVAL_MIN="${NEXUS_INTERVAL_MIN:-60}"  # minuter till nästa uppvaknande

# 1) Schemalägg NÄSTA väckning först — så loopen överlever även om workern dör.
NEXT="$(date -v+${INTERVAL_MIN}M '+%m/%d/%y %H:%M:%S')"
sudo pmset schedule wake "$NEXT" || echo "[wake] kunde inte schemalägga nästa väckning"
echo "[wake] $(date '+%F %T') vaken — jobbar ${BURST_MIN} min, nästa väckning $NEXT"

# 2) Se till att Skyvern är uppe, kör sedan en tidsbegränsad burst medan systemet
#    hålls vaket. The display is intentionally allowed to sleep while the burst
#    runs. caffeinate -t avslutar bursten och låter macOS somna igen.
if command -v docker >/dev/null 2>&1; then
  ( cd "$REPO/skyvern-local" && docker compose up -d ) >/dev/null 2>&1 || true
fi
cd "$REPO/worker" || exit 1
caffeinate -imsu -t $((BURST_MIN*60)) npm start || true
echo "[wake] $(date '+%F %T') burst klar — somnar tills $NEXT"

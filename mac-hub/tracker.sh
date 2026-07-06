#!/bin/bash
# Nexus live-tracker — se i klartext vad Mac-workern gör medan den arbetar.
#
#   Kör:  bash ~/OpenClaw-Controlled/ai-job-agent/mac-hub/tracker.sh
#   Stäng: Ctrl-C (workern fortsätter köra i bakgrunden)
#
# Läser workerns logg (den skriver varje steg dit) — ingen omstart behövs.
# 🔒-raderna visar EXAKT när den skriver in dina uppgifter (namn, e-post,
# telefon, CV, konto, verifieringskod) i ett formulär.

LOG="${NEXUS_LOG:-/tmp/nexus-hub.out.log}"

B=$'\033[1m'; D=$'\033[2m'; R=$'\033[0m'
RED=$'\033[31m'; GRN=$'\033[32m'; YEL=$'\033[33m'; BLU=$'\033[34m'; CYA=$'\033[36m'; MAG=$'\033[35m'

clear
echo "${B}🛰  NEXUS LIVE-TRACKER${R} — vad din Mac gör just nu"
if launchctl list 2>/dev/null | grep -q com.nexus.hub; then STAT="${GRN}● kör${R}"; else STAT="${RED}● stoppad${R}"; fi
echo "Worker: $STAT    Logg: ${D}$LOG${R}"
echo "${D}Teckenförklaring:${R} ${YEL}🔒 DINA UPPGIFTER${R}  ${GRN}✅ SKICKAD${R}  ${CYA}🌐 WEBB${R}  ${BLU}🤖 AGENT${R}  ${RED}⛔ BLOCK${R}"
echo "${D}Ctrl-C stänger trackern — workern fortsätter köra.${R}"
echo "────────────────────────────────────────────────────────────────────"

if [ ! -f "$LOG" ]; then echo "${RED}Hittar ingen logg ännu — har workern startat?${R}"; exit 1; fi

# -F följer filen även om den roteras/skrivs om.
tail -n 5 -F "$LOG" 2>/dev/null | while IFS= read -r line; do
  case "$line" in \[hub\]*|*"nexus-apply-worker@"*|">"*) continue;; esac   # hoppa över hub/npm-brus
  # Äkta tid: workern skriver [HH:MM:SS] först i raden. Faller tillbaka på nu-tid.
  ts=$(printf '%s' "$line" | sed -nE 's/^\[([0-9]{2}:[0-9]{2}:[0-9]{2})\].*/\1/p'); [ -z "$ts" ] && ts=$(date '+%H:%M:%S')
  rest=$(printf '%s' "$line" | sed -E 's/^\[[0-9]{2}:[0-9]{2}:[0-9]{2}\] //')
  job=$(printf '%s' "$rest" | sed -nE 's/^\[job ([a-f0-9-]+)\].*/\1/p')
  body=$(printf '%s' "$rest" | sed -E 's/^\[job [a-f0-9-]+\] //')
  [ -z "$body" ] && body="$rest"
  short=""; [ -n "$job" ] && short="${job: -6}"
  low=$(printf '%s' "$body" | tr '[:upper:]' '[:lower:]')

  # tr lämnar svenska versaler (Ö/Å/Ä) orörda, så matcha på ASCII-säkra fragment
  # (t.ex. "ppnade" täcker "Öppnade") — oberoende av locale.
  tag=""; col="$R"
  case "$low" in
    *"skickade ansökan"*|*bekräftad*|*submitted*|*inskickad*|*mottagen*|*thank*) tag="✅ SKICKAD"; col="$GRN";;
    *fyll*|*ladda*|*"cv "*|*"cv-"*|*"cv/"*|*uppladd*|*verifieringskod*|*"skapar konto"*|*"login/konto"*|*"nder din"*|*e-post*|*person*|*profil*|*namn*|*telefon*) tag="🔒 DINA UPPGIFTER"; col="$YEL";;
    *captcha*|*robot*|*nskligt*|*"kunde inte"*|*stoppad*|*bankid*|*"gav upp"*|*misslyck*) tag="⛔ BLOCK"; col="$RED";;
    *ppnade*|*ppnar*|*webbläsaren*|*navigerar*|*ansökningssida*|*ansökningsformulär*|*ansökningsknapp*|*ansökningslänk*) tag="🌐 WEBB"; col="$CYA";;
    *stagehand*|*skyvern*|*deepseek*|*agent*) tag="🤖 AGENT"; col="$BLU";;
    *"picked up"*|*" @ "*|*plockade*|*"nytt jobb"*) tag="🎯 NYTT JOBB"; col="$MAG";;
  esac

  jt=""; [ -n "$short" ] && jt="${D}#$short${R} "
  if [ -n "$tag" ]; then
    printf '%s %s%-17s%s %s%s%s%s\n' "${D}$ts${R}" "$col$B" "$tag" "$R" "$jt" "$col" "$body" "$R"
  else
    printf '%s %-17s %s%s\n' "${D}$ts${R}" " " "$jt" "$body"
  fi
done

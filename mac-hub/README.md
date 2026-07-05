# Nexus Mac-hub — kör allt på din Mac i clamshell, i bakgrunden

Gör din Mac till hubben som kör apply-workern + lokal Skyvern, istället för att
betala Railway. Startar automatiskt, håller sig vaken med locket stängt, och
startar om sig själv om något kraschar.

## Ärlig förväntan (viktigt)
- Jobbkön ligger i **Supabase**. När Macen sover eller är avstängd **förloras inga
  jobb** — de står i kö och körs vidare när Macen är vaken igen.
- Jobb **körs bara när Macen är på**. Den här uppsättningen håller Macen vaken i
  clamshell **på ström**, men en avstängd/urladdad Mac kör ingenting. Det finns
  ingen mjukvara som kringgår det.
- Vill du ha "kör dygnet runt även när min laptop är av" → då krävs en server
  (Railway/VPS). Macen är hubben *när den är på*.

---

## Engångs-setup

### 1. Förberedelser
- Kör igenom [`../worker/RUN-ON-MAC.md`](../worker/RUN-ON-MAC.md) en gång: fyll i
  `worker/.env` (APP_URL, WORKER_SECRET, Skyvern-vars) och `npm install`.
- Starta lokal Skyvern minst en gång ([`../skyvern-local`](../skyvern-local/README.md)).
- Macen **inkopplad i ström**.

### 2. Låt Macen vara vaken i clamshell (locket stängt)
```bash
# Sov aldrig när den är på ström; stäng bara av skärmen efter 10 min:
sudo pmset -c sleep 0 disksleep 0 displaysleep 10
# Låt den fortsätta vara vaken när locket stängs (clamshell utan extern skärm):
sudo pmset -c disablesleep 1
```
> `disablesleep 1` stänger av lock-sömn helt (så länge den är på ström). Vill du
> ångra: `sudo pmset -c disablesleep 0`. Batteriläget rörs inte — den sover som
> vanligt på batteri.

### 3. Installera bakgrundstjänsten
```bash
# justera sökvägen i plisten om repot ligger någon annanstans än
# ~/OpenClaw-Controlled/ai-job-agent
cp mac-hub/com.nexus.hub.plist ~/Library/LaunchAgents/
chmod +x mac-hub/nexus-hub.sh
launchctl load -w ~/Library/LaunchAgents/com.nexus.hub.plist
```
Nu:
- **startar den vid varje inloggning/omstart** (RunAtLoad),
- **startar om sig själv** om workern kraschar (KeepAlive),
- **drar igång Skyvern** automatiskt om Docker finns.

### 4. Stäng av Railway-workern
Kör inte båda samtidigt (onödig kostnad). Pausa worker-tjänsten på Railway.

---

## Daglig drift

**Kolla att den kör:**
```bash
launchctl list | grep com.nexus.hub      # visar en rad om den är laddad
tail -f /tmp/nexus-hub.out.log           # live-loggar
```

**Stoppa hubben:**
```bash
launchctl unload -w ~/Library/LaunchAgents/com.nexus.hub.plist
```

**Starta igen:**
```bash
launchctl load -w ~/Library/LaunchAgents/com.nexus.hub.plist
```

**Efter kodändring / ny .env:** unload + load igen (eller starta om Macen).

---

## Bra att veta på M1 Air 8 GB
- Håll **en** worker (`WORKER_CONCURRENCY=1`) och låt Skyvern använda **Qwen via
  API** (inte lokal visionsmodell) — redan satt i `skyvern-local/.env.example`.
- Kör inte tunga appar samtidigt; Chromium + Skyvern äter RAM.
- Vill du starta vid **omstart innan inloggning** också: slå på automatisk
  inloggning (System Settings → Users & Groups → Automatically log in). Annars
  startar tjänsten först när du loggat in (Docker kräver ändå din session).

## Felsökning
- **Startar inte:** `cat /tmp/nexus-hub.err.log`. Oftast fel PATH till node —
  avkommentera nvm-raden överst i `nexus-hub.sh`.
- **Sover ändå i clamshell:** kontrollera `pmset -g | grep -i sleep` och att den
  är på ström.
- **503 i loggen:** `WORKER_SECRET` matchar inte appens värde i Vercel.

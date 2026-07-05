# "Äkta sömn"-läge (tillval) — Macen sover och väcks på schema för att jobba

> **Läs först:** när Macen är i äkta sömn är CPU:n stoppad — **inget kör**. Det
> enda lagliga sättet att jobba "medan den sover" är att låta den **väcka sig
> själv** med jämna mellanrum, jobba en stund, och somna igen. Det är det här
> läget gör. Det är piggare på batteri men **mindre driftsäkert** än
> clamshell-awake ([README.md](README.md)) — varje väckning har spin-up-kostnad
> och långa jobb kan behöva flera bursts. Rekommenderas bara om du verkligen vill
> att Macen ska sova mörk och kall mellan körningarna.

## Hur det funkar
```
sover  →  pmset väcker den  →  wake-burst.sh kör workern i ~20 min
      →  schemalägger nästa väckning  →  somnar igen  →  ...
```

## Setup

### 1. Tillåt att pmset körs utan lösenord (behövs för att schemalägga väckning)
```bash
sudo visudo -f /etc/sudoers.d/nexus-pmset
```
Lägg in (byt `DITT_ANVÄNDARNAMN` mot ditt kortnamn, se `whoami`):
```
DITT_ANVÄNDARNAMN ALL=(root) NOPASSWD: /usr/bin/pmset
```

### 2. Installera en wake-trigger (kör skriptet när Macen vaknar)
```bash
brew install sleepwatcher
ln -sf "$HOME/OpenClaw-Controlled/ai-job-agent/mac-hub/wake-burst.sh" "$HOME/.wakeup"
chmod +x mac-hub/wake-burst.sh
brew services start sleepwatcher
```
`sleepwatcher` kör `~/.wakeup` varje gång Macen vaknar → vår burst startar.

### 3. Kör igång loopen (första väckningen)
```bash
# välj takt om du vill (standard: jobba 20 min, väck var 60:e min)
export NEXUS_BURST_MIN=20 NEXUS_INTERVAL_MIN=60
mac-hub/wake-burst.sh
```
Skriptet schemalägger nästa väckning åt sig självt varje gång, så loopen rullar
vidare. Låt Macen somna — den vaknar enligt schemat.

## Kontroll
```bash
pmset -g sched          # visar nästa schemalagda väckning
pmset -g log | grep -i wake | tail   # historik över väckningar
```

## Stäng av läget
```bash
brew services stop sleepwatcher
sudo pmset schedule cancelall
```

## Ärliga nackdelar
- **Spin-up varje gång:** Docker/Skyvern/Chromium måste vakna → en del av
  bursten går åt till uppstart.
- **Långa formulär:** ett jobb som tar >burst-tiden fortsätter nästa väckning.
- **Mindre förutsägbart** än att bara hålla den vaken i clamshell.
- Väckning kräver ström eller tillräckligt batteri; en avstängd Mac kör inget.

**För de flesta:** använd clamshell-awake i [README.md](README.md) istället — locket
stängt, ser sovande ut, men jobbar stabilt och drar knappt någon ström när den
bara pollar.

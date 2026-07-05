# Nexus Session Connector

Logga in på en jobbportal (Workday, Teamtailor, …) i din vanliga webbläsare och
koppla sessionen till din Nexus-agent med **ett klick** — ingen Browserbase, ingen
copy-paste av cookies.

## Installera (engångs, ~1 min)

1. Öppna Chrome → gå till `chrome://extensions`
2. Slå på **Developer mode** (uppe till höger)
3. Klicka **Load unpacked** → välj mappen:
   `/Users/zina/OpenClaw-Controlled/ai-job-agent/nexus-connector`
4. Fäst tillägget (pusselbiten i verktygsfältet → nåla fast "Nexus Session Connector")

## Hämta din token (engångs)

1. I Nexus: **Profil → Inloggningar → Visa anslutningstoken** → kopiera
2. Klicka tilläggets ikon → klistra in token → **Spara token**

## Använd (per portal)

1. Logga in på portalen som vanligt (t.ex. Verisures Workday)
2. Klicka tilläggets ikon → **Koppla session**
3. Klart — agenten ansöker som du på den portalen, och alla väntande jobb där
   återköas automatiskt.

Inga lösenord lämnar din dator. Bara sessions-cookies för den aktuella sidan
skickas krypterat till ditt eget Nexus-konto. Du kan rotera token när som helst.

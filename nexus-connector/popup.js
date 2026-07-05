const APP_BASE = 'https://ai-job-agent-rouge.vercel.app';

const $ = (id) => document.getElementById(id);
function show(msg, ok) {
  const s = $('status');
  s.textContent = msg;
  s.className = ok ? 'ok' : 'err';
  s.style.display = 'block';
}

/** Registrable domain guess (last two labels) — enough for Workday/Teamtailor/etc. */
function registrable(hostname) {
  const parts = hostname.split('.');
  return parts.length <= 2 ? hostname : parts.slice(-2).join('.');
}

let currentHost = '';
async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  try {
    currentHost = new URL(tab.url).hostname;
    $('site').textContent = currentHost;
  } catch {
    $('site').textContent = 'Öppna en portal-flik först.';
  }
  const { token } = await chrome.storage.local.get('token');
  if (token) $('token').value = token;
}

$('save').addEventListener('click', async () => {
  const token = $('token').value.trim();
  if (!token.startsWith('nxc_')) return show('Ogiltig token (ska börja med nxc_).', false);
  await chrome.storage.local.set({ token });
  show('Token sparad. Du behöver inte klistra in igen.', true);
});

$('connect').addEventListener('click', async () => {
  const token = $('token').value.trim() || (await chrome.storage.local.get('token')).token;
  if (!token || !token.startsWith('nxc_')) return show('Klistra in din anslutningstoken först.', false);
  if (!currentHost) return show('Öppna portal-fliken där du är inloggad.', false);
  await chrome.storage.local.set({ token });

  const domain = registrable(currentHost);
  let cookies = [];
  try {
    // All cookies for the site + its subdomains (includes the httpOnly session).
    cookies = await chrome.cookies.getAll({ domain });
  } catch (e) {
    return show('Kunde inte läsa cookies: ' + e.message, false);
  }
  if (!cookies.length) return show('Inga cookies hittades — är du inloggad på sidan?', false);

  const payload = cookies.map((c) => ({
    name: c.name, value: c.value, domain: c.domain, path: c.path,
    secure: c.secure, httpOnly: c.httpOnly, sameSite: c.sameSite,
    expirationDate: c.expirationDate,
  }));

  show('Skickar ' + payload.length + ' cookies…', true);
  try {
    const res = await fetch(APP_BASE + '/api/apply/connector-import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, provider: domain, cookies: payload }),
    });
    const data = await res.json();
    if (data.success) {
      show('✅ Klart! Session sparad (' + data.saved + ' cookies)' + (data.requeued ? ', ' + data.requeued + ' jobb återköade.' : '.') + ' Agenten ansöker nu som du här.', true);
    } else {
      show('Fel: ' + (data.error || 'okänt'), false);
    }
  } catch (e) {
    show('Kunde inte nå Nexus: ' + e.message, false);
  }
});

init();

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import querystring from 'node:querystring';

const PORT = process.env.PORT || 3999;
// Test automation supplies a temporary directory so browser E2E runs never
// write fixtures or uploads into the repository checkout.
const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(process.cwd(), 'uploads');
const ALLOWED_UPLOADS = new Set(['.pdf', '.doc', '.docx', '.txt']);
const VALID_CREDENTIALS = { email: 'test@example.com', password: 'password' };
const MFA_CODE = '123456';

const sessions = new Map();
const applications = new Map();
const uploads = [];
const injection = {
  missingFields: false,
  slowLoading: false,
  domChanges: false,
  uploadFail: false,
  network: false,
  captcha: false,
  mfa: false,
};

function generateId() {
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
}

function parseCookies(req) {
  const raw = req.headers.cookie || '';
  const cookies = {};
  for (const part of raw.split(';')) {
    const [k, v] = part.trim().split('=');
    if (k) cookies[k] = v ?? '';
  }
  return cookies;
}

function getSession(req, res, setCookie = true) {
  const cookies = parseCookies(req);
  let sid = cookies['test-portal-session'];
  if (sid && sessions.has(sid)) return sessions.get(sid);
  sid = generateId();
  const session = { id: sid, profile: {}, apply: {}, createdAt: Date.now() };
  sessions.set(sid, session);
  if (setCookie) addCookie(res, `test-portal-session=${sid}; Path=/; HttpOnly; SameSite=Lax`);
  return session;
}

function addCookie(res, value) {
  const existing = res.getHeader('Set-Cookie') || [];
  const list = Array.isArray(existing) ? existing : [existing];
  res.setHeader('Set-Cookie', [...list, value]);
}

function parseQuery(req) {
  const [pathname, search] = req.url.split('?');
  return { pathname, query: querystring.parse(search || '') };
}

function collectBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function parseMultipart(buffer, boundary) {
  const result = { fields: {}, files: {} };
  const prefix = Buffer.from(`--${boundary}`);
  let i = buffer.indexOf(prefix);
  if (i === -1) return result;
  i += prefix.length;
  if (buffer[i] === 0x0d && buffer[i + 1] === 0x0a) i += 2;

  while (i < buffer.length) {
    const end = buffer.indexOf(prefix, i);
    if (end === -1) break;

    let partEnd = end;
    if (partEnd - i >= 2 && buffer[partEnd - 2] === 0x0d && buffer[partEnd - 1] === 0x0a) partEnd -= 2;
    const part = buffer.slice(i, partEnd);

    const headerEnd = part.indexOf('\r\n\r\n');
    if (headerEnd !== -1) {
      const header = part.slice(0, headerEnd).toString('utf-8');
      const body = part.slice(headerEnd + 4);
      const nameMatch = header.match(/name="([^"]+)"/);
      const filenameMatch = header.match(/filename="([^"]*)"/);
      const name = nameMatch ? nameMatch[1] : `field_${Object.keys(result.fields).length}`;

      if (filenameMatch) {
        const filename = filenameMatch[1];
        if (filename) result.files[name] = { filename, data: body };
      } else {
        result.fields[name] = body.toString('utf-8');
      }
    }

    i = end + prefix.length;
    if (i < buffer.length && buffer[i] === 0x2d && buffer[i + 1] === 0x2d) break;
    if (i < buffer.length && buffer[i] === 0x0d && buffer[i + 1] === 0x0a) i += 2;
  }

  return result;
}

async function getBody(req) {
  const contentType = req.headers['content-type'] || '';
  const buffer = await collectBody(req);

  if (contentType.includes('multipart/form-data')) {
    const boundaryMatch = contentType.match(/boundary=([^;]+)/);
    const boundary = boundaryMatch ? boundaryMatch[1].trim().replace(/^"|"$/g, '') : '';
    if (!boundary) return { fields: {}, files: {} };
    return parseMultipart(buffer, boundary);
  }

  if (contentType.includes('application/x-www-form-urlencoded')) {
    return { fields: querystring.parse(buffer.toString('utf-8')), files: {} };
  }

  return { fields: {}, files: {} };
}

function normaliseFields(fields) {
  const out = {};
  for (const [key, value] of Object.entries(fields)) {
    const normalized = key.replace(/-changed$/, '');
    if (out[normalized] === undefined) out[normalized] = value;
    else if (Array.isArray(out[normalized])) out[normalized] = out[normalized].concat(value);
    else out[normalized] = [out[normalized], value];
  }
  return out;
}

function normaliseFiles(files) {
  const out = {};
  for (const [key, value] of Object.entries(files)) {
    const normalized = key.replace(/-changed$/, '');
    out[normalized] = value;
  }
  return out;
}

function send(res, status, body, contentType = 'text/html') {
  res.writeHead(status, { 'Content-Type': contentType });
  res.end(body);
}

function json(res, data, status = 200) {
  send(res, status, JSON.stringify(data, null, 2), 'application/json');
}

function redirect(res, location) {
  res.writeHead(302, { Location: location });
  res.end();
}

function page(title, body, opts = {}) {
  const injectDom = opts.domChanges ? ' data-inject-dom-changes="1"' : '';
  const injectCaptcha = opts.captcha ? ' data-inject-captcha="1"' : '';
  const pageAttr = opts.page ? ` data-page="${opts.page}"` : '';
  const stepAttr = opts.step ? ` data-step="${opts.step}"` : '';
  const selectedSkills = opts.selectedSkills ? opts.selectedSkills.join(',') : '';
  const experienceData = opts.experience ? JSON.stringify(opts.experience) : '';
  const dataAttrs = [];
  if (selectedSkills) dataAttrs.push(`data-selected-skills="${selectedSkills}"`);
  if (experienceData) dataAttrs.push(`data-experience='${experienceData.replace(/'/g, "&#39;")}'`);
  const dataAttrString = dataAttrs.length ? ' ' + dataAttrs.join(' ') : '';

  const captchaHtml = opts.captcha ? '<div class="captcha" id="captcha"><p>Security check required</p><div class="captcha-placeholder">[CAPTCHA placeholder]</div></div>' : '';

  if (opts.captcha) injection.captcha = false;
  if (opts.domChanges) injection.domChanges = false;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title}</title>
  <link rel="stylesheet" href="/styles.css">
  <script src="/portal.js" defer></script>
</head>
<body${pageAttr}${stepAttr}${injectDom}${injectCaptcha}${dataAttrString}>
  <header>
    <nav>
      <a href="/login">Login</a>
      <a href="/profile">Profile</a>
      <a href="/apply">Apply</a>
    </nav>
  </header>
  <main>
    ${captchaHtml}${body}
  </main>
</body>
</html>`;
}

function getStatus(req, res) {
  json(res, {
    applications: Array.from(applications.values()),
    uploads,
    injections: { ...injection },
  });
}

function postInject(req, res, flag) {
  if (flag === 'reset') {
    injection.missingFields = false;
    injection.slowLoading = false;
    injection.domChanges = false;
    injection.uploadFail = false;
    injection.network = false;
    injection.captcha = false;
    injection.mfa = false;
    json(res, { ok: true, injections: { ...injection } });
  } else {
    injection[flag] = true;
    json(res, { ok: true, [flag]: true });
  }
}

function loginPage(req, res, session, error = '') {
  const mfaRequired = injection.mfa || req.query.mfa === '1';
  const mfaField = mfaRequired ? `<div class="field"><label for="mfaCode">MFA code</label><input type="text" id="mfaCode" name="mfaCode" inputmode="numeric" pattern="[0-9]*" autocomplete="one-time-code" required></div>` : '';
  const errorHtml = error ? `<div class="error">${error}</div>` : '';
  const body = `
    <h1>Login</h1>
    ${errorHtml}
    <form id="main-form" method="POST" action="/login${mfaRequired ? '?mfa=1' : ''}">
      <div class="field"><label for="email">Email</label><input type="email" id="email" name="email" required value="test@example.com"></div>
      <div class="field"><label for="password">Password</label><input type="password" id="password" name="password" required value="password"></div>
      ${mfaField}
      <button type="submit">Login</button>
    </form>
  `;
  send(res, 200, page('Login', body, { page: 'login', domChanges: injection.domChanges, captcha: injection.captcha }));
}

function handleLogin(req, res, session) {
  const body = normaliseFields(req.body.fields);
  const mfaRequired = injection.mfa || req.query.mfa === '1';
  if (body.email !== VALID_CREDENTIALS.email || body.password !== VALID_CREDENTIALS.password) {
    return loginPage(req, res, session, 'Invalid email or password.');
  }
  if (mfaRequired && body.mfaCode !== MFA_CODE) {
    return loginPage(req, res, session, 'Invalid MFA code.');
  }
  session.user = { email: body.email, loggedInAt: Date.now() };
  redirect(res, '/profile');
}

const isGuestMode = (req) => req.query.guest === 'true';

function requireLogin(req, res, session) {
  if (!session.user && !isGuestMode(req)) {
    redirect(res, '/login');
    return false;
  }
  return true;
}

function profilePage(req, res, session, message = '') {
  if (!requireLogin(req, res, session)) return;
  const p = session.profile || {};
  const msg = message ? `<div class="success">${message}</div>` : '';
  const body = `
    <h1>Profile</h1>
    ${msg}
    <form id="main-form" method="POST" action="/profile">
      <div class="field"><label for="name">Name</label><input type="text" id="name" name="name" value="${escapeHtml(p.name || '')}" required></div>
      <div class="field"><label for="email">Email</label><input type="email" id="email" name="email" value="${escapeHtml(p.email || '')}" required></div>
      <div class="field"><label for="phone">Phone</label><input type="tel" id="phone" name="phone" value="${escapeHtml(p.phone || '')}"></div>
      <div class="field"><label for="address">Address</label><textarea id="address" name="address">${escapeHtml(p.address || '')}</textarea></div>
      <button type="submit">Save</button>
    </form>
    <p><a href="/apply">Continue to application</a></p>
  `;
  send(res, 200, page('Profile', body, { page: 'profile', domChanges: injection.domChanges, captcha: injection.captcha }));
}

function handleProfile(req, res, session) {
  if (!requireLogin(req, res, session)) return;
  const body = normaliseFields(req.body.fields);
  session.profile = {
    name: body.name || '',
    email: body.email || '',
    phone: body.phone || '',
    address: body.address || '',
  };
  profilePage(req, res, session, 'Profile saved.');
}

function applyUrl(step, guest) {
  return guest ? `?step=${step}&guest=true` : `?step=${step}`;
}

function applyPage(req, res, session, error = '') {
  if (!requireLogin(req, res, session)) return;
  const step = parseInt(req.query.step || '1', 10);
  if (step < 1 || step > 5) return redirect(res, applyUrl(1, isGuestMode(req)));

  const a = session.apply || {};
  const personal = a.personal || {};
  const experience = a.experience || [];
  const education = a.education || {};
  const guest = isGuestMode(req);
  const guestQuery = guest ? '&guest=true' : '';
  const errorHtml = error ? `<div class="error">${error}</div>` : '';
  const progress = `<div class="progress" data-step="${step}">Step ${step} of 5</div>`;

  let form = '';
  if (step === 1) {
    form = `
      <h2>Personal information</h2>
      <form id="main-form" data-step="${step}" method="POST" action="/apply?step=1${guestQuery}">
      ${progress}
      ${errorHtml}
        <div class="field"><label for="firstName">First name *</label><input type="text" id="firstName" name="firstName" value="${escapeHtml(personal.firstName || '')}" required></div>
        <div class="field"><label for="lastName">Last name *</label><input type="text" id="lastName" name="lastName" value="${escapeHtml(personal.lastName || '')}" required></div>
        <div class="field"><label for="email">Email *</label><input type="email" id="email" name="email" value="${escapeHtml(personal.email || '')}" required></div>
        <div class="field"><label for="phone">Phone *</label><input type="tel" id="phone" name="phone" value="${escapeHtml(personal.phone || '')}" required></div>
        <div class="field"><label for="address">Address *</label><input type="text" id="address" name="address" value="${escapeHtml(personal.address || '')}" required></div>
        <div class="field"><label for="city">City *</label><input type="text" id="city" name="city" value="${escapeHtml(personal.city || '')}" required></div>
        <button type="submit">Continue</button>
      </form>
    `;
  } else if (step === 2) {
    const rows = experience.map((row, idx) => {
      const n = idx + 1;
      return `
        <div class="experience-row" data-index="${n}">
          <div class="field"><label>Employer *</label><input type="text" name="employer_${n}" value="${escapeHtml(row.employer || '')}" required></div>
          <div class="field"><label>Role *</label><input type="text" name="role_${n}" value="${escapeHtml(row.role || '')}" required></div>
          <div class="field"><label>Years *</label><input type="number" name="years_${n}" value="${escapeHtml(row.years || '')}" required></div>
          <div class="field"><label>Description</label><textarea name="description_${n}">${escapeHtml(row.description || '')}</textarea></div>
          <button type="button" class="remove-row">Remove</button>
        </div>
      `;
    }).join('');
    form = `
      <h2>Experience</h2>
      <form id="main-form" data-step="${step}" method="POST" action="/apply?step=2${guestQuery}">
      ${progress}
      ${errorHtml}
        <div id="experience-rows">${rows || '<div class="experience-row" data-index="1"><div class="field"><label>Employer *</label><input type="text" name="employer_1" required></div><div class="field"><label>Role *</label><input type="text" name="role_1" required></div><div class="field"><label>Years *</label><input type="number" name="years_1" required></div><div class="field"><label>Description</label><textarea name="description_1"></textarea></div><button type="button" class="remove-row">Remove</button></div>'}</div>
        <button type="button" id="add-experience">Add experience</button>
        <button type="submit">Continue</button>
      </form>
    `;
  } else if (step === 3) {
    form = `
      <h2>Education and skills</h2>
      <form id="main-form" data-step="${step}" method="POST" action="/apply?step=3${guestQuery}">
        <div class="field"><label for="degree">Degree *</label><input type="text" id="degree" name="degree" value="${escapeHtml(education.degree || '')}" required></div>
        <div class="field"><label for="school">School *</label><input type="text" id="school" name="school" value="${escapeHtml(education.school || '')}" required></div>
        <div class="field"><label for="graduationYear">Graduation year *</label><input type="number" id="graduationYear" name="graduationYear" value="${escapeHtml(education.graduationYear || '')}" required></div>
        <div class="field" id="skills-field">
          <label>Skills</label>
          <div id="skills-container"><p class="loading">Loading skills...</p></div>
        </div>
        <button type="submit">Continue</button>
      </form>
    `;
  } else if (step === 4) {
    const uploads = a.uploads || {};
    form = `
      <h2>Upload documents</h2>
      <form id="main-form" data-step="${step}" method="POST" action="/apply?step=4${guestQuery}" enctype="multipart/form-data">
        <div class="field"><label for="cv">CV * (.pdf, .doc, .docx, .txt)</label><input type="file" id="cv" name="cv" accept=".pdf,.doc,.docx,.txt" required></div>
        <p class="file-status">${uploads.cv ? `Uploaded: ${escapeHtml(uploads.cv)}` : ''}</p>
        <div class="field"><label for="cover">Cover letter</label><input type="file" id="cover" name="cover" accept=".pdf,.doc,.docx,.txt"></div>
        <p class="file-status">${uploads.cover ? `Uploaded: ${escapeHtml(uploads.cover)}` : ''}</p>
        <button type="submit">Continue</button>
      </form>
    `;
  } else {
    const p = a.personal || {};
    const exp = a.experience || [];
    const edu = a.education || {};
    const ups = a.uploads || {};
    form = `
      <h2>Review and submit</h2>
      <form id="main-form" data-step="${step}" method="POST" action="/apply?step=5${guestQuery}">
        <section class="review">
          <h3>Personal</h3>
          <p><strong>${escapeHtml(p.firstName || '')} ${escapeHtml(p.lastName || '')}</strong></p>
          <p>${escapeHtml(p.email || '')}</p>
          <p>${escapeHtml(p.phone || '')}</p>
          <p>${escapeHtml(p.address || '')}, ${escapeHtml(p.city || '')}</p>
        </section>
        <section class="review">
          <h3>Experience</h3>
          ${exp.length ? exp.map(e => `<p>${escapeHtml(e.role || '')} at ${escapeHtml(e.employer || '')} (${escapeHtml(e.years || '')} years)</p>`).join('') : '<p>No experience entered.</p>'}
        </section>
        <section class="review">
          <h3>Education</h3>
          <p>${escapeHtml(edu.degree || '')}, ${escapeHtml(edu.school || '')}, ${escapeHtml(edu.graduationYear || '')}</p>
          <p>Skills: ${Array.isArray(a.skills) ? a.skills.join(', ') : ''}</p>
        </section>
        <section class="review">
          <h3>Documents</h3>
          <p>CV: ${ups.cv ? escapeHtml(ups.cv) : '<span class="missing">Missing</span>'}</p>
          <p>Cover: ${ups.cover ? escapeHtml(ups.cover) : '<span class="missing">Not provided</span>'}</p>
        </section>
        <button type="submit">Submit application</button>
      </form>
    `;
  }

  send(res, 200, page('Apply', form, {
    page: 'apply',
    step: step.toString(),
    domChanges: injection.domChanges,
    captcha: injection.captcha,
    selectedSkills: a.skills || [],
    experience: experience,
  }));
}

function handleApply(req, res, session) {
  if (!requireLogin(req, res, session)) return;
  const step = parseInt(req.query.step || '1', 10);
  const guest = isGuestMode(req);
  if (step < 1 || step > 5) return redirect(res, applyUrl(1, guest));

  if (step !== 4 && injection.missingFields) {
    injection.missingFields = false;
    return applyPage(req, res, session, 'Missing required fields (injected).');
  }

  if (step === 4 && injection.uploadFail) {
    injection.uploadFail = false;
    return send(res, 500, 'Upload failed (injected).');
  }

  if (step === 4 && injection.missingFields) {
    injection.missingFields = false;
    return applyPage(req, res, session, 'Missing required fields (injected).');
  }

  if (step === 1) {
    const fields = normaliseFields(req.body.fields);
    const missing = [];
    for (const key of ['firstName', 'lastName', 'email', 'phone', 'address', 'city']) {
      if (!fields[key] || !String(fields[key]).trim()) missing.push(key);
    }
    if (missing.length) return applyPage(req, res, session, `Missing required fields: ${missing.join(', ')}`);
    session.apply = session.apply || {};
    session.apply.personal = {
      firstName: fields.firstName,
      lastName: fields.lastName,
      email: fields.email,
      phone: fields.phone,
      address: fields.address,
      city: fields.city,
    };
    return redirect(res, applyUrl(2, guest));
  }

  if (step === 2) {
    const fields = normaliseFields(req.body.fields);
    const experience = [];
    const keys = Object.keys(fields);
    const employerKeys = keys.filter(k => /^employer_\d+$/.test(k)).sort();
    for (const key of employerKeys) {
      const idx = key.split('_')[1];
      const employer = fields[`employer_${idx}`];
      const role = fields[`role_${idx}`];
      const years = fields[`years_${idx}`];
      if (!employer?.trim() || !role?.trim() || !years?.trim()) {
        return applyPage(req, res, session, 'All experience rows must include employer, role, and years.');
      }
      experience.push({
        employer: employer.trim(),
        role: role.trim(),
        years: years.trim(),
        description: fields[`description_${idx}`] || '',
      });
    }
    session.apply = session.apply || {};
    session.apply.experience = experience;
    return redirect(res, applyUrl(3, guest));
  }

  if (step === 3) {
    const fields = normaliseFields(req.body.fields);
    const missing = [];
    for (const key of ['degree', 'school', 'graduationYear']) {
      if (!fields[key] || !String(fields[key]).trim()) missing.push(key);
    }
    if (missing.length) return applyPage(req, res, session, `Missing required fields: ${missing.join(', ')}`);
    session.apply = session.apply || {};
    session.apply.education = {
      degree: fields.degree,
      school: fields.school,
      graduationYear: fields.graduationYear,
    };
    session.apply.skills = Array.isArray(fields.skills) ? fields.skills : (fields.skills ? [fields.skills] : []);
    return redirect(res, applyUrl(4, guest));
  }

  if (step === 4) {
    if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });
    const files = normaliseFiles(req.body.files);
    const saved = {};

    if (!files.cv || !files.cv.filename) {
      return applyPage(req, res, session, 'CV is required.');
    }

    for (const [field, file] of Object.entries(files)) {
      if (!file || !file.filename) continue;
      const ext = path.extname(file.filename).toLowerCase();
      if (!ALLOWED_UPLOADS.has(ext)) {
        return applyPage(req, res, session, `Invalid file type: ${file.filename}`);
      }
      const safeName = `${session.id}-${field}-${Date.now()}${ext}`;
      const filePath = path.join(UPLOAD_DIR, safeName);
      fs.writeFileSync(filePath, file.data);
      saved[field] = file.filename;
      uploads.push({
        applicationId: null,
        sessionId: session.id,
        field,
        originalName: file.filename,
        savedName: safeName,
        path: filePath,
        size: file.data.length,
        timestamp: Date.now(),
      });
    }

    if (!saved.cv) {
      return applyPage(req, res, session, 'CV upload failed.');
    }

    session.apply = session.apply || {};
    session.apply.uploads = saved;
    return redirect(res, applyUrl(5, guest));
  }

  if (step === 5) {
    const a = session.apply || {};
    const missing = [];
    if (!a.personal || !a.personal.firstName?.trim()) missing.push('firstName');
    if (!a.personal || !a.personal.lastName?.trim()) missing.push('lastName');
    if (!a.personal || !a.personal.email?.trim()) missing.push('email');
    if (!a.personal || !a.personal.phone?.trim()) missing.push('phone');
    if (!a.personal || !a.personal.address?.trim()) missing.push('address');
    if (!a.personal || !a.personal.city?.trim()) missing.push('city');
    if (!a.education || !a.education.degree?.trim()) missing.push('degree');
    if (!a.education || !a.education.school?.trim()) missing.push('school');
    if (!a.education || !a.education.graduationYear?.trim()) missing.push('graduationYear');
    if (!a.experience?.length) missing.push('experience');
    if (!a.uploads || !a.uploads.cv) missing.push('cv');
    if (missing.length) return applyPage(req, res, session, `Missing required fields or uploads: ${missing.join(', ')}`);

    const applicationId = generateId();
    const application = { ...a, applicationId, sessionId: session.id, submittedAt: new Date().toISOString() };
    applications.set(applicationId, application);
    for (const up of uploads) {
      if (up.sessionId === session.id && up.applicationId === null) up.applicationId = applicationId;
    }
    session.apply = {};
    return redirect(res, `/confirmation?applicationId=${applicationId}`);
  }
}

function confirmationPage(req, res) {
  const applicationId = req.query.applicationId || '';
  const body = `
    <h1>Confirmation</h1>
    <p class="success">Thank you, your application has been received.</p>
    <p>Application ID: <strong>${escapeHtml(applicationId)}</strong></p>
    <p><a href="/apply">Submit another application</a></p>
  `;
  send(res, 200, page('Confirmation', body, { page: 'confirmation', domChanges: injection.domChanges, captcha: injection.captcha }));
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function serveStatic(req, res, filePath, contentType) {
  try {
    const data = await fs.promises.readFile(filePath);
    send(res, 200, data, contentType);
  } catch (_err) {
    void _err;
    send(res, 404, 'Not found');
  }
}

function handleRequest(req, res) {
  const { pathname, query } = parseQuery(req);
  req.query = query;
  req.pathname = pathname;

  const handle = async () => {
    if (injection.network && req.method === 'GET') {
      injection.network = false;
      return send(res, 503, 'Service unavailable (injected).');
    }

    if (injection.slowLoading && req.method === 'GET') {
      injection.slowLoading = false;
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }

    if (pathname === '/styles.css') return serveStatic(req, res, path.join(process.cwd(), 'styles.css'), 'text/css');
    if (pathname === '/portal.js') return serveStatic(req, res, path.join(process.cwd(), 'portal.js'), 'application/javascript');
    if (pathname === '/api/skills') return getSkills(req, res);

    if (pathname === '/admin/status' && req.method === 'GET') {
      return getStatus(req, res);
    }

    if (pathname.startsWith('/admin/inject/') && req.method === 'POST') {
      const rawFlag = pathname.replace('/admin/inject/', '');
      if (rawFlag === 'reset') return postInject(req, res, 'reset');
      const camelFlag = rawFlag.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      if (injection.hasOwnProperty(camelFlag)) return postInject(req, res, camelFlag);
      return send(res, 404, 'Unknown injection');
    }

    const session = getSession(req, res);
    req.session = session;

    if (req.method === 'POST') {
      req.body = await getBody(req);
    }

    if (pathname === '/login') {
      if (req.method === 'GET') return loginPage(req, res, session);
      if (req.method === 'POST') return handleLogin(req, res, session);
    }

    if (pathname === '/profile') {
      if (req.method === 'GET') return profilePage(req, res, session);
      if (req.method === 'POST') return handleProfile(req, res, session);
    }

    if (pathname === '/apply') {
      if (req.method === 'GET') return applyPage(req, res, session);
      if (req.method === 'POST') return handleApply(req, res, session);
    }

    if (pathname === '/confirmation') return confirmationPage(req, res);

    if (pathname === '/') return redirect(res, '/login');

    return send(res, 404, 'Not found');
  };

  handle().catch((err) => {
    console.error(err);
    send(res, 500, 'Internal server error');
  });
}

function getSkills(req, res) {
  const delay = Math.floor(Math.random() * 500) + 300;
  setTimeout(() => {
    json(res, ['JavaScript', 'TypeScript', 'Python', 'Go', 'Rust', 'React', 'Node.js', 'SQL', 'Docker', 'Kubernetes', 'AWS', 'GCP', 'Communication', 'Leadership', 'Problem Solving']);
  }, delay);
}

if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });

http.createServer(handleRequest).listen(PORT, () => {
  console.log(`Test portal running at http://localhost:${PORT}`);
});

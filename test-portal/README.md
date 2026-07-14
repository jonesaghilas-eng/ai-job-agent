# Test Portal

A standalone, dependency-free Node.js HTTP server that simulates a multi-step job application portal for controlled browser validation.

## Usage

```bash
npm run start   # start server on default port 3999
npm run dev     # start with hot reload (node --watch)
```

Set the `PORT` environment variable to change the port:

```bash
PORT=4000 npm run start
```

## Default credentials

- **URL:** http://localhost:3999
- **Email:** `test@example.com`
- **Password:** `password`
- **MFA code (when injected):** `123456`

## Endpoints

| Path | Description |
|------|-------------|
| `/login` | Login form with optional MFA |
| `/profile` | Pre-filled profile with save |
| `/apply` | Multi-page application (steps 1-5) |
| `/apply?step=1` | Personal info |
| `/apply?step=2` | Experience (dynamic add/remove rows) |
| `/apply?step=3` | Education and skills (async skill list) |
| `/apply?step=4` | CV and cover letter upload |
| `/apply?step=5` | Review and submit |
| `/confirmation?applicationId=xxx` | Success page |
| `/styles.css` | Stylesheet |
| `/portal.js` | Dynamic JavaScript |
| `/api/skills` | Skill list endpoint (with simulated delay) |
| `/admin/inject/missing-fields` | Force validation errors on next submit |
| `/admin/inject/slow-loading` | Delay next page load by 3s |
| `/admin/inject/dom-changes` | Change field IDs/names after 1s on next page load |
| `/admin/inject/upload-fail` | Make next upload return 500 |
| `/admin/inject/network` | Make next page load return 503 once |
| `/admin/inject/captcha` | Insert CAPTCHA placeholder on next page load |
| `/admin/inject/mfa` | Require MFA on login |
| `/admin/inject/reset` | Clear all injection flags |
| `/admin/status` | JSON state of applications, uploads, and injection flags |

## Manual verification

```bash
# Start the server
npm run start

# Check login
curl -I http://localhost:3999/login

# Inject missing fields
curl -X POST http://localhost:3999/admin/inject/missing-fields

# Submit empty apply step 1
curl -X POST -d '' http://localhost:3999/apply?step=1

# Reset injections
curl -X POST http://localhost:3999/admin/inject/reset
```

Uploads are saved to `uploads/` and ignored by git.

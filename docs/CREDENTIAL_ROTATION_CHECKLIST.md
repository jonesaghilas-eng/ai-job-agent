# Credential Rotation Checklist

This checklist covers every credential and key referenced in `.env.example` and `worker/.env.example`. Rotate or replace them before using Nexus in production. No credentials are rotated automatically here.

## Legend

- **Must be rotated before production** — these secrets grant access to paid APIs, cloud providers, or sensitive data. Any value that ever existed in `.env.local`, `worker/.env`, or runtime files before installation must be replaced.
- **Used in staging** — public identifiers or non-secret configuration values that may be checked into staging but should still be reviewed before production.
- **Optional for local-only** — only needed for specific local integrations; can be left unset if the feature is not used.

## Provider API keys

| Credential | Source files | Rotation status |
|------------|--------------|-----------------|
| **OpenRouter API key** (`OPENROUTER_API_KEY`) | `.env.example`, `mac-app/migrate-secrets-to-keychain.sh` | Must be rotated before production |
| **OpenAI API key** (`OPENAI_API_KEY`) | `.env.example`, `mac-app/migrate-secrets-to-keychain.sh` | Must be rotated before production |
| **AI Gateway API key** (`AI_GATEWAY_API_KEY`) | `.env.example`, `mac-app/migrate-secrets-to-keychain.sh` | Must be rotated before production |
| **Stagehand LLM API key** (`STAGEHAND_LLM_API_KEY`) | `worker/.env.example` | Must be rotated before production (if used) |
| **Stagehand LLM base URL** (`STAGEHAND_LLM_BASE_URL`) | `worker/.env.example` | Optional for local-only |

## Browser / agent cloud keys

| Credential | Source files | Rotation status |
|------------|--------------|-----------------|
| **Skyvern API key** (`SKYVERN_API_KEY`) | `.env.example`, `worker/.env.example`, `mac-app/migrate-secrets-to-keychain.sh` | Must be rotated before production |
| **Skyvern base URL** (`SKYVERN_BASE_URL`) | `worker/.env.example` | Optional for local-only (public endpoint) |
| **Browserbase API key** (`BROWSERBASE_API_KEY`) | `.env.example`, `worker/.env.example`, `mac-app/migrate-secrets-to-keychain.sh` | Must be rotated before production |
| **Browserbase project ID** (`BROWSERBASE_PROJECT_ID`) | `.env.example`, `worker/.env.example` | Used in staging (public identifier) |
| **Browserbase context ID** (`BROWSERBASE_CONTEXT_ID`) | `worker/.env.example` | Optional for local-only (generated context) |

## Gmail OAuth

| Credential | Source files | Rotation status |
|------------|--------------|-----------------|
| **Gmail OAuth client ID** (`GOOGLE_CLIENT_ID`) | `.env.example` | Used in staging (public identifier) |
| **Gmail OAuth client secret** (`GOOGLE_CLIENT_SECRET`) | `.env.example`, `mac-app/migrate-secrets-to-keychain.sh` | Must be rotated before production |
| **Gmail refresh token** (`gmail_refresh_token`) | Stored encrypted in `User` table | Must be rotated before production if the database or key is leaked |

## Notifications

| Credential | Source files | Rotation status |
|------------|--------------|-----------------|
| **Telegram bot token** (`TELEGRAM_BOT_TOKEN`) | `.env.example` | Must be rotated before production (if Telegram is used) |
| **Resend API key** (`RESEND_API_KEY`) | `.env.example` | Must be rotated before production (if email apply is used) |
| **Notify webhook URL** (`NOTIFY_WEBHOOK_URL`) | `.env.example` | Optional for local-only (rotate if the URL contains a secret token) |

## Worker / app secrets

| Credential | Source files | Rotation status |
|------------|--------------|-----------------|
| **Worker shared secret** (`WORKER_SECRET`) | `.env.example` (commented), `mac-app/migrate-secrets-to-keychain.sh` | Must be rotated before production |
| **App encryption key** (`APP_ENCRYPTION_KEY`) | `.env.example` (commented), `mac-app/migrate-secrets-to-keychain.sh` | Must be rotated before production; existing encrypted data must be re-encrypted after rotation |

## External sources

| Credential | Source files | Rotation status |
|------------|--------------|-----------------|
| **Adzuna app ID** (`ADZUNA_APP_ID`) | `.env.example` | Used in staging (public identifier) |
| **Adzuna app key** (`ADZUNA_APP_KEY`) | `.env.example` | Must be rotated before production (if Adzuna is used) |

## General rotation steps

1. Revoke the old credential at the provider.
2. Generate a new credential.
3. Update macOS Keychain (preferred) or `.env.local` / `worker/.env` with the new value.
4. Run `mac-app/migrate-secrets-to-keychain.sh` to move secrets from `.env` files to Keychain.
5. Remove any plaintext `.env` files from the working tree.
6. Verify that `git ls-files | grep -E '\.env|secret|token'` returns nothing.
7. Restart the local stack.

## Secrets currently managed by Keychain

Service name in Keychain: `com.nexus.desktop.secret`.

- `WORKER_SECRET`
- `APP_ENCRYPTION_KEY`
- `GOOGLE_CLIENT_SECRET`
- `AI_GATEWAY_API_KEY`
- `OPENROUTER_API_KEY`
- `BROWSERBASE_API_KEY`
- `OPENAI_API_KEY`
- `SKYVERN_API_KEY`

## Hardcoded local identity (removed)

The following hardcoded values have been removed from the source and scripts:

- `jonesaghilas@gmail.com` / `Jones Dabbab` in `lib/local-mode.ts`
- `jones.aghilas@gmail.com` / `Jones Dabbab` in `mac-app/run-local-stack.sh`
- `jones.aghilas@gmail.com` / `Jones Dabbab` in `mac-app/nexus-desktop-service.sh`
- `jonesaghilas@gmail.com` / `Jones Dabbab` in `components/app/user-menu.tsx`
- `/Users/zina` in `mac-app/com.nexus.agent-cron.plist`

Set `NEXUS_LOCAL_USER_EMAIL` and `NEXUS_LOCAL_USER_NAME` in `.env.local` (or in the launchd environment) before running the app.

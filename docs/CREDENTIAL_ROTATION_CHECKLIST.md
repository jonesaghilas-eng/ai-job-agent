# Credential Rotation Checklist

This checklist covers the credentials that have been exposed in the working tree or hardcoded in the codebase. Rotate them before using Nexus in production.

## Exposed credentials

1. **OpenRouter API key**
   - Previously located in `.env.local` (now removed).
   - Rotate at: https://openrouter.ai/keys
   - After rotation, store the new key in macOS Keychain via `mac-app/migrate-secrets-to-keychain.sh` or set it in `.env.local` (not committed).

2. **Skyvern API key (JWT)**
   - Previously located in `worker/.env` (now removed).
   - Rotate at: https://skyvern.com/ or your local Skyvern instance.
   - After rotation, store the new key in macOS Keychain or set it in `worker/.env` (not committed).
   - Note: Skyvern is disabled by default (`SKYVERN_ENABLED=false` in `worker/.env.example`). Only enable it if you run a local Skyvern stack.

## Hardcoded local identity (removed)

The following hardcoded values have been removed from the source and scripts:

- `jonesaghilas@gmail.com` / `Jones Dabbab` in `lib/local-mode.ts`
- `jones.aghilas@gmail.com` / `Jones Dabbab` in `mac-app/run-local-stack.sh`
- `jones.aghilas@gmail.com` / `Jones Dabbab` in `mac-app/nexus-desktop-service.sh`
- `jonesaghilas@gmail.com` / `Jones Dabbab` in `components/app/user-menu.tsx`
- `/Users/zina` in `mac-app/com.nexus.agent-cron.plist`

Set `NEXUS_LOCAL_USER_EMAIL` and `NEXUS_LOCAL_USER_NAME` in `.env.local` (or in the launchd environment) before running the app.

## General rotation steps

1. Revoke the old credential at the provider.
2. Generate a new credential.
3. Update macOS Keychain (preferred) or `.env.local` / `worker/.env` with the new value.
4. Run `mac-app/migrate-secrets-to-keychain.sh` to move secrets from `.env` files to Keychain.
5. Remove any plaintext `.env` files from the working tree.
6. Verify that `git ls-files | grep -E '\.env|secret|token'` returns nothing.
7. Restart the local stack.

## Secrets currently managed by Keychain

- `WORKER_SECRET`
- `APP_ENCRYPTION_KEY`
- `GOOGLE_CLIENT_SECRET`
- `AI_GATEWAY_API_KEY`
- `OPENROUTER_API_KEY`
- `BROWSERBASE_API_KEY`
- `OPENAI_API_KEY`
- `SKYVERN_API_KEY`

Service name in Keychain: `com.nexus.desktop.secret`.

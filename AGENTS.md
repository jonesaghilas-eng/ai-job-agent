<!-- BEGIN:nextjs-agent-rules -->
# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.
<!-- END:nextjs-agent-rules -->

<!-- BEGIN:macos-desktop-only -->
# This is a macOS desktop app — NOT a Vercel deployment

Nexus runs **entirely on the user's Mac**. The Next.js app is embedded in a
SwiftUI shell (`mac-app/`) and served from `127.0.0.1:3210` via `launchd`.

- **Never** add Vercel config (`vercel.json`, `.vercelignore`, `VERCEL_ENV`
  checks, Vercel Cron). Scheduling is handled by `launchd`
  (`mac-app/com.nexus.agent-cron.plist`).
- **Never** suggest deploying to Vercel, Railway, Fly.io, or any cloud. The
  app, worker, and database all run locally.
- Non-secret runtime settings live in `.nexus-data/runtime.env`. Secrets are
  loaded from macOS Keychain service `com.nexus.desktop.secret` by
  `mac-app/load-keychain-secrets.sh`.
- The build script is `mac-app/run-local-stack.sh` — it builds into
  `.next-local/` with `NEXUS_LOCAL_MODE=true` and starts the local server.
- `NEXUS_LOCAL_MODE=true` is the only deployment mode. Cloud auth is
  short-circuited; the local user is resolved by `lib/auth.ts` via
  `LOCAL_USER_EMAIL`.
- If you see stale references to Vercel/Supabase/Railway in comments or docs,
  treat them as legacy and prefer the local equivalents.
- The system of record is `.nexus-data/nexus-v3.db` (SQLite WAL). PostgreSQL
  files exist only for recovery/import and must not be reintroduced at runtime.
- SEARCH and APPLY are created through `/api/v1/commands`; do not add a second
  scheduler or workflow engine.
<!-- END:macos-desktop-only -->

<!-- BEGIN:openrouter-local-agent-rules -->
# Local agent cost/quality routing

- OpenRouter DeepSeek V4 Flash is the only normal model for search, scoring,
  strategy, cover letters, and Stagehand DOM work.
- Vision is an explicit escalation after a documented browser failure. The
  pinned default is `qwen/qwen3-vl-8b-instruct`; it must reserve budget before
  the call and may never be silently replaced by a more expensive model.
- Skyvern is a pinned local, on-demand fallback using SQLite. It must attach to
  the same paused Stagehand CDP session, run exclusively, and stop after idle.
- Do not add automatic provider/model fallback lists. A missing key, exhausted
  budget, or unavailable model is a visible degraded state.
<!-- END:openrouter-local-agent-rules -->

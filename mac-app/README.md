# Nexus Desktop

Nexus Desktop is the local-first runtime for this repository. It opens the same
Next/React interface as the web app, but runs it on this Mac with a private
Postgres database, a local worker and the local Skyvern fallback.

## What runs locally

- `Nexus.app`: native macOS shell with the full Nexus UI.
- `127.0.0.1:3210`: the existing Next.js UI and API routes.
- `127.0.0.1:54329`: private Postgres, bound only to this Mac.
- Stagehand, Chromium and Skyvern: local browser automation.
- Local single-user auth: no Supabase Auth call is made in desktop mode.

The local database and encryption secrets live in `.nexus-local/`, which is
ignored by Git. The desktop runtime creates them on first launch.

## Start

```bash
./script/build_and_run.sh
```

The first launch starts Docker Postgres, creates the local schema and installs a
private `launchd` service for the local UI/worker. That service restarts the
pair if either process exits and continues while the display is asleep. Logs are
available in `.nexus-local/` from the app's **Diagnostik** button.

## Mobile

The interface is also installable as a PWA through the web deployment. A Mac-only
database is not reachable from a phone away from home, so mobile access to the
same local data needs a secure private-network step (for example Tailscale) plus
a deliberate sync/migration flow. That is intentionally separate from this
desktop bootstrap to avoid splitting or overwriting application history.
# Import existing Nexus data

The local app does not touch or delete Supabase data. To carry your own history
over, copy `mac-app/supabase-source.env.example` to the ignored file
`.nexus-local/supabase-source.env`, then add the Supabase **direct** connection
string as `DATABASE_URL=...` and run:

```bash
./mac-app/migrate-cloud-data.sh
```

The importer reads `jonesaghilas@gmail.com` and its Gmail dot alias
`jones.aghilas@gmail.com`, merges those aliases into local
`jonesaghilas@gmail.com`, preserves job IDs and reports counts to
`.nexus-local/migration-report.json`. Other accounts remain separate unless
`NEXUS_MIGRATION_EMAILS` explicitly includes them.
It is safe to rerun. To restore encrypted API keys, Gmail refresh tokens and
browser cookies too, include the source `APP_ENCRYPTION_KEY` in the same ignored
file; the import copies it only to the local runtime secret file.

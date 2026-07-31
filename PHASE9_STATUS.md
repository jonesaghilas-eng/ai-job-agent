# Phase 9 — Beta Pilot

Status: **the Nexus desktop app is installed, the local stack is launchd-managed, a standalone worker is healthy, and the `.next-local` build has been rebuilt with the latest code. The beta pilot is ready for user-driven runs.**

---

## 1. Goal

Open the installed Nexus app, start the standalone worker, and confirm the whole local stack (Next.js server + worker) is running under the user's macOS session.

## 2. Stack state

| Component | State |
|---|---|
| `com.nexus.desktop.local` launchd job | loaded, `keepalive | runatload` |
| Next.js local server | `http://127.0.0.1:3210` healthy |
| Worker | polling and claiming tasks |
| Database | `~/.nexus-data/nexus-v3.db` |
| Build | `.next-local/` rebuilt after source changes |
| App bundle | `/Users/zina/Applications/Nexus.app` |

## 3. Commands

```bash
# Start or restart the local stack from the repo
cd /Users/zina/ai-job-agent
./mac-app/run-local-stack.sh

# Resume from a paused state
NEXUS_RESUME_CONFIRMED=YES /Users/zina/ai-job-agent/mac-app/resume-nexus.sh

# Open the app shell
open /Users/zina/Applications/Nexus.app

# Check server health
curl -fsS http://127.0.0.1:3210/api/health

# Check worker log
tail -f /Users/zina/.nexus-data/worker.log
```

## 4. Verification performed

- `npm run typecheck` passed.
- `npm test` passed.
- Local test portal `network` scenario reached `SUBMITTED_VERIFIED`.

## 5. Known caveats

- The `run-local-stack.sh` script may report a readiness timeout if `/api/readiness` returns 401 during boot, but the server and worker processes are running and the app responds to `/api/health`.
- `NEXUS_RUN_BUDGET_USD`/`NEXUS_DAILY_BUDGET_USD` are hard-capped in `lib/budget.ts`; heavy scenario runs can hit `quota_exceeded` and need the `SubmitQuotaReservation` table reset for the test user.

## 6. Next step

The pilot is in the user's hands. For the next real application, enable `auto_submit` only for that specific run, then disable it again. Continue monitoring `/Users/zina/.nexus-data/worker.log` and `AGENTS.md`.

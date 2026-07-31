# Nexus production readiness

Last verified: 2026-07-30
Target: single-user macOS beta, followed by external v1 release

## Current state

The single-user product is operational as a local macOS beta. The packaged
native shell, API, worker, scheduler, database migrations, backup/readiness
checks and authenticated WebKit data flow have been exercised together from the
standalone artifact. The real runtime remains fail-closed behind the global
pause file while external release evidence is collected. Stagehand and local
Skyvern are prepare-only; only the deterministic Nexus commit path can consume
a bound, single-use `FINAL_SUBMIT` grant.

The assembled validation app contains its own pinned arm64 Node, Python, uv,
Playwright Chromium and hash-locked offline Skyvern wheelhouse. It does not
contain a database, browser profile, uploaded document, `.env` file or reusable
credential. `--assemble-only` artifacts are ad-hoc signed and deliberately
marked `NOT_FOR_DISTRIBUTION`.

## Verified automated gates

- Application tests: 518 passed, including a disposable headless-browser E2E
  through the local test portal (login, profile, multi-step form, asynchronous
  field update, host-side document upload, exactly-one confirmation, CAPTCHA
  and MFA human gates, and transient-network recovery without a submission).
- The opt-in live scenario runner loads its database only after its target has
  passed the live-database guard, and it can terminate only its own worker PID.
- The cleanup, supervised-confirmation and explicit model-budget pilot tools
  follow the same database bootstrap rule; the confirmation tool is likewise
  limited to its own worker PID.
- Worker tests: 81 passed.
- Application and worker TypeScript checks passed.
- ESLint passed.
- Worker auth/submit smoke test passed.
- Swift release build passed.
- The installed packaged app was started through LaunchServices against a
  separate state directory and loopback port. It created a schema-matching
  control plane while a pre-existing pause marker kept `automationReady=false`;
  its test launchd services and port were then removed without affecting the
  real local runtime.
- Google OAuth uses the canonical Nexus callback
  `http://localhost:3210/api/v1/auth/google/callback`; the configured client
  passed the redirect-URI preflight. A Keychain-authenticated, explicitly
  selected existing profile can now start a PKCE reauthentication before a web
  session exists. Gmail grants still require an active selected-profile session.
- The existing Gmail connection is marked expired after a safe token-refresh
  probe returned `unauthorized_client`. Reconnect Gmail through the selected
  Nexus profile before treating email verification as ready; the probe did not
  read or send email.
- Source hygiene and `git diff --check` passed.
- The direct high-severity Next.js advisory was remediated by locking Next to
  16.2.12. Prisma and `@prisma/client` are pinned to 7.9.1; migrations,
  backup and the full automated suite passed with that update, and
  `npm audit --omit=dev` reports zero production findings.
- CodeRabbit final review reported zero findings.
- The assembled app passed deep code-signature, architecture, entitlement,
  runtime-tree, binary checksum, migration identity and dependency identity
  verification.
- The local, hash-pinned Skyvern runtime was started with its Keychain-loaded
  loopback credential, passed its authenticated wrapper readiness attestation,
  and completed its managed idle shutdown (TERM → wait → KILL fallback). The
  probe created no browser task, model call or application. Its macOS memory
  guard uses both a hard free-memory floor and the OS memory-pressure signal;
  a malformed or unavailable signal remains fail-closed.

These checks use disposable data and browser profiles. CI must never send a
real application.

## Remaining beta-completion work

The local control plane and deterministic submission boundary are tested, but
the following capabilities are intentionally not represented as complete
unattended automation yet:

1. Stagehand and Skyvern may inspect and return a prepare result through the
   broker, but host-side execution of a proposed non-secret field mapping still
   needs a real-portal E2E proof before it can be relied on for form repair.
   Final submit remains exclusively owned by `SubmitExecutor`.
2. Test real ATS flows end-to-end (login, fact-based field fill, document
   upload, commit, verification, cancellation and restart recovery) against
   supported sandbox portals. The local browser E2E proves Nexus's disposable
   portal harness only; it does not prove those real browser/provider
   interactions.
3. Exercise the remaining policy limits under real browser race and restart
   conditions: Stockholm day rollover and origin allow-list compatibility with
   ATS authentication/CDN paths. Installation-wide browser fencing and
   cumulative vision-spend enforcement have SQLite integration coverage.
4. Complete the user-selected Google reauthentication in the desktop UI and
   reconnect Gmail, and optionally bind Telegram to that same profile. Gmail capability grants,
   Telegram pairing and profile facts must remain tenant-bound; the application
   must never fabricate them or silently link one profile to another.

## Beta boundary and required external release gates

The local beta does not require Developer ID, notarization, a 72-hour soak or a
seven-day live pilot. Those items are intentionally deferred; this does not
authorize public distribution or unattended real submissions.

The following are release evidence or external credentials, not missing
application code:

1. Review the intentional working-tree changes, create a clean cryptographically
   signed release commit and tag it.
2. Supply a valid Developer ID Application identity and a configured notarization
   Keychain profile; run `mac-app/package-release.sh --release`.
3. Verify the generated ZIP checksum, Apple notarization ticket, stapling and
   Gatekeeper acceptance with `mac-app/verify-release-artifact.sh --distribution`.
4. Run the required 72-hour fault/soak test without a P0/P1 finding.
5. Complete the seven-day controlled pilot in order:
   test portal, real-portal prepare-only, supervised submit, then opt-in autonomy.
6. Record the ATS sandbox matrix for Workday, Teamtailor, Greenhouse/Lever and a
   generic portal. Any unsupported action-interception path stays disabled.
7. Confirm that 100% of pilot `VERIFIED` submissions have qualifying host
   evidence and that there are zero unauthorized, fabricated or duplicate
   submissions.

The global pause/kill switch must remain in place until these gates are signed
off. CAPTCHA, BankID, 2FA and missing truthful facts remain isolated human
waitpoints and are never bypassed.

Stagehand is consequently disabled by default in the desktop runtime. A
reviewed pilot must set its explicit local opt-in before Stagehand can run; it
remains prepare-only in every mode. Skyvern remains separately disabled by
default and cannot use an external endpoint.

## Tracked dependency note

The 2026-07-30 production dependency audit reports zero findings after the
Prisma 7.9.1 update. The full development graph still reports advisories in
the ESLint toolchain; those tools are not shipped in the standalone runtime.
Do not use `npm audit fix --force` to change the lint toolchain. Reassess it
when Next's supported ESLint integration has a non-breaking remediation.

## Release commands

Validation artifact:

```sh
NEXUS_UV_SOURCE=/path/to/pinned/uv \
  ./mac-app/package-release.sh --assemble-only

./mac-app/verify-release-artifact.sh --assemble-only \
  ./mac-app/dist/release/Nexus.app
```

Distribution release, only from a clean signed commit:

```sh
DEVELOPER_ID_APPLICATION="Developer ID Application: …" \
NEXUS_NOTARY_KEYCHAIN_PROFILE="nexus-notary" \
NEXUS_UV_SOURCE=/path/to/pinned/uv \
  ./mac-app/package-release.sh --release

./mac-app/verify-release-artifact.sh --distribution \
  ./mac-app/dist/release/Nexus.app \
  ./mac-app/dist/release/Nexus.zip
```

# Nexus production readiness

Last verified: 2026-07-20  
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

- Application tests: 451 passed.
- Worker tests: 78 passed.
- Application and worker TypeScript checks passed.
- ESLint passed.
- Worker auth/submit smoke test passed.
- Swift release build passed.
- Final isolated packaged-app verification passed with sourcing, Stagehand and
  Skyvern explicitly disabled: API health was green, every readiness check was
  green, and native WebKit received HTTP 200 for `/applications`,
  `/api/session` and `/api/local/system`.
- Source hygiene and `git diff --check` passed.
- Root npm audit reports zero vulnerabilities. The worker audit has no
  high/critical findings; see the tracked low-risk dependency note below.
- CodeRabbit final review reported zero findings.
- The assembled app passed deep code-signature, architecture, entitlement,
  runtime-tree, binary checksum, migration identity and dependency identity
  verification.

These checks use disposable data and browser profiles. CI must never send a
real application.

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

## Tracked low-risk dependency note

`npm audit` currently reports 19 low-severity resource-consumption advisories
through Stagehand 3.6.0's exact AI-SDK transitive versions. npm offers no
compatible remediation; `--force` would replace the DeepSeek provider with a
breaking major version. Nexus already constrains model spend, steps, deadlines,
abort handling and concurrency, which limits the advisory's impact. Recheck the
Stagehand release before the pilot and either upgrade with the full Stagehand
security suite passing or record a time-bounded release exception. Never use
`npm audit fix --force` without that compatibility validation.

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

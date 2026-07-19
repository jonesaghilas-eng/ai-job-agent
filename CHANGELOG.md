# Ändringslogg

## [0.1.0] — 2026-07-19

### Tillagt
- **Säkerhetskärna**: BrowserActionBroker, SubmitExecutor, SideEffectGrant-system
- **Stagehand prepare-only**: Inga full_apply-genvägar; alla actions går via brokern
- **Skyvern action-adapter**: Alla Skyvern-actions valideras av brokern
- **Lease/fence**: Worker-ID, lease, fence-token krävs för submit
- **Desktop-autentisering**: Keychain-baserad session med CSRF-skydd
- **Tillståndsmaskiner**: SubmissionIntent (42 övergångar), ApplyTask (152), Mission (29)
- **ExternalAgentRun**: Heartbeat, deadline, budgetreservation, cancel epoch
- **AutonomyPolicy**: Versionsbunden, alla capabilities opt-in
- **CV-artefakter**: Genereras från verifierade fakta med claim-to-fact-mappning
- **TransientAnswer**: OTP/magic links krypterade med TTL
- **DocumentSnapshot**: Hash-bundna dokument med faktasnapshot
- **ModelDataBoundary**: Rå data skickas aldrig till externa modeller
- **SourceCoordinator**: Circuit breakers, persistent cursor
- **Readiness**: 12 automatiska hälsokontroller
- **Premium UI**: Enhetliga Card/Table/Alert/StatusPill-komponenter
- **CI/CD**: Typecheck, lint, test, audit, secret scan

### Ändrat
- Budgetgränser: $0.03/dag, $0.01/uppdrag, $0.005/vision
- Worker: Lokal macOS-körning, borttagna Railway/Vercel-referenser
- Alla irreversibla åtgärder är fail-closed som standard

### Borttaget
- `worker/src/modules/portal-adapter.ts` och `portal-adapters/`
- Hårdkodade användaruppgifter i `lib/local-mode.ts`
- Absoluta sökvägar i launchd-plist
- Railway-, Vercel- och Browserbase cloud-referenser

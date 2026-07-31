import AppKit
import Foundation
import OSLog

@MainActor
final class LocalRuntime: ObservableObject {
  @Published private(set) var state: RuntimeState = .starting(message: "Kontrollerar den lokala tjänsten")
  @Published private(set) var browserState: BrowserState = .idle
  @Published private(set) var executionPaused = false
  @Published private(set) var reloadToken = UUID()
  @Published private(set) var currentURL: URL

  private let log = Logger(subsystem: "com.nexus.desktop", category: "runtime")
  // Health checks reach the local Next server directly. The UI itself uses the
  // private `nexus://` scheme handled by LocalServerSchemeHandler so WebKit does
  // not reject loopback HTTP navigation on this macOS installation.
  private let healthBaseURL = RuntimeEnvironment.localBaseURL
  private let browserBaseURL = URL(string: "nexus://app")!
  private var recoveryProcess: Process?
  private var healthTask: Task<Void, Never>?
  private var monitorTask: Task<Void, Never>?
  private var initialStartRequested = false
  private var recoveryStartedAt: Date?
  private var consecutiveHealthFailures = 0

  init() {
    currentURL = browserBaseURL
    // Window restoration can delay or skip a view modifier's first `.task`
    // during a cold app launch. Schedule the same idempotent bootstrap as a
    // runtime-owned fallback so opening Nexus can never depend on restored
    // SwiftUI view timing.
    Task { @MainActor [weak self] in
      await Task.yield()
      self?.startIfNeeded()
    }
  }

  deinit {
    healthTask?.cancel()
    monitorTask?.cancel()
  }

  func startIfNeeded() {
    guard !initialStartRequested else { return }
    initialStartRequested = true
    start()
  }

  func start(forceRestart: Bool = false) {
    initialStartRequested = true
    healthTask?.cancel()
    monitorTask?.cancel()
    browserState = .idle
    state = .starting(message: forceRestart ? "Startar om Nexus" : "Kontrollerar den lokala tjänsten")
    recoveryStartedAt = Date()

    healthTask = Task { [weak self] in
      guard let self else { return }

      if forceRestart {
        // A plist can remain on disk after `launchctl bootout`. In that state a
        // kickstart fails immediately even though `launchAgentIsCurrent` looks
        // true. Bootstrap is idempotent and reinstalls the service, so it is
        // the only reliable recovery operation for an unhealthy runtime.
        await runRecoveryCommand(.bootstrap)
      }

      if await isHealthy() {
        becomeReady()
        return
      }

      state = .starting(message: "Väcker den lokala tjänsten")
      await runRecoveryCommand(.bootstrap)
      await waitUntilHealthy()
    }
  }

  func reload() {
    browserState = .loading
    reloadToken = UUID()
  }

  func openApplications() {
    navigate(to: "applications")
  }

  func openProfile() {
    navigate(to: "profile")
  }

  func openDiagnostics() {
    NSWorkspace.shared.open(stateDirectoryURL)
  }

  func resume() {
    Task { [weak self] in
      guard let self else { return }
      await self.performResume()
    }
  }

  func updateBrowserState(_ newState: BrowserState) {
    browserState = newState
  }

  private func navigate(to path: String) {
    currentURL = browserBaseURL.appendingPathComponent(path)
    browserState = .loading
    reloadToken = UUID()
  }

  private func waitUntilHealthy() async {
    let startTime = recoveryStartedAt ?? Date()
    var attempt = 0

    while attempt < 90 {
      guard !Task.isCancelled else { return }
      attempt += 1

      if await isHealthy() {
        becomeReady()
        return
      }

      for _ in 0..<10 {
        guard !Task.isCancelled else { return }
        let liveElapsed = Int(Date().timeIntervalSince(startTime))
        state = .starting(message: startupMessage(attempt: attempt, elapsed: liveElapsed))
        try? await Task.sleep(for: .milliseconds(100))
      }
    }

    state = .unavailable(
      message: "Den lokala tjänsten svarade inte inom 90 sekunder. Öppna diagnostiken för loggar eller försök starta om."
    )
  }

  private func startupMessage(attempt: Int, elapsed: Int) -> String {
    if attempt < 10 { return "Startar API och worker (\(elapsed) s)" }
    if attempt < 35 { return "Förbereder databas och lokal arbetsyta (\(elapsed) s)" }
    return "Bygger klart den lokala tjänsten (\(elapsed) s)"
  }

  private func becomeReady() {
    log.info("Local runtime is ready")
    executionPaused = isOperatorPaused
    state = .ready
    browserState = .loading
    reloadToken = UUID()
    startHealthMonitorIfNeeded()
  }

  private func startHealthMonitorIfNeeded() {
    guard monitorTask == nil else { return }

    monitorTask = Task { [weak self] in
      guard let self else { return }

      while !Task.isCancelled {
        try? await Task.sleep(for: .seconds(10))
        guard !Task.isCancelled else { return }

        executionPaused = isOperatorPaused

        if await isHealthy() {
          consecutiveHealthFailures = 0
          continue
        }
        consecutiveHealthFailures += 1
        guard consecutiveHealthFailures >= 3 else {
          log.warning("Local runtime health probe failed (\(self.consecutiveHealthFailures)/3); waiting before recovery")
          continue
        }

        log.warning("Local runtime became unavailable; requesting launchd recovery")
        consecutiveHealthFailures = 0
        state = .starting(message: "Återansluter till den lokala tjänsten")
        recoveryStartedAt = Date()
        await runRecoveryCommand(.kickstart)
        await waitUntilHealthy()
      }
    }
  }

  private func isHealthy() async -> Bool {
    var request = URLRequest(url: healthBaseURL.appendingPathComponent("api/health"))
    // The local API may briefly queue behind a database-heavy worker step.
    // Treat that as busy, not dead, so the desktop shell does not restart a
    // healthy service or remain on a false startup screen.
    request.timeoutInterval = 8

    do {
      let (_, response) = try await URLSession.shared.data(for: request)
      let code = (response as? HTTPURLResponse)?.statusCode ?? 0
      if code != 200 {
        recordDiagnostic("health status=\(code)")
      }
      return code == 200
    } catch {
      recordDiagnostic("health error=\(error.localizedDescription)")
      return false
    }
  }

  private func recordDiagnostic(_ message: String) {
    let timestamp = ISO8601DateFormatter().string(from: Date())
    let directory = stateDirectoryURL
    try? FileManager.default.createDirectory(
      at: directory,
      withIntermediateDirectories: true,
      attributes: [.posixPermissions: 0o700]
    )
    let file = directory.appendingPathComponent("runtime.log")
    let data = "[\(timestamp)] \(message)\n".data(using: .utf8)
    guard let data else { return }
    DiagnosticLog.append(data, to: file)
  }

  private enum RecoveryCommand {
    case kickstart
    case bootstrap
  }

  private func runRecoveryCommand(_ command: RecoveryCommand) async {
    guard recoveryProcess == nil else { return }

    let process = Process()
    switch command {
    case .kickstart:
      process.executableURL = URL(fileURLWithPath: "/bin/launchctl")
      process.arguments = ["kickstart", "-k", "gui/\(getuid())/\(RuntimeEnvironment.launchLabel)"]
    case .bootstrap:
      process.executableURL = URL(fileURLWithPath: "/bin/bash")
      process.arguments = [repositoryURL.appendingPathComponent("mac-app/run-local-stack.sh").path]
    }

    process.environment = RuntimeEnvironment.recoveryProcessEnvironment
    process.standardOutput = FileHandle.nullDevice
    process.standardError = FileHandle.nullDevice

    await withCheckedContinuation { continuation in
      // `launchctl kickstart` can exit before the next line after `run()`.
      // Installing the handler first avoids a lost completion and a desktop
      // window stuck indefinitely at "Startar Nexus".
      process.terminationHandler = { [weak self] _ in
        Task { @MainActor in
          self?.recoveryProcess = nil
          continuation.resume()
        }
      }

      do {
        try process.run()
        recoveryProcess = process
      } catch {
        recoveryProcess = nil
        log.error("Recovery command failed: \(error.localizedDescription, privacy: .public)")
        continuation.resume()
      }
    }
  }

  private var repositoryURL: URL {
    // A packaged beta is self-contained. Prefer its signed runtime before any
    // inherited environment variable so `open Nexus.app` cannot accidentally
    // (or maliciously) launch a service from a developer checkout.
    if let resources = Bundle.main.resourceURL {
      let packagedRuntime = resources.appendingPathComponent("runtime", isDirectory: true)
      let marker = packagedRuntime.appendingPathComponent(".nexus-packaged-runtime")
      if FileManager.default.fileExists(atPath: marker.path) {
        return packagedRuntime
      }
    }

    if let configured = ProcessInfo.processInfo.environment["NEXUS_REPO"], !configured.isEmpty {
      return URL(fileURLWithPath: configured, isDirectory: true)
    }

    // Development-only compatibility for old ad-hoc bundles. Release packages
    // never contain an absolute repository path.
    if let bundled = Bundle.main.object(forInfoDictionaryKey: "NexusRepositoryPath") as? String,
       !bundled.isEmpty {
      return URL(fileURLWithPath: bundled, isDirectory: true)
    }

    return Bundle.main.bundleURL
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
  }

  private var stateDirectoryURL: URL {
    RuntimeEnvironment.stateDirectoryURL
  }

  private var isOperatorPaused: Bool {
    FileManager.default.fileExists(
      atPath: stateDirectoryURL.appendingPathComponent("paused").path
    )
  }

  private func performResume() async {
    let script = repositoryURL.appendingPathComponent("mac-app/resume-nexus.sh")
    guard FileManager.default.fileExists(atPath: script.path) else {
      log.error("Resume script is missing at \(script.path, privacy: .public)")
      state = .paused(
        message: "Återupptagningskommandot saknas. Ta bort \(stateDirectoryURL.path)/paused manuellt eller bygg om appen."
      )
      return
    }

    executionPaused = true

    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/bin/bash")
    process.arguments = [script.path]
    process.environment = RuntimeEnvironment.recoveryProcessEnvironment.merging(["NEXUS_RESUME_CONFIRMED": "YES"]) { _, new in new }
    process.standardOutput = FileHandle.nullDevice
    process.standardError = FileHandle.nullDevice

    await withCheckedContinuation { continuation in
      process.terminationHandler = { [weak self] _ in
        Task { @MainActor in
          self?.recoveryProcess = nil
          continuation.resume()
        }
      }

      do {
        try process.run()
        recoveryProcess = process
      } catch {
        recoveryProcess = nil
        log.error("Resume command failed: \(error.localizedDescription, privacy: .public)")
        log.error("Could not launch explicit resume command: \(error.localizedDescription, privacy: .public)")
        continuation.resume()
      }
    }

    // Once the script has removed the pause and kickstarted the service,
    // restart the local health watch so the UI becomes ready as soon as
    // the server answers.
    executionPaused = isOperatorPaused
    reload()
  }
}

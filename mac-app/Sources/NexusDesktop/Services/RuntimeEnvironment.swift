import Foundation

/// One source of truth for the native shell and its loopback runtime.
///
/// Release builds use the safe defaults below. Development verification may
/// override them through environment variables or non-secret Info.plist keys
/// so a smoke test never has to reuse the operator's real database, port, or
/// launchd labels.
enum RuntimeEnvironment {
  private static let processEnvironment = ProcessInfo.processInfo.environment

  static let stateDirectoryURL: URL = {
    let configured = setting(
      environment: "NEXUS_STATE_DIR",
      infoKey: "NexusStateDirectory"
    )
    let path = (configured ?? "~/.nexus-data" as NSString as String)
      .trimmingCharacters(in: .whitespacesAndNewlines)
    let expanded = (path as NSString).expandingTildeInPath
    return URL(fileURLWithPath: expanded, isDirectory: true).standardizedFileURL
  }()

  static let localPort: Int = {
    guard
      let raw = setting(environment: "NEXUS_LOCAL_PORT", infoKey: "NexusLocalPort"),
      let value = Int(raw),
      (1...65_535).contains(value)
    else { return 3_210 }
    return value
  }()

  static let launchLabel = validatedLabel(
    setting(environment: "NEXUS_LAUNCH_LABEL", infoKey: "NexusLaunchLabel"),
    fallback: "com.nexus.desktop.local"
  )

  static let cronLabel = validatedLabel(
    setting(environment: "NEXUS_AGENT_CRON_LABEL", infoKey: "NexusAgentCronLabel"),
    fallback: "com.nexus.agent-cron"
  )

  static let localBaseURL = URL(string: "http://127.0.0.1:\(localPort)")!

  static let keychainService = setting(
    environment: "NEXUS_KEYCHAIN_SERVICE",
    infoKey: "NexusKeychainService"
  ) ?? "com.nexus.desktop.secret"

  /// A release bundle contains a complete immutable runtime.  It must never
  /// inherit a development `NEXUS_REPO` path from the process that opened the
  /// app: doing so would make a supposedly standalone beta start code from an
  /// arbitrary working copy instead of its signed Resources/runtime payload.
  static let isPackagedRuntime: Bool = {
    guard let resources = Bundle.main.resourceURL else { return false }
    return FileManager.default.fileExists(
      atPath: resources
        .appendingPathComponent("runtime", isDirectory: true)
        .appendingPathComponent(".nexus-packaged-runtime")
        .path
    )
  }()

  /// Development verification may receive one disposable bootstrap capability
  /// through an inherited pipe. Release Info.plist files never contain this
  /// key, so production always uses Keychain directly.
  static let verificationBootstrapFileDescriptor: Int32? = {
    guard launchLabel != "com.nexus.desktop.local",
          let value = Bundle.main.object(
            forInfoDictionaryKey: "NexusVerificationBootstrapFileDescriptor"
          ) as? NSNumber,
          (3...1_024).contains(value.intValue)
    else { return nil }
    return value.int32Value
  }()

  static var recoveryProcessEnvironment: [String: String] {
    var environment = processEnvironment
    if isPackagedRuntime {
      environment.removeValue(forKey: "NEXUS_REPO")
    }
    environment["NEXUS_STATE_DIR"] = stateDirectoryURL.path
    environment["NEXUS_LOCAL_PORT"] = String(localPort)
    environment["NEXUS_LAUNCH_LABEL"] = launchLabel
    environment["NEXUS_AGENT_CRON_LABEL"] = cronLabel
    environment["NEXUS_KEYCHAIN_SERVICE"] = keychainService
    if launchLabel != "com.nexus.desktop.local" {
      environment["NEXUS_ISOLATED_RUNTIME"] = "true"
    }
    return environment
  }

  private static func setting(environment: String, infoKey: String) -> String? {
    if let value = processEnvironment[environment],
       !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      return value
    }
    if let value = Bundle.main.object(forInfoDictionaryKey: infoKey) as? String,
       !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      return value
    }
    if let number = Bundle.main.object(forInfoDictionaryKey: infoKey) as? NSNumber {
      return number.stringValue
    }
    return nil
  }

  private static func validatedLabel(_ value: String?, fallback: String) -> String {
    guard let value, !value.isEmpty else { return fallback }
    let allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.-")
    guard value.unicodeScalars.allSatisfy(allowed.contains) else { return fallback }
    return value
  }
}

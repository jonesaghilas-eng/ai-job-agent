import Darwin
import Foundation
@preconcurrency import WebKit

private final class KeychainBootstrapTokenCache: @unchecked Sendable {
  private let condition = NSCondition()
  private let loader: @Sendable () -> String?
  private var loading = true
  private var token: String?

  init(loader: @escaping @Sendable () -> String?) {
    self.loader = loader
    launchLoader()
  }

  private func launchLoader() {
    DispatchQueue.global(qos: .userInitiated).async { [self] in
      let loadedToken = loader()
      condition.lock()
      if let loadedToken {
        token = loadedToken
      }
      loading = false
      condition.broadcast()
      condition.unlock()
    }
  }

  /// Keychain remains the persistent source of truth, but Security IPC can
  /// occasionally stall even with interaction disabled. Never let that stall
  /// AppKit or the serial WebKit scheme queue indefinitely. A timed-out
  /// navigation fails closed; WebKit's bounded retry path can use the cached
  /// result if the in-flight Security call later completes.
  func value(waitingAtMost timeout: TimeInterval) -> String? {
    condition.lock()
    if token == nil, !loading {
      loading = true
      condition.unlock()
      launchLoader()
      condition.lock()
    }
    if token == nil, loading {
      _ = condition.wait(until: Date().addingTimeInterval(timeout))
    }
    let result = token
    condition.unlock()
    return result
  }
}

private enum NativeRequestAuthenticator {
  static let bootstrapHeader = "X-Nexus-Desktop-Bootstrap"
  static let nativeOriginHeader = "X-Nexus-Native-Origin"
  static let nativeOrigin = "nexus://app"
  static let bootstrapAccount = "NEXUS_DESKTOP_BOOTSTRAP_TOKEN"
  static let verificationBootstrapToken: String? = {
    guard let descriptor = RuntimeEnvironment.verificationBootstrapFileDescriptor else { return nil }
    let handle = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
    guard let data = try? handle.readToEnd(),
          let token = String(data: data, encoding: .utf8)?
            .trimmingCharacters(in: .whitespacesAndNewlines),
          token.count >= 32
    else { return nil }
    return token
  }()
  private static let keychainBootstrapToken = KeychainBootstrapTokenCache {
    loadKeychainBootstrapToken()
  }

  static func bootstrapToken() -> String? {
    if let verificationBootstrapToken {
      return verificationBootstrapToken
    }
    return keychainBootstrapToken.value(waitingAtMost: 2)
  }

  static func warmUp() {
    _ = keychainBootstrapToken
  }

  private static func loadKeychainBootstrapToken() -> String? {
    // The packaged runtime provisions this item through Apple's immutable
    // `security` tool. Reading through that same signed system binary avoids an
    // ad-hoc beta build acquiring a different Keychain ACL on every rebuild.
    // No secret is placed in arguments or inherited environment.
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/usr/bin/security")
    process.arguments = [
      "find-generic-password",
      "-s", RuntimeEnvironment.keychainService,
      "-a", bootstrapAccount,
      "-w",
    ]
    process.environment = [
      "HOME": NSHomeDirectory(),
      "PATH": "/usr/bin:/bin",
    ]
    let output = Pipe()
    process.standardOutput = output
    process.standardError = FileHandle.nullDevice
    let completed = DispatchSemaphore(value: 0)
    process.terminationHandler = { _ in completed.signal() }

    do {
      try process.run()
    } catch {
      return nil
    }

    guard completed.wait(timeout: .now() + 1.5) == .success else {
      process.terminate()
      if completed.wait(timeout: .now() + 0.25) == .timedOut, process.isRunning {
        kill(process.processIdentifier, SIGKILL)
        _ = completed.wait(timeout: .now() + 0.25)
      }
      return nil
    }

    guard process.terminationStatus == 0,
          let token = String(
            data: output.fileHandleForReading.readDataToEndOfFile(),
            encoding: .utf8
          )?
            .trimmingCharacters(in: .whitespacesAndNewlines),
          token.count >= 32 else {
      return nil
    }
    return token
  }

  static func isNexusLoopback(_ url: URL?) -> Bool {
    guard let url, url.scheme == "http", url.port == RuntimeEnvironment.localPort else { return false }
    return url.host == "127.0.0.1" || url.host == "localhost" || url.host == "::1"
  }

  /// Adds the native capability only for the verified Nexus loopback socket.
  /// Every non-Nexus redirect is explicitly scrubbed before URLSession follows.
  static func secured(_ source: URLRequest) -> URLRequest? {
    var request = source
    guard isNexusLoopback(request.url) else {
      request.setValue(nil, forHTTPHeaderField: bootstrapHeader)
      request.setValue(nil, forHTTPHeaderField: nativeOriginHeader)
      request.setValue(nil, forHTTPHeaderField: "Authorization")
      request.setValue(nil, forHTTPHeaderField: "Cookie")
      request.setValue(nil, forHTTPHeaderField: "Host")
      if request.value(forHTTPHeaderField: "Origin") == nativeOrigin {
        request.setValue(nil, forHTTPHeaderField: "Origin")
      }
      return request
    }
    guard let token = bootstrapToken(), request.url != nil else { return nil }
    request.setValue(token, forHTTPHeaderField: bootstrapHeader)
    request.setValue(nativeOrigin, forHTTPHeaderField: nativeOriginHeader)
    request.setValue(nativeOrigin, forHTTPHeaderField: "Origin")
    // URLSession owns Host from the verified target URL. Forwarding the
    // custom-scheme host (`app`) would make the server reject loopback auth,
    // and Foundation does not reliably permit clients to override Host.
    request.setValue(nil, forHTTPHeaderField: "Host")
    return request
  }
}

private final class BootstrapRedirectDelegate: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
  func urlSession(
    _ session: URLSession,
    task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest,
    completionHandler: @escaping (URLRequest?) -> Void
  ) {
    completionHandler(NativeRequestAuthenticator.secured(request))
  }
}

private final class SchemeTaskBox: @unchecked Sendable {
  let value: WKURLSchemeTask

  init(_ value: WKURLSchemeTask) {
    self.value = value
  }
}

/// Bridges the local HTTP service into WKWebView through a first-party custom
/// scheme. Some macOS WebKit builds reject direct loopback HTTP navigation even
/// when URLSession and the local service are healthy. Proxying only `nexus://`
/// requests keeps the browser embedded while retaining a private local server.
final class LocalServerSchemeHandler: NSObject, WKURLSchemeHandler {
  private let localBaseURL = RuntimeEnvironment.localBaseURL
  private let redirectDelegate = BootstrapRedirectDelegate()
  private lazy var session: URLSession = {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.httpShouldSetCookies = true
    configuration.httpCookieAcceptPolicy = .always
    return URLSession(configuration: configuration, delegate: redirectDelegate, delegateQueue: nil)
  }()
  private nonisolated(unsafe) var dataTasks: [ObjectIdentifier: URLSessionDataTask] = [:]
  /// Serial queue for ALL urlSchemeTask operations. The URLSession callback
  /// fires on a background queue; `webView(_:stop:)` fires on the main thread.
  /// Without serialization, `didFinish()` can race with `stop` and WebKit
  /// throws an NSException → SIGABRT. Dispatching everything through one queue
  /// guarantees that `stop` always completes before or after the callback —
  /// never interleaved.
  private let taskQueue = DispatchQueue(label: "com.nexus.desktop.scheme-handler")

  override init() {
    super.init()
    NativeRequestAuthenticator.warmUp()
  }

  func webView(_ webView: WKWebView, start urlSchemeTask: WKURLSchemeTask) {
    guard let sourceURL = urlSchemeTask.request.url else {
      urlSchemeTask.didFailWithError(URLError(.badURL))
      return
    }

    var components = URLComponents(url: localBaseURL, resolvingAgainstBaseURL: false)!
    components.path = sourceURL.path.isEmpty ? "/" : sourceURL.path
    components.query = sourceURL.query
    guard let targetURL = components.url else {
      urlSchemeTask.didFailWithError(URLError(.badURL))
      return
    }
    record("start \(safeDescription(sourceURL)) -> \(safeDescription(targetURL))")

    var request = URLRequest(url: targetURL)
    request.httpMethod = urlSchemeTask.request.httpMethod
    request.httpBody = urlSchemeTask.request.httpBody
    request.allHTTPHeaderFields = urlSchemeTask.request.allHTTPHeaderFields
    // Never forward authority/capability headers from untrusted web content.
    // NativeRequestAuthenticator reconstructs the exact trusted values below.
    request.setValue(nil, forHTTPHeaderField: "Host")
    request.setValue(nil, forHTTPHeaderField: "Authorization")
    request.setValue(nil, forHTTPHeaderField: NativeRequestAuthenticator.bootstrapHeader)
    request.setValue(nil, forHTTPHeaderField: NativeRequestAuthenticator.nativeOriginHeader)
    request.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
    request.cachePolicy = .reloadIgnoringLocalCacheData
    request.timeoutInterval = 30
    let proxyRequest = request
    let proxySession = session

    let id = ObjectIdentifier(urlSchemeTask)
    let schemeTask = SchemeTaskBox(urlSchemeTask)
    // Keychain can take seconds when securityd is busy. WKURLSchemeHandler is
    // invoked on AppKit's main thread, so authentication and URLSession setup
    // must happen on the same private queue that owns task lifecycle state.
    taskQueue.async { [weak self] in
      guard let self else { return }
      guard let authenticatedRequest = NativeRequestAuthenticator.secured(proxyRequest) else {
        self.record("blocked \(self.safeDescription(sourceURL)): native Keychain bootstrap unavailable")
        schemeTask.value.didFailWithError(URLError(.userAuthenticationRequired))
        return
      }
      self.record("authorized \(self.safeDescription(sourceURL)): native Keychain bootstrap attached")

      let task = proxySession.dataTask(with: authenticatedRequest) { [weak self] data, response, error in
        guard let self else { return }
        // Serialize ALL urlSchemeTask calls through one queue. This guarantees
        // that if `stop` fires, it either happens-before this block (and we see
        // the task removed) or happens-after (and `didFinish` completes safely
        // before `stop` runs).
        self.taskQueue.async {
          guard self.dataTasks[id] != nil else { return } // stopped before we ran

          if let error {
            let failure = error as NSError
            self.record("failed \(self.safeDescription(sourceURL)): \(failure.domain) code=\(failure.code)")
            schemeTask.value.didFailWithError(error)
            self.dataTasks.removeValue(forKey: id)
            return
          }
          guard let response else {
            schemeTask.value.didFailWithError(URLError(.badServerResponse))
            self.dataTasks.removeValue(forKey: id)
            return
          }

          let httpResponse = response as? HTTPURLResponse
          let mimeType = httpResponse?
            .value(forHTTPHeaderField: "Content-Type")?
            .split(separator: ";", maxSplits: 1)
            .first
            .map(String.init)
          let contentLength = data?.count ?? Int(response.expectedContentLength)
          let headers = httpResponse?.allHeaderFields as? [String: String] ?? [:]
          let proxiedResponse = HTTPURLResponse(
            url: sourceURL,
            statusCode: httpResponse?.statusCode ?? 502,
            httpVersion: "HTTP/1.1",
            headerFields: headers.merging(["Content-Type": mimeType ?? "application/octet-stream"]) { _, new in new }
          ) ?? URLResponse(
            url: sourceURL,
            mimeType: mimeType ?? "application/octet-stream",
            expectedContentLength: contentLength,
            textEncodingName: nil
          )

          schemeTask.value.didReceive(proxiedResponse)
          if let data, !data.isEmpty {
            let chunkSize = 32 * 1024
            var offset = 0
            while offset < data.count {
              let end = min(offset + chunkSize, data.count)
              schemeTask.value.didReceive(data.subdata(in: offset..<end))
              offset = end
            }
          }
          schemeTask.value.didFinish()
          self.dataTasks.removeValue(forKey: id)
          self.record("finished \(self.safeDescription(sourceURL)) (\(contentLength) bytes, status \(httpResponse?.statusCode ?? 502))")
        }
      }
      self.dataTasks[id] = task
      task.resume()
    }
  }

  func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) {
    let id = ObjectIdentifier(urlSchemeTask)
    // Serialize through the same queue: if the URLSession callback is mid-flight,
    // this waits until `didFinish` completes. If the callback hasn't run yet, the
    // `dataTasks[id] != nil` check in the callback catches it.
    taskQueue.async { [weak self] in
      guard let self else { return }
      let task = self.dataTasks.removeValue(forKey: id)
      task?.cancel()
    }
  }

  private nonisolated func safeDescription(_ url: URL) -> String {
    var components = URLComponents(url: url, resolvingAgainstBaseURL: false)
    components?.query = nil
    components?.fragment = nil
    return components?.string ?? "redacted-url"
  }

  private nonisolated func record(_ message: String) {
    let directory = RuntimeEnvironment.stateDirectoryURL
    try? FileManager.default.createDirectory(
      at: directory,
      withIntermediateDirectories: true,
      attributes: [.posixPermissions: 0o700]
    )
    let file = directory.appendingPathComponent("scheme-handler.log")
    guard let data = "[\(ISO8601DateFormatter().string(from: Date()))] \(message)\n".data(using: .utf8) else { return }
    // Serialize file writes through the same queue to avoid interleaved output.
    taskQueue.async {
      if FileManager.default.fileExists(atPath: file.path), let handle = try? FileHandle(forWritingTo: file) {
        defer { try? handle.close() }
        _ = try? handle.seekToEnd()
        try? handle.write(contentsOf: data)
      } else {
        try? data.write(to: file, options: .atomic)
      }
    }
  }
}

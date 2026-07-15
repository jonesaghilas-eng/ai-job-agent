import Foundation
import Security
@preconcurrency import WebKit

private enum NativeRequestAuthenticator {
  static let bootstrapHeader = "X-Nexus-Desktop-Bootstrap"
  static let nativeOriginHeader = "X-Nexus-Native-Origin"
  static let nativeOrigin = "nexus://app"
  static let keychainService = "com.nexus.desktop.secret"
  static let bootstrapAccount = "NEXUS_DESKTOP_BOOTSTRAP_TOKEN"

  static func bootstrapToken() -> String? {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: keychainService,
      kSecAttrAccount as String: bootstrapAccount,
      kSecReturnData as String: true,
      kSecMatchLimit as String: kSecMatchLimitOne,
    ]
    var result: CFTypeRef?
    guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
          let data = result as? Data,
          let token = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines),
          token.count >= 32 else {
      return nil
    }
    return token
  }

  static func isNexusLoopback(_ url: URL?) -> Bool {
    guard let url, url.scheme == "http", url.port == 3210 else { return false }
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
    guard let token = bootstrapToken(), let url = request.url else { return nil }
    request.setValue(token, forHTTPHeaderField: bootstrapHeader)
    request.setValue(nativeOrigin, forHTTPHeaderField: nativeOriginHeader)
    request.setValue(nativeOrigin, forHTTPHeaderField: "Origin")
    let host = url.host == "::1" ? "[::1]" : (url.host ?? "127.0.0.1")
    request.setValue("\(host):\(url.port ?? 3210)", forHTTPHeaderField: "Host")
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
  private let localBaseURL = URL(string: "http://127.0.0.1:3210")!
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
    request.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
    request.cachePolicy = .reloadIgnoringLocalCacheData
    guard let authenticatedRequest = NativeRequestAuthenticator.secured(request) else {
      urlSchemeTask.didFailWithError(URLError(.userAuthenticationRequired))
      return
    }

    let id = ObjectIdentifier(urlSchemeTask)
    let schemeTask = SchemeTaskBox(urlSchemeTask)
    let task = session.dataTask(with: authenticatedRequest) { [weak self] data, response, error in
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

    dataTasks[id] = task
    task.resume()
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
    let repo: URL
    if let configured = Bundle.main.object(forInfoDictionaryKey: "NexusRepositoryPath") as? String,
       !configured.isEmpty {
      repo = URL(fileURLWithPath: configured, isDirectory: true)
    } else {
      repo = Bundle.main.bundleURL
        .deletingLastPathComponent()
        .deletingLastPathComponent()
        .deletingLastPathComponent()
    }
    let file = repo.appendingPathComponent(".nexus-local/scheme-handler.log")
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

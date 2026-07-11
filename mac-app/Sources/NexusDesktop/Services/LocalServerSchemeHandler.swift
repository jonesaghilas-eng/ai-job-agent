import Foundation
import WebKit

/// Bridges the local HTTP service into WKWebView through a first-party custom
/// scheme. Some macOS WebKit builds reject direct loopback HTTP navigation even
/// when URLSession and the local service are healthy. Proxying only `nexus://`
/// requests keeps the browser embedded while retaining a private local server.
final class LocalServerSchemeHandler: NSObject, WKURLSchemeHandler {
  private let localBaseURL = URL(string: "http://127.0.0.1:3210")!
  private var dataTasks: [ObjectIdentifier: URLSessionDataTask] = [:]
  private let lock = NSLock()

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
    record("start \(sourceURL.absoluteString) -> \(targetURL.absoluteString)")

    var request = URLRequest(url: targetURL)
    request.httpMethod = urlSchemeTask.request.httpMethod
    request.httpBody = urlSchemeTask.request.httpBody
    request.allHTTPHeaderFields = urlSchemeTask.request.allHTTPHeaderFields
    request.setValue("127.0.0.1:3210", forHTTPHeaderField: "Host")

    let id = ObjectIdentifier(urlSchemeTask)
    let task = URLSession.shared.dataTask(with: request) { [weak self] data, response, error in
      guard let self else { return }
      self.lock.lock()
      let stillActive = self.dataTasks.removeValue(forKey: id) != nil
      self.lock.unlock()
      guard stillActive else { return }

      if let error {
        self.record("failed \(sourceURL.absoluteString): \(error.localizedDescription)")
        urlSchemeTask.didFailWithError(error)
        return
      }
      guard let response else {
        urlSchemeTask.didFailWithError(URLError(.badServerResponse))
        return
      }

      let mimeType = (response as? HTTPURLResponse)?
        .value(forHTTPHeaderField: "Content-Type")?
        .split(separator: ";", maxSplits: 1)
        .first
        .map(String.init)
      let proxiedResponse = URLResponse(
        url: sourceURL,
        mimeType: mimeType,
        expectedContentLength: Int(response.expectedContentLength),
        textEncodingName: nil
      )
      urlSchemeTask.didReceive(proxiedResponse)
      if let data, !data.isEmpty {
        urlSchemeTask.didReceive(data)
      }
      urlSchemeTask.didFinish()
      self.record("finished \(sourceURL.absoluteString)")
    }

    lock.lock()
    dataTasks[id] = task
    lock.unlock()
    task.resume()
  }

  func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) {
    let id = ObjectIdentifier(urlSchemeTask)
    lock.lock()
    let task = dataTasks.removeValue(forKey: id)
    lock.unlock()
    task?.cancel()
  }

  private func record(_ message: String) {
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
    lock.lock()
    defer { lock.unlock() }
    if FileManager.default.fileExists(atPath: file.path), let handle = try? FileHandle(forWritingTo: file) {
      defer { try? handle.close() }
      _ = try? handle.seekToEnd()
      try? handle.write(contentsOf: data)
    } else {
      try? data.write(to: file, options: .atomic)
    }
  }
}

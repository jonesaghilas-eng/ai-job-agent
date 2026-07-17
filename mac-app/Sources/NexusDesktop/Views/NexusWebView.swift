import SwiftUI
import WebKit
import OSLog

struct NexusWebView: NSViewRepresentable {
  let url: URL
  let reloadToken: UUID
  let onStateChange: (BrowserState) -> Void

  func makeCoordinator() -> Coordinator {
    Coordinator(onStateChange: onStateChange)
  }

  func makeNSView(context: Context) -> WKWebView {
    let configuration = WKWebViewConfiguration()
    // Non-persistent store: never cache anything on disk. The local server is
    // always fresh, and a stale WebKit cache was showing old UI after rebuilds.
    configuration.websiteDataStore = .nonPersistent()
    configuration.preferences.isElementFullscreenEnabled = true
    let localSchemeHandler = LocalServerSchemeHandler()
    context.coordinator.schemeHandler = localSchemeHandler
    configuration.setURLSchemeHandler(localSchemeHandler, forURLScheme: "nexus")
    configuration.userContentController.add(context.coordinator, name: "nexusRuntime")
    configuration.userContentController.addUserScript(
      WKUserScript(
        source: """
        (() => {
          const send = (kind, value) => {
            try { window.webkit.messageHandlers.nexusRuntime.postMessage(`${kind}: ${String(value)}`); } catch (_) {}
          };
          window.addEventListener('error', event => send('error', `${event.message} @ ${event.filename}:${event.lineno}`));
          window.addEventListener('unhandledrejection', event => send('promise', event.reason?.stack || event.reason));
        })();
        """,
        injectionTime: .atDocumentStart,
        forMainFrameOnly: false
      )
    )
    let webView = WKWebView(frame: .zero, configuration: configuration)
    webView.navigationDelegate = context.coordinator
    webView.allowsMagnification = true
    webView.setValue(false, forKey: "drawsBackground")
    context.coordinator.load(url: url, token: reloadToken, in: webView)
    return webView
  }

  func updateNSView(_ webView: WKWebView, context: Context) {
    context.coordinator.onStateChange = onStateChange
    context.coordinator.load(url: url, token: reloadToken, in: webView)
  }

  final class Coordinator: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
    var onStateChange: (BrowserState) -> Void
    private let log = Logger(subsystem: "com.nexus.desktop", category: "webview")
    private var loadedURL: URL?
    private var loadedToken: UUID?
    private var retryWorkItem: DispatchWorkItem?
    private var retryCount = 0
    var schemeHandler: LocalServerSchemeHandler?

    init(onStateChange: @escaping (BrowserState) -> Void) {
      self.onStateChange = onStateChange
    }

    func load(url: URL, token: UUID, in webView: WKWebView) {
      guard loadedURL != url || loadedToken != token else { return }
      retryWorkItem?.cancel()
      retryWorkItem = nil
      retryCount = 0
      loadedURL = url
      loadedToken = token
      onStateChange(.loading)
      webView.load(URLRequest(url: url, cachePolicy: .reloadRevalidatingCacheData, timeoutInterval: 20))
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
      retryWorkItem?.cancel()
      retryWorkItem = nil
      retryCount = 0
      log.info("Loaded \(webView.url?.absoluteString ?? "unknown", privacy: .public)")
      onStateChange(.ready)
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
      guard message.name == "nexusRuntime" else { return }
      recordConsole(String(describing: message.body))
    }

    func webView(
      _ webView: WKWebView,
      didFailProvisionalNavigation navigation: WKNavigation!,
      withError error: Error
    ) {
      recordFailure(error, phase: "provisional")
      log.error("Provisional navigation failed: \(error.localizedDescription, privacy: .public)")
      onStateChange(.failed(message: error.localizedDescription))
      scheduleRetry(in: webView)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
      recordFailure(error, phase: "navigation")
      log.error("Navigation failed: \(error.localizedDescription, privacy: .public)")
      onStateChange(.failed(message: error.localizedDescription))
      scheduleRetry(in: webView)
    }

    private func recordFailure(_ error: Error, phase: String) {
      let nsError = error as NSError
      let timestamp = ISO8601DateFormatter().string(from: Date())
      let line = "[\(timestamp)] \(phase) url=\(loadedURL?.absoluteString ?? "unknown") domain=\(nsError.domain) code=\(nsError.code) message=\(nsError.localizedDescription)\n"
      let file = diagnosticsDirectory().appendingPathComponent("webview.log")
      guard let data = line.data(using: .utf8) else { return }
      if FileManager.default.fileExists(atPath: file.path), let handle = try? FileHandle(forWritingTo: file) {
        defer { try? handle.close() }
        _ = try? handle.seekToEnd()
        try? handle.write(contentsOf: data)
      } else {
        try? data.write(to: file, options: .atomic)
      }
    }

    private func recordConsole(_ message: String) {
      let timestamp = ISO8601DateFormatter().string(from: Date())
      let file = diagnosticsDirectory().appendingPathComponent("webview-console.log")
      guard let data = "[\(timestamp)] \(message)\n".data(using: .utf8) else { return }
      if FileManager.default.fileExists(atPath: file.path), let handle = try? FileHandle(forWritingTo: file) {
        defer { try? handle.close() }
        _ = try? handle.seekToEnd()
        try? handle.write(contentsOf: data)
      } else {
        try? data.write(to: file, options: .atomic)
      }
    }

    private func diagnosticsDirectory() -> URL {
      let directory = RuntimeEnvironment.stateDirectoryURL
      try? FileManager.default.createDirectory(
        at: directory,
        withIntermediateDirectories: true,
        attributes: [.posixPermissions: 0o700]
      )
      return directory
    }

    private func scheduleRetry(in webView: WKWebView) {
      guard retryCount < 6, let url = loadedURL else { return }
      retryCount += 1
      let delay = min(pow(2.0, Double(retryCount - 1)), 15.0)
      log.info("Retrying local UI navigation in \(delay, privacy: .public)s (attempt \(self.retryCount, privacy: .public))")

      let workItem = DispatchWorkItem { [weak webView] in
        guard let webView else { return }
        webView.load(URLRequest(url: url, cachePolicy: .reloadRevalidatingCacheData, timeoutInterval: 20))
      }
      retryWorkItem = workItem
      DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: workItem)
    }
  }
}

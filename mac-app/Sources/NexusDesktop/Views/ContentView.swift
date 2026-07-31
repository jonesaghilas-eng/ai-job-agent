import SwiftUI

struct ContentView: View {
  @ObservedObject var runtime: LocalRuntime

  var body: some View {
    ZStack {
      Color(nsColor: .windowBackgroundColor)
        .ignoresSafeArea()

      switch runtime.state {
      case .starting(let message):
        RuntimePlaceholderView(
          title: "Startar Nexus",
          detail: message,
          isLoading: true,
          retry: nil,
          diagnostics: runtime.openDiagnostics
        )
        .transition(.opacity)

      case .paused(let message):
        RuntimePlaceholderView(
          title: "Nexus är säkert pausad",
          detail: message,
          isLoading: false,
          retry: { runtime.start() },
          retryTitle: "Kontrollera pausstatus",
          resume: { runtime.resume() },
          resumeTitle: "Återuppta",
          diagnostics: runtime.openDiagnostics
        )
        .transition(.opacity)

      case .ready:
        NexusWebView(
          url: runtime.currentURL,
          reloadToken: runtime.reloadToken,
          onStateChange: runtime.updateBrowserState
        )
        .transition(.opacity)

        if runtime.browserState == .loading {
          VStack(spacing: 0) {
            ProgressView()
              .progressViewStyle(.linear)
              .tint(Color(red: 0.12, green: 0.55, blue: 0.48))
            Spacer()
          }
          .transition(.opacity)
          .allowsHitTesting(false)
        }

        if case .failed(let message) = runtime.browserState {
          RuntimePlaceholderView(
            title: "Arbetsytan kunde inte laddas",
            detail: message,
            isLoading: false,
            retry: runtime.reload,
            diagnostics: runtime.openDiagnostics
          )
          .transition(.opacity)
        }

      case .unavailable(let message):
        RuntimePlaceholderView(
          title: "Nexus kunde inte starta",
          detail: message,
          isLoading: false,
          retry: { runtime.start(forceRestart: true) },
          diagnostics: runtime.openDiagnostics
        )
        .transition(.opacity)
      }
    }
    .animation(.easeInOut(duration: 0.25), value: runtime.state)
    .animation(.easeInOut(duration: 0.2), value: runtime.browserState)
    .frame(minWidth: 1040, minHeight: 700)
    .toolbar { toolbarContent }
    // Both hooks are intentional. `LocalRuntime.startIfNeeded()` is
    // idempotent; `onAppear` covers restored macOS windows where SwiftUI can
    // defer the initial `.task`, while the runtime's own fallback covers a
    // window that is restored without a normal appearance transition.
    .onAppear { runtime.startIfNeeded() }
    .task { runtime.startIfNeeded() }
  }

  // MARK: - Toolbar

  @ToolbarContentBuilder
  private var toolbarContent: some ToolbarContent {
    ToolbarItem(placement: .principal) {
      HStack(spacing: 6) {
        Circle()
          .fill(toolbarStatus.color)
          .frame(width: 7, height: 7)
        Text(toolbarStatus.title)
          .font(.caption.weight(.medium))
          .foregroundStyle(.secondary)
      }
      .fixedSize()
      .padding(.horizontal, 10)
      .padding(.vertical, 5)
      .background(.thinMaterial, in: Capsule())
      .accessibilityElement(children: .ignore)
      .accessibilityLabel("Nexus status: \(toolbarStatus.title)")
    }

    ToolbarItemGroup(placement: .primaryAction) {
      if runtime.state.isReady {
        Button {
          runtime.reload()
        } label: {
          Label("Ladda om arbetsytan", systemImage: "arrow.clockwise")
        }
        .labelStyle(.iconOnly)
        .help("Ladda om arbetsytan")
      }

      Menu {
        if runtime.executionPaused {
          Button("Återuppta automation", systemImage: "play.fill") {
            runtime.resume()
          }
        }
        Button("Starta om lokal tjänst", systemImage: "power") {
          runtime.start(forceRestart: true)
        }
        Button("Öppna diagnostik", systemImage: "stethoscope") {
          runtime.openDiagnostics()
        }
      } label: {
        Label("Fler åtgärder", systemImage: "ellipsis")
      }
      .labelStyle(.iconOnly)
      .help("Fler åtgärder")
    }
  }

  private var toolbarStatus: (title: String, color: Color) {
    if case .failed = runtime.browserState {
      return ("Anslutningen bröts", .orange)
    }

    switch runtime.state {
    case .starting:
      return ("Startar lokalt", .secondary)
    case .paused:
      return ("Autonom drift pausad", .orange)
    case .ready:
      return runtime.executionPaused
        ? ("Autonom drift pausad", .orange)
        : ("Lokal tjänst redo", Color(red: 0.12, green: 0.55, blue: 0.48))
    case .unavailable:
      return ("Lokal tjänst saknas", .orange)
    }
  }
}

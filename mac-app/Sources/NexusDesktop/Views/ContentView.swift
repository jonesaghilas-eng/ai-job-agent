import SwiftUI

struct ContentView: View {
  @StateObject private var runtime = LocalRuntime()

  var body: some View {
    ZStack {
      switch runtime.state {
      case .starting(let message):
        RuntimePlaceholderView(
          title: "Startar Nexus",
          detail: message,
          isLoading: true,
          retry: nil,
          diagnostics: runtime.openDiagnostics
        )

      case .ready:
        NexusWebView(
          url: runtime.currentURL,
          reloadToken: runtime.reloadToken,
          onStateChange: runtime.updateBrowserState
        )

        if case .failed(let message) = runtime.browserState {
          RuntimePlaceholderView(
            title: "Arbetsytan kunde inte laddas",
            detail: message,
            isLoading: false,
            retry: runtime.reload,
            diagnostics: runtime.openDiagnostics
          )
        }

      case .unavailable(let message):
        RuntimePlaceholderView(
          title: "Nexus kunde inte starta",
          detail: message,
          isLoading: false,
          retry: { runtime.start(forceRestart: true) },
          diagnostics: runtime.openDiagnostics
        )
      }
    }
    .frame(minWidth: 980, minHeight: 680)
    .toolbar {
      ToolbarItemGroup(placement: .primaryAction) {
        Button {
          runtime.openApplications()
        } label: {
          Label("Ansökningar", systemImage: "checklist")
        }
        .help("Öppna ansökningar")
        .disabled(!runtime.state.isReady)

        Button {
          runtime.openProfile()
        } label: {
          Label("Profil", systemImage: "person.crop.circle")
        }
        .help("Öppna profil och integrationer")
        .disabled(!runtime.state.isReady)

        Button {
          runtime.reload()
        } label: {
          Image(systemName: "arrow.clockwise")
        }
        .help("Ladda om arbetsytan")
        .disabled(!runtime.state.isReady)

        Menu {
          Button("Starta om lokal tjänst", systemImage: "power") {
            runtime.start(forceRestart: true)
          }
          Button("Öppna diagnostik", systemImage: "stethoscope") {
            runtime.openDiagnostics()
          }
        } label: {
          Image(systemName: "ellipsis.circle")
        }
        .help("Fler åtgärder")
      }
    }
    .task { runtime.start() }
  }
}

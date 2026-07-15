import SwiftUI

@main
struct NexusDesktopApp: App {
  var body: some Scene {
    WindowGroup("Nexus") {
      ContentView()
    }
    .defaultSize(width: 1320, height: 840)
    .windowResizability(.contentMinSize)
    .windowStyle(.titleBar)
    .windowToolbarStyle(.unifiedCompact)
    .commands {
      CommandGroup(replacing: .newItem) {}
    }
  }
}

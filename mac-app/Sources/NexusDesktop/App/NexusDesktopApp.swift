import SwiftUI

@main
struct NexusDesktopApp: App {
  var body: some Scene {
    WindowGroup("Nexus") {
      ContentView()
    }
    .defaultSize(width: 1280, height: 820)
    .windowResizability(.contentMinSize)
    .commands {
      CommandGroup(replacing: .newItem) {}
    }
  }
}

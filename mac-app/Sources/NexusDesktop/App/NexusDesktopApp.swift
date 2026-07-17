import AppKit
import SwiftUI

@MainActor
private final class NexusApplicationDelegate: NSObject, NSApplicationDelegate {
  func applicationDidFinishLaunching(_ notification: Notification) {
    NSApp.setActivationPolicy(.regular)
    NSApp.activate(ignoringOtherApps: true)
  }
}

@main
struct NexusDesktopApp: App {
  @NSApplicationDelegateAdaptor(NexusApplicationDelegate.self)
  private var applicationDelegate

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

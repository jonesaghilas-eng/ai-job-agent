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
  // The runtime must outlive any particular restored window. On macOS a
  // restored scene can be absent or delayed at launch; keeping this at the App
  // level guarantees that the local service bootstrap is requested whenever
  // the Nexus process starts.
  @StateObject private var runtime = LocalRuntime()

  var body: some Scene {
    WindowGroup("Nexus") {
      ContentView(runtime: runtime)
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

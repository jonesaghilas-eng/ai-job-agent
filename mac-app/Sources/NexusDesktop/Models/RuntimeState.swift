import Foundation

enum RuntimeState: Equatable {
  case starting(message: String)
  case paused(message: String)
  case ready
  case unavailable(message: String)

  var isReady: Bool {
    if case .ready = self { return true }
    return false
  }
}

enum BrowserState: Equatable {
  case idle
  case loading
  case ready
  case failed(message: String)
}

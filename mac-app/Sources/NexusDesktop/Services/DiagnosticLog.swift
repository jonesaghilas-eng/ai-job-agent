import Foundation

/// Bounded local diagnostics for the native shell. A failing loop must retain
/// recent evidence without being able to consume the user's application disk.
enum DiagnosticLog {
  private static let lock = NSLock()
  private static let maximumBytes = 1 * 1024 * 1024
  private static let archivedFiles = 3

  static func append(_ data: Data, to file: URL) {
    guard !data.isEmpty, data.count <= maximumBytes else { return }

    lock.lock()
    defer { lock.unlock() }

    let manager = FileManager.default
    let currentSize = (try? file.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
    if currentSize + data.count > maximumBytes {
      rotate(file, manager: manager)
    }

    if manager.fileExists(atPath: file.path), let handle = try? FileHandle(forWritingTo: file) {
      defer { try? handle.close() }
      _ = try? handle.seekToEnd()
      try? handle.write(contentsOf: data)
    } else {
      try? data.write(to: file, options: .atomic)
    }
  }

  private static func rotate(_ file: URL, manager: FileManager) {
    let oldest = archiveURL(for: file, index: archivedFiles)
    try? manager.removeItem(at: oldest)

    if archivedFiles > 1 {
      for index in stride(from: archivedFiles - 1, through: 1, by: -1) {
        let source = archiveURL(for: file, index: index)
        let destination = archiveURL(for: file, index: index + 1)
        guard manager.fileExists(atPath: source.path) else { continue }
        try? manager.moveItem(at: source, to: destination)
      }
    }

    guard manager.fileExists(atPath: file.path) else { return }
    try? manager.moveItem(at: file, to: archiveURL(for: file, index: 1))
  }

  private static func archiveURL(for file: URL, index: Int) -> URL {
    file.appendingPathExtension("\(index)")
  }
}

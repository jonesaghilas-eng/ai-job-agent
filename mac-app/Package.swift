// swift-tools-version: 6.0
import PackageDescription

let package = Package(
  name: "NexusDesktop",
  platforms: [.macOS(.v14)],
  products: [.executable(name: "NexusDesktop", targets: ["NexusDesktop"])],
  targets: [
    .executableTarget(
      name: "NexusDesktop",
      path: "Sources/NexusDesktop",
      linkerSettings: [.linkedFramework("Security")]
    )
  ]
)

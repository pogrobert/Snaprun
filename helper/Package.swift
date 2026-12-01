// swift-tools-version:6.0
import PackageDescription

// snaprun-helper: the resident process the Snaprun mod spawns. It reads the
// iOS Simulator's accessibility tree and injects touches through Apple's
// private CoreSimulator, SimulatorKit and AccessibilityPlatformTranslation
// frameworks, loaded at run time with dlopen (nothing links against them).
let package = Package(
  name: "snaprun-helper",
  platforms: [.macOS(.v14)],
  targets: [
    // The private-API bridge, in Objective-C: these frameworks have no
    // headers, and their methods are easiest to reach from ObjC.
    .target(
      name: "SimBridge",
      linkerSettings: [.linkedFramework("AppKit"), .linkedFramework("IOSurface")]
    ),
    .executableTarget(
      name: "snaprun-helper",
      dependencies: ["SimBridge"],
      plugins: ["EmbedJS"]
    ),
    // Page scripts (WebScript.js) are real JS files; this plugin turns each
    // into a Swift string at build time, so the helper stays one binary.
    .executableTarget(name: "embed-js"),
    .plugin(name: "EmbedJS", capability: .buildTool(), dependencies: ["embed-js"]),
  ],
  swiftLanguageModes: [.v5]
)

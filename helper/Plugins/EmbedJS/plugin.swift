import Foundation
import PackagePlugin

/// Turns each .js file in a target into a Swift string constant at build time,
/// so scripts stay real JS files (lintable, runnable in DevTools) and the
/// helper still ships as one binary.
@main
struct EmbedJS: BuildToolPlugin {
  func createBuildCommands(context: PluginContext, target: Target) throws -> [Command] {
    guard let target = target as? SourceModuleTarget else { return [] }
    let tool = try context.tool(named: "embed-js")
    return target.sourceFiles(withSuffix: "js").map { file in
      let output = context.pluginWorkDirectoryURL
        .appending(path: file.url.deletingPathExtension().lastPathComponent + ".swift")
      return .buildCommand(
        displayName: "Embedding \(file.url.lastPathComponent)",
        executable: tool.url,
        arguments: [file.url.path, output.path],
        inputFiles: [file.url],
        outputFiles: [output]
      )
    }
  }
}

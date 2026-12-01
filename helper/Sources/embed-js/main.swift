import Foundation

// embed-js <input.js> <output.swift>
//
// Writes a Swift file holding the script as a string constant named after the
// file, lowerCamelCased (WebScript.js → webScript). Run by Plugins/EmbedJS at
// build time.

let args = CommandLine.arguments
guard args.count == 3 else {
  FileHandle.standardError.write("usage: embed-js <input.js> <output.swift>\n".data(using: .utf8)!)
  exit(2)
}
let input = URL(fileURLWithPath: args[1])
let script = try String(contentsOf: input, encoding: .utf8)
let base = input.deletingPathExtension().lastPathComponent
let name = base.prefix(1).lowercased() + base.dropFirst()

// A raw-string delimiter the script can't close early.
var hashes = "#"
while script.contains("\"\"\"" + hashes) { hashes += "#" }

let swift = """
  // Generated from \(input.lastPathComponent) by embed-js. Edit the .js file.
  let \(name) = \(hashes)\"\"\"
  \(script)
  \"\"\"\(hashes)

  """
try swift.write(to: URL(fileURLWithPath: args[2]), atomically: true, encoding: .utf8)

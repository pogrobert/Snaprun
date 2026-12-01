import Foundation
import SimBridge

func nowMs() -> Double { Double(DispatchTime.now().uptimeNanoseconds) / 1_000_000 }

struct HelperError: Error, CustomStringConvertible {
  let description: String
  init(_ d: String) { description = d }
}

/// One element as Snaprun shows it, with its ref.
struct Item {
  let ref: String
  let element: SBElement
  let offscreen: Bool

  var center: CGPoint { CGPoint(x: element.frame.midX, y: element.frame.midY) }
}

/// A read of the screen: the app's name and its elements with refs.
struct Screen {
  let app: String
  let items: [Item]
  let total: Int
  let readMs: Double
  /// "keyboard up …" when the on-screen keyboard's keys were left out.
  var keyboard: String? = nil

  /// What changes when the screen changes: roles, labels, values and frames.
  var signature: String {
    items.map { i in
      let f = i.element.frame
      return "\(i.ref)|\(i.element.value ?? "")|\(i.element.selected ? "s" : "")|\(Int(f.minX)),\(Int(f.minY)),\(Int(f.width)),\(Int(f.height))"
    }.joined(separator: ";")
  }

  func item(_ ref: String) -> Item? { items.first { $0.ref == ref } }
}

/// Short role names for the compact listing.
private let roleNames: [String: String] = [
  "AXButton": "button", "AXStaticText": "text", "AXHeading": "heading", "AXTextField": "field",
  "AXSecureTextField": "secure", "AXTextArea": "textarea", "AXSearchField": "search", "AXCheckBox": "checkbox",
  "AXSwitch": "switch", "AXToggle": "switch", "AXSlider": "slider", "AXImage": "image", "AXLink": "link",
  "AXCell": "cell", "AXRadioButton": "radio", "AXPopUpButton": "popup", "AXMenuButton": "menu",
  "AXIncrementor": "stepper", "AXTabGroup": "tabs", "AXTab": "tab", "AXProgressIndicator": "progress",
  "AXGroup": "group", "AXScrollArea": "scroll", "AXTable": "table", "AXList": "list", "AXWindow": "window",
  "AXKeyboard": "keyboard", "AXKey": "key",
]

func shortRole(_ e: SBElement) -> String {
  if let sub = e.subrole, sub == "AXSwitch" || sub == "AXToggle" { return "switch" }
  if let sub = e.subrole, sub == "AXSearchField" { return "search" }
  if let name = roleNames[e.role] { return name }
  let r = e.role.hasPrefix("AX") ? String(e.role.dropFirst(2)) : e.role
  return r.lowercased()
}

/// Keeps refs stable per simulator: the same element (role, label, id, and
/// which of its kind it is) keeps its ref from one read to the next.
final class RefTable {
  private var refs: [String: Int] = [:]
  private var next = 1

  func ref(for key: String) -> String {
    if let n = refs[key] { return "e\(n)" }
    let n = next
    next += 1
    refs[key] = n
    return "e\(n)"
  }

  /// Whether this table gave out the ref. A restarted helper starts over at
  /// e1, so a ref from an earlier helper could name a different element.
  func issued(_ ref: String) -> Bool {
    guard ref.hasPrefix("e"), let n = Int(ref.dropFirst()) else { return false }
    return n >= 1 && n < next
  }

  func makeScreen(_ elements: [SBElement], size: CGSize, readMs: Double) -> Screen {
    let app = elements.first(where: { $0.depth == 0 })?.label ?? "?"
    // The on-screen keyboard is ~30 plain buttons ("q", "shift", "space").
    // Listed, it buries the screen and invites tapping keys one by one; typing
    // goes through ios_type. Found by its shape: buttons with the keyboard's
    // ids plus 10 or more one-character buttons. Its return key stays listed.
    let keyIds: Set<String> = ["shift", "delete", "space", "more"]
    let oneChar = elements.filter { $0.role == "AXButton" && ($0.label?.count ?? 0) == 1 }
    let hasKeyIds = elements.contains { keyIds.contains($0.identifier ?? "") }
    var keyboardTop: CGFloat? = nil
    if hasKeyIds && oneChar.count >= 10 {
      keyboardTop = oneChar.map { $0.frame.minY }.min()
    }
    var hiddenKeys = 0
    var seen: [String: Int] = [:]
    var items: [Item] = []
    // Some trees list the same element twice (MapKit's pins, once per layer):
    // the same role, label, value and frame is listed once.
    var listed = Set<String>()
    let bounds = CGRect(origin: .zero, size: size)
    for e in elements where e.depth > 0 {
      // Skip containers that say nothing: no label, value or identifier.
      if e.label == nil && e.value == nil && e.identifier == nil { continue }
      // A label-less generic element is what a screen leaves behind in the tree
      // for ~0.7 s after a navigation pop (a ghost "#BackButton"), well after
      // the pixels have settled. It carries no role a person could act on.
      if e.role == "AXGenericElement" && e.label == nil && e.value == nil { continue }
      if e.frame.width <= 0 || e.frame.height <= 0 { continue }
      if let top = keyboardTop, e.frame.minY >= top - 1, e.role == "AXButton" || e.role == "AXKey" {
        let returnKeys: Set<String> = ["return", "search", "go", "done", "send", "next", "join", "continue", "route"]
        if !returnKeys.contains((e.label ?? "").lowercased()) {
          hiddenKeys += 1
          continue
        }
      }
      let f = e.frame
      let same = "\(e.role)|\(e.label ?? "")|\(e.value ?? "")|\(Int(f.minX)),\(Int(f.minY)),\(Int(f.width)),\(Int(f.height))"
      if !listed.insert(same).inserted { continue }
      let base = "\(e.role)|\(e.label ?? "")|\(e.identifier ?? "")"
      let n = seen[base, default: 0]
      seen[base] = n + 1
      let ref = ref(for: "\(base)|\(n)")
      items.append(Item(ref: ref, element: e, offscreen: !bounds.intersects(e.frame)))
    }
    var screen = Screen(app: app, items: items, total: elements.count, readMs: readMs)
    if hiddenKeys > 0, let top = keyboardTop {
      screen.keyboard = "keyboard up from y=\(Int(top)) (\(hiddenKeys) keys not listed; type with ios_type)"
    }
    return screen
  }
}

private func clip(_ s: String, _ max: Int = 100) -> String {
  let flat = s.replacingOccurrences(of: "\n", with: " ").replacingOccurrences(of: "\"", with: "'")
  return flat.count > max ? String(flat.prefix(max - 1)) + "…" : flat
}

func describe(_ item: Item) -> String {
  let e = item.element
  let role = shortRole(e)
  var line = "\(item.ref) \(role)"
  if let label = e.label { line += " \"\(clip(label))\"" }
  if var value = e.value, value != e.label {
    if role == "switch" || role == "checkbox" { value = value == "1" ? "on" : value == "0" ? "off" : value }
    line += " = \"\(clip(value, 60))\""
  }
  if let id = e.identifier { line += " #\(clip(id, 60))" }
  let f = e.frame
  line += " @\(Int(f.minX.rounded())),\(Int(f.minY.rounded())) \(Int(f.width.rounded()))x\(Int(f.height.rounded()))"
  if !e.enabled { line += " disabled" }
  if e.selected { line += " selected" }
  if item.offscreen { line += " offscreen" }
  return line
}

func render(_ screen: Screen) -> String {
  var out = "\(screen.app): \(screen.items.count) elements, read in \(Int(screen.readMs.rounded())) ms\n"
  if let keyboard = screen.keyboard { out += "(\(keyboard))\n" }
  for item in screen.items { out += describe(item) + "\n" }
  return out
}

import Foundation

/// USB HID usages (page 7) for a US keyboard layout.
enum HID {
  static let shift: UInt32 = 0xE1
  static let command: UInt32 = 0xE3
  static let returnKey: UInt32 = 0x28
  static let escape: UInt32 = 0x29
  static let backspace: UInt32 = 0x2A
  static let tab: UInt32 = 0x2B
  static let space: UInt32 = 0x2C
  static let a: UInt32 = 0x04
  static let v: UInt32 = 0x19

  /// Named keys for `key` requests.
  static let named: [String: UInt32] = [
    "return": returnKey, "enter": returnKey, "escape": escape, "delete": backspace, "backspace": backspace,
    "tab": tab, "space": space, "forwarddelete": 0x4C, "right": 0x4F, "left": 0x50, "down": 0x51, "up": 0x52,
    "home": 0x4A, "end": 0x4D, "pageup": 0x4B, "pagedown": 0x4E,
  ]

  /// The usage for a character and whether it needs shift, or nil when the
  /// US layout has no key for it.
  static func key(for c: Character) -> (UInt32, Bool)? {
    guard let scalar = c.unicodeScalars.first, c.unicodeScalars.count == 1, scalar.isASCII else { return nil }
    let v = scalar.value
    switch v {
    case 0x61...0x7A: return (a + (v - 0x61), false)  // a-z
    case 0x41...0x5A: return (a + (v - 0x41), true)  // A-Z
    case 0x31...0x39: return (0x1E + (v - 0x31), false)  // 1-9
    case 0x30: return (0x27, false)  // 0
    default: break
    }
    let table: [Character: (UInt32, Bool)] = [
      "\n": (returnKey, false), "\t": (tab, false), " ": (space, false),
      "!": (0x1E, true), "@": (0x1F, true), "#": (0x20, true), "$": (0x21, true), "%": (0x22, true),
      "^": (0x23, true), "&": (0x24, true), "*": (0x25, true), "(": (0x26, true), ")": (0x27, true),
      "-": (0x2D, false), "_": (0x2D, true), "=": (0x2E, false), "+": (0x2E, true),
      "[": (0x2F, false), "{": (0x2F, true), "]": (0x30, false), "}": (0x30, true),
      "\\": (0x31, false), "|": (0x31, true), ";": (0x33, false), ":": (0x33, true),
      "'": (0x34, false), "\"": (0x34, true), "`": (0x35, false), "~": (0x35, true),
      ",": (0x36, false), "<": (0x36, true), ".": (0x37, false), ">": (0x37, true),
      "/": (0x38, false), "?": (0x38, true),
    ]
    return table[c]
  }
}

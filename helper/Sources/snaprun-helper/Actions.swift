import Foundation
import SimBridge

/// Input beyond a tap: swipes and scrolls, typing and keys, hardware
/// buttons, and app control. Each acts, then (with `settle`) waits for the
/// screen to settle and returns it, as `tap` does.
extension Driver {
  /// Runs an input, then reports its time and, with `settle`, the new screen.
  func act(_ udid: String?, settle: Bool, _ body: (SBSimulator) throws -> String) throws -> String {
    let sim = try simulator(udid)
    let seed = sim.screenSeed()
    let t0 = nowMs()
    let what = try body(sim)
    var out = "\(what) (\(fmt(nowMs() - t0)) ms"
    guard settle else { return out + ")\n" }
    let s = try waitForSettle(sim, seedBefore: seed)
    out += ", settle \(Int(s.ms.rounded())) ms: \(s.how))\n"
    return out + render(s.screen)
  }

  /// The visible part of an element, or the screen.
  private func region(_ sim: SBSimulator, ref: String?) throws -> CGRect {
    let screenRect = CGRect(origin: .zero, size: sim.screenSize)
    guard let ref else { return screenRect }
    let (_, screen) = try snapshot(sim.udid)
    guard let item = screen.item(ref) else {
      throw HelperError("\(ref) is not on the screen now. Current screen:\n" + render(screen))
    }
    let r = item.element.frame.intersection(screenRect)
    if r.isNull || r.width < 10 || r.height < 10 { throw HelperError("\(ref) has no room on screen to swipe in.") }
    return r
  }

  func swipe(udid: String?, from: CGPoint, to: CGPoint, durationMs: Double, settle: Bool) throws -> String {
    try act(udid, settle: settle) { sim in
      try sim.swipe(from: from, to: to, duration: durationMs / 1000, hold: 0)
      return "Swiped \(Int(from.x)),\(Int(from.y)) → \(Int(to.x)),\(Int(to.y)) over \(Int(durationMs)) ms"
    }
  }

  /// Scrolls the screen, or the element `ref`, so that content further
  /// `direction` comes into view ("down" shows what is below: the finger moves
  /// up). The drag holds still before lifting so the view does not fling, so
  /// each step moves about 40% of the region. With `until`, repeats (up to 10
  /// steps) until an element whose label or identifier contains that text is
  /// wholly on screen, or the screen stops moving (the end of the content).
  func scroll(udid: String?, direction: String, ref: String?, until: String?, settle: Bool) throws -> String {
    let sim = try simulator(udid)
    let r = try region(sim, ref: ref)
    // Keep clear of the edges, where swipes become system gestures.
    let inner = r.insetBy(dx: max(r.width * 0.15, 4), dy: max(r.height * 0.15, 4))
    let (from, to): (CGPoint, CGPoint)
    switch direction.lowercased() {
    case "down": (from, to) = (CGPoint(x: inner.midX, y: inner.maxY), CGPoint(x: inner.midX, y: inner.minY + inner.height * 0.3))
    case "up": (from, to) = (CGPoint(x: inner.midX, y: inner.minY), CGPoint(x: inner.midX, y: inner.maxY - inner.height * 0.3))
    case "right": (from, to) = (CGPoint(x: inner.maxX, y: inner.midY), CGPoint(x: inner.minX + inner.width * 0.3, y: inner.midY))
    case "left": (from, to) = (CGPoint(x: inner.minX, y: inner.midY), CGPoint(x: inner.maxX - inner.width * 0.3, y: inner.midY))
    default: throw HelperError("direction must be up, down, left or right (the way the content moves into view)")
    }

    let bounds = CGRect(origin: .zero, size: sim.screenSize)
    func found(_ screen: Screen) -> Item? {
      guard let needle = until?.lowercased(), !needle.isEmpty else { return nil }
      return screen.items.first { i in
        let hay = "\(i.element.label ?? "") \(i.element.identifier ?? "")".lowercased()
        return hay.contains(needle) && bounds.contains(i.element.frame)
      }
    }

    let t0 = nowMs()
    var (_, screen) = try snapshot(sim.udid)
    if let hit = found(screen) {
      return "Already on screen: \(describe(hit))\n" + render(screen)
    }
    var steps = 0
    var how = ""
    let maxSteps = until == nil ? 1 : 10
    while steps < maxSteps {
      let seed = sim.screenSeed()
      let before = screen.signature
      try sim.swipe(from: from, to: to, duration: 0.3, hold: 0.12)
      steps += 1
      if !settle && until == nil {
        return "Scrolled \(direction) once (\(fmt(nowMs() - t0)) ms)\n"
      }
      let s = try waitForSettle(sim, seedBefore: seed)
      screen = s.screen
      how = s.how
      if let hit = found(screen) {
        return "Scrolled \(direction) \(steps)× until \(hit.ref) was on screen (\(Int((nowMs() - t0).rounded())) ms)\n" + render(screen)
      }
      if screen.signature == before {
        let tail = until == nil ? "" : "; \"\(until!)\" not found"
        return "Scrolled \(direction) \(steps)×: the content stopped moving (its end)\(tail) (\(Int((nowMs() - t0).rounded())) ms)\n" + render(screen)
      }
    }
    let tail = until == nil ? "" : "; \"\(until!)\" not found after \(steps) steps"
    return "Scrolled \(direction) \(steps)×\(tail) (\(Int((nowMs() - t0).rounded())) ms, last settle: \(how))\n" + render(screen)
  }

  /// Types text with key events (US layout). With `ref`, taps that field
  /// first. Text the US layout cannot type (é, ☕) is set as the field's value
  /// through accessibility instead, which needs `ref`: iOS ignores Command-V
  /// of host pasteboard text sent as keys.
  func type(udid: String?, text: String, ref: String?, clear: Bool, submit: Bool, settle: Bool) throws -> String {
    let keys = text.map { HID.key(for: $0) }
    let typeable = !keys.contains { $0 == nil }
    if !typeable {
      guard let ref else {
        throw HelperError("\"\(text)\" has characters a US keyboard cannot type; give the field's ref so it can be set through accessibility.")
      }
      return try act(udid, settle: settle) { sim in
        let (_, screen) = try snapshot(sim.udid)
        guard let item = screen.item(ref) else { throw HelperError("\(ref) is not on the screen now.") }
        let old = clear ? "" : (item.element.value.flatMap { $0 == item.element.label ? nil : $0 } ?? "")
        try sim.setText(old + text, of: item.element)
        if submit { try sim.pressKey(HID.returnKey, modifiers: []) }
        return "Set \(ref) to \"\(old + text)\" through accessibility\(submit ? " and pressed Return" : "")"
      }
    }
    var prefix = ""
    if let ref {
      // Tap the field and let the keyboard come up before typing.
      let tapped = try tap(udid: udid, ref: ref, point: nil, press: false, settle: true)
      prefix = String(tapped.split(separator: "\n").first ?? "") + "\n"
    }
    return prefix
      + (try act(udid, settle: settle) { sim in
        if clear {
          try sim.pressKey(HID.a, modifiers: [NSNumber(value: HID.command)])
          try sim.pressKey(HID.backspace, modifiers: [])
        }
        for key in keys {
          let (usage, shifted) = key!
          try sim.pressKey(usage, modifiers: shifted ? [NSNumber(value: HID.shift)] : [])
        }
        if submit { try sim.pressKey(HID.returnKey, modifiers: []) }
        let shown = text.count > 40 ? String(text.prefix(39)) + "…" : text
        return "Typed \"\(shown)\"\(clear ? " over the old text" : "")\(submit ? " and Return" : "")"
      })
  }

  func key(udid: String?, name: String, settle: Bool) throws -> String {
    guard let usage = HID.named[name.lowercased()] else {
      throw HelperError("No key \(name); one of \(HID.named.keys.sorted().joined(separator: ", "))")
    }
    return try act(udid, settle: settle) { sim in
      try sim.pressKey(usage, modifiers: [])
      return "Pressed \(name)"
    }
  }

  func button(udid: String?, name: String, settle: Bool) throws -> String {
    try act(udid, settle: settle) { sim in
      try sim.pressButton(name)
      return "Pressed the \(name) button"
    }
  }

  func app(udid: String?, action: String, bundleID: String?, url: String?, settle: Bool) throws -> String {
    try act(udid, settle: settle) { sim in
      switch action {
      case "launch", "terminate", "restart":
        guard let id = bundleID, !id.isEmpty else { throw HelperError("\(action) needs bundle_id") }
        if action != "launch" { try? sim.terminateApp(id) }
        if action == "terminate" { return "Terminated \(id)" }
        var error: NSError?
        let pid = sim.launchApp(id, error: &error)
        if pid == 0 { throw HelperError(error?.localizedDescription ?? "Could not launch \(id)") }
        // A cold launch can take seconds before the app is frontmost for
        // accessibility; until then reads see only the status bar. Wait for it.
        let t0 = nowMs()
        while sim.frontmostPid() != pid && nowMs() - t0 < 10_000 { usleep(50_000) }
        let waited = Int((nowMs() - t0).rounded())
        let front = sim.frontmostPid() == pid ? "frontmost after \(waited) ms" : "still not frontmost after \(waited) ms"
        return "\(action == "restart" ? "Restarted" : "Launched") \(id) (pid \(pid), \(front))"
      case "open_url":
        guard let url, !url.isEmpty else { throw HelperError("open_url needs url") }
        let before = sim.frontmostPid()
        try sim.openURL(url)
        // The URL's app can take seconds to come up; until then reads see the
        // old app or just the status bar. Wait for the frontmost app to change
        // (a URL the frontmost app handles itself never changes it).
        let t0 = nowMs()
        var front = sim.frontmostPid()
        while (front == before || front == 0) && nowMs() - t0 < 5000 {
          usleep(50_000)
          front = sim.frontmostPid()
        }
        let waited = Int((nowMs() - t0).rounded())
        return "Opened \(url) (\(front != before && front != 0 ? "pid \(front) frontmost after \(waited) ms" : "frontmost app unchanged after \(waited) ms"))"
      default:
        throw HelperError("action must be launch, terminate, restart or open_url")
      }
    }
  }
}

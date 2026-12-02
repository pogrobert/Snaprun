import Darwin
import Foundation

/// One listed thing on a web page, with its ref.
struct WebRow {
  let ref: String
  let index: Int  // into the page script's element list
  let role: String
  let name: String
  let value: String
  let ident: String
  let frame: CGRect
  let states: String
}

/// A read of the current tab.
struct WebScreen {
  var url = ""
  var title = ""
  var rows: [WebRow] = []
  var above = 0
  var below = 0
  var covered = 0
  var frames = 0
  var readMs = 0.0
  var dialog: String?
  var tab = 1
  var tabs = 1

  var signature: String {
    rows.map { "\($0.ref)|\($0.value)|\($0.states)|\(Int($0.frame.minX)),\(Int($0.frame.minY))" }.joined(separator: ";")
  }
}

/// A Chrome driven over the DevTools protocol. `own`: Snaprun's own Chrome,
/// started on first use with its own profile. `real`: the person's running
/// Chrome, reached once they turn on remote debugging
/// (chrome://inspect/#remote-debugging); Snaprun opens its own tabs there and
/// drives only those, and never quits that Chrome.
final class Browser {
  enum Mode { case own, real }
  static let shared = Browser(mode: .own)
  static let real = Browser(mode: .real)
  let mode: Mode
  init(mode: Mode) { self.mode = mode }

  /// The person's Chrome profile folder, where Chrome writes DevToolsActivePort
  /// while remote debugging is on.
  static var realChromeDir: String {
    ProcessInfo.processInfo.environment["SNAPRUN_CHROME_DIR"]
      ?? NSHomeDirectory() + "/Library/Application Support/Google/Chrome"
  }

  static func realChromeEndpoint() -> URL? {
    guard let text = try? String(contentsOfFile: realChromeDir + "/DevToolsActivePort", encoding: .utf8) else { return nil }
    let lines = text.split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }
    guard lines.count >= 2, let port = Int(lines[0]) else { return nil }
    return URL(string: "ws://127.0.0.1:\(port)\(lines[1])")
  }

  /// The profile folder. Chrome 136+ refuses remote debugging on the default
  /// profile, and a separate one keeps Snaprun out of the person's own.
  static let profile = NSHomeDirectory() + "/Library/Application Support/Snaprun/Chrome"
  /// How long the network and the DOM must stay quiet to call the page settled.
  static let quietMs = Double(ProcessInfo.processInfo.environment["SNAPRUN_WEB_QUIET_MS"] ?? "") ?? 100
  /// Most visible text blocks listed per read.
  static let maxText = 150

  private var cdp: CDP?
  private var headless = ProcessInfo.processInfo.environment["SNAPRUN_HEADLESS"] == "1"
  private let refs = RefTable()

  // State the CDP reader thread updates from events.
  private let lock = NSLock()
  private var session: String?
  private var targetId: String?
  private var mainFrame: String?
  private var world: Int?
  private var inflight: [String: Double] = [:]
  private var lastNet = 0.0
  private var loading = false
  private var dialog: (type: String, message: String)?
  private var pages: [String] = []  // page targets, in the order they opened
  private var popup: String?  // a tab the current one opened
  private var ours: Set<String> = []  // in the person's Chrome: the tabs Snaprun opened
  private var chooser: Int?  // the file input a click asked to open a picker for

  private func locked<T>(_ body: () -> T) -> T {
    lock.lock()
    defer { lock.unlock() }
    return body()
  }

  // MARK: - Launch and attach

  /// The connection and the current tab's session, launching Chrome or
  /// finding a tab if needed. `headless` only counts at launch.
  @discardableResult
  func connect(headless: Bool? = nil) throws -> (CDP, String) {
    if let cdp, !cdp.isClosed {
      if let s = locked({ session }) { return (cdp, s) }
      try attachSomePage(cdp)
      return (cdp, locked { session! })
    }
    if let headless { self.headless = headless }
    let cdp = mode == .real ? try connectReal() : try launch()
    self.cdp = cdp
    try attachSomePage(cdp)
    return (cdp, locked { session! })
  }

  private func connectReal() throws -> CDP {
    guard let url = Browser.realChromeEndpoint() else {
      throw HelperError(
        "Remote debugging is off in your Chrome. Turn it on at chrome://inspect/#remote-debugging, or use the Claude in Chrome extension.")
    }
    locked {
      session = nil
      targetId = nil
      pages = []
      popup = nil
      ours = []
    }
    let cdp = CDP.connect(webSocket: url)
    cdp.onEvent { [weak self] in self?.event($0) }
    do {
      // Chrome asks the person to allow the connection first.
      try cdp.send("Target.setDiscoverTargets", ["discover": true], timeout: 60)
    } catch {
      cdp.terminate()
      throw HelperError(
        "Could not connect to your Chrome (\(error)). If Chrome asked whether to allow remote debugging, allow it and try again.")
    }
    return cdp
  }

  private func launch() throws -> CDP {
    guard let browser = CDP.findBrowser() else {
      throw HelperError("No Chrome found. Install Google Chrome (or Chromium) in /Applications.")
    }
    try FileManager.default.createDirectory(
      atPath: Browser.profile, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    try clearStaleBrowser()
    var args = [
      "--remote-debugging-pipe", "--user-data-dir=\(Browser.profile)",
      "--no-first-run", "--no-default-browser-check", "--disable-search-engine-choice-screen",
      "--hide-crash-restore-bubble",
      // A window behind others must not have its timers and frames throttled:
      // settle waits on them.
      "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding",
      "--disable-background-timer-throttling",
      "--window-size=1280,900",
    ]
    if headless { args.append("--headless=new") }
    args.append("about:blank")
    locked {
      session = nil
      targetId = nil
      pages = []
      popup = nil
    }
    let cdp = try CDP.launch(browser: browser, arguments: args)
    cdp.onEvent { [weak self] in self?.event($0) }
    do {
      try cdp.send("Target.setDiscoverTargets", ["discover": true], timeout: 20)
    } catch {
      cdp.terminate()
      throw HelperError(
        "Chrome did not start (\(error)). If a Chrome window is open on Snaprun's profile, quit it and try again.")
    }
    return cdp
  }

  /// A Chrome left on Snaprun's profile by a helper that died holds the
  /// profile lock, and a new Chrome would hand over to it and exit. Quit it.
  /// One still owned by a live helper (another Claude session) is reported.
  private func clearStaleBrowser() throws {
    let ps = Process()
    ps.executableURL = URL(fileURLWithPath: "/bin/ps")
    ps.arguments = ["-axo", "pid=,ppid=,command="]
    let out = Pipe()
    ps.standardOutput = out
    try ps.run()
    let data = out.fileHandleForReading.readDataToEndOfFile()
    ps.waitUntilExit()
    var stale: [pid_t] = []
    for line in String(decoding: data, as: UTF8.self).split(separator: "\n") {
      guard line.contains("--user-data-dir=\(Browser.profile)"), !line.contains("--type=") else { continue }
      let parts = line.split(separator: " ", maxSplits: 2, omittingEmptySubsequences: true)
      guard parts.count == 3, let pid = pid_t(parts[0]), let ppid = pid_t(parts[1]) else { continue }
      if ppid == 1 {
        stale.append(pid)
      } else if ppid != getpid() {
        throw HelperError(
          "Snaprun's Chrome is in use by another Snaprun helper (pid \(ppid)), probably another Claude session. Close that session's browser first.")
      }
    }
    for pid in stale { kill(pid, SIGTERM) }
    let deadline = nowMs() + 3000
    while stale.contains(where: { kill($0, 0) == 0 }) && nowMs() < deadline { usleep(50_000) }
  }

  private func attachSomePage(_ cdp: CDP) throws {
    let targets = try cdp.send("Target.getTargets")["targetInfos"] as? [[String: Any]] ?? []
    let ids = targets.filter { $0["type"] as? String == "page" }.compactMap { $0["targetId"] as? String }
    // In the person's Chrome, only tabs Snaprun opened; never theirs.
    let usable = mode == .real ? ids.filter { id in locked { ours.contains(id) } } : ids
    let known = locked { pages.filter(usable.contains) }
    if let id = known.last ?? usable.first {
      try attach(id)
    } else {
      let created = try cdp.send("Target.createTarget", ["url": "about:blank"])
      guard let id = created["targetId"] as? String else { throw HelperError("Could not open a tab") }
      locked { _ = ours.insert(id) }
      try attach(id)
    }
  }

  private func attach(_ id: String) throws {
    guard let cdp else { throw HelperError("The browser is not running") }
    if let old = locked({ session }) {
      _ = try? cdp.send("Target.detachFromTarget", ["sessionId": old], timeout: 2)
    }
    let reply = try cdp.send("Target.attachToTarget", ["targetId": id, "flatten": true])
    guard let s = reply["sessionId"] as? String else { throw HelperError("Could not attach to the tab") }
    locked {
      session = s
      targetId = id
      mainFrame = nil
      world = nil
      inflight = [:]
      loading = false
      dialog = nil
      if !pages.contains(id) { pages.append(id) }
    }
    try cdp.send("Page.enable", session: s)
    try cdp.send("Network.enable", session: s)
    // Install the page script as each document starts, in Snaprun's world, so
    // its DOM-change clock runs from the start: settle then knows a page went
    // quiet during the load instead of timing 100 ms from its first call.
    try cdp.send(
      "Page.addScriptToEvaluateOnNewDocument", ["source": webScript, "worldName": "snaprun", "runImmediately": true],
      session: s)
    let tree = try cdp.send("Page.getFrameTree", session: s)
    let frame = ((tree["frameTree"] as? [String: Any])?["frame"] as? [String: Any])?["id"] as? String
    locked { mainFrame = frame }
    _ = try? cdp.send("Target.activateTarget", ["targetId": id], timeout: 2)
  }

  func shutdown() {
    cdp?.terminate()
    cdp = nil
  }

  // MARK: - Events (reader thread)

  /// Requests that change what a page shows. Images, fonts, media and
  /// beacons don't change the listing, and ads keep them going for seconds.
  private static let watchedTypes: Set<String> = ["Document", "XHR", "Fetch", "Script"]

  private func event(_ m: [String: Any]) {
    let method = m["method"] as? String ?? ""
    let p = m["params"] as? [String: Any] ?? [:]
    let now = nowMs()
    lock.lock()
    defer { lock.unlock() }
    switch method {
    case "Target.targetCreated":
      if let info = p["targetInfo"] as? [String: Any], info["type"] as? String == "page",
        let id = info["targetId"] as? String
      {
        let opener = info["openerId"] as? String
        // In the person's Chrome, only tabs Snaprun's own tabs opened.
        if mode == .real {
          guard let opener, ours.contains(opener) || ours.contains(id) else { return }
          ours.insert(id)
        }
        if !pages.contains(id) { pages.append(id) }
        if let opener, opener == targetId { popup = id }
      }
      return
    case "Target.targetDestroyed":
      if let id = p["targetId"] as? String {
        pages.removeAll { $0 == id }
        if id == targetId {
          session = nil
          targetId = nil
        }
      }
      return
    case "Target.detachedFromTarget":
      if let s = p["sessionId"] as? String, s == session {
        session = nil
        targetId = nil
      }
      return
    default:
      break
    }
    guard let s = m["sessionId"] as? String, s == session else { return }
    switch method {
    case "Network.requestWillBeSent":
      if let id = p["requestId"] as? String, Browser.watchedTypes.contains(p["type"] as? String ?? "Document") {
        inflight[id] = now
        lastNet = now
      }
    case "Network.loadingFinished", "Network.loadingFailed":
      if let id = p["requestId"] as? String, inflight.removeValue(forKey: id) != nil { lastNet = now }
    case "Page.frameStartedLoading":
      if p["frameId"] as? String == mainFrame {
        loading = true
        lastNet = now
      }
    case "Page.domContentEventFired", "Page.loadEventFired":
      loading = false
    case "Page.frameStoppedLoading":
      if p["frameId"] as? String == mainFrame { loading = false }
    case "Page.frameNavigated":
      if let frame = p["frame"] as? [String: Any], frame["parentId"] == nil {
        mainFrame = frame["id"] as? String
        world = nil
      }
    case "Page.javascriptDialogOpening":
      dialog = (p["type"] as? String ?? "alert", p["message"] as? String ?? "")
    case "Page.javascriptDialogClosed":
      dialog = nil
    case "Page.fileChooserOpened":
      chooser = p["backendNodeId"] as? Int
    default:
      break
    }
  }

  // MARK: - Page script

  /// Runs an expression in Snaprun's isolated world on the current tab,
  /// installing the page script first in each new document.
  func eval(_ expression: String, timeout: Double = 10) throws -> Any? {
    let (cdp, s) = try connect()
    for attempt in 0..<2 {
      let context = try worldContext(cdp, s)
      do {
        let r = try cdp.send(
          "Runtime.evaluate", ["expression": expression, "contextId": context, "returnByValue": true], session: s,
          timeout: timeout)
        if let ex = r["exceptionDetails"] as? [String: Any] {
          let what = (ex["exception"] as? [String: Any])?["description"] as? String ?? ex["text"] as? String ?? "error"
          throw HelperError("Page script failed: \(what)")
        }
        return (r["result"] as? [String: Any])?["value"]
      } catch let error as HelperError
        where attempt == 0 && (error.description.contains("context") || error.description.contains("navigated"))
      {
        // The document changed under us: make a world in the new one.
        locked { world = nil }
      }
    }
    throw HelperError("The page kept changing; try again")
  }

  /// The remote object an expression in Snaprun's world evaluates to, or nil.
  private func evalObject(_ expression: String) throws -> String? {
    let (cdp, s) = try connect()
    let context = try worldContext(cdp, s)
    let r = try cdp.send("Runtime.evaluate", ["expression": expression, "contextId": context], session: s)
    let result = r["result"] as? [String: Any]
    if result?["subtype"] as? String == "null" { return nil }
    return result?["objectId"] as? String
  }

  private func worldContext(_ cdp: CDP, _ s: String) throws -> Int {
    if let w = locked({ world }) { return w }
    var frame = locked { mainFrame }
    if frame == nil {
      let tree = try cdp.send("Page.getFrameTree", session: s)
      frame = ((tree["frameTree"] as? [String: Any])?["frame"] as? [String: Any])?["id"] as? String
      locked { mainFrame = frame }
    }
    guard let frame else { throw HelperError("The tab has no page loaded") }
    let r = try cdp.send("Page.createIsolatedWorld", ["frameId": frame, "worldName": "snaprun"], session: s)
    guard let id = r["executionContextId"] as? Int else { throw HelperError("Could not make Snaprun's page world") }
    let installed = try cdp.send("Runtime.evaluate", ["expression": webScript, "contextId": id], session: s)
    if let ex = installed["exceptionDetails"] as? [String: Any] {
      throw HelperError("Snaprun's page script did not load: \(ex["text"] as? String ?? "error")")
    }
    locked { world = id }
    return id
  }

  // MARK: - Reading

  func snapshot(headless: Bool? = nil) throws -> WebScreen {
    try connect(headless: headless)
    let t0 = nowMs()
    var screen = WebScreen()
    let (tab, tabs) = locked { (pages.firstIndex(of: targetId ?? "").map { $0 + 1 } ?? 1, max(pages.count, 1)) }
    screen.tab = tab
    screen.tabs = tabs
    if let d = locked({ dialog }) {
      // The page is blocked until the dialog is answered: no script runs.
      screen.dialog = "\(d.type) \"\(clip(d.message, 200))\""
      if let (cdp, s) = try? connect(),
        let info = try? cdp.send("Target.getTargetInfo", ["targetId": locked { targetId ?? "" }], timeout: 2)["targetInfo"]
          as? [String: Any]
      {
        _ = s
        screen.url = info["url"] as? String ?? ""
        screen.title = info["title"] as? String ?? ""
      }
      screen.readMs = nowMs() - t0
      return screen
    }
    guard let v = try eval("__snaprun.snapshot(\(Browser.maxText))") as? [String: Any] else {
      throw HelperError("The page script returned nothing")
    }
    screen.url = v["url"] as? String ?? ""
    screen.title = v["title"] as? String ?? ""
    screen.above = v["above"] as? Int ?? 0
    screen.below = v["below"] as? Int ?? 0
    screen.covered = v["covered"] as? Int ?? 0
    screen.frames = v["frames"] as? Int ?? 0
    var seen: [String: Int] = [:]
    for case let row as [Any] in v["rows"] as? [Any] ?? [] where row.count >= 10 {
      let role = row[1] as? String ?? "?"
      let name = row[2] as? String ?? ""
      let ident = row[4] as? String ?? ""
      let base = "\(role)|\(name)|\(ident)"
      let n = seen[base, default: 0]
      seen[base] = n + 1
      let num = { (i: Int) in CGFloat((row[i] as? NSNumber)?.doubleValue ?? 0) }
      screen.rows.append(
        WebRow(
          ref: refs.ref(for: "\(base)|\(n)"), index: row[0] as? Int ?? -1, role: role, name: name,
          value: row[3] as? String ?? "", ident: ident, frame: CGRect(x: num(5), y: num(6), width: num(7), height: num(8)),
          states: row[9] as? String ?? ""))
    }
    screen.readMs = nowMs() - t0
    return screen
  }

  /// The row a ref names on the page now, read fresh.
  private func row(_ ref: String) throws -> WebRow {
    guard refs.issued(ref) else {
      throw HelperError("\(ref) was never given out by this browser session. Read the page with web_snapshot.")
    }
    let screen = try snapshot()
    guard let row = screen.rows.first(where: { $0.ref == ref }) else {
      throw HelperError(
        "\(ref) is not on screen now (scrolled away, covered or gone; web_scroll with until finds text). Current page:\n"
          + renderWeb(screen))
    }
    return row
  }

  // MARK: - Settle

  /// Waits until a navigation the input started has loaded, no request that
  /// changes the page has been in flight for `quietMs`, and the DOM has not
  /// changed (and no finite animation run) for `quietMs`. Says how it ended.
  func waitForSettle(after start: Double, cap: Double = 3000) -> String {
    let deadline = start + cap
    var navigated = false
    var netQuietAt: Double?
    func phases() -> String {
      let n = netQuietAt.map { Int(($0 - start).rounded()) } ?? -1
      return " (network quiet at \(n) ms, DOM at \(Int((nowMs() - start).rounded())) ms)"
    }
    while true {
      let now = nowMs()
      let (blocked, busy, net) = locked { () -> (Bool, Bool, Double) in
        if loading { navigated = true }
        return (dialog != nil, loading || inflight.values.contains { now - $0 < 2000 }, lastNet)
      }
      if blocked { return "a dialog opened" }
      if now >= deadline { return busy ? "still loading after \(Int(cap / 1000)) s" : "still changing after \(Int(cap / 1000)) s" }
      if busy || now - max(net, start) < Browser.quietMs {
        usleep(10_000)
        continue
      }
      if netQuietAt == nil { netQuietAt = now }
      guard let q = (try? eval("__snaprun.quiet()", timeout: 1)) as? [Double], q.count >= 2 else {
        usleep(10_000)
        continue
      }
      // Busy: aria-busy, a progress bar or a "Loading…" text on screen.
      let pageBusy = q.count > 2 && q[2] > 0
      if q[0] >= Browser.quietMs && q[1] == 0 && !pageBusy { return (navigated ? "loaded, then quiet" : "quiet") + phases() }
      usleep(useconds_t(max(10, min(50, Browser.quietMs - q[0])) * 1000))
    }
  }

  /// Runs an input, then reports its time and, with `settle`, the new page.
  private func act(settle: Bool, _ body: () throws -> String) throws -> String {
    try connect()
    locked { popup = nil }
    let t0 = nowMs()
    let what = try body()
    var out = "\(what) (\(fmt(nowMs() - t0)) ms"
    guard settle else { return out + ")\n" }
    let s0 = nowMs()
    var how = waitForSettle(after: s0)
    if let opened = locked({ popup }) {
      try attach(opened)
      how += "; it opened a new tab, now the current one: " + waitForSettle(after: nowMs())
    }
    let screen = try snapshot()
    out += ", settle \(Int((nowMs() - s0).rounded())) ms: \(how))\n"
    return out + renderWeb(screen)
  }

  // MARK: - Input

  private func mouse(_ x: Double, _ y: Double, count: Int = 1) throws {
    let (cdp, s) = try connect()
    let dialogOpen = { [unowned self] in locked { dialog != nil } }
    try cdp.send("Input.dispatchMouseEvent", ["type": "mouseMoved", "x": x, "y": y], session: s, abandonIf: dialogOpen)
    for n in 1...max(1, count) {
      for type in ["mousePressed", "mouseReleased"] {
        if dialogOpen() { return }
        try cdp.send(
          "Input.dispatchMouseEvent", ["type": type, "x": x, "y": y, "button": "left", "clickCount": n], session: s,
          abandonIf: dialogOpen)
      }
    }
  }

  /// The point to click for a row: scrolled into view, and not covered.
  private func point(_ ref: String, _ row: WebRow) throws -> (Double, Double) {
    guard let p = try eval("__snaprun.point(\(row.index))") as? [String: Any] else {
      throw HelperError("Could not find \(ref) on the page")
    }
    switch p["error"] as? String {
    case "covered"?:
      throw HelperError(
        "\(ref) is covered by \(p["by"] as? String ?? "something") on top (a banner, dialog or overlay): close that first.")
    case "offscreen"?: throw HelperError("\(ref) could not be scrolled into view")
    case "gone"?: throw HelperError("\(ref) left the page")
    default: break
    }
    guard let x = (p["x"] as? NSNumber)?.doubleValue, let y = (p["y"] as? NSNumber)?.doubleValue else {
      throw HelperError("Could not place \(ref) on screen")
    }
    return (x, y)
  }

  /// Roles that are content, not controls: a click on them rarely does anything.
  static let notControls: Set<String> = ["heading", "text", "alert", "dialog"]

  /// Presses at one point and drags to another (a slider, a cover frame picker), in eight moves.
  func drag(ref: String?, x: Double?, y: Double?, toRef: String?, x2: Double?, y2: Double?, dx: Double?, dy: Double?, settle: Bool) throws -> String {
    try act(settle: settle) {
      var sx: Double, sy: Double
      if let ref {
        let r = try row(ref)
        (sx, sy) = try point(ref, r)
      } else if let x, let y {
        (sx, sy) = (x, y)
      } else {
        throw HelperError("drag needs ref, or x and y, to start from")
      }
      var ex: Double, ey: Double
      if let toRef {
        let r = try row(toRef)
        (ex, ey) = try point(toRef, r)
      } else if let x2, let y2 {
        (ex, ey) = (x2, y2)
      } else {
        (ex, ey) = (sx + (dx ?? 0), sy + (dy ?? 0))
      }
      let (cdp, s) = try connect()
      try cdp.send("Input.dispatchMouseEvent", ["type": "mouseMoved", "x": sx, "y": sy], session: s)
      try cdp.send("Input.dispatchMouseEvent", ["type": "mousePressed", "x": sx, "y": sy, "button": "left", "buttons": 1, "clickCount": 1], session: s)
      for k in 1...8 {
        let f = Double(k) / 8
        try cdp.send(
          "Input.dispatchMouseEvent",
          ["type": "mouseMoved", "x": sx + (ex - sx) * f, "y": sy + (ey - sy) * f, "button": "left", "buttons": 1], session: s)
        usleep(16_000)
      }
      try cdp.send("Input.dispatchMouseEvent", ["type": "mouseReleased", "x": ex, "y": ey, "button": "left", "buttons": 0, "clickCount": 1], session: s)
      return "Dragged from \(Int(sx)),\(Int(sy)) to \(Int(ex)),\(Int(ey))"
    }
  }

  func click(ref: String?, x: Double?, y: Double?, count: Int, force: Bool = false, settle: Bool) throws -> String {
    try act(settle: settle) {
      if let ref {
        let row = try row(ref)
        if row.role == "select" {
          // A native <select> opens an OS menu that page input can't reach.
          throw HelperError("\(ref) is a native dropdown: choose an option with web_type, ref \(ref) and the option's text.")
        }
        if Browser.notControls.contains(row.role) && !force {
          throw HelperError(
            "\(ref) is \(row.role == "alert" ? "an" : "a") \(row.role), not a control: clicking it usually does nothing. Click the control you mean; to close an open dropdown use web_type key \"dismiss\"; force: true clicks it anyway.")
        }
        let (px, py) = try point(ref, row)
        try mouse(px, py, count: count)
        return "Clicked \(ref) \(row.role) \"\(clip(row.name, 60))\"\(count > 1 ? " \(count)×" : "")"
      }
      guard let x, let y else { throw HelperError("click needs ref, or x and y") }
      try mouse(x, y, count: count)
      return "Clicked \(Int(x)),\(Int(y))"
    }
  }

  private struct KeyDef {
    let key: String
    let code: String
    let vk: Int
    let text: String?
  }

  private static let keys: [String: KeyDef] = [
    "return": KeyDef(key: "Enter", code: "Enter", vk: 13, text: "\r"),
    "enter": KeyDef(key: "Enter", code: "Enter", vk: 13, text: "\r"),
    "tab": KeyDef(key: "Tab", code: "Tab", vk: 9, text: nil),
    "escape": KeyDef(key: "Escape", code: "Escape", vk: 27, text: nil),
    "delete": KeyDef(key: "Backspace", code: "Backspace", vk: 8, text: nil),
    "backspace": KeyDef(key: "Backspace", code: "Backspace", vk: 8, text: nil),
    "forward_delete": KeyDef(key: "Delete", code: "Delete", vk: 46, text: nil),
    "space": KeyDef(key: " ", code: "Space", vk: 32, text: " "),
    "up": KeyDef(key: "ArrowUp", code: "ArrowUp", vk: 38, text: nil),
    "down": KeyDef(key: "ArrowDown", code: "ArrowDown", vk: 40, text: nil),
    "left": KeyDef(key: "ArrowLeft", code: "ArrowLeft", vk: 37, text: nil),
    "right": KeyDef(key: "ArrowRight", code: "ArrowRight", vk: 39, text: nil),
    "home": KeyDef(key: "Home", code: "Home", vk: 36, text: nil),
    "end": KeyDef(key: "End", code: "End", vk: 35, text: nil),
    "page_up": KeyDef(key: "PageUp", code: "PageUp", vk: 33, text: nil),
    "page_down": KeyDef(key: "PageDown", code: "PageDown", vk: 34, text: nil),
  ]

  /// Presses a named key, optionally with shift ("shift+tab").
  private func press(_ name: String) throws {
    var lower = name.lowercased()
    var modifiers = 0
    if lower.hasPrefix("shift+") {
      modifiers = 8
      lower = String(lower.dropFirst(6))
    }
    guard let k = Browser.keys[lower] else {
      throw HelperError("Unknown key \(name). Keys: \(Browser.keys.keys.sorted().joined(separator: ", ")), shift+tab")
    }
    let (cdp, s) = try connect()
    var down: [String: Any] = [
      "type": k.text == nil ? "rawKeyDown" : "keyDown", "key": k.key, "code": k.code,
      "windowsVirtualKeyCode": k.vk, "nativeVirtualKeyCode": k.vk, "modifiers": modifiers,
    ]
    if let t = k.text {
      down["text"] = t
      down["unmodifiedText"] = t
    }
    let dialogOpen = { [unowned self] in locked { dialog != nil } }
    try cdp.send("Input.dispatchKeyEvent", down, session: s, abandonIf: dialogOpen)
    if dialogOpen() { return }
    try cdp.send(
      "Input.dispatchKeyEvent",
      ["type": "keyUp", "key": k.key, "code": k.code, "windowsVirtualKeyCode": k.vk, "nativeVirtualKeyCode": k.vk,
       "modifiers": modifiers], session: s, abandonIf: dialogOpen)
  }

  func key(_ name: String, settle: Bool) throws -> String {
    try act(settle: settle) {
      if name.lowercased() == "dismiss" {
        // Close an open dropdown or menu: Escape, then focus moved away.
        try press("escape")
        _ = try? eval("__snaprun.dismiss()")
        return "Dismissed what was open"
      }
      try press(name)
      return "Pressed \(name)"
    }
  }

  func type(ref: String?, text: String, clear: Bool, submit: Bool, settle: Bool) throws -> String {
    try act(settle: settle) {
      var target = ""
      if let ref {
        let row = try row(ref)
        if row.role == "select",
          let r = try eval("__snaprun.choose(\(row.index), \(jsString(text)))") as? [String: Any]
        {
          if let error = r["error"] as? String { throw HelperError("\(ref): \(error)") }
          return "Chose \"\(r["chose"] as? String ?? text)\" in \(ref)"
        }
        // Click into the field as a person would (it may open a picker or
        // move focus), unless it already has focus.
        if !row.states.split(separator: " ").contains("focused") {
          let (px, py) = try point(ref, row)
          try mouse(px, py)
        }
        let focused = try eval("__snaprun.focus(\(row.index), \(clear))") as? String
        if focused == "gone" { throw HelperError("\(ref) left the page when clicked") }
        target = " into \(ref)"
      }
      let (cdp, s) = try connect()
      if !text.isEmpty {
        try cdp.send("Input.insertText", ["text": text], session: s)
      } else if clear {
        try press("backspace")
      }
      // Read back what the field shows (before Return, which may clear it).
      if let ref, !text.isEmpty, !submit, let index = try? row(ref).index,
        let check = (try? eval("__snaprun.checkText(\(index), \(jsString(text)), \(clear))")) as? String, check != "ok"
      {
        throw HelperError("Typed into \(ref), but the field \(check): the text did not land as typed.")
      }
      if submit { try press("return") }
      let shown = text.count > 60 ? String(text.prefix(59)) + "…" : text
      return "Typed \"\(shown)\"\(target)\(clear ? " over the old text" : "")\(submit ? " and Return" : "")"
    }
  }

  func scroll(direction: String, ref: String?, until: String?, settle: Bool) throws -> String {
    let t0 = nowMs()
    let forward = direction != "up" && direction != "left"
    try connect()
    if let until, !until.isEmpty {
      // Look for the text in the whole page first: one jump instead of steps.
      var steps = 0
      while steps <= 10 {
        let found = try eval("__snaprun.find(\(jsString(until)), \(forward))") as? String ?? "none"
        if found == "visible" {
          let screen = try snapshot()
          let how = steps == 0 ? "Already on screen" : "Scrolled \(steps)× until it showed"
          return "\(how): \"\(until)\" (\(Int((nowMs() - t0).rounded())) ms)\n" + renderWeb(screen)
        }
        if found == "scrolled" {
          _ = waitForSettle(after: nowMs())
          steps += 1
          continue
        }
        // Not in the page yet (a list that loads as you scroll): one step.
        let before = try snapshot().signature
        try wheel(forward: forward, direction: direction, ref: ref)
        _ = waitForSettle(after: nowMs())
        steps += 1
        if try snapshot().signature == before {
          let screen = try snapshot()
          return "Scrolled \(direction) \(steps)×: the page stopped moving and \"\(until)\" is not on it (\(Int((nowMs() - t0).rounded())) ms)\n"
            + renderWeb(screen)
        }
      }
      let screen = try snapshot()
      return "Scrolled \(direction) \(steps)× without finding \"\(until)\" (\(Int((nowMs() - t0).rounded())) ms)\n"
        + renderWeb(screen)
    }
    return try act(settle: settle) {
      try wheel(forward: forward, direction: direction, ref: ref)
      return "Scrolled \(direction)\(ref.map { " inside \($0)" } ?? "")"
    }
  }

  /// One mouse-wheel step of about 80% of the viewport (or of the element).
  private func wheel(forward: Bool, direction: String, ref: String?) throws {
    var x: Double, y: Double, w: Double, h: Double
    if let ref {
      let row = try row(ref)
      (x, y) = try point(ref, row)
      w = Double(row.frame.width)
      h = Double(row.frame.height)
    } else {
      let size = try eval("[innerWidth, innerHeight]") as? [Double] ?? [1280, 800]
      w = size[0]
      h = size[1]
      x = w / 2
      y = h / 2
    }
    let horizontal = direction == "left" || direction == "right"
    let amount = (horizontal ? w : h) * 0.8 * (forward ? 1 : -1)
    let (cdp, s) = try connect()
    try cdp.send(
      "Input.dispatchMouseEvent",
      ["type": "mouseWheel", "x": x, "y": y, "deltaX": horizontal ? amount : 0, "deltaY": horizontal ? 0 : amount],
      session: s)
  }

  func navigate(url: String?, action: String?, settle: Bool) throws -> String {
    try act(settle: settle) {
      let (cdp, s) = try connect()
      switch action ?? "open" {
      case "back", "forward":
        let history = try cdp.send("Page.getNavigationHistory", session: s)
        let index = history["currentIndex"] as? Int ?? 0
        let entries = history["entries"] as? [[String: Any]] ?? []
        let to = index + (action == "back" ? -1 : 1)
        guard entries.indices.contains(to), let id = entries[to]["id"] as? Int else {
          throw HelperError("No page to go \(action!) to")
        }
        try cdp.send("Page.navigateToHistoryEntry", ["entryId": id], session: s)
        return "Went \(action!) to \(entries[to]["url"] as? String ?? "?")"
      case "reload":
        try cdp.send("Page.reload", session: s)
        return "Reloaded"
      default:
        guard var u = url?.trimmingCharacters(in: .whitespaces), !u.isEmpty else {
          throw HelperError("navigate needs a url, or action back, forward or reload")
        }
        if !u.contains("://") && !u.hasPrefix("about:") && !u.hasPrefix("data:") {
          u = (u.hasPrefix("localhost") || u.hasPrefix("127.0.0.1") ? "http://" : "https://") + u
        }
        let r = try cdp.send("Page.navigate", ["url": u], session: s, timeout: 30)
        if let error = r["errorText"] as? String, !error.isEmpty { throw HelperError("Could not open \(u): \(error)") }
        return "Opened \(u)"
      }
    }
  }

  func tabs(action: String?, index: Int?, url: String?, settle: Bool) throws -> String {
    let (cdp, _) = try connect()
    let infos = try cdp.send("Target.getTargets")["targetInfos"] as? [[String: Any]] ?? []
    var byId: [String: [String: Any]] = [:]
    for info in infos where info["type"] as? String == "page" {
      if let id = info["targetId"] as? String, mode == .own || locked({ ours.contains(id) }) { byId[id] = info }
    }
    let order = locked { () -> [String] in
      pages = pages.filter { byId[$0] != nil } + byId.keys.filter { !pages.contains($0) }.sorted()
      return pages
    }
    let current = locked { targetId }
    func pick() throws -> String {
      guard let index, order.indices.contains(index - 1) else {
        throw HelperError("No tab \(index.map(String.init) ?? "(missing index)"); there are \(order.count)")
      }
      return order[index - 1]
    }
    switch action ?? "list" {
    case "list":
      var out = "\(order.count) tab\(order.count == 1 ? "" : "s"):\n"
      for (i, id) in order.enumerated() {
        let info = byId[id] ?? [:]
        out += "\(i + 1)\(id == current ? "*" : "") \(shortURL(info["url"] as? String ?? "")) \"\(clip(info["title"] as? String ?? "", 80))\"\n"
      }
      return out
    case "select":
      let id = try pick()
      return try act(settle: settle) {
        try attach(id)
        return "Switched to tab \(index!)"
      }
    case "new":
      return try act(settle: settle) {
        let created = try cdp.send("Target.createTarget", ["url": url ?? "about:blank"])
        guard let id = created["targetId"] as? String else { throw HelperError("Could not open a tab") }
        locked { _ = ours.insert(id) }
        try attach(id)
        return "Opened a new tab\(url.map { " on \($0)" } ?? "")"
      }
    case "close":
      let id = index == nil ? (current ?? "") : try pick()
      try cdp.send("Target.closeTarget", ["targetId": id])
      let deadline = nowMs() + 2000
      while locked({ pages.contains(id) }) && nowMs() < deadline { usleep(10_000) }
      return try act(settle: settle) {
        if id == current { locked { session = nil } }
        try connect()
        return "Closed the tab"
      }
    default:
      throw HelperError("tabs action is list, select, new or close")
    }
  }

  /// Puts files into a file input: the one `ref` is, or the one a click on
  /// `ref` (an upload button) asks to open a picker for, caught before any
  /// picker opens; with no ref, the page's first file input.
  func upload(ref: String?, paths: [String], settle: Bool) throws -> String {
    for path in paths where !FileManager.default.fileExists(atPath: path) {
      throw HelperError("No file at \(path)")
    }
    guard !paths.isEmpty else { throw HelperError("upload needs paths") }
    return try act(settle: settle) {
      let (cdp, s) = try connect()
      var params: [String: Any] = ["files": paths]
      var how = ""
      if let ref {
        let row = try row(ref)
        let el = "__snaprun.els[\(row.index)]"
        if let id = try evalObject(
          "(\(el) && \(el).type === 'file') ? \(el) : (\(el) && \(el).control && \(el).control.type === 'file') ? \(el).control : null")
        {
          params["objectId"] = id
          how = " into \(ref)"
        } else {
          locked { chooser = nil }
          try cdp.send("Page.setInterceptFileChooserDialog", ["enabled": true], session: s)
          defer { _ = try? cdp.send("Page.setInterceptFileChooserDialog", ["enabled": false], session: s, timeout: 2) }
          let (px, py) = try point(ref, row)
          try mouse(px, py)
          let deadline = nowMs() + 3000
          while locked({ chooser }) == nil && nowMs() < deadline { usleep(20_000) }
          guard let node = locked({ chooser }) else {
            throw HelperError("Clicking \(ref) opened no file chooser. Give the ref of the upload button, or none to use the page's file input.")
          }
          params["backendNodeId"] = node
          how = " through \(ref)"
        }
      } else {
        guard let id = try evalObject("document.querySelector('input[type=file]')") else {
          throw HelperError("No file input on the page: give the ref of the upload button.")
        }
        params["objectId"] = id
      }
      try cdp.send("DOM.setFileInputFiles", params, session: s, timeout: 60)
      let names = paths.map { ($0 as NSString).lastPathComponent }.joined(separator: ", ")
      return "Uploaded \(names)\(how)"
    }
  }

  func answerDialog(accept: Bool, text: String?, settle: Bool) throws -> String {
    try act(settle: settle) {
      guard let d = locked({ dialog }) else { throw HelperError("No dialog is open") }
      let (cdp, s) = try connect()
      var params: [String: Any] = ["accept": accept]
      if let text { params["promptText"] = text }
      try cdp.send("Page.handleJavaScriptDialog", params, session: s)
      locked { dialog = nil }
      return "\(accept ? "Accepted" : "Dismissed") the \(d.type) \"\(clip(d.message, 80))\""
    }
  }
}

// MARK: - Listing

private func clip(_ s: String, _ max: Int) -> String {
  let flat = s.replacingOccurrences(of: "\n", with: " ").replacingOccurrences(of: "\"", with: "'")
  return flat.count > max ? String(flat.prefix(max - 1)) + "…" : flat
}

func jsString(_ s: String) -> String {
  let data = try! JSONSerialization.data(withJSONObject: [s])
  let array = String(decoding: data, as: UTF8.self)
  return String(array.dropFirst().dropLast())
}

func shortURL(_ url: String) -> String {
  var u = url
  for scheme in ["https://", "http://"] where u.hasPrefix(scheme) { u = String(u.dropFirst(scheme.count)) }
  if u.hasPrefix("www.") { u = String(u.dropFirst(4)) }
  return u.count > 80 ? String(u.prefix(79)) + "…" : u
}

func describeWeb(_ row: WebRow) -> String {
  var line = "\(row.ref) \(row.role)"
  if !row.name.isEmpty { line += " \"\(clip(row.name, 100))\"" }
  if !row.value.isEmpty && row.value != row.name { line += " = \"\(clip(row.value, 60))\"" }
  if !row.ident.isEmpty { line += " #\(clip(row.ident, 40).replacingOccurrences(of: " ", with: "_"))" }
  let f = row.frame
  line += " @\(Int(f.minX)),\(Int(f.minY)) \(Int(f.width))x\(Int(f.height))"
  if !row.states.isEmpty { line += " " + row.states }
  return line
}

func renderWeb(_ screen: WebScreen) -> String {
  let count = screen.rows.count
  var out = "\(shortURL(screen.url)) \"\(clip(screen.title, 80))\": \(count) element\(count == 1 ? "" : "s"), read in \(Int(screen.readMs.rounded())) ms\n"
  if let d = screen.dialog { out += "(\(d) dialog is open and blocks the page: web_dialog accept or dismiss)\n" }
  for row in screen.rows { out += describeWeb(row) + "\n" }
  var more: [String] = []
  if screen.below > 0 { more.append("\(screen.below) more below") }
  if screen.above > 0 { more.append("\(screen.above) above") }
  if screen.covered > 0 { more.append("\(screen.covered) covered by something on top") }
  if screen.frames > 0 { more.append("\(screen.frames) cross-origin frame\(screen.frames == 1 ? "" : "s") not listed") }
  if !more.isEmpty { out += "(\(more.joined(separator: ", ")))\n" }
  if screen.tabs > 1 { out += "(tab \(screen.tab) of \(screen.tabs); web_tabs lists them)\n" }
  return out
}

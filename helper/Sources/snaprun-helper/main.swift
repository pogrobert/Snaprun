import Darwin
import Foundation
import SimBridge

// snaprun-helper
//
//   serve --socket <path>         HTTP over a Unix socket, for the mod (below)
//   devices                       booted simulators, one per line
//   snapshot [--udid U]           the compact screen listing
//   tap [--udid U] (--ref eN | --x X --y Y) [--press] [--no-settle]
//   bench [--udid U] [--n N]      timings for reads and taps
//
// Served routes (query parameters, no body):
//   GET /ping, GET /devices, GET /snapshot?udid=, POST /tap?udid=&ref=|x=&y=&press=1&settle=0
//   POST /swipe?x1=&y1=&x2=&y2=&duration_ms=   POST /scroll?direction=&ref=&until=
//   POST /type?text=&ref=&clear=1&submit=1     POST /key?name=   POST /button?name=
//   POST /app?action=launch|terminate|restart|open_url&bundle_id=&url=
// Every input takes udid= and settle=0 (return right after the input).
//
// Browser (Snaprun's own Chrome; headless=1 counts when it starts):
//   GET /web/snapshot   POST /web/click?ref=|x=&y=&count=   POST /web/type?ref=&text=&clear=1&submit=1
//   POST /web/key?name=   POST /web/scroll?direction=&ref=&until=
//   POST /web/navigate?url=|action=back|forward|reload   POST /web/tabs?action=list|select|new|close&index=&url=
//   POST /web/dialog?action=accept|dismiss&text=   POST /web/close
// A 200 answer is text/plain; an error is 4xx/5xx with the message as text.

let driver = Driver()
let work = DispatchQueue(label: "snaprun.work")

func arg(_ name: String, _ args: [String]) -> String? {
  guard let i = args.firstIndex(of: "--\(name)"), i + 1 < args.count else { return nil }
  return args[i + 1]
}

func fail(_ message: String) -> Never {
  FileHandle.standardError.write((message + "\n").data(using: .utf8)!)
  exit(1)
}

func run(_ block: () throws -> String) {
  do { print(try block(), terminator: "") } catch { fail("\(error)") }
}

// MARK: - Routes

func route(method: String, path: String, query: [String: String]) -> (Int, String) {
  let settle = query["settle"] != "0"
  do {
    switch (method, path) {
    case (_, "/ping"):
      return (200, "pong\n")
    case ("GET", "/devices"):
      let list = try driver.devices()
      if list.isEmpty { return (200, "No booted iOS Simulator.\n") }
      return (200, list.map { "\($0["name"] ?? "")\t\($0["udid"] ?? "")\t\($0["runtime"] ?? "")" }.joined(separator: "\n") + "\n")
    case ("GET", "/snapshot"):
      let (_, screen) = try driver.snapshot(query["udid"])
      return (200, render(screen))
    case ("POST", "/tap"):
      var point: CGPoint?
      if let x = query["x"].flatMap(Double.init), let y = query["y"].flatMap(Double.init) { point = CGPoint(x: x, y: y) }
      let text = try driver.tap(
        udid: query["udid"], ref: query["ref"], point: point, press: query["press"] == "1", settle: query["settle"] != "0")
      return (200, text)
    case ("POST", "/swipe"):
      let n = { (k: String) -> Double? in query[k].flatMap(Double.init) }
      guard let x1 = n("x1"), let y1 = n("y1"), let x2 = n("x2"), let y2 = n("y2") else {
        return (422, "swipe needs x1, y1, x2, y2\n")
      }
      return (200, try driver.swipe(
        udid: query["udid"], from: CGPoint(x: x1, y: y1), to: CGPoint(x: x2, y: y2),
        durationMs: n("duration_ms") ?? 300, settle: settle))
    case ("POST", "/scroll"):
      return (200, try driver.scroll(
        udid: query["udid"], direction: query["direction"] ?? "down", ref: query["ref"], until: query["until"],
        settle: settle))
    case ("POST", "/type"):
      return (200, try driver.type(
        udid: query["udid"], text: query["text"] ?? "", ref: query["ref"], clear: query["clear"] == "1",
        submit: query["submit"] == "1", settle: settle))
    case ("POST", "/key"):
      return (200, try driver.key(udid: query["udid"], name: query["name"] ?? "", settle: settle))
    case ("POST", "/button"):
      return (200, try driver.button(udid: query["udid"], name: query["name"] ?? "", settle: settle))
    case ("POST", "/app"):
      return (200, try driver.app(
        udid: query["udid"], action: query["action"] ?? "", bundleID: query["bundle_id"], url: query["url"],
        settle: settle))
    case (_, let p) where p.hasPrefix("/web/"):
      return (200, try webRoute(method: method, path: p, query: query, settle: settle))
    default:
      return (404, "No route \(method) \(path)\n")
    }
  } catch {
    return (422, "\(error)\n")
  }
}

func webRoute(method: String, path: String, query: [String: String], settle: Bool) throws -> String {
  // The page script, for routes that run it through another browser (the
  // Claude in Chrome extension, the desktop app's pane): one script for all.
  if path == "/web/script" { return webScript }
  // target=chrome: the person's running Chrome (remote debugging on); else Snaprun's own.
  let web = query["target"] == "chrome" ? Browser.real : Browser.shared
  let headless = query["headless"].map { $0 == "1" }
  if path != "/web/close" { try web.connect(headless: headless) }
  switch (method, path) {
  case ("GET", "/web/snapshot"):
    return renderWeb(try web.snapshot())
  case ("POST", "/web/click"):
    return try web.click(
      ref: query["ref"], x: query["x"].flatMap(Double.init), y: query["y"].flatMap(Double.init),
      count: query["count"].flatMap(Int.init) ?? 1, force: query["force"] == "1", settle: settle)
  case ("POST", "/web/type"):
    if let key = query["key"], query["text"] == nil { return try web.key(key, settle: settle) }
    return try web.type(
      ref: query["ref"], text: query["text"] ?? "", clear: query["clear"] == "1", submit: query["submit"] == "1",
      settle: settle)
  case ("POST", "/web/key"):
    return try web.key(query["name"] ?? "", settle: settle)
  case ("POST", "/web/scroll"):
    return try web.scroll(
      direction: query["direction"] ?? "down", ref: query["ref"], until: query["until"], settle: settle)
  case ("POST", "/web/navigate"):
    return try web.navigate(url: query["url"], action: query["action"], settle: settle)
  case ("POST", "/web/tabs"):
    return try web.tabs(
      action: query["action"], index: query["index"].flatMap(Int.init), url: query["url"], settle: settle)
  case ("POST", "/web/drag"):
    let n = { (k: String) -> Double? in query[k].flatMap(Double.init) }
    return try web.drag(
      ref: query["ref"], x: n("x"), y: n("y"), toRef: query["to_ref"], x2: n("x2"), y2: n("y2"), dx: n("dx"), dy: n("dy"),
      settle: settle)
  case ("POST", "/web/upload"):
    let paths = (query["paths"] ?? "").split(separator: "\n").map(String.init).filter { !$0.isEmpty }
    return try web.upload(ref: query["ref"], paths: paths, settle: settle)
  case ("POST", "/web/dialog"):
    return try web.answerDialog(accept: query["action"] != "dismiss", text: query["text"], settle: settle)
  case ("POST", "/web/eval"):
    // For debugging: runs JS in Snaprun's isolated world on the current tab.
    let v = try web.eval(query["js"] ?? "")
    let data = try JSONSerialization.data(withJSONObject: [v ?? NSNull()], options: [.fragmentsAllowed])
    return String(decoding: data, as: UTF8.self) + "\n"
  case ("POST", "/web/close"):
    web.shutdown()
    return "Closed the browser\n"
  default:
    throw HelperError("No route \(method) \(path)")
  }
}

// MARK: - HTTP over a Unix socket

func parseQuery(_ s: Substring) -> [String: String] {
  var out: [String: String] = [:]
  for pair in s.split(separator: "&") {
    let kv = pair.split(separator: "=", maxSplits: 1)
    let k = String(kv[0]).removingPercentEncoding ?? String(kv[0])
    let v = kv.count > 1 ? (String(kv[1]).replacingOccurrences(of: "+", with: " ").removingPercentEncoding ?? "") : ""
    out[k] = v
  }
  return out
}

func handle(_ fd: Int32) {
  defer { close(fd) }
  var data = Data()
  var buf = [UInt8](repeating: 0, count: 8192)
  var headerEnd: Range<Data.Index>?
  while headerEnd == nil {
    let n = read(fd, &buf, buf.count)
    if n <= 0 { return }
    data.append(buf, count: n)
    headerEnd = data.range(of: Data("\r\n\r\n".utf8))
    if data.count > 65536 { return }
  }
  let head = String(decoding: data[..<headerEnd!.lowerBound], as: UTF8.self)
  // Read and drop any body so the client does not see a reset.
  if let cl = head.split(separator: "\r\n").first(where: { $0.lowercased().hasPrefix("content-length:") }),
    let length = Int(cl.split(separator: ":")[1].trimmingCharacters(in: .whitespaces))
  {
    var have = data.count - headerEnd!.upperBound
    while have < length {
      let n = read(fd, &buf, min(buf.count, length - have))
      if n <= 0 { break }
      have += n
    }
  }
  let requestLine = head.split(separator: "\r\n").first ?? ""
  let parts = requestLine.split(separator: " ")
  guard parts.count >= 2 else { return }
  let method = String(parts[0])
  let target = parts[1]
  let path = String(target.split(separator: "?", maxSplits: 1)[0])
  let query = target.contains("?") ? parseQuery(target.split(separator: "?", maxSplits: 1)[1]) : [:]

  let start = nowMs()
  let (status, body) = work.sync { route(method: method, path: path, query: query) }
  let bytes = Array(body.utf8)
  let reason = status == 200 ? "OK" : status == 404 ? "Not Found" : "Unprocessable"
  let header =
    "HTTP/1.1 \(status) \(reason)\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: \(bytes.count)\r\nX-Snaprun-Ms: \(fmt(nowMs() - start))\r\nConnection: close\r\n\r\n"
  let out = Array(header.utf8) + bytes
  var sent = 0
  while sent < out.count {
    let n = out[sent...].withUnsafeBufferPointer { write(fd, $0.baseAddress, $0.count) }
    if n <= 0 { break }
    sent += n
  }
}

func serve(socketPath: String) -> Never {
  signal(SIGPIPE, SIG_IGN)
  let dir = (socketPath as NSString).deletingLastPathComponent
  try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
  unlink(socketPath)
  let fd = socket(AF_UNIX, SOCK_STREAM, 0)
  if fd < 0 { fail("socket: \(String(cString: strerror(errno)))") }
  var addr = sockaddr_un()
  addr.sun_family = sa_family_t(AF_UNIX)
  let maxLen = MemoryLayout.size(ofValue: addr.sun_path)
  guard socketPath.utf8.count < maxLen else { fail("Socket path is longer than \(maxLen - 1) bytes: \(socketPath)") }
  withUnsafeMutableBytes(of: &addr.sun_path) { raw in
    raw.copyBytes(from: socketPath.utf8)
    raw[socketPath.utf8.count] = 0
  }
  let bound = withUnsafePointer(to: &addr) {
    $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
  }
  if bound != 0 { fail("bind \(socketPath): \(String(cString: strerror(errno)))") }
  chmod(socketPath, 0o600)
  if listen(fd, 16) != 0 { fail("listen: \(String(cString: strerror(errno)))") }

  // Exit with the parent: the mod's engine kills us when its module unloads,
  // and this covers a parent that died without doing so.
  let parent = getppid()
  Thread.detachNewThread {
    while true {
      sleep(1)
      if getppid() != parent {
        unlink(socketPath)
        exit(0)
      }
    }
  }
  for sig in [SIGTERM, SIGINT, SIGHUP] {
    signal(sig) { _ in exit(0) }
  }
  atexit {
    if let p = servedSocket { unlink(p) }
    Browser.shared.shutdown()
    Browser.real.shutdown()  // disconnects; never quits the person's Chrome
  }
  servedSocket = socketPath

  // Warm up off the request path: frameworks, device set, the first AX read.
  work.async {
    do { try SBSimulator.loadFrameworks() } catch {
      FileHandle.standardError.write("snaprun-helper: \(error)\n".data(using: .utf8)!)
    }
  }

  let ready = ["ready": true, "socket": socketPath, "pid": Int(getpid())] as [String: Any]
  let json = try! JSONSerialization.data(withJSONObject: ready)
  FileHandle.standardOutput.write(json + Data("\n".utf8))

  while true {
    let client = accept(fd, nil, nil)
    if client < 0 { continue }
    Thread.detachNewThread { handle(client) }
  }
}

var servedSocket: String?

// MARK: - CLI

let args = Array(CommandLine.arguments.dropFirst())
switch args.first {
case "serve":
  guard let path = arg("socket", args) else { fail("serve needs --socket <path>") }
  serve(socketPath: path)
case "devices":
  run { route(method: "GET", path: "/devices", query: [:]).1 }
case "snapshot":
  run { render(try driver.snapshot(arg("udid", args)).1) }
case "tap":
  run {
    var point: CGPoint?
    if let x = arg("x", args).flatMap(Double.init), let y = arg("y", args).flatMap(Double.init) { point = CGPoint(x: x, y: y) }
    return try driver.tap(
      udid: arg("udid", args), ref: arg("ref", args), point: point, press: args.contains("--press"),
      settle: !args.contains("--no-settle"))
  }
case "do":
  // snaprun-helper do <route> [key=value ...]: any POST route, for testing.
  guard args.count >= 2 else { fail("usage: snaprun-helper do <swipe|scroll|type|key|button|app|tap> key=value ...") }
  var q: [String: String] = [:]
  for kv in args.dropFirst(2) {
    let parts = kv.split(separator: "=", maxSplits: 1)
    q[String(parts[0])] = parts.count > 1 ? String(parts[1]) : ""
  }
  let (status, body) = route(method: "POST", path: "/" + args[1], query: q)
  print(body, terminator: "")
  exit(status == 200 ? 0 : 1)
case "web":
  // snaprun-helper web <snapshot|click|type|...> key=value ...: one browser
  // call, for testing (the browser closes when this process exits).
  guard args.count >= 2 else { fail("usage: snaprun-helper web <snapshot|click|type|key|scroll|navigate|tabs|dialog> key=value ...") }
  var q: [String: String] = [:]
  for kv in args.dropFirst(2) {
    let parts = kv.split(separator: "=", maxSplits: 1)
    q[String(parts[0])] = parts.count > 1 ? String(parts[1]) : ""
  }
  let (status, body) = route(method: args[1] == "snapshot" ? "GET" : "POST", path: "/web/" + args[1], query: q)
  print(body, terminator: "")
  Browser.shared.shutdown()
  exit(status == 200 ? 0 : 1)
case "bench":
  run { try bench(udid: arg("udid", args), n: arg("n", args).flatMap(Int.init) ?? 10) }
default:
  fail("usage: snaprun-helper serve --socket <path> | devices | snapshot [--udid U] | tap [--udid U] (--ref eN | --x X --y Y) [--press] [--no-settle] | bench [--udid U] [--n N]")
}

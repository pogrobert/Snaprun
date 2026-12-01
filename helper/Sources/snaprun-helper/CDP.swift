import Darwin
import Foundation

/// A Chrome DevTools Protocol connection. Either over `--remote-debugging-pipe`
/// to a Chrome the helper started (Chrome reads commands on fd 3 and writes
/// replies and events on fd 4, each message JSON ended by a NUL byte; no port
/// is opened), or over a WebSocket to the person's running Chrome once they
/// have turned on remote debugging (chrome://inspect/#remote-debugging).
final class CDP {
  /// The Chrome this helper started, or 0 for one it connected to.
  let pid: pid_t
  private let writeFD: Int32
  private let readFD: Int32
  private var socket: URLSessionWebSocketTask?
  private let lock = NSLock()
  private var nextId = 0
  private var pending: [Int: (DispatchSemaphore, Reply)] = [:]
  private var handlers: [([String: Any]) -> Void] = []
  private(set) var isClosed = false

  final class Reply { var message: [String: Any]? }

  /// The first Chrome-family browser installed.
  static func findBrowser() -> String? {
    let candidates = [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
      "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
      "\(NSHomeDirectory())/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    ]
    return candidates.first { FileManager.default.isExecutableFile(atPath: $0) }
  }

  static func launch(browser: String, arguments: [String]) throws -> CDP {
    var toChrome: [Int32] = [0, 0]
    var fromChrome: [Int32] = [0, 0]
    guard pipe(&toChrome) == 0, pipe(&fromChrome) == 0 else { throw HelperError("pipe: \(String(cString: strerror(errno)))") }

    var actions: posix_spawn_file_actions_t?
    posix_spawn_file_actions_init(&actions)
    defer { posix_spawn_file_actions_destroy(&actions) }
    posix_spawn_file_actions_addopen(&actions, 0, "/dev/null", O_RDONLY, 0)
    posix_spawn_file_actions_addopen(&actions, 1, "/dev/null", O_WRONLY, 0)
    posix_spawn_file_actions_addopen(&actions, 2, "/dev/null", O_WRONLY, 0)
    posix_spawn_file_actions_adddup2(&actions, toChrome[0], 3)
    posix_spawn_file_actions_adddup2(&actions, fromChrome[1], 4)

    var attributes: posix_spawnattr_t?
    posix_spawnattr_init(&attributes)
    defer { posix_spawnattr_destroy(&attributes) }
    // Only fds 0–4 reach Chrome: nothing else of the helper's leaks into it.
    posix_spawnattr_setflags(&attributes, Int16(POSIX_SPAWN_CLOEXEC_DEFAULT))

    let argv = ([browser] + arguments).map { strdup($0) } + [nil]
    defer { argv.forEach { free($0) } }
    var pid: pid_t = 0
    let status = posix_spawn(&pid, browser, &actions, &attributes, argv, environ)
    close(toChrome[0])
    close(fromChrome[1])
    guard status == 0 else {
      close(toChrome[1])
      close(fromChrome[0])
      throw HelperError("Could not start \(browser): \(String(cString: strerror(status)))")
    }
    _ = fcntl(toChrome[1], F_SETFD, FD_CLOEXEC)
    _ = fcntl(fromChrome[0], F_SETFD, FD_CLOEXEC)
    let cdp = CDP(pid: pid, writeFD: toChrome[1], readFD: fromChrome[0])
    Thread.detachNewThread { cdp.readLoop() }
    return cdp
  }

  private init(pid: pid_t, writeFD: Int32, readFD: Int32) {
    self.pid = pid
    self.writeFD = writeFD
    self.readFD = readFD
  }

  /// Connects to a running Chrome's DevTools WebSocket. Chrome may first ask
  /// the person to allow it, so the first command can take a while.
  static func connect(webSocket url: URL) -> CDP {
    let task = URLSession(configuration: .ephemeral).webSocketTask(with: url)
    task.maximumMessageSize = 256 << 20
    let cdp = CDP(pid: 0, writeFD: -1, readFD: -1)
    cdp.socket = task
    task.resume()
    cdp.receive()
    return cdp
  }

  private func receive() {
    socket?.receive { [weak self] result in
      guard let self else { return }
      switch result {
      case .success(let message):
        switch message {
        case .string(let text): self.dispatch(Data(text.utf8))
        case .data(let data): self.dispatch(data)
        @unknown default: break
        }
        self.receive()
      case .failure:
        self.markClosed()
      }
    }
  }

  /// Called for every event (a message with a method and no id), on the reader thread.
  func onEvent(_ handler: @escaping ([String: Any]) -> Void) {
    lock.lock()
    handlers.append(handler)
    lock.unlock()
  }

  /// Sends a command and waits for its reply's `result`.
  @discardableResult
  /// `abandonIf` is checked every 20 ms while waiting: when it turns true
  /// the reply is no longer awaited (a click that opened an alert gets its
  /// reply only once the alert closes) and `send` returns empty.
  func send(
    _ method: String, _ params: [String: Any] = [:], session: String? = nil, timeout: Double = 15,
    abandonIf: (() -> Bool)? = nil
  ) throws -> [String: Any] {
    let done = DispatchSemaphore(value: 0)
    let reply = Reply()
    lock.lock()
    if isClosed {
      lock.unlock()
      throw HelperError("The browser has closed")
    }
    nextId += 1
    let id = nextId
    pending[id] = (done, reply)
    lock.unlock()

    var message: [String: Any] = ["id": id, "method": method, "params": params]
    if let session { message["sessionId"] = session }
    var data = try JSONSerialization.data(withJSONObject: message)
    if let socket {
      socket.send(.string(String(decoding: data, as: UTF8.self))) { [weak self] error in
        if error != nil { self?.markClosed() }
      }
    }
    data.append(0)
    let written = socket != nil ? true : data.withUnsafeBytes { raw -> Bool in
      var offset = 0
      while offset < raw.count {
        let n = write(writeFD, raw.baseAddress! + offset, raw.count - offset)
        if n <= 0 { return false }
        offset += n
      }
      return true
    }
    if !written {
      lock.lock()
      pending[id] = nil
      lock.unlock()
      throw HelperError("The browser pipe is closed")
    }
    let deadline = DispatchTime.now() + timeout
    while true {
      let slice = abandonIf == nil ? deadline : min(deadline, .now() + .milliseconds(20))
      if done.wait(timeout: slice) == .success { break }
      if let abandonIf, abandonIf() {
        lock.lock()
        pending[id] = nil
        lock.unlock()
        return [:]
      }
      if DispatchTime.now() >= deadline {
        lock.lock()
        pending[id] = nil
        lock.unlock()
        throw HelperError("\(method) got no answer within \(Int(timeout)) s")
      }
    }
    guard let answer = reply.message else { throw HelperError("The browser closed during \(method)") }
    if let error = answer["error"] as? [String: Any] {
      throw HelperError("\(method): \(error["message"] as? String ?? "error")")
    }
    return answer["result"] as? [String: Any] ?? [:]
  }

  /// Quits a Chrome this helper started; only disconnects from the person's own.
  func terminate() {
    if let socket {
      socket.cancel(with: .goingAway, reason: nil)
      markClosed()
    } else {
      kill(pid, SIGTERM)
    }
  }

  private func dispatch(_ message: Data) {
    guard let object = try? JSONSerialization.jsonObject(with: message) as? [String: Any] else { return }
    if let id = object["id"] as? Int {
      lock.lock()
      let waiter = pending.removeValue(forKey: id)
      lock.unlock()
      if let waiter {
        waiter.1.message = object
        waiter.0.signal()
      }
    } else {
      lock.lock()
      let current = handlers
      lock.unlock()
      for handler in current { handler(object) }
    }
  }

  private func markClosed() {
    lock.lock()
    if isClosed {
      lock.unlock()
      return
    }
    isClosed = true
    let waiting = pending
    pending = [:]
    lock.unlock()
    for (_, waiter) in waiting { waiter.0.signal() }
  }

  private func readLoop() {
    var buffer = Data()
    var chunk = [UInt8](repeating: 0, count: 65536)
    while true {
      let n = read(readFD, &chunk, chunk.count)
      if n <= 0 { break }
      buffer.append(chunk, count: n)
      while let end = buffer.firstIndex(of: 0) {
        let message = Data(buffer[buffer.startIndex..<end])
        buffer.removeSubrange(buffer.startIndex...end)
        dispatch(message)
      }
    }
    markClosed()
  }
}

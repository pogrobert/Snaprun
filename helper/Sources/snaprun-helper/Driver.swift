import Foundation
import SimBridge

/// The helper's state: an open connection and a ref table per simulator, and
/// the simulator last used. Not thread safe: the server calls it from one
/// serial queue.
final class Driver {
  private var sims: [String: SBSimulator] = [:]
  private var tables: [String: RefTable] = [:]
  private var lastUDID: String?

  func devices() throws -> [[String: String]] {
    var error: NSError?
    let list = SBSimulator.bootedDevices(&error)
    if let error { throw HelperError(error.localizedDescription) }
    return list
  }

  /// The simulator a request names, else the one last used, else the only
  /// booted one.
  func simulator(_ udid: String?) throws -> SBSimulator {
    var id = udid?.uppercased()
    if id == nil || id == "" {
      if let last = lastUDID {
        id = last
      } else {
        let booted = try devices()
        if booted.isEmpty { throw HelperError("No booted iOS Simulator. Boot one with: xcrun simctl boot <udid>") }
        if booted.count > 1 {
          let names = booted.map { "\($0["name"] ?? "?") \($0["udid"] ?? "?")" }.joined(separator: "; ")
          throw HelperError("Several simulators are booted; pass udid. Booted: \(names)")
        }
        id = booted[0]["udid"]
      }
    }
    let key = id!
    if let sim = sims[key] {
      lastUDID = key
      return sim
    }
    let sim = try SBSimulator(udid: key)
    sims[key] = sim
    tables[key] = tables[key] ?? RefTable()
    lastUDID = key
    return sim
  }

  func snapshot(_ udid: String?) throws -> (SBSimulator, Screen) {
    let sim = try simulator(udid)
    let t0 = nowMs()
    var elements: [SBElement]
    do {
      elements = try sim.snapshot()
      if elements.count <= 1 && sim.frontmostPid() > 0 {
        // An app is frontmost but its tree is empty: after an app restart the
        // new process can come up without accessibility loaded. Load it
        // through an automation session and read again.
        if (try? sim.loadAccessibility()) != nil {
          // The app takes a moment to answer once accessibility is loaded.
          let until = nowMs() + 3000
          repeat {
            elements = try sim.snapshot()
            if elements.count > 1 { break }
            usleep(150_000)
          } while nowMs() < until
        }
      }
    } catch let error as NSError where error.localizedDescription.hasPrefix("No frontmost app answered") {
      // Accessibility in the simulator stopped answering: load it again
      // through an automation session, then read once more.
      try sim.loadAccessibility()
      let retry = try sim.snapshot()
      return (sim, tables[sim.udid]!.makeScreen(retry, size: sim.screenSize, readMs: nowMs() - t0))
    } catch {
      // A rebooted simulator leaves a stale connection: reconnect once.
      sims[sim.udid] = nil
      let fresh = try simulator(sim.udid)
      let retry = try fresh.snapshot()
      return (fresh, tables[fresh.udid]!.makeScreen(retry, size: fresh.screenSize, readMs: nowMs() - t0))
    }
    return (sim, tables[sim.udid]!.makeScreen(elements, size: sim.screenSize, readMs: nowMs() - t0))
  }

  struct TapResult {
    let text: String
  }

  /// Taps an element by ref (read fresh, so a ref that left the screen is
  /// refused) or a point, then, with `settle`, waits for the screen to stop
  /// changing and returns the new screen.
  func tap(udid: String?, ref: String?, point: CGPoint?, press: Bool, settle: Bool) throws -> String {
    if let ref {
      let sim = try simulator(udid)
      if !tables[sim.udid]!.issued(ref) {
        throw HelperError(
          "\(ref) was not given out by this helper (it may have restarted, and refs start over). Read the screen again for fresh refs.")
      }
    }
    let t0 = nowMs()
    let (sim, before) = try snapshot(udid)
    let findMs = nowMs() - t0
    var target: String
    let tapAt: CGPoint
    var item: Item?
    if let ref {
      guard let found = before.item(ref) else {
        throw HelperError("\(ref) is not on the screen now. Current screen:\n" + render(before))
      }
      if found.offscreen {
        throw HelperError("\(ref) is off screen (\(describe(found))); scroll it into view first.")
      }
      item = found
      // Tap the part of the element that is on the screen.
      let visible = found.element.frame.intersection(CGRect(origin: .zero, size: sim.screenSize))
      tapAt = CGPoint(x: visible.midX, y: visible.midY)
      target = describe(found)
    } else if let point {
      tapAt = point
      target = "point"
    } else {
      throw HelperError("Give a ref (like e5) or x and y.")
    }

    let seedBefore = sim.screenSeed()
    let t1 = nowMs()
    if press, let item {
      try sim.press(item.element)
      target = "AXPress " + target
    } else {
      try sim.tap(at: tapAt)
    }
    let tapMs = nowMs() - t1
    var out = "Tapped \(target) at \(Int(tapAt.x.rounded())),\(Int(tapAt.y.rounded())) (find \(Int(findMs.rounded())) ms, tap \(fmt(tapMs)) ms via \(sim.inputTransport ?? "?")"

    guard settle else { return out + ")\n" }
    var s = try waitForSettle(sim, seedBefore: seedBefore, before: before.signature)
    out += ", settle \(Int(s.ms.rounded())) ms: \(s.how))\n"
    if s.drewNothing && s.screen.signature == before.signature && !press {
      // The touch changed nothing. Another simulator client can hold the
      // touch input: once the Claude app's simulator panel has attached to a
      // simulator, its touches win and ours are ignored. For a ref, press the
      // element through accessibility instead.
      let note = "Nothing changed on screen after the touch. If the Claude app's simulator panel has been attached to this simulator, it can hold touch input (detaching the panel and rebooting the simulator did not release it in testing)."
      guard let item else { return out + note + "\n" + render(s.screen) }
      let seed = sim.screenSeed()
      try sim.press(item.element)
      s = try waitForSettle(sim, seedBefore: seed)
      out += note + " Pressed \(item.ref) through accessibility instead (settle \(Int(s.ms.rounded())) ms: \(s.how)).\n"
    }
    return out + render(s.screen)
  }

  struct Settled {
    let screen: Screen
    let ms: Double
    let how: String
    /// No frame was drawn at all while waiting.
    var drewNothing: Bool { how.hasPrefix("no frame drawn") && !how.contains("; then") }
  }

  /// Waits for the screen to settle after an input. Pixels first: the
  /// framebuffer's seed changes with every frame drawn. After a real animation
  /// (12 frames or more) 150 ms of quiet means it ended. After only a few
  /// frames (a touch highlight) the app may still be building the next screen
  /// (Settings waits up to ~0.5 s before a push starts), so that takes 500 ms
  /// of quiet, as does a tap that drew nothing. Then reads the accessibility
  /// tree until two reads agree. The tree alone is a poor signal: during a
  /// navigation push it holds a stale mixed state for up to ~700 ms.
  ///
  /// The pixels are checked again after the tree reads: on a busy machine an
  /// app can take over 500 ms to draw its first frame, and its tree may already
  /// show the next screen while the animation has not run yet. A tap that lands
  /// during a navigation transition is dropped by UIKit, so returning early
  /// loses the next tap. Seen live: Back settled at "no frame in 500 ms", the
  /// pop then ran during the tree reads, and the next tap did nothing.
  func waitForSettle(_ sim: SBSimulator, seedBefore: UInt32, before: String? = nil) throws -> Settled {
    let start = nowMs()
    var notes: [String] = []
    var seed = seedBefore
    var rounds = 0
    var animated = false // some round saw a real animation (12+ frames)
    var previous: String?  // the tree the last round settled on
    while true {
      rounds += 1
      var roundFrames = 0
      if seed != 0 {
        let (note, frames) = try waitForPixels(
          sim, from: &seed, start: start, firstRound: rounds == 1, animated: animated, before: rounds == 1 ? before : nil)
        notes.append(note)
        roundFrames = frames
        if frames >= 12 { animated = true }
      } else {
        usleep(300_000)
        notes.append("framebuffer unreachable, waited 300 ms")
      }
      var (_, screen) = try snapshot(sim.udid)
      var reads = 1
      while reads < 5 {
        let (_, again) = try snapshot(sim.udid)
        reads += 1
        let same = again.signature == screen.signature
        screen = again
        if same { break }
      }
      notes[notes.count - 1] += ", \(reads) AX reads"
      // A short burst that leaves the tree as it was is a blinking cursor or
      // a spinner tick (a cursor fade is ~5 frames every ~0.5 s), not the
      // screen still changing.
      if rounds > 1 && roundFrames <= 6 && screen.signature == previous {
        notes[notes.count - 1] += " (tree unchanged: a blink, not a change)"
        return Settled(screen: screen, ms: nowMs() - start, how: notes.joined(separator: "; then "))
      }
      previous = screen.signature
      // A whole animation played and the tree agrees with itself: done. The
      // recheck below is for a screen that had not started moving yet (a pop
      // that starts late); after a full animation it only waited out the one
      // late frame Settings draws ~280 ms after each push (300–450 ms a step).
      if rounds == 1 && roundFrames >= 12 {
        return Settled(screen: screen, ms: nowMs() - start, how: notes.joined(separator: "; then "))
      }
      // Did the screen draw while we read the tree? Then it is still moving.
      let now = seed == 0 ? 0 : sim.screenSeed()
      if now == seed || nowMs() - start >= 5000 || rounds >= 4 {
        return Settled(screen: screen, ms: nowMs() - start, how: notes.joined(separator: "; then "))
      }
      seed = now
    }
  }

  /// Polls the framebuffer seed until the screen has been quiet long enough
  /// (see waitForSettle). Updates `seed` to the last one seen. Once an earlier
  /// round saw a whole animation, a late frame or two (Settings draws one
  /// ~230 ms after each push) only needs the short quiet window.
  ///
  /// With `before` (the tree before the input), a short or absent burst is
  /// checked against the tree after 150 ms of quiet: once the tree has already
  /// changed (a toggle, a field gaining focus), waiting out the 500 ms for a
  /// late-starting animation buys nothing.
  private func waitForPixels(
    _ sim: SBSimulator, from seed: inout UInt32, start: Double, firstRound: Bool, animated: Bool, before: String?
  ) throws -> (String, Int) {
    let roundStart = nowMs()
    var frames = firstRound ? 0 : 1 // a later round starts because a frame was drawn
    var lastChange: Double? = firstRound ? nil : 0
    var checkedQuietFrom: Double? = nil
    while true {
      usleep(8_000)
      let s = sim.screenSeed()
      let t = nowMs() - roundStart
      if s != seed {
        seed = s
        frames += 1
        lastChange = t
      }
      let at = Int((nowMs() - start).rounded())
      if lastChange == nil && t >= 500 { return ("no frame drawn in 500 ms", 0) }
      if let before, frames < 12, !animated {
        let quietFrom = lastChange ?? 0
        if t - quietFrom >= 150 && checkedQuietFrom != quietFrom {
          checkedQuietFrom = quietFrom
          let (_, now) = try snapshot(sim.udid)
          if now.signature != before {
            return ("\(frames) frames, tree changed by \(at) ms", frames)
          }
        }
      }
      if let lc = lastChange, t - lc >= (frames >= 12 || animated ? 100 : 500) {
        return ("\(frames) frames, quiet at \(at - Int(t - lc)) ms", frames)
      }
      if nowMs() - start >= 3000 { return ("still drawing at \(at) ms (\(frames) frames)", frames) }
    }
  }
}

func fmt(_ ms: Double) -> String {
  ms < 10 ? String(format: "%.1f", ms) : String(Int(ms.rounded()))
}

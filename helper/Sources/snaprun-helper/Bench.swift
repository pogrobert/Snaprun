import Foundation
import SimBridge

/// Timings inside one process: the cold first read (connection and first AX
/// request included), then warm reads and taps. Taps land on a heading or
/// static text, which does nothing, so the screen stays put.
func bench(udid: String?, n: Int) throws -> String {
  var out = ""
  let t0 = nowMs()
  try SBSimulator.loadFrameworks()
  let loadMs = nowMs() - t0
  let t1 = nowMs()
  let sim = try driver.simulator(udid)
  let connectMs = nowMs() - t1
  let t2 = nowMs()
  let (_, first) = try driver.snapshot(sim.udid)
  let firstMs = nowMs() - t2
  out += "\(sim.name) (\(sim.udid)), \(first.app), \(first.items.count) listed of \(first.total) AX elements\n"
  out += "cold: load frameworks \(fmt(loadMs)) ms, connect \(fmt(connectMs)) ms, first read \(fmt(firstMs)) ms\n"

  var reads: [Double] = []
  for _ in 0..<n {
    let t = nowMs()
    _ = try driver.snapshot(sim.udid)
    reads.append(nowMs() - t)
  }
  out += "warm read x\(n): \(stats(reads))\n"

  if let quiet = first.items.first(where: { ["heading", "text"].contains(shortRole($0.element)) && !$0.offscreen }) {
    var taps: [Double] = []
    for i in 0..<n {
      let t = nowMs()
      try sim.tap(at: quiet.center)
      let ms = nowMs() - t
      if i > 0 { taps.append(ms) } else { out += "first tap (opens the HID client): \(fmt(ms)) ms\n" }
      usleep(150_000)
    }
    out += "warm tap x\(taps.count) on \(quiet.ref) (down+up sent): \(stats(taps))\n"
  } else {
    out += "no heading or text on screen to tap harmlessly; taps skipped\n"
  }
  return out
}

func stats(_ xs: [Double]) -> String {
  guard !xs.isEmpty else { return "-" }
  let s = xs.sorted()
  let p = { (q: Double) in s[min(s.count - 1, Int((Double(s.count - 1) * q).rounded()))] }
  return "min \(fmt(s[0])) / p50 \(fmt(p(0.5))) / p95 \(fmt(p(0.95))) / max \(fmt(s[s.count - 1])) ms"
}

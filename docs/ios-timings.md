# iOS: reading the screen and tapping, measured

Measured 2026-12-01 on Xcode 27.2, iOS 27.2 runtime, an iPhone 17 Pro simulator ("Snaprun test") showing the Settings app (10–15 listed elements). Apple silicon Mac. Two simulators were booted. Numbers are from `snaprun-helper bench` (in-process) and from HTTP round trips over the helper's Unix socket (what the mod pays, measured with a small Python client).

**Machine load matters.** The first set below was taken on a quiet machine. The second was taken while another session was compiling (load average 20–50), with AXe re-run under the same load, so the comparison in that table is like for like.

## The backend: our own helper, not AXe

| | snaprun-helper | AXe 2.2.0 |
|---|---|---|
| How | resident process; AXPTranslator in-process, `accessibilityMultipleAttributes:` per element; HID touch via SimulatorKit `IndigoHIDMessageForMouseNSEvent` + `SimDeviceLegacyHIDClient` | CLI on FBSimulatorControl; `describe-ui`, or `serve` reading commands from stdin |
| Warm read, quiet machine | **p50 17 ms, p95 24 ms** (n=20) | `serve` describe-ui 1.9–4.0 s (n=5) |
| Warm read, loaded machine | p50 61 ms, p95 184 ms over the socket (n=30) | `serve` describe-ui 0.9–1.9 s (n=5) |
| One-shot read (new process) | 0.2–1.2 s | 1.6–2.8 s; 17 s the very first time |
| Read output | ~1 KB text, one line per element | ~62 KB JSON (`serve`), ~300 KB (`describe-ui`) |
| Touch (down + up sent) | p50 0.1 ms quiet, 8 ms loaded | not measured (its taps need its own process or `serve`) |

AXe's `serve` mode also could not be driven from the mod as is: `$.process.spawn` takes stdin as one string and closes it (`input?: string`, "a later form may take the text in pieces"). So a stdin-driven server would have needed a wrapper process anyway. Our helper instead serves HTTP on a Unix socket, and the mod reaches it with `$.http.fetch(url, { socketPath })`.

Cost of the choice: the helper uses private, undocumented frameworks (CoreSimulator, SimulatorKit, AccessibilityPlatformTranslation) whose signatures change between Xcode versions. `IndigoHIDMessageForMouseNSEvent`'s signature was read from the Xcode 27.2 disassembly (see `helper/Sources/SimBridge/SimBridge.m`); SimulatorKit moved from `Contents/Developer/Library/PrivateFrameworks` to `Contents/SharedFrameworks` in Xcode 27. Everything is loaded with `dlopen` and reached through the ObjC runtime, so a missing piece is an error message, not a crash.

## Cold start (quiet machine unless noted)

| Step | ms |
|---|---|
| `serve` spawn to ready line | 19 |
| Load the private frameworks | 102–126 |
| Connect to the simulator (device set lookup) | 148–380 |
| First accessibility read in a process | 65–1077 (the app's first AX answer after a launch can take 0.5–2 s) |
| First touch (opens the HID client) | 6–10 |

The helper loads the frameworks right after it starts, before the first request.

## Tapping and waiting for the screen to settle

`ios_tap` reads the screen first (so a ref that left the screen is refused), touches the center of the element's visible part, then waits for the screen to settle and returns the new screen.

| | ms |
|---|---|
| Tap by ref, no settle (fresh read + touch), round trip, loaded | p50 74, p95 369 (n=10) |
| Tap + settle + new screen, Settings General ↔ back, loaded | p50 1566, min 1383, max 3321 (n=6) |
| Tap that changes nothing (a heading) + settle | 730 |

The settle time is mostly the app: in Settings, the push or pop animation ends 850–970 ms after the touch (it starts up to ~0.5 s late while the app builds the next screen, then runs ~0.5 s). Snaprun adds the 150 ms quiet window plus one or two reads.

How the settle works, and why:

- **The accessibility tree alone is a bad settle signal.** A trace of reads every ~80 ms after tapping Back showed the tree held a stale mixed state (the old screen plus a label-less `#BackButton`) for ~730 ms, then jumped to the new screen. Two identical reads in a row was therefore not "settled".
- **Reads stall while the app is busy.** Single AX requests took 70–830 ms during transitions, and whole reads 0.7–1.7 s, because the app answers accessibility requests on its main thread.
- **The framebuffer is a good signal.** `SimDevice.io` ports expose the screen's IOSurface (`descriptor.framebufferSurface`, a remote proxy), and `IOSurfaceGetSeed` changes with every frame the simulator draws. Reading it is local and free.
- Rule used: after the touch, poll the seed every 8 ms. After 12 or more frames (a real animation), 150 ms of no new frame means it ended. After fewer frames (only the touch highlight) or none, wait for 500 ms of quiet, because Settings waits up to ~0.5 s before a push starts. Then read the tree until two reads agree (at most 5). **Then check the seed again**: if the screen drew during the tree reads, it is still moving, so go round again (at most 4 rounds, 5 s). Once a round has seen a whole animation, later rounds use the 150 ms window (Settings draws one late frame ~230 ms after each push).
- Why the recheck: on a busy machine an app can take over 500 ms to draw its first frame, and its tree can already show the next screen before the animation runs. Seen live: Back settled at "no frame drawn in 500 ms", the pop ran during the tree reads, and the next tap landed mid-transition, where UIKit drops it.
- A blinking cursor or a spinner keeps drawing, so those taps run to the 3 s cap; the answer says "still drawing". Event-driven settle (AX notifications, app idle) is later work.

## Live, through the loaded mod (2026-12-01, machine under heavy load)

Called as `mcp__snaprun__ios_snapshot` and `mcp__snaprun__ios_tap` from this Claude Code session, with the mod hot-loaded from `mod/`. Load average was 36–209 the whole time: another session was driving the other simulator and compiling. The read times below are what the helper reports.

| Call | Result |
|---|---|
| First `ios_snapshot` (spawns the helper, connects, first AX read) | 1428 ms read; 1223 ms after a helper restart |
| Warm `ios_snapshot` / reads inside taps | 25–57 ms typical, 91–167 ms at the load peak, one at 567 ms |
| `ios_tap` find (fresh read before the touch) | 26–86 ms typical, 353–639 ms at the peak |
| `ios_tap` touch | 0.0–9 ms (44 ms once at the peak) |
| `ios_tap` General / Back / About with settle, final rule | 1420, 1505, 2397 ms (About: no frame for 500 ms, then a 28-frame push) |
| `ios_tap` on a ref the restarted helper never issued | refused: "was not given out by this helper" |
| `ios_tap e99` | refused, with the current screen |

Every returned screen was the new one, with the right back button and no ghost elements, and refs stayed stable (General's rows were e15–e25 each time). Three bugs found live and fixed: the mod read arguments from `e.input` (they are on `e`); a ghost `#BackButton` in the screen after a pop; and a settle that returned before a late-starting pop, so the next tap was dropped. The mod now also remembers the last `udid`, because a restarted helper forgets it.

## What the listing looks like

```
Settings: 10 elements, read in 17 ms
e1 button "Settings" #BackButton @16,62 44x44
e2 heading "General" @36,241 80x29
e4 button "About" #com.apple.settings.general.about @16,420 370x54
e10 button "Language & Region" #com.apple.settings.general.languageAndRegion @16,816 370x54
```

Refs are stable per element (role + label + identifier + which of its kind it is) for the helper's life, so `General` keeps its ref when the screen comes back. Containers with no label, value or identifier are left out, and so are label-less generic elements: that is what a screen leaves in the tree for ~0.7 s after a pop (a ghost `#BackButton`), after the pixels have settled. A ref the running helper never gave out is refused, because a restarted helper numbers from e1 again.

## Not done yet

- Orientation: taps assume portrait points.
- Only display 0 (no external displays, no iPhone Duo inner screen).
- No swipe, type or scroll yet. The same Indigo message function takes a second point and an edge, which is how swipes and edge gestures will go.
- Screenshots from the same IOSurface (<1 ms per frame, as simframe reported) are possible and not wired up.

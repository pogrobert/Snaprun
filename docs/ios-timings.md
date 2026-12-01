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

## Input in Xcode 27: two transports, and who holds the simulator

Measured and debugged 2026-12-01 (evening), load average 13–100.

**The legacy Indigo client stops working once anything attaches through CoreDevice.** Xcode 27 adds `dtuhidd`, CoreDevice's HID daemon inside the guest. When a CoreDevice HID client attaches to a simulator (Xcode's Device Hub, the Claude app's simulator panel, AXe), the guest sets `com.apple.coredevice.dtuhidd.active` to 1 and drops touches and keys from the legacy `SimDeviceLegacyHIDClient` for the rest of that boot. Detaching the panel and rebooting did not clear it here (the app's `Claude iOS Sim` helper, which hosts FBSimulatorControl, stays attached). `xcrun simctl spawn <udid> notifyutil -g com.apple.coredevice.dtuhidd.active` shows the state. Our first simulator worked with the legacy client only because nothing had attached to it.

**So the helper sends through `dtuhidd` and falls back to the legacy client.** The connection and wire format follow Meta's idb (MIT), `FBSimulatorControl/HID/`: look up `com.apple.coredevice.feature.remote.hid.digitizer` in the guest's bootstrap namespace (`SimDevice lookup:error:`), wrap the port with `xpc_endpoint_create_mach_port_4sim`, connect, mark it `xpc_connection_enable_sim2host_4sim`, and confirm a live daemon by round-tripping a barrier (a key-up of usage 0). Messages are XPC dictionaries `{messageType, isBarrier, featureIdentifier, payload}`:

| Input | messageType | payload |
|---|---|---|
| Touch | `IndigoDigitizerEvent` | `pointOne {x, y}` normalized 0–1, `eventType` 0 start / 1 position / 2 end, `edge`, `target` 0 |
| Key | `IndigoKeyboardButtonEvent` | `usageCode` (HID page 7), `state` 1 down / 2 up |
| Button | `IndigoButtonEvent` | `usagePage` 0x0C, `usageCode` (home 0x40, lock/side 0x30, siri 0xCF, volume 0xE9/0xEA), `state` |

AXe (GPL-3.0) does the same, so its code was not used; idb was the reference. The legacy touch target is `0x32`; `0x33` is the button target and touches sent there are ignored. Probing other targets is unsafe: `0x2` restarted the simulator's UI.

If a touch on a ref still changes nothing, `ios_tap` presses the element through accessibility and says so.

| Measured (dtuhidd) | ms |
|---|---|
| First input on a simulator (connect + liveness barrier + 200 ms device open) | 450–510 |
| Tap (start, 30 ms rest, end) once connected | 0.1–5 |
| Type 14 ASCII characters (15 ms per key down, 5 ms gaps) | 359 |
| Set non-ASCII text through accessibility | 64 |
| Scroll until "Privacy & Security" is on screen (1 step, settled) | 1749–2548 |
| Home button, settled | 2135 |
| Open a URL in Safari, until Safari is frontmost and settled | 72 to act, 2665 to settle |
| Restart Settings, until frontmost and the tree is up | 1969–2362 to act, 1.9–3.1 s to settle |

### Live through the loaded mod (2026-12-01, evening)

All on "Snaprun test", a simulator the Claude app's panel had attached to (so the legacy input path was blocked), through the mod's tools:

| Tool call | Act | Settled | Result |
|---|---|---|---|
| `ios_app` restart Settings | 1998 ms (frontmost after 1870) | 2004 ms | Settings root |
| `ios_scroll` down until "Developer" | 1 step | 2193 ms in all | Developer on screen |
| `ios_type` ref=search, "Keyboard" | tap 32 ms + type 202 ms | 2248 + 2052 ms | field holds "Keyboard" |
| `ios_type` ref=search, "Café ☕", clear | 55 ms (accessibility) | 925 ms | field holds "Café ☕" |
| `ios_type` key=escape | 25 ms | 2262 ms | sent; Settings search ignores Escape |
| `ios_tap` close | 35 ms | 1570 ms | back to Settings root |
| `ios_swipe` 201,650 → 201,350, 400 ms | 477 ms | 2373 ms | list flung ~600 pt |
| `ios_button` home | 84 ms | 1873 ms | home screen |
| `ios_app` open_url example.com | 1543 ms (Safari frontmost after 1468) | 2370 ms | Safari, start page still over the loading page |

The blink rule ended four of these waits ("tree unchanged: a blink, not a change"). Refs are keyed by role, label and identifier across apps, so Safari's "close" button got the same ref (`e29`) as Settings' search close button.

## Accessibility that doesn't answer

- **Right after a simulator's first boot** reads can get no answer for several seconds; AXe warns that reading that early can break accessibility until a reboot.
- **After an app restart** the new process can be frontmost with an empty tree (root only, no children). Seen on Settings after a forced UI restart.
- The fix for both: open a short-lived XCTest remote automation session (`XCUIDeviceRemoteDaemonConnectionProvider connectionProviderForSimDevice:`, `XCUIDeviceRemoteAutomationSession requestSessionWithDaemonConnectionProvider:completion:`, then `loadAccessibilityWithTimeout:reply:`; ~1.1 s). The helper does this when the frontmost app does not answer, or answers with an empty tree, then reads again for up to 3 s. The reply block's argument is a BOOL, not an error object; treating it as an object crashed the helper.
- **App launches**: for several seconds after `launch` the frontmost accessibility app can be the status bar alone. `ios_app` waits until the launched pid is frontmost (6.7 s once under heavy load, 1.8–2.8 s typically), and `open_url` until the frontmost app changes.

## Typing

- Keys sent with zero time between down and up were dropped on the legacy client; the helper holds each key 15 ms. Through `dtuhidd`, typing works, Command-A works (`clear`), and Return works.
- Command-V does not paste text put on the guest pasteboard with `simctl pbcopy` (no prompt, nothing pasted), so text a US layout cannot type is set as the field's AXValue through accessibility instead. `simctl pbcopy` also needs a UTF-8 locale, or é arrives as "√©".

## Settle, refined

- Settle watches the LCD screen's IOSurface (screen type 0). A device lists four screens (LCD, TVOut, Wireless, Resizable); the first framebuffer found is not always the LCD.
- A focused text field's cursor fades in about 5 frames every 0.5–0.65 s, which kept re-triggering the recheck round. A recheck that sees 6 frames or fewer and leaves the tree unchanged now ends the wait.
- The display's damage-rectangle callback (`registerCallbackWithUUID:damageRectanglesCallback:`) fires per frame from our process but delivers empty rectangle lists, so it cannot yet tell a cursor from a screen change.

## The goal loop: which decision model (2026-12-01, night)

`ios_do(goal, success)` runs the loop in the mod: one `$.model.complete` call per step (effort `low`, the fixed rules marked for caching, a prompt of about 3,600 tokens: rules, goal, step history, current screen), then the helper acts and returns the settled screen. Same simulator, Settings restarted before each run, the three models back to back per goal. Load average 100+ during goal 1 (another session's Expo server and simulator), about 10 for goals 2 and 3.

| Goal | Haiku 5.5 | Sonnet 5.5 | Opus 5.5 |
|---|---|---|---|
| Find the iOS version | 2 actions, 12.7 s; decisions 0.9 / 1.6 / 2.5 s | 2 actions, 13.3 s; 0.9 / 3.2 / 2.1 s | 2 actions, **7.4 s**; 0.6 / 0.9 / 0.8 s |
| Turn on Dark Mode | 2 actions, 7.4 s; 0.8 / 1.0 / 2.0 s | 2 actions, 9.0 s; 1.0 / 2.6 / 2.0 s | 2 actions, **5.3 s**; 0.8 / 0.8 / 0.9 s |
| Open Developer (needs a scroll) | 2 actions, 13.0 s; 2.3 / 2.7 / 1.9 s | 3 actions, 17.6 s (a needless relaunch); 3.0 / 3.4 / 2.9 / 1.8 s | 2 actions, **9.1 s**; 0.8 / 1.0 / 1.6 s |

- Every run reached its goal. Opus was fastest per decision (median ~0.85 s against ~1.9 s for Haiku and ~2.4 s for Sonnet) and took no wasted step, so it is the default. Haiku also wrote longer replies (84–206 output tokens against 62–119). Small sample: 3 goals, about 9 decisions per model. Fast mode or server load on the day may favour one model; re-measure when that changes.
- The first Haiku Dark Mode run took 10 actions and 47.6 s: the listing did not say which option was chosen, so the model kept re-tapping "Dark". Adding `AXSelected` to the listing (`selected`) fixed it (2 actions, 7.4 s). Perception gaps cost more than model speed.
- A step's time is now roughly half the decision and half act+settle (1–3.6 s). The final `done` decision is a whole model call of its own.
- Long screens cost tokens: the Developer page lists 60 elements, 44 of them off screen.

## Jev (TypeSafe) as the decision model (2026-12-01, night)

`ios_do(model: "jev")` sends one request per step to `POST https://api.typesafe.ai/v1/systemone` (model `jev-latest`, then Jev 1.14) with two questions answered in parallel over the same state (goal, success, steps so far, screen lines):

- `done`, a Noul: does the current screen show the success condition? At p ≥ 0.8 the loop stops before acting, so there is no separate done call.
- `next`, a Choice over actions built in code from the listing: tap each on-screen element, "scroll to it and tap it" for each labeled off-screen element (one step instead of two), type each quoted string from the goal into each text field, scroll down, Home, wait, and none. A "none" pick, confidence under 0.3 or a failed request hands that step to Opus.

Same three goals, same simulator, Settings restarted before each run, back to back at load average ~3:

| Goal | Jev | Opus 5.5 |
|---|---|---|
| Find the iOS version | **5.2 s**; decisions 0.31 / 0.26 / 0.22 s | 6.1 s; 0.95 / 0.86 / 0.83 s |
| Turn on Dark Mode | **3.7 s**; 0.28 / 0.22 / 0.34 s | 5.4 s; 0.78 / 0.95 / 1.04 s |
| Open Developer | **5.3 s**; 0.28 / 0.19 / 0.19 s | 7.8 s; 0.81 / 0.72 / 1.64 s |

- Same steps for both on every goal, all reached, no step handed to Opus. Jev's picks came at p 0.99–1.00, except "scroll down" on the Settings root (p 0.53, confidence 0.50): Developer is not in the listing until the list scrolls, because Settings exposes only visible rows.
- Decisions ~0.25 s against ~0.9 s: about 3.5x faster per decision, 26% less time per goal (14.2 s against 19.3 s in all). Acting and settling is now 75–85% of a Jev run.
- Jev bills input tokens only ($0.042 per million): ~1,200 per step here.
- Untried: typing, alerts, ambiguous screens, long goals. The 0.8 and 0.3 thresholds are first guesses.
- The key comes from the plugin option `typesafe_api_key`, `TYPESAFE_API_KEY`, or `~/.config/snaprun/typesafe-key` (mode 600). Screen listings go to TypeSafe, so Jev is opt-in.

## Against Claude Code without Snaprun (2026-12-01, night)

The baseline is Claude Code's built-in simulator tool, as Claude uses it without Snaprun: a screenshot, read by the main model (Opus 5.5 in this long session), then a tap at coordinates, one main-model turn per action (a tap and the next screenshot paired in one turn, its best case). Both sides timed the same way, from a timestamp before the goal to one after Claude has the confirmed result, so every main-model turn counts. Same goals, same simulator and resets, load ~2.

| Goal | Built-in screenshots and taps | `ios_do`, Jev | `ios_do` inside the tool only |
|---|---|---|---|
| Find the iOS version | 15.3 s, 4 turns | **10.5 s**, 1 call | 4.5 s |
| Turn on Dark Mode | 14.6 s, 4 turns | **9.7 s** | 3.8 s |
| Open Developer | 16.3 s, 5 turns | **9.8 s** | 5.3 s |
| All three | 46.2 s | **30.0 s (1.5x)** | 13.6 s |

What this shows:

- A main-model turn here took ~3.5 s per action including the built-in tool's own settle wait (it reports "1.1–1.8 s after the tap the screen had not changed for 0.3 s"). That is faster than the 3–20 s per step the research suggested, so on short goals the fixed cost of calling `ios_do` and reading its result (~5–6 s, two main-model turns) eats much of the gain.
- Per action, `ios_do` with Jev costs ~2.3 s against ~3.5 s, so the advantage grows with goal length but stays near 1.5x unless act+settle gets faster: it is now ~85% of an `ios_do` step, and our settle (1.3–2.8 s per action) is slower than the built-in tool's.
- Context: the baseline puts a full screenshot into the main conversation per action; `ios_do` returns one compact text result per goal.
- This session's context is long, which makes every main-model turn slower; a fresh session would speed up both columns' outer turns, the baseline more.

## Faster settle (2026-12-01, night)

A benchmark of 10 actions × 3 reps through the helper (push General, push About, pop ×2, push Appearance, toggle Dark, toggle Light, pop, scroll until Developer, push Developer), load ~2, act+settle per action:

| Action | Before | After |
|---|---|---|
| Push General / About / Appearance | 1701 / 1816 / 1644 ms | 1360 / 1457 / 1460 ms |
| Pop | 1404 | 1105 |
| Toggle Dark / Light | 1119 / 1220 | 1034 / 855 |
| Scroll until Developer | 1759 | 1454 |
| Push Developer | 2629 | 1741 |
| All 30 actions, median | 1601 | **1279 (−20%)** |

Every step still found the element it needed next, so no screen came back early. Changes:

- No recheck round after a full animation (12+ frames) once the tree agrees with itself. The recheck now runs only when the first round saw few or no frames, the case of a late-starting pop. Before, Settings' single late frame ~280 ms after each push cost a second round: 300–450 ms a step.
- Quiet window after an animation 100 ms, not 150; the two tree reads back to back, not 30 ms apart.
- After a tap that drew few or no frames, the tree is compared with the one before the tap after 150 ms of quiet; once it has changed, there is no point waiting out 500 ms. (On a push the tree changes before the animation starts, so this fires first and the recheck then catches the animation.)
- Scroll steps drag for 0.2 s and hold 0.1 s, not 0.3 s and 0.12 s.

What is left is mostly the app: Settings' animations end 0.6–1.2 s after the tap.

End to end, the three goals with Jev took 12.0 / 10.5 / 9.9 s (32.4 s) against 10.5 / 9.7 / 9.8 s (30.0 s) before: inside the tool 12.2 s against 13.6 s, but the two outer main-model turns around each call (~6–8 s per goal) vary by more than that and are now ~60% of the total. For short goals the remaining lever is fewer outer turns per unit of work: bigger goals per `ios_do` call, not a faster inner loop.

## Several goals per call (2026-12-01, night)

`ios_do(goals: [{goal, success}, …])` runs the goals in order in one call, each from where the last ended; the first goal not reached stops the list. A `prompt.compose` section (`snaprun:ios`, session scope, only when the tools are offered) tells Claude to hand over whole tasks and batch consecutive ones; it applies from the next new session or compaction.

The three Settings goals in one call with Jev, from a reset Settings, timed as before (timestamp, call, timestamp):

| | End to end |
|---|---|
| Built-in screenshots and taps (3 goals) | 46.2 s |
| `ios_do` + Jev, three calls (each from a reset root) | 30.0–32.4 s |
| `ios_do` + Jev, **one call with `goals`** | **24.5 s** (22.6 s inside the tool) |

- 1.9x the baseline. One pair of outer turns instead of three.
- The bundled run took 13 actions where the separate runs took 6: each goal now starts on the previous goal's detail page, and Jev tended to scroll that page before going back. Starting state matters more than with a reset per goal.
- The first bundled try looped (Settings ↔ General) and stopped at 12 steps: on the Settings root there is no "Developer" option until the list scrolls (Settings exposes only visible rows), and "back" was only "tap button 'Settings' #BackButton", easy to confuse with the goal's "in Settings". Fixes: an explicit `back` option whenever a back button is on screen, a `scroll_down` description that says lists show only visible rows, and cycle detection (a screen seen twice before in the same goal sends that step to Opus).
- `goals` can arrive as an array or as its JSON text; both are accepted.

## A real app: Stamplyn (React Native, Expo Go) (2026-12-01, night)

Stamplyn's published main branch in Expo Go on its own simulator, load ~15. Read-only goals.

Perception, fixed as found:

- **The tab bar had no children.** React Navigation's tab bar answers as an `AXGroup "Tab Bar"` with an empty `AXChildren`, though a hit test at a tab finds `AXRadioButton "Lists"` (with `AXSelected`). The helper now probes a labeled group of 100×30 points or more that has no children: hit tests every 20 points across it (~2 ms each; three rows when it is 120 points tall or more), at most 3 groups per read, and lists what they find as its children. The five tabs now list as `radio "Map" … selected`.
- **MapKit pins were listed twice** (each pin once per layer, same frames). Elements with the same role, label, value and frame are listed once.
- **The on-screen keyboard** added ~33 plain `button "q"`… lines, and Jev tapped keys one by one instead of using its "type" option. The helper detects the keyboard by shape (the `shift`/`space`/`delete`/`more` ids plus 10+ one-character buttons), leaves out every key at or below the top key row except the return key (`search`, `go`, `done`…), and adds one line, `(keyboard up from y=597 (33 keys not listed; type with ios_type))`. The search screen went from 45 listed elements to 12.
- The app's own accessibility: every map pin is just "Map pin" (no place name), and Expo Go's developer-menu gear floats over the screen.

Goals, one call each, timed end to end:

| Goals | Jev | Opus 5.5 |
|---|---|---|
| Open Lists tab; open Passport tab; Map tab and open the Yerevan album | 4 actions, **15.2 s** (decisions p 0.99–1.00) | not run |
| Back to the plain map (from a search over an album sheet); search "Cascade" and open Cascade Complex | 17 actions, 46.9 s, 8 steps handed to Opus | **8 actions, 26.7 s** |

- Plain navigation (tabs, a list row): Jev is fast and sure, as on Settings.
- Sheets and in-between states: Jev has no "dismiss the sheet" option (Opus swiped it down), and after opening a result its done-probability stayed under 0.8, so it wandered until cycle detection or a "none" pick handed steps to Opus. Opus took half the actions and finished 20 s sooner despite ~1 s decisions.
- So Opus stays the default; Jev pays off on simple navigation. A hybrid (Jev while it is sure, Opus at the first doubt, a swipe-to-dismiss option, Opus to judge "done" when Jev's probability is between 0.4 and 0.8) is the obvious next step.
- No sign-in was needed for these screens. Location ("Show where you are") was not tried: it would raise a system permission alert, and granting or denying it changes the simulator's state.

## Tuning Jev on recorded screens (2026-12-01, night)

Jev cannot be trained on our data, so the tuning is in what Snaprun sends it. Method: 25 decision points captured from Settings and Stamplyn (goal, success, the exact listing, the acceptable next moves, a realistic step history), replayed offline against `jev-latest` under variants of the options, state and questions; ~25 parallel requests a run, a few seconds and a fraction of a cent. Jev's answers vary slightly between runs (±1 case), so variants were run at least twice.

| Variant | Right (of 23 valid cases) |
|---|---|
| v0, the design in use | 20 (87%), twice |
| v3: labeled generic elements and images as tap options; a parallel `where` Choice (here / below / inside / elsewhere / reached) that code composes into back or scroll; a parallel `is_target` Noul that counts toward done when `where` = reached | **21 (91%)**, twice |

Findings:

- Step history matters most for "done": without it, Jev doubted done screens; with it every done case passed in every variant.
- The biggest live gain came from perception, not the questions: Stamplyn's album and landmark headers are groups with an identifier (`#Yerevan`) and no children, so their Back, title and Save buttons were never listed, and both Jev and Opus had no visible way out (Opus swiped the sheet down). The empty-container probe now covers groups with an identifier too.
- A "dismiss the sheet" option did not help once the Back button was visible.
- Left: Jev believes Developer sits further down inside General (app-layout knowledge; in the loop, "scroll down" is no longer offered right after a scroll that hit the end), and the single unlabeled "Map pin" after a search is ambiguous against "the landmark is shown".

Live, after porting v3 to the mod, same start (the Yerevan album open), same two goals (back to the plain map; search "Cascade" and open Cascade Complex), timed end to end:

| | Actions | End to end |
|---|---|---|
| Jev before tuning | 17 | 46.9 s |
| Opus, before the header fix | 8 | 26.7 s |
| Opus, after the header fix | 6 | 21.6 s |
| **Jev after tuning** | 6 (one step handed to Opus by cycle detection) | **13.2 s** |

The three Settings goals bundled with Jev, as a regression check: 11 actions (13 before), 25.1 s (24.5 s before, this run included a fresh helper start).

## Any decision model (2026-12-01, late)

Decision models (the 2026 category: typed questions in, probabilities out; Jev, Clef, Gemini Decision, OpenAI Luna Decisions, Liquid d1, Perplexity Decider…) share TypeSafe's System One format, so `ios_do` now takes any of them through one client: `jev`, `openrouter:<model id>` (OpenRouter's Decisions API, `POST https://openrouter.ai/api/alpha/decisions`; its public list showed 46 decision models), or `systemone:<model>` (a provider's own System One URL from the plugin options). OpenRouter's answers matched Jev's field for field (`answers.done.noul`, `answers.next.{choice, probabilities, confidence}`, `usage.input_tokens`).

Settings, Dark Mode then Developer in one call, Settings restarted before each run, load ~10–35:

| Model (via OpenRouter unless noted) | Actions | Time | Decisions | Notes |
|---|---|---|---|---|
| Jev (direct) | 5 (earlier run) | 9.2 s | 0.20–0.31 s | baseline |
| Perplexity Decider flash v1.3 (free route) | 5 | **8.9 s** | 0.23–0.34 s | every pick p ≥ 0.58 |
| Cloudflare Clef-flash | 5 | 17.7 s | 0.25–4.7 s | two slow calls (3.3 and 4.7 s, likely cold starts); confidences run lower, one step under 0.3 went to Opus |
| Google Gemini Decision 1 | 5 | 12.0 s | 0.26–0.59 s | two HTTP 429 rate limits from OpenRouter; those steps went to Opus, the next went back to Gemini |

A 1-step check on a tiny state: Jev 1.14 via OpenRouter answered in 0.27 s, the same shape as direct.

- The 0.8 done and 0.3 confidence thresholds were tuned on Jev; Clef-flash's lower confidences show other models need their own (`done_threshold`, `min_confidence` plugin options).
- A rate limit (429) is not treated as a dead server: only a failed request or 401/403/404 stops the loop asking that model for the rest of the goal.

## Not done yet

- Orientation: input assumes portrait points.
- Only display 0 (no external displays, no iPhone Duo inner screen).
- Edge gestures (the `edge` field) and two-finger gestures are not exposed yet.
- Web content in Safari is not in the listing (only Safari's toolbar shows).
- Screenshots from the same IOSurface (<1 ms per frame, as simframe reported) are possible and not wired up.

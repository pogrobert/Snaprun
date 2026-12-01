# Snaprun

A Claude Code mod that lets the agent drive the iOS Simulator, Android emulators and browsers far faster than one Claude turn per tap. Started 2026-12-01.

## The idea in one paragraph

Taps, screenshots and screen reads are already fast in the best tools (tens of ms). A step still takes 3–20 s because every action costs a Claude turn, plus fixed waits for the screen to settle. Snaprun cuts the turns: Claude states a goal and what success looks like, and Snaprun runs the inner loop itself. A cheap decision model picks each action from the accessibility tree, screen-change events replace fixed sleeps, and a flow that has run once is replayed step by step with a check at each step, with no model call. Realistic targets: about 10–20x on a new task, 50–100x on a repeated flow (tests, the build–check–fix loop). The research behind this is in [docs/research.md](docs/research.md).

## Decisions so far

- **Mod first, MCP later if needed.** The mod gets what MCP can't: model calls billed to the person's own Claude account (`$.model.classify`, `$.model.complete`, `$.model.fork`), a pane beside the chat, hooks on other tools' calls, results drawn under tool rows. An MCP server for other agents can wrap the same helper later.
- **iOS first.** The thinnest competition, and Claude Code's own simulator pane is screenshot-only.
- **Name:** Snaprun. npm `snaprun` and `snaprun.dev` looked free on 2026-12-01 (DNS check, not a registrar).
- **iOS backend: our own helper, not AXe** (2026-12-01). Same screen, same load: our warm read 17 ms p50 on a quiet machine (~60 ms loaded) vs AXe 2.2.0 `serve` 0.9–4 s, and 1 KB of text vs 62 KB of JSON. AXe's stdin `serve` mode can't be driven from a mod anyway: `$.process.spawn` takes stdin as one string and closes it. Numbers and method: [docs/ios-timings.md](docs/ios-timings.md).
- **Mod ↔ helper:** the mod spawns `snaprun-helper serve --socket /tmp/snaprun/<id>.sock` on first use and talks HTTP over that socket with `$.http.fetch(url, { socketPath })`. Socket paths must stay under 104 bytes, so not the plugin data folder.
- **iOS input goes through `dtuhidd` first, the legacy Indigo client second** (2026-12-01). In Xcode 27, once anything attaches through CoreDevice HID (Device Hub, the Claude app's simulator panel, AXe), the guest drops legacy input for the rest of the boot. Wire format from Meta's idb (MIT). AXe is GPL-3.0: don't copy its code. Details: [docs/ios-timings.md](docs/ios-timings.md).
- **Goal loop decision model: Opus 5.5 by default** (2026-12-01). On three Settings goals it decided fastest (~0.85 s median vs ~1.9 s Haiku, ~2.4 s Sonnet) with no wasted steps. The goal is speed, not cost. Numbers: [docs/ios-timings.md](docs/ios-timings.md).
- **Decision models are pluggable, and limited to decision models** (2026-12-01). `ios_do(model:)` or the plugin option `decision_model`: a Claude model (`opus`, default; through the session's own account) or `jev` (TypeSafe; opt-in, sends screens to TypeSafe). Other decision models that score options (rerankers, classifiers) plug in beside Jev; general text-generating LLMs from other providers are deliberately not supported. Keys: env var or `~/.config/snaprun/<name>-key`. A decider that is unsure answers "escalate" and the loop asks `fallback_model` (default `opus`, `none` to turn off). Deciders are plain data dispatched by `decide($, d, ctx)`: the validator refuses `$` passed through a dynamic method call.
- **Settle after input = framebuffer quiet, then the AX tree agreeing with itself, then the framebuffer checked again** (a slow app can start its animation during the tree reads, and a tap that lands mid-transition is dropped). The AX tree alone lies during transitions (a stale mixed state for ~700 ms). The IOSurface seed changes with each frame drawn and costs nothing to read.

## Layout

- `mod/`: the Claude Code plugin (the mod). `mod/hooks/register.ts` is the hooks module. Tools: `devices`, `ios_snapshot` (compact element list with refs like `e12`), `ios_tap` (by ref or point), `ios_scroll` (with `until`), `ios_swipe`, `ios_type` (or `key`), `ios_button`, `ios_app` (launch, terminate, restart, open_url). Every input waits for settle and returns the new screen. `ios_do(goal, success)` runs the goal loop: a decision model picks one action per step until it sees success.
- `helper/`: `snaprun-helper`, the native process the mod spawns (a mod has no Node and no DOM). Swift package: `Sources/SimBridge` is Objective-C for the private frameworks (CoreSimulator, SimulatorKit, AccessibilityPlatformTranslation, all `dlopen`ed); `Sources/snaprun-helper` is the Swift server, ref table, settle logic and CLI. Build with `swift build -c release --package-path helper`; the mod looks for `helper/.build/release/snaprun-helper` beside its real folder, else `snaprun-helper` on PATH. Try it without the mod: `snaprun-helper snapshot`, `tap --ref eN`, `do <route> key=value…` for any input route, `bench --n 20` (refs only persist inside one `serve` process). Don't run two `serve` processes on the same socket path: one exiting deletes the other's socket.
- `docs/research.md`: the landscape and numbers the design rests on. `docs/ios-timings.md`: measured read, tap and settle times.

## Mod API notes

- The API is early access and changes between releases. The engine writes its types beside a loaded mod in `mod/.claude-plugin/types/` (git-ignored); grep `claude-code/index.d.ts` there for an event or noun.
- A tool is registered with `$.tool.register` at `session.start` and served by a `tool.run` hook on `mcp__snaprun__<name>`. The tool's arguments are fields of `e` itself (`e.ref`, `e.udid`), not `e.input`.
- `tsc -p mod` with the engine-laid types can run out of memory in a session with many MCP tools connected (`claude-code-mcp` types them all). A tsconfig that includes only the bundled `claude-code.d.ts` and `mod/hooks/*.ts` checks the module fine.
- In the desktop app only the terminal surface has `Image`/`Raster`. A live device view on desktop has to go through the `Client` element (the mod's own drawing module): prototype that before promising a live pane.
- Develop with `claude --plugin-dir ~/Documents/Projects/Snaprun/mod`, or name the folder in `CLAUDE_CODE_PLUGIN_DIRS`. Check with `claude plugin validate mod` and `tsc -p mod`.
- Sharing later: a `.claude-plugin/marketplace.json` at the repo root with an entry whose `source` is `./mod`; people install with `/plugin install snaprun --marketplace <owner>/<repo>`. The helper binary ships separately (Homebrew or GitHub Releases), signed and notarized.

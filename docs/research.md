# Research: fast agent control of browsers, iOS and Android

Gathered 2026-12-01. Most numbers are self-reported by vendors or from small samples; nobody has published an independent cross-tool benchmark. Labels: **[M]** measured by a third party or with a stated method, **[C]** claimed by the vendor or author.

## Where the time goes

- Per step, agents spend 3–20 s. Most of it is the model: a Claude-class turn of 2–6 s in browser studies, 10–20 s per step measured on iOS (simframe) [M].
- Fixed waits for the screen to settle cost about 2–2.5 s per step on mobile, and browser operations were 39–62% of task time in a WebVoyager study, mostly waits and re-snapshots [M] (fireworks.ai/blog/agent-execution-tax-browser-agent-benchmark).
- Agents take 2.7–4.3x more steps than humans, and later steps run about 3x slower as context grows [M] (arxiv.org/abs/2506.16042).
- So faster primitives alone make a whole task only 2–3x faster. The large gains come from fewer model turns.

## Primitive costs, best known

| | Fast path | Slow baseline |
|---|---|---|
| Browser | `page.evaluate` 2–8 ms; warm agent-browser `eval` 30–40 ms [M] | Playwright MCP snapshots of 10k–77k tokens, re-read each turn |
| iOS | framebuffer grab <1 ms, in-process AX read ~45 ms (simframe) [M]; AXe `serve` read+tap ~176 ms [C] | WebDriverAgent hierarchy: seconds; 4–60 s to start; depth caps on deep React Native trees |
| Android | on-device server tap 2–7 ms, JPEG screenshot 12–24 ms (Handsets) [M by author] | `adb screencap -p` median ~2.1 s [M]; `uiautomator dump` 1–3 s [C] |

## Who is already there

- **Browser:** Playwright MCP and Playwright CLI (Microsoft now steers coding agents to the CLI), Chrome DevTools MCP 1.0, Vercel agent-browser, dev-browser (agent writes Playwright code), Stagehand v4 (code generation, action cache), browser-use (cached reruns, and the `jev-ultrafast` experiment below), Skyvern code caching.
- **iOS:** AXe and XcodeBuildMCP (Sentry), sim-use (LY Corp), simframe, baguette, serve-sim (Evan Bacon), Argent (Software Mansion), Expo cloud Simulators (GA 2026-11-12), Maestro MCP, mobile-mcp, Callstack agent-device. Apple: `xcrun mcpbridge` in Xcode 26.3; Xcode 27 replaced Simulator.app with Device Hub, with no public agent API. Claude Code desktop's simulator pane is screenshot-only.
- **Android:** NeuralBridge (pitched as "100x faster"), Handsets, ShadowDroid, DroidRun Portal, Google's Android CLI (`android layout`, selector taps), Android Studio Journeys, mobile-mcp (slow baseline: blocking adb per call, PNG screenshots, 1000 ms swipes).

## Decision models

- **TypeSafe Jev** scores a fixed set of answers instead of generating text: Choice (1–255 options with probabilities), yes/no, Score, and Box (bounding box on an image, marked pre-production). Many questions per request, run in parallel. $0.042 per million input tokens, output free (docs.typesafe.ai).
- LiteLLM router benchmark, 240 calls: Jev p50 127 ms / p95 231 ms vs Claude Haiku 4.5 at 688 / 897 ms; Jev matched the author's labels 95% vs 74% [M] (docs.litellm.ai/blog/jev-auto-router-benchmark).
- browser-use **jev-ultrafast**: Jev picks each operation and target from a DOM/ARIA snapshot, code adds click guards and event-based waits. Google Flights task in ~7.1 s, 178 ms median per decision, n=6 [M, small] (github.com/browser-use/jev-ultrafast). Nothing like it exists for iOS or Android.
- Local vision models on a Mac (UI-TARS, Holo2, Fara) run 1–5 s per decision on MLX: a fallback for screens with no accessibility tree, not the hot path.
- MCP sampling is not available in Claude Code and is deprecated in the 2026-07-28 spec, so an MCP server must bring its own model. A mod can call `$.model.classify` / `complete` / `fork` on the session's own Claude account.

## Techniques that cut model turns

- Goal-level tools (`do(goal, success_criteria)`, `assert(...)`) with the inner loop run outside Claude.
- Trajectory replay with per-step checks: SkillDroid (49% fewer model calls) [C], "Reuse, Rewrite, or Reject" (~80% fewer tokens on AndroidWorld) [C]; simframe replayed a flow at 1.98 s/step with no model call, on par with a human tester [M].
- Speculative actions: a small model guesses the next action, kept only if the main model agrees; up to 55% accuracy (arxiv.org/abs/2510.04371) [C].
- Event-driven settle detection (screen damage, AX tree unchanged, network quiet) instead of fixed sleeps.
- Compact, ref-based screen descriptions and diffs instead of full trees or screenshots.

## Openings

1. One resident helper per platform combining screen-change events, accessibility refs first, fast input, and checked replay. On iOS that is the closest thing to a Chrome DevTools Protocol.
2. Emulator features nobody packages: snapshot reset per task, parallel emulators, frame-change events.
3. A neutral, reproducible benchmark across tools (ms per observe and act, tokens per step, success rate).

## Risks

- iOS fast paths rely on private CoreSimulator/SimulatorKit APIs whose signatures change between Xcode versions.
- Apple, Google or Anthropic could ship much of this themselves.
- A decision model can be confidently wrong; typed output is not correct output.
- Canvas, Flutter, WebView and custom widgets with thin accessibility trees.

import type { EngineInterface, Register } from 'claude-code'

// The model calls these as mcp__snaprun__<name>.
const DEVICES = 'devices'
const IOS_SNAPSHOT = 'ios_snapshot'
const IOS_TAP = 'ios_tap'

type Device = { platform: 'ios' | 'android'; name: string; id: string }

// Runs a host command, or answers undefined when it can't start or fails
// (Xcode or the Android SDK not installed, adb's server not running).
async function run($: EngineInterface, argv: string[]): Promise<string | undefined> {
  try {
    const { exitCode, stdout } = await $.process.run(argv)
    return exitCode === 0 ? stdout : undefined
  } catch {
    return undefined
  }
}

async function bootedSimulators($: EngineInterface): Promise<Device[]> {
  const out = await run($, ['xcrun', 'simctl', 'list', 'devices', 'booted', '-j'])
  if (out === undefined) return []
  const parsed = JSON.parse(out) as {
    devices: Record<string, { name: string; udid: string; state: string }[]>
  }
  return Object.values(parsed.devices)
    .flat()
    .filter(d => d.state === 'Booted')
    .map(d => ({ platform: 'ios', name: d.name, id: d.udid }))
}

async function androidDevices($: EngineInterface): Promise<Device[]> {
  const out = await run($, ['adb', 'devices', '-l'])
  if (out === undefined) return []
  return out
    .split('\n')
    .slice(1)
    .map(line => line.trim().split(/\s+/))
    .filter(([id, state]) => id !== undefined && id !== '' && state === 'device')
    .map(([id, , ...rest]) => {
      const model = rest.find(r => r.startsWith('model:'))?.slice('model:'.length)
      return { platform: 'android', name: model ?? id!, id: id! }
    })
}

// --- The helper -------------------------------------------------------------
//
// snaprun-helper (helper/ in this repository) is a resident process: it keeps
// the simulator's accessibility and HID connections open, so a read costs tens
// of ms instead of a cold start. A mod cannot write to a child's stdin after it
// starts, so the helper serves HTTP on a Unix socket and the mod reaches it with
// $.http.fetch({ socketPath }). The spawn loop is the child's life: the engine
// kills the helper when this module unloads, and the helper exits by itself if
// its parent goes away.

let helper: Promise<string> | undefined
let lastUdid: string | undefined

async function helperPath($: EngineInterface): Promise<string> {
  const env = await $.process.hookEnv()
  const root = env.CLAUDE_PLUGIN_ROOT
  if (root) {
    // The mod folder may be a link (a dev-mods entry); the helper is built
    // beside the real one, in <repo>/helper.
    const real = (await $.fs.stat(root, { resolve: true }).catch(() => undefined))?.realPath ?? root
    const built = `${real}/../helper/.build/release/snaprun-helper`
    if (await $.fs.stat(built).then(() => true, () => false)) return built
  }
  return 'snaprun-helper' // installed on PATH
}

function startHelper($: EngineInterface): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    void (async () => {
      let ready = false
      let stderr = ''
      try {
        const env = await $.process.hookEnv()
        const id = (env.CLAUDE_CODE_SESSION_ID ?? 'session').slice(0, 8)
        // A Unix socket path must stay under 104 bytes, so not the plugin data folder.
        const socket = `/tmp/snaprun/${id}-${Date.now().toString(36)}.sock`
        const argv = [await helperPath($), 'serve', '--socket', socket]
        let stdout = ''
        for await (const chunk of $.process.spawn({ argv })) {
          if (chunk.stream === 'stderr') {
            stderr = (stderr + chunk.text).slice(-2000)
            continue
          }
          if (ready) continue
          stdout += chunk.text
          if (stdout.includes('"ready":true')) {
            ready = true
            resolve(socket)
          }
        }
      } catch (error) {
        stderr += String(error)
      }
      // The child ended: the next call starts a new one.
      helper = undefined
      if (!ready) {
        reject(
          new Error(
            `snaprun-helper did not start${stderr ? `: ${stderr.trim()}` : ''}. ` +
              'Build it with: swift build -c release --package-path helper',
          ),
        )
      }
    })()
  })
}

async function callHelper(
  $: EngineInterface,
  method: 'GET' | 'POST',
  path: string,
  query: Record<string, string | undefined>,
): Promise<{ ok: boolean; text: string }> {
  // Remember the simulator across helper restarts, which forget it.
  if (query.udid) lastUdid = query.udid
  else query = { ...query, udid: lastUdid }
  helper ??= startHelper($)
  const socketPath = await helper
  const params = Object.entries(query)
    .filter((kv): kv is [string, string] => kv[1] !== undefined && kv[1] !== '')
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&')
  const url = `http://snaprun${path}${params ? `?${params}` : ''}`
  const response = await $.http.fetch(url, { method, socketPath })
  return { ok: response.ok, text: response.text }
}

function str(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (typeof value === 'number') return String(value)
  return undefined
}

const udidProperty = {
  udid: {
    type: 'string',
    description:
      'The simulator to use. Left out: the one used last, or the only booted one. The devices tool lists them.',
  },
}

const settleProperty = {
  settle: {
    type: 'boolean',
    description: 'Wait for the screen to settle and return it (default true). false returns right after the input.',
  },
}

type Query = Record<string, string | undefined>

/** The input tools beyond tap: each maps its arguments onto one helper route. */
const INPUT_TOOLS: {
  name: string
  description: string
  properties: Record<string, unknown>
  route: (input: Record<string, unknown>) => { path: string; query: Query } | string
}[] = [
  {
    name: 'ios_scroll',
    description:
      'Scrolls the iOS Simulator screen, or the element `ref`, so content further in `direction` comes into view ' +
      '("down" shows what is below). Each step drags about 40% of the area and stops without a fling. With `until`, ' +
      'keeps scrolling (up to 10 steps) until an element whose label or identifier contains that text is wholly on ' +
      'screen, or the content stops moving. Returns the settled screen.',
    properties: {
      direction: { type: 'string', enum: ['down', 'up', 'left', 'right'] },
      ref: { type: 'string', description: 'Scroll inside this element (a list, a carousel) instead of the screen.' },
      until: { type: 'string', description: 'Text to scroll to.' },
    },
    route: i => ({ path: '/scroll', query: { direction: str(i.direction) ?? 'down', ref: str(i.ref), until: str(i.until) } }),
  },
  {
    name: 'ios_swipe',
    description:
      'Drags one finger on the iOS Simulator from (x1, y1) to (x2, y2) in points over duration_ms (default 300), ' +
      'then lifts: for sliders, dismissing sheets, carousels and anything ios_scroll does not cover. ' +
      'Returns the settled screen.',
    properties: {
      x1: { type: 'number' },
      y1: { type: 'number' },
      x2: { type: 'number' },
      y2: { type: 'number' },
      duration_ms: { type: 'number' },
    },
    route: i => {
      const [x1, y1, x2, y2] = [str(i.x1), str(i.y1), str(i.x2), str(i.y2)]
      if (!x1 || !y1 || !x2 || !y2) return 'Give x1, y1, x2 and y2.'
      return { path: '/swipe', query: { x1, y1, x2, y2, duration_ms: str(i.duration_ms) } }
    },
  },
  {
    name: 'ios_type',
    description:
      'Types into the iOS Simulator with key events. With `ref`, taps that field first. `clear` replaces what the ' +
      'field holds; `submit` presses Return after. Text a US keyboard cannot type (é, emoji) needs `ref` and is set ' +
      'as the field\'s value through accessibility. Or give `key` alone to press one key: return, delete, escape, ' +
      'tab, space, up, down, left, right. Returns the settled screen.',
    properties: {
      text: { type: 'string' },
      ref: { type: 'string', description: 'The field to type into, from ios_snapshot.' },
      clear: { type: 'boolean' },
      submit: { type: 'boolean' },
      key: { type: 'string', description: 'A key to press instead of typing text.' },
    },
    route: i => {
      const key = str(i.key)
      if (key) return { path: '/key', query: { name: key } }
      const text = str(i.text)
      if (text === undefined) return 'Give text, or key.'
      return {
        path: '/type',
        query: { text, ref: str(i.ref), clear: i.clear === true ? '1' : undefined, submit: i.submit === true ? '1' : undefined },
      }
    },
  },
  {
    name: 'ios_button',
    description:
      'Presses an iOS Simulator hardware button: home (go to the home screen), lock, side, siri, volumeup or ' +
      'volumedown. Returns the settled screen.',
    properties: { name: { type: 'string', enum: ['home', 'lock', 'side', 'siri', 'volumeup', 'volumedown'] } },
    route: i => ({ path: '/button', query: { name: str(i.name) ?? 'home' } }),
  },
  {
    name: 'ios_app',
    description:
      'Controls apps on the iOS Simulator: launch, terminate or restart an app by bundle_id (com.apple.Preferences ' +
      'is Settings), or open_url a URL or deep link. Waits until the app is frontmost and its screen has settled, ' +
      'and returns that screen.',
    properties: {
      action: { type: 'string', enum: ['launch', 'terminate', 'restart', 'open_url'] },
      bundle_id: { type: 'string' },
      url: { type: 'string' },
    },
    route: i => ({
      path: '/app',
      query: { action: str(i.action) ?? 'launch', bundle_id: str(i.bundle_id), url: str(i.url) },
    }),
  },
]

// --- The goal loop ----------------------------------------------------------
//
// ios_do runs the inner loop that would otherwise cost Claude one turn per
// action: a cheap decision model reads the screen listing and picks one
// action, the helper performs it and returns the settled screen, and that
// screen feeds the next pick. One model call per step, no separate reads.

const DECIDER_RULES = `You drive an iOS Simulator toward a goal, one action at a time.

Each turn you get the goal, what counts as success, the steps taken so far with their outcomes, and the CURRENT screen: one line per accessibility element, as
  ref role "label" = "value" #identifier @x,y wxh [disabled] [selected] [offscreen]
(points, origin top-left; the first line names the frontmost app).

Reply with exactly ONE JSON object and nothing else. Actions:
{"action":"tap","ref":"e12"}
{"action":"tap","x":201,"y":416}            only when no element fits
{"action":"type","ref":"e5","text":"hello","clear":true,"submit":true}   ref = the text field; clear and submit optional
{"action":"key","name":"return"}            return, delete, escape, tab, space, up, down, left, right
{"action":"scroll","direction":"down","until":"Privacy"}   direction is where the content you want is; until optional; "ref" scrolls inside an element
{"action":"swipe","x1":201,"y1":650,"x2":201,"y2":350}
{"action":"button","name":"home"}           home, lock, side, siri, volumeup, volumedown
{"action":"launch","bundle_id":"com.apple.Preferences"}
{"action":"open_url","url":"https://example.com"}
{"action":"wait","ms":1000}                 when the screen is still loading
{"action":"done","evidence":"text on screen that shows success"}
{"action":"fail","reason":"why the goal cannot be reached"}

Rules:
- Use refs from the CURRENT screen only.
- Reply done only when the current screen shows the success condition; quote it as evidence. "selected" marks the chosen option, tab or segment; switches show = "on" or = "off".
- To go back, tap the element with #BackButton.
- If an action left the screen unchanged, try something else; after three failed attempts at the same thing, reply fail.
- Do not erase, reset, sign out, delete data, change passwords or buy anything unless the goal says so.`

type Action = { action: string } & Record<string, unknown>

/** Splits a helper reply into its notes and the screen listing after them. */
function splitScreen(text: string): { note: string; screen: string } {
  const lines = text.split('\n')
  const i = lines.findIndex(l => /: \d+ elements, read in \d+ ms$/.test(l))
  if (i < 0) return { note: text.trim(), screen: '' }
  return { note: lines.slice(0, i).join('\n').trim(), screen: lines.slice(i).join('\n').trim() }
}

function parseAction(text: string): Action | undefined {
  const match = /\{[\s\S]*\}/.exec(text)
  if (!match) return undefined
  try {
    const value: unknown = JSON.parse(match[0])
    if (value && typeof value === 'object' && typeof (value as Action).action === 'string') return value as Action
  } catch {}
  return undefined
}

/** Maps a decided action onto a helper route, or a reason it can't run. */
function actionRoute(a: Action): { path: string; query: Query } | string {
  const s = (k: string) => str(a[k])
  const flag = (k: string) => (a[k] === true ? '1' : undefined)
  switch (a.action) {
    case 'tap':
      if (s('ref')) return { path: '/tap', query: { ref: s('ref') } }
      if (s('x') && s('y')) return { path: '/tap', query: { x: s('x'), y: s('y') } }
      return 'tap needs ref, or x and y'
    case 'type':
      if (s('text') === undefined) return 'type needs text'
      return { path: '/type', query: { text: s('text'), ref: s('ref'), clear: flag('clear'), submit: flag('submit') } }
    case 'key':
      return { path: '/key', query: { name: s('name') ?? 'return' } }
    case 'scroll':
      return { path: '/scroll', query: { direction: s('direction') ?? 'down', ref: s('ref'), until: s('until') } }
    case 'swipe':
      return { path: '/swipe', query: { x1: s('x1'), y1: s('y1'), x2: s('x2'), y2: s('y2'), duration_ms: s('duration_ms') } }
    case 'button':
      return { path: '/button', query: { name: s('name') ?? 'home' } }
    case 'launch':
      return { path: '/app', query: { action: 'launch', bundle_id: s('bundle_id') } }
    case 'open_url':
      return { path: '/app', query: { action: 'open_url', url: s('url') } }
    default:
      return `unknown action ${a.action}`
  }
}

function brief(a: Action): string {
  const { action, ...rest } = a
  const args = Object.entries(rest)
    .map(([k, v]) => `${k}=${typeof v === 'string' ? JSON.stringify(v.length > 40 ? v.slice(0, 39) + '…' : v) : String(v)}`)
    .join(' ')
  return args ? `${action} ${args}` : action
}

const ms = (t: number) => `${Math.round(t)} ms`

async function runGoal(
  $: EngineInterface,
  input: { goal: string; success?: string; maxSteps: number; udid?: string; model: string },
): Promise<{ ok: boolean; text: string }> {
  const started = Date.now()
  const steps: string[] = [] // what the decider sees as history
  const log: string[] = [] // what Claude gets back
  let tokensIn = 0
  let tokensOut = 0
  let modelMs = 0
  let actMs = 0

  const first = await callHelper($, 'GET', '/snapshot', { udid: input.udid })
  if (!first.ok) return { ok: false, text: first.text }
  let screen = splitScreen(first.text).screen
  let lastKey = ''
  let repeats = 0
  let outcome: { ok: boolean; line: string } | undefined

  for (let step = 1; step <= input.maxSteps && !outcome; step++) {
    $.ui.status(`Snaprun: step ${step}/${input.maxSteps}: ${input.goal.slice(0, 50)}`)
    const prompt =
      `Goal: ${input.goal}\n` +
      `Success when: ${input.success ?? 'the goal is plainly done on screen'}\n` +
      `Steps so far:\n${steps.length ? steps.join('\n') : '(none)'}\n\n` +
      `Current screen:\n${screen}\n\nNext action (one JSON object):`
    let action: Action | undefined
    let reply = ''
    for (let attempt = 0; attempt < 2 && !action; attempt++) {
      const t = Date.now()
      const r = await $.model.complete({
        model: input.model,
        system: [{ text: DECIDER_RULES, cache: true }],
        prompt: attempt === 0 ? prompt : `${prompt}\n(Your last reply was not one JSON action: ${reply.slice(0, 120)})`,
        maxTokens: 300,
        effort: 'low',
        timeoutMs: 30000,
      })
      modelMs += Date.now() - t
      if (!r.isAnswered) {
        outcome = { ok: false, line: `the decision model did not answer (${r.reason})` }
        break
      }
      tokensIn += r.usage.input_tokens + r.usage.cache_read_input_tokens + r.usage.cache_creation_input_tokens
      tokensOut += r.usage.output_tokens
      reply = r.text
      action = parseAction(r.text)
      log.push(`${step}. model ${ms(Date.now() - t)}`)
    }
    if (outcome) break
    if (!action) {
      outcome = { ok: false, line: `the decision model gave no action: ${reply.slice(0, 200)}` }
      break
    }

    if (action.action === 'done') {
      log[log.length - 1] += ` → done: ${str(action.evidence) ?? ''}`
      outcome = { ok: true, line: `Done in ${step - 1} actions. Evidence: ${str(action.evidence) ?? '(none given)'}` }
      break
    }
    if (action.action === 'fail') {
      log[log.length - 1] += ` → fail: ${str(action.reason) ?? ''}`
      outcome = { ok: false, line: `The decision model gave up: ${str(action.reason) ?? '(no reason)'}` }
      break
    }

    const t = Date.now()
    let note: string
    const before = screen
    if (action.action === 'wait') {
      const wait = Math.min(Math.max(Number(action.ms) || 1000, 100), 5000)
      await $.clock.sleep(wait)
      const r = await callHelper($, 'GET', '/snapshot', { udid: input.udid })
      note = `waited ${wait} ms`
      if (r.ok) screen = splitScreen(r.text).screen
    } else {
      const route = actionRoute(action)
      if (typeof route === 'string') {
        note = `refused: ${route}`
      } else {
        const r = await callHelper($, 'POST', route.path, { ...route.query, udid: input.udid })
        const parts = splitScreen(r.text)
        if (r.ok && parts.screen) screen = parts.screen
        note = r.ok ? (parts.note.split('\n')[0] ?? '') : `error: ${parts.note.split('\n')[0] ?? r.text.slice(0, 160)}`
      }
    }
    actMs += Date.now() - t
    const changed = screen !== before
    const key = brief(action)
    repeats = key === lastKey && !changed ? repeats + 1 : 0
    lastKey = key
    const shortNote = note.replace(/\s*\(find .*$/, '').slice(0, 160)
    steps.push(`${step}. ${key} → ${shortNote}${changed ? '' : ' [screen unchanged]'}`)
    log[log.length - 1] += `, ${key}: act+settle ${ms(Date.now() - t)}${changed ? '' : ' (screen unchanged)'}`
    if (repeats >= 2) outcome = { ok: false, line: `Stopped: "${key}" left the screen unchanged three times.` }
  }
  $.ui.status(undefined)

  const total = Date.now() - started
  const head = outcome ?? { ok: false, line: `Stopped after ${input.maxSteps} steps without reaching the goal.` }
  const text =
    `${head.line}\n` +
    `${steps.length} actions in ${(total / 1000).toFixed(1)} s (model ${(modelMs / 1000).toFixed(1)} s, ` +
    `act+settle ${(actMs / 1000).toFixed(1)} s); ${input.model}: ${tokensIn} tokens in, ${tokensOut} out.\n` +
    `Steps:\n${log.join('\n')}\n\nFinal screen:\n${screen}\n`
  return { ok: head.ok, text }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.tool.register({
      name: DEVICES,
      description:
        'Lists the booted iOS Simulators and the connected Android devices and emulators that Snaprun can drive, with the id to address each by.',
      inputSchema: { type: 'object', properties: {} },
      isDeferred: false,
    })
    await $.tool.register({
      name: IOS_SNAPSHOT,
      description:
        "Reads the iOS Simulator's current screen from its accessibility tree, in tens of ms, as compact text: " +
        'a header line, then one line per element: ref (e12), role, "label", = "value", #identifier, ' +
        '@x,y wxh (points, top-left origin), and disabled/selected/offscreen when so. ' +
        'Use it instead of a screenshot to see what is on screen, and pass a ref to ios_tap. ' +
        'An element keeps its ref across reads while it stays on screen.',
      inputSchema: { type: 'object', properties: { ...udidProperty } },
      isDeferred: false,
    })
    await $.tool.register({
      name: IOS_TAP,
      description:
        'Taps the iOS Simulator with a real touch: an element by its ref from ios_snapshot (at the center of its ' +
        'visible part), or a point in points. It reads the screen first and refuses a ref that is no longer there. ' +
        'Then it waits for the screen to settle (the framebuffer stops changing and the accessibility tree agrees ' +
        'with itself) and returns the new screen in the ios_snapshot format, so no separate read is needed. ' +
        'If a touch on a ref changes nothing, it presses the element through accessibility instead and says so.',
      inputSchema: {
        type: 'object',
        properties: {
          ref: { type: 'string', description: 'An element ref from ios_snapshot, like e12.' },
          x: { type: 'number', description: 'With y, a point to tap instead of a ref.' },
          y: { type: 'number' },
          settle: {
            type: 'boolean',
            description: 'Wait for the screen to settle and return it (default true). false returns right after the touch.',
          },
          ...udidProperty,
        },
      },
      isDeferred: false,
    })
    await $.tool.register({
      name: 'ios_do',
      description:
        'Reaches a goal on the iOS Simulator by itself: a decision model (Opus by default) reads the screen, ' +
        'picks one action at a time (tap, type, scroll, swipe, keys, buttons, launch, open_url) and Snaprun performs ' +
        'it and waits for the screen to settle, until the model sees the success condition, gives up, or max_steps ' +
        'runs out. One call replaces a tool call per tap. Returns whether it succeeded, each step with its timing, ' +
        'and the final screen: check that screen before relying on the result. Use the single-action tools for ' +
        'precise or risky steps.',
      inputSchema: {
        type: 'object',
        properties: {
          goal: { type: 'string', description: 'What to do, in plain words: "Turn on Dark Mode in Settings".' },
          success: {
            type: 'string',
            description: 'What the screen shows when it is done: "the Dark appearance is selected".',
          },
          max_steps: { type: 'number', description: 'Most actions to take (default 12, at most 40).' },
          model: { type: 'string', description: 'The decision model: an alias or id (default opus; in tests it decided fastest).' },
          ...udidProperty,
        },
        required: ['goal'],
      },
      isDeferred: false,
    })
    for (const spec of INPUT_TOOLS) {
      await $.tool.register({
        name: spec.name,
        description: spec.description,
        inputSchema: { type: 'object', properties: { ...spec.properties, ...settleProperty, ...udidProperty } },
        isDeferred: false,
      })
    }
    return next(e)
  })

  on('tool.run', { tool: 'mcp__snaprun__devices' }, async $ => {
    const [ios, android] = await Promise.all([bootedSimulators($), androidDevices($)])
    const devices = [...ios, ...android]
    if (devices.length === 0) {
      return { result: 'No booted iOS Simulator or connected Android device found.' }
    }
    return {
      result: devices.map(d => `${d.platform}\t${d.name}\t${d.id}`).join('\n'),
    }
  })

  on('tool.run', { tool: 'mcp__snaprun__ios_snapshot' }, async ($, e) => {
    const input: Record<string, unknown> = e
    try {
      const { ok, text } = await callHelper($, 'GET', '/snapshot', { udid: str(input.udid) })
      return ok ? { result: text } : { deny: text }
    } catch (error) {
      return { deny: String(error instanceof Error ? error.message : error) }
    }
  }).catch(() => ({ deny: 'Snaprun failed to answer; try again.' }))

  on('tool.run', { tool: 'mcp__snaprun__ios_tap' }, async ($, e) => {
    const input: Record<string, unknown> = e
    const ref = str(input.ref)
    const x = str(input.x)
    const y = str(input.y)
    if (ref === undefined && (x === undefined || y === undefined)) {
      return { deny: 'Give ref (from ios_snapshot) or both x and y.' }
    }
    try {
      const { ok, text } = await callHelper($, 'POST', '/tap', {
        udid: str(input.udid),
        ref,
        x: ref === undefined ? x : undefined,
        y: ref === undefined ? y : undefined,
        settle: input.settle === false ? '0' : undefined,
      })
      return ok ? { result: text } : { deny: text }
    } catch (error) {
      return { deny: String(error instanceof Error ? error.message : error) }
    }
  }).catch(() => ({ deny: 'Snaprun failed to answer; try again.' }))

  on('tool.run', { tool: 'mcp__snaprun__ios_do' }, async ($, e) => {
    const input: Record<string, unknown> = e
    const goal = str(input.goal)
    if (!goal) return { deny: 'Give a goal.' }
    try {
      const { ok, text } = await runGoal($, {
        goal,
        success: str(input.success),
        maxSteps: Math.min(Math.max(Number(input.max_steps) || 12, 1), 40),
        udid: str(input.udid),
        model: str(input.model) ?? 'opus',
      })
      // A goal not reached is still a useful answer (the steps and the screen),
      // so it is a result, not an error.
      return { result: ok ? text : `NOT DONE. ${text}` }
    } catch (error) {
      $.ui.status(undefined)
      return { deny: String(error instanceof Error ? error.message : error) }
    }
  }).catch(() => ({ deny: 'Snaprun failed to answer; try again.' }))

  for (const spec of INPUT_TOOLS) {
    on('tool.run', { tool: `mcp__snaprun__${spec.name}` }, async ($, e) => {
      const input: Record<string, unknown> = e
      const route = spec.route(input)
      if (typeof route === 'string') return { deny: route }
      try {
        const { ok, text } = await callHelper($, 'POST', route.path, {
          ...route.query,
          udid: str(input.udid),
          settle: input.settle === false ? '0' : undefined,
        })
        return ok ? { result: text } : { deny: text }
      } catch (error) {
        return { deny: String(error instanceof Error ? error.message : error) }
      }
    }).catch(() => ({ deny: 'Snaprun failed to answer; try again.' }))
  }
}

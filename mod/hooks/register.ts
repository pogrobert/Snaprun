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

// --- Jev (TypeSafe) as the decision model -------------------------------------
//
// Jev picks from options instead of writing text, so code turns the screen
// into a list of concrete actions and Jev chooses one, with probabilities. A
// yes/no question in the same request asks whether the goal is already met,
// which saves the separate "done" call. Text to type must come from the goal
// (in quotes); anything Jev cannot express, a "none" pick or low confidence
// hands that step to a Claude model.

type Element = { ref: string; role: string; label?: string; value?: string; id?: string; y: number; w: number; h: number; flags: string }

function parseElements(screen: string): Element[] {
  const out: Element[] = []
  for (const line of screen.split('\n').slice(1)) {
    const m = /^(e\d+) (\S+)(?: "([^"]*)")?(?: = "([^"]*)")?(?: #(\S+))? @(-?\d+),(-?\d+) (\d+)x(\d+)(.*)$/.exec(line)
    if (!m) continue
    out.push({
      ref: m[1]!,
      role: m[2]!,
      label: m[3],
      value: m[4],
      id: m[5],
      y: Number(m[7]),
      w: Number(m[8]),
      h: Number(m[9]),
      flags: (m[10] ?? '').trim(),
    })
  }
  return out
}

const TAPPABLE = new Set(['button', 'cell', 'link', 'switch', 'checkbox', 'tab', 'radio', 'popup', 'menu', 'stepper', 'key'])
const TEXT_ROLES = new Set(['field', 'search', 'secure', 'textarea'])

/** The actions Jev can choose between on this screen, keyed by option name. */
function jevOptions(
  screen: string,
  goal: string,
  canScroll = true,
): Map<string, { description: string; action: Action }> {
  const options = new Map<string, { description: string; action: Action }>()
  const quoted = [...goal.matchAll(/["“']([^"”']{1,80})["”']/g)].map(m => m[1]!)
  for (const e of parseElements(screen)) {
    if (e.flags.includes('disabled')) continue
    const what = `${e.role}${e.label ? ` "${e.label}"` : ''}${e.value ? ` (value "${e.value}")` : ''}${e.flags.includes('selected') ? ' (selected)' : ''}`
    const offscreen = e.flags.includes('offscreen')
    if (TEXT_ROLES.has(e.role)) {
      quoted.forEach((text, i) =>
        options.set(`type_${e.ref}_${i}`, {
          description: `Type "${text}" into the ${what}`,
          action: { action: 'type', ref: e.ref, text, clear: true },
        }),
      )
      continue
    }
    // React Native often exposes a pressable without a button role, as a
    // labeled generic element or image ("Map pin"): offer those too, unless
    // they cover a quarter of the screen (a backdrop, a map).
    const pressable = (e.role === 'genericelement' || e.role === 'image') && e.label && e.w * e.h < 402 * 874 * 0.25
    if (!TAPPABLE.has(e.role) && !(e.label && e.id) && !(pressable && !offscreen)) continue
    if (e.id === 'BackButton' && !offscreen) {
      options.set('back', {
        description:
          `Go back to the previous screen${e.label ? ` ("${e.label}")` : ''} with the back button: ` +
          'the right move when what the goal needs is not on this screen nor inside it',
        action: { action: 'tap', ref: e.ref },
      })
      continue
    }
    if (offscreen) {
      if (!e.label) continue
      options.set(`scrolltap_${e.ref}`, {
        description: `Scroll ${e.y > 0 ? 'down' : 'up'} to the ${what}, now off screen, and tap it`,
        action: { action: 'scroll_tap', ref: e.ref, direction: e.y > 0 ? 'down' : 'up', until: e.label },
      })
    } else {
      options.set(`tap_${e.ref}`, { description: `Tap the ${what}`, action: { action: 'tap', ref: e.ref } })
    }
  }
  if (canScroll) options.set('scroll_down', {
    description: 'Scroll down to see more of this screen: lists show only their visible rows, so what you need may be further down',
    action: { action: 'scroll', direction: 'down' },
  })
  options.set('home', { description: 'Press the Home button to leave the app', action: { action: 'button', name: 'home' } })
  options.set('wait', { description: 'Wait: the screen is still loading', action: { action: 'wait', ms: 1000 } })
  options.set('none', { description: 'None of these actions makes progress toward the goal', action: { action: 'none' } })
  return options
}

type JevDecision =
  | { kind: 'done'; probability: number; ms: number; tokens: number }
  | { kind: 'act'; action: Action; option: string; confidence: number; probability: number; ms: number; tokens: number }
  | { kind: 'escalate'; why: string; ms: number; tokens: number }

// Tuned on Jev (offline, 23 recorded screens): done at p ≥ 0.8, escalate under
// confidence 0.3. Calibration differs per model, so both can be set per call.
const DONE_AT = 0.8
const MIN_CONFIDENCE = 0.3

/** A System One endpoint: where to send the request, the model, its key. */
type SystemOne = { url: string; model: string; key: string; doneAt: number; minConfidence: number }

async function decideSystemOne(
  $: EngineInterface,
  api: SystemOne,
  goal: string,
  success: string,
  steps: string[],
  screen: string,
  canScroll: boolean,
): Promise<JevDecision> {
  const options = jevOptions(screen, goal, canScroll)
  const criteria: Record<string, string> = {}
  for (const [name, o] of options) criteria[name] = o.description
  const body = {
    model: api.model,
    state: { goal, success, steps_so_far: steps.length ? steps : ['(none)'], screen: screen.split('\n') },
    questions: {
      done: {
        type: 'noul',
        instructions:
          'Does the current `screen` already show that `success` holds? Answer yes only if the screen itself shows it.',
      },
      next: {
        type: 'choice',
        instructions:
          'Which one action, taken now on the current `screen`, best moves toward `goal`? `steps_so_far` lists what was already done; do not repeat an action that left the screen unchanged.',
        criteria,
      },
      // Asked alongside, in parallel: where the target is. Code turns
      // "elsewhere" into going back and "below" into scrolling, which Jev's
      // pick alone got wrong on sub-pages (offline tuning, 25 recorded screens).
      where: {
        type: 'choice',
        instructions: 'Where is what `goal` needs, relative to the current `screen`?',
        criteria: {
          here: 'It is on the current screen now (visible).',
          below: 'It is on this same screen further down, so scrolling this screen will reveal it.',
          inside: 'It is reached by opening one of the items on this screen.',
          elsewhere: 'It is not on this screen or inside it: go back, or to another tab or screen first.',
          reached: 'The current screen already is what the goal asks for.',
        },
      },
      is_target: {
        type: 'noul',
        instructions:
          'Is the current `screen` the very page, item or state that `goal` asks for (its title, header or selected state shows it), rather than a list or map that merely contains it?',
      },
    },
  }
  const t = Date.now()
  let response
  try {
    response = await $.http.fetch(api.url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${api.key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  } catch (error) {
    return { kind: 'escalate', why: `request failed: ${String(error)}`, ms: Date.now() - t, tokens: 0 }
  }
  const ms = Date.now() - t
  if (!response.ok) return { kind: 'escalate', why: `HTTP ${response.status}: ${response.text.slice(0, 120)}`, ms, tokens: 0 }
  const data = JSON.parse(response.text) as {
    answers: {
      done?: { noul: number }
      is_target?: { noul: number }
      where?: { choice: string; confidence: number }
      next?: { choice: string; confidence: number; probabilities: Record<string, number> }
    }
    usage?: { input_tokens: number }
  }
  const tokens = data.usage?.input_tokens ?? 0
  const where = data.answers.where
  // Done when the success check says so, or when the screen is the target
  // itself and "where" agrees it has been reached.
  const done = Math.max(
    data.answers.done?.noul ?? 0,
    where?.choice === 'reached' ? (data.answers.is_target?.noul ?? 0) : 0,
  )
  if (done >= api.doneAt) return { kind: 'done', probability: done, ms, tokens }
  const next = data.answers.next
  if (!next) return { kind: 'escalate', why: 'no choice in the answer', ms, tokens }
  let choice = next.choice
  if (where && where.confidence >= 0.4) {
    const move = options.get(choice)?.action.action
    if (where.choice === 'elsewhere' && options.has('back') && choice !== 'back') choice = 'back'
    else if (where.choice === 'below' && options.has('scroll_down') && move !== 'tap' && move !== 'scroll_tap')
      choice = 'scroll_down'
  }
  if (choice !== next.choice) {
    const picked = options.get(choice)!
    return { kind: 'act', action: picked.action, option: `${choice} (where: ${where!.choice})`, confidence: where!.confidence, probability: where!.confidence, ms, tokens }
  }
  const picked = options.get(next.choice)
  const probability = next.probabilities[next.choice] ?? 0
  if (!picked || next.choice === 'none') return { kind: 'escalate', why: 'no fitting action', ms, tokens }
  if (next.confidence < api.minConfidence)
    return { kind: 'escalate', why: `unsure (${next.choice}, confidence ${next.confidence.toFixed(2)})`, ms, tokens }
  return { kind: 'act', action: picked.action, option: next.choice, confidence: next.confidence, probability, ms, tokens }
}

// --- Decision models -----------------------------------------------------------
//
// The goal loop asks one Decider per step. A model is named:
//   opus | sonnet | haiku | a full Claude id   Claude, through the session's own account
//   jev | jev:<model id>                        TypeSafe's Jev
//   openrouter:<model id>                       any decision model on OpenRouter's Decisions API
//   systemone:<model>                           any provider serving the System One format
//                                               (URL and key from the plugin options)
// Decision models answer typed questions with probabilities; Snaprun builds
// the options from the screen and they pick (decideSystemOne). A decider
// that is unsure answers "escalate", and the loop asks the fallback
// model (plugin option fallback_model, default opus; "none" turns it off).

type DecideContext = {
  goal: string
  success: string
  steps: string[]
  screen: string
  canScroll: boolean
}

type Decision =
  | { kind: 'act'; action: Action; note: string }
  | { kind: 'done'; note: string }
  | { kind: 'fail'; note: string }
  | { kind: 'escalate'; note: string }

type Decided = Decision & { ms: number; tokensIn: number; tokensOut: number }

type Decider = { name: string } & ({ kind: 'claude'; model: string } | { kind: 'systemone'; api: SystemOne })

function decisionPrompt(ctx: DecideContext): string {
  return (
    `Goal: ${ctx.goal}\n` +
    `Success when: ${ctx.success}\n` +
    `Steps so far:\n${ctx.steps.length ? ctx.steps.join('\n') : '(none)'}\n\n` +
    `Current screen:\n${ctx.screen}\n\nNext action (one JSON object):`
  )
}

/** One completion from Claude, through the session's own account. */
async function complete(
  $: EngineInterface,
  model: string,
  prompt: string,
): Promise<{ text: string; tokensIn: number; tokensOut: number } | { error: string }> {
  const r = await $.model.complete({
    model,
    system: [{ text: DECIDER_RULES, cache: true }],
    prompt,
    maxTokens: 300,
    effort: 'low',
    timeoutMs: 30000,
  })
  if (!r.isAnswered) return { error: `${model} did not answer (${r.reason})` }
  return {
    text: r.text,
    tokensIn: r.usage.input_tokens + r.usage.cache_read_input_tokens + r.usage.cache_creation_input_tokens,
    tokensOut: r.usage.output_tokens,
  }
}

/** One decision: Jev picks from options; Claude answers with a JSON action. */
async function decide($: EngineInterface, d: Decider, ctx: DecideContext): Promise<Decided> {
  if (d.kind === 'systemone') {
    const r = await decideSystemOne($, d.api, ctx.goal, ctx.success, ctx.steps, ctx.screen, ctx.canScroll)
    const base = { ms: r.ms, tokensIn: r.tokens, tokensOut: 0 }
    if (r.kind === 'done') return { kind: 'done', note: `the success condition holds, p=${r.probability.toFixed(2)}`, ...base }
    if (r.kind === 'act')
      return { kind: 'act', action: r.action, note: `${r.option} (p=${r.probability.toFixed(2)}, conf ${r.confidence.toFixed(2)})`, ...base }
    return { kind: 'escalate', note: r.why, ...base }
  }
  const t = Date.now()
  let tokensIn = 0
  let tokensOut = 0
  let reply = ''
  for (let attempt = 0; attempt < 2; attempt++) {
    const prompt =
      attempt === 0 ? decisionPrompt(ctx) : `${decisionPrompt(ctx)}\n(Your last reply was not one JSON action: ${reply.slice(0, 120)})`
    const r = await complete($, d.model, prompt)
    if ('error' in r) return { kind: 'escalate', note: r.error, ms: Date.now() - t, tokensIn, tokensOut }
    tokensIn += r.tokensIn
    tokensOut += r.tokensOut
    reply = r.text
    const action = parseAction(r.text)
    if (!action) continue
    const base = { ms: Date.now() - t, tokensIn, tokensOut }
    if (action.action === 'done') return { kind: 'done', note: str(action.evidence) ?? '', ...base }
    if (action.action === 'fail') return { kind: 'fail', note: str(action.reason) ?? '', ...base }
    return { kind: 'act', action, note: '', ...base }
  }
  return { kind: 'escalate', note: `no JSON action: ${reply.slice(0, 120)}`, ms: Date.now() - t, tokensIn, tokensOut }
}

/** A key from the environment, else ~/.config/snaprun/<name>-key (read fresh until found). */
const keyCache = new Map<string, string>()
async function readKey($: EngineInterface, name: string, envVar?: string): Promise<string | undefined> {
  const cached = keyCache.get(name)
  if (cached) return cached
  let key = envVar ? (await run($, ['/usr/bin/printenv', envVar]))?.trim() : undefined
  if (!key) {
    const home = (await run($, ['/usr/bin/printenv', 'HOME']))?.trim()
    const file = home ? await $.fs.read(`${home}/.config/snaprun/${name}-key`).catch(() => undefined) : undefined
    key = typeof file === 'string' ? file.trim() : undefined
  }
  if (key) keyCache.set(name, key)
  return key || undefined
}

/** Turns a model name into a Decider, or a reason it can't be used. */
async function resolveDecider(
  $: EngineInterface,
  spec: string,
  options: Record<string, unknown>,
): Promise<Decider | string> {
  const doneAt = Number(options.done_threshold) || DONE_AT
  const minConfidence = Number(options.min_confidence) || MIN_CONFIDENCE
  if (spec === 'jev' || spec.startsWith('jev:')) {
    const key = str(options.typesafe_api_key) || (await readKey($, 'typesafe', 'TYPESAFE_API_KEY'))
    if (!key)
      return 'No TypeSafe API key: set the plugin option typesafe_api_key, the TYPESAFE_API_KEY environment variable, or put the key in ~/.config/snaprun/typesafe-key.'
    const model = spec.startsWith('jev:') ? spec.slice(4) : 'jev-latest'
    return { name: spec, kind: 'systemone', api: { url: 'https://api.typesafe.ai/v1/systemone', model, key, doneAt, minConfidence } }
  }
  if (spec.startsWith('openrouter:')) {
    // OpenRouter's Decisions API speaks the same System One format and serves
    // dozens of decision models (Jev, GLiDE, Gemini Decision, OpenAI Luna
    // Decisions, Liquid d1, Clef, Perplexity Decider…) with one key.
    const model = spec.slice('openrouter:'.length)
    if (!model) return 'Name the model after "openrouter:", like openrouter:<model id> (its decision models list).'
    const key = await readKey($, 'openrouter', 'OPENROUTER_API_KEY')
    if (!key) return 'No OpenRouter key: set OPENROUTER_API_KEY, or put the key in ~/.config/snaprun/openrouter-key.'
    return { name: spec, kind: 'systemone', api: { url: 'https://openrouter.ai/api/alpha/decisions', model, key, doneAt, minConfidence } }
  }
  if (spec.startsWith('systemone:')) {
    // Any provider that serves the System One format directly (Fastino GLiDE,
    // Levanto Sage, Perplexity Decider, a self-hosted Clef…): its URL and key
    // come from the plugin options.
    const model = spec.slice('systemone:'.length)
    const url = str(options.systemone_url)
    if (!url) return 'systemone: needs the plugin option systemone_url (the provider\'s …/systemone endpoint).'
    const key = str(options.systemone_api_key) || (await readKey($, 'systemone', 'SYSTEMONE_API_KEY'))
    if (!key) return 'No key for systemone: set the plugin option systemone_api_key, SYSTEMONE_API_KEY, or ~/.config/snaprun/systemone-key.'
    return { name: spec, kind: 'systemone', api: { url, model, key, doneAt, minConfidence } }
  }
  if (spec.includes(':')) return `Unknown decision model "${spec}": use a Claude model (opus, sonnet, haiku), jev, openrouter:<model id> or systemone:<model>.`
  return { name: spec, kind: 'claude', model: spec }
}

async function runGoal(
  $: EngineInterface,
  input: {
    goal: string
    success?: string
    maxSteps: number
    udid?: string
    decider: Decider
    fallback?: Decider
    /** The screen to start from (the last goal's final screen); else read now. */
    startScreen?: string
    /** Append the final screen to the text (the last goal of a list does). */
    withScreen?: boolean
  },
): Promise<{ ok: boolean; text: string; screen: string; seconds: number }> {
  const started = Date.now()
  let escalations = 0
  const steps: string[] = [] // what the decider sees as history
  const log: string[] = [] // what Claude gets back
  const usage = new Map<string, { ms: number; calls: number; tokensIn: number; tokensOut: number }>()
  const count = (d: Decider, r: Decided) => {
    const u = usage.get(d.name) ?? { ms: 0, calls: 0, tokensIn: 0, tokensOut: 0 }
    u.ms += r.ms
    u.calls++
    u.tokensIn += r.tokensIn
    u.tokensOut += r.tokensOut
    usage.set(d.name, u)
  }
  let actMs = 0

  let screen = input.startScreen ?? ''
  if (!screen) {
    const first = await callHelper($, 'GET', '/snapshot', { udid: input.udid })
    if (!first.ok) return { ok: false, text: first.text, screen: '', seconds: (Date.now() - started) / 1000 }
    screen = splitScreen(first.text).screen
  }
  let lastKey = ''
  let repeats = 0
  const seen = new Map<string, number>() // screens visited in this goal, by content
  let scrolledToEnd = false // the last action was a scroll that moved nothing
  let primaryDown = false // the decision model's server failed outright
  let outcome: { ok: boolean; line: string } | undefined

  for (let step = 1; step <= input.maxSteps && !outcome; step++) {
    $.ui.status(`Snaprun: step ${step}/${input.maxSteps}: ${input.goal.slice(0, 50)}`)
    const ctx: DecideContext = {
      goal: input.goal,
      success: input.success ?? 'the goal is plainly done on screen',
      steps,
      screen,
      canScroll: !scrolledToEnd,
    }
    // The screen without refs, so the same screen reads the same.
    const fingerprint = screen.split('\n').slice(1).map(l => l.replace(/^e\d+ /, '')).join('\n')
    seen.set(fingerprint, (seen.get(fingerprint) ?? 0) + 1)
    const cycling = (seen.get(fingerprint) ?? 0) >= 3 && input.fallback !== undefined

    let decided: Decided
    let line = `${step}.`
    if (primaryDown && input.fallback) {
      decided = { kind: 'escalate', note: '', ms: 0, tokensIn: 0, tokensOut: 0 }
    } else if (cycling) {
      decided = { kind: 'escalate', note: 'this screen was seen twice before in this goal', ms: 0, tokensIn: 0, tokensOut: 0 }
      line += ` ${decided.note}`
    } else {
      decided = await decide($, input.decider, ctx)
      count(input.decider, decided)
      line += ` ${input.decider.name} ${ms(decided.ms)}${decided.note && decided.kind === 'act' ? ` ${decided.note}` : ''}`
      if (decided.kind === 'escalate') {
        line += ` → ${decided.note}`
        // A server that cannot be reached, or refuses the key or the model,
        // will not answer the next step either: use the fallback from here on.
        if (/request failed|HTTP (401|403|404)/.test(decided.note)) {
          primaryDown = true
          line += ` (not asked again in this goal)`
        }
      }
    }
    if (decided.kind === 'escalate' && input.fallback) {
      escalations++
      decided = await decide($, input.fallback, ctx)
      count(input.fallback, decided)
      line += `${primaryDown && line === `${step}.` ? '' : ';'} ${line === `${step}.` ? '' : 'asking '}${input.fallback.name}, ${ms(decided.ms)}`
    }
    log.push(line)
    if (decided.kind === 'done') {
      log[log.length - 1] += ` → done${decided.note ? `: ${decided.note}` : ''}`
      outcome = { ok: true, line: `Done in ${step - 1} actions.${decided.note ? ` Evidence: ${decided.note}` : ''}` }
      break
    }
    if (decided.kind === 'fail') {
      log[log.length - 1] += ` → fail: ${decided.note}`
      outcome = { ok: false, line: `The decision model gave up: ${decided.note || '(no reason)'}` }
      break
    }
    if (decided.kind === 'escalate') {
      outcome = { ok: false, line: `No decision: ${decided.note}` }
      break
    }
    const action = decided.action

    const t = Date.now()
    let note: string
    const before = screen
    if (action.action === 'wait') {
      const wait = Math.min(Math.max(Number(action.ms) || 1000, 100), 5000)
      await $.clock.sleep(wait)
      const r = await callHelper($, 'GET', '/snapshot', { udid: input.udid })
      note = `waited ${wait} ms`
      if (r.ok) screen = splitScreen(r.text).screen
    } else if (action.action === 'scroll_tap') {
      // Scroll the element into view, then tap it: refs survive the scroll.
      const ref = str(action.ref) ?? ''
      const scrolled = await callHelper($, 'POST', '/scroll', {
        direction: str(action.direction) ?? 'down',
        until: str(action.until),
        udid: input.udid,
      })
      const r = scrolled.ok ? await callHelper($, 'POST', '/tap', { ref, udid: input.udid }) : scrolled
      const parts = splitScreen(r.text)
      if (r.ok && parts.screen) screen = parts.screen
      note = r.ok ? `scrolled to ${ref} and tapped it` : `error: ${parts.note.split('\n')[0] ?? r.text.slice(0, 160)}`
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
    scrolledToEnd = action.action === 'scroll' && (!changed || /stopped moving/.test(note))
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
  const models = [...usage.entries()]
    .map(([name, u]) => `${name}: ${u.calls} calls, ${(u.ms / 1000).toFixed(1)} s, ${u.tokensIn} tokens in, ${u.tokensOut} out`)
    .join('; ')
  const text =
    `${head.line}\n` +
    `${steps.length} actions in ${(total / 1000).toFixed(1)} s (act+settle ${(actMs / 1000).toFixed(1)} s). ` +
    `${models}${escalations ? `; ${escalations} steps handed to ${input.fallback?.name}` : ''}.\n` +
    `Steps:\n${log.join('\n')}\n` +
    (input.withScreen === false ? '' : `\nFinal screen:\n${screen}\n`)
  return { ok: head.ok, text, screen, seconds: total / 1000 }
}

const SNAPRUN_PROMPT = `# Driving the iOS Simulator (Snaprun)
- Hand Snaprun whole tasks. Each of your turns costs seconds; mcp__snaprun__ios_do reaches a goal in one call, running many actions itself. Put consecutive tasks in one call with \`goals\` (each with its own success condition), such as a whole test flow, instead of one call per task.
- Read the screen with mcp__snaprun__ios_snapshot (compact text with refs) rather than screenshots.
- Use the single-action tools (ios_tap, ios_type, ios_scroll, ios_swipe, ios_button, ios_app) only for a precise or risky step, or to recover after ios_do stops.
- ios_do returns the final screen: check it before reporting that the task is done.`

export const register: Register = (on, options) => {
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
        'Reaches a goal on the iOS Simulator by itself: a decision model (Opus by default; see model) reads the screen, ' +
        'picks one action at a time (tap, type, scroll, swipe, keys, buttons, launch, open_url) and Snaprun performs ' +
        'it and waits for the screen to settle, until the model sees the success condition, gives up, or max_steps ' +
        'runs out. One call replaces a tool call per tap; give it the whole task, and several tasks at once with ' +
        '`goals`. Returns whether it succeeded, each step with its timing, ' +
        'and the final screen: check that screen before relying on the result. Use the single-action tools for ' +
        'precise or risky steps.',
      inputSchema: {
        type: 'object',
        properties: {
          goal: { type: 'string', description: 'What to do, in plain words: "Turn on Dark Mode in Settings".' },
          goals: {
            type: 'array',
            description:
              'Several goals to reach in order in this one call, each from where the last ended (a test flow, a ' +
              'setup sequence). The first goal not reached stops the list. Prefer this to separate calls: each ' +
              'call costs you a turn.',
            items: {
              type: 'object',
              properties: { goal: { type: 'string' }, success: { type: 'string' } },
              required: ['goal'],
            },
          },
          success: {
            type: 'string',
            description: 'What the screen shows when it is done: "the Dark appearance is selected".',
          },
          max_steps: { type: 'number', description: 'Most actions per goal (default 12, at most 40).' },
          model: {
            type: 'string',
            description:
              'The decision model; default from the plugin option decision_model (opus). A Claude model (opus, sonnet, ' +
              'haiku), or a decision model, which picks from the screen\'s actions with probabilities and is much ' +
              'faster: jev (TypeSafe), openrouter:<model id> (any decision model on OpenRouter\'s Decisions API: Jev, ' +
              'GLiDE, Gemini Decision, OpenAI Luna Decisions, Liquid d1, Clef, Perplexity Decider…), or ' +
              'systemone:<model> (any System One provider, URL and key in plugin options). Decision models send ' +
              'screens to their provider; quote text to type in the goal. Steps they are unsure of go to the ' +
              'fallback model (default opus).',
          },
          ...udidProperty,
        },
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

  // Teach the model to hand Snaprun whole tasks: each of its own turns costs
  // seconds, while ios_do runs many actions per call. Only when the tools are
  // offered; appended as a session section, as the engine expects.
  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e)
    if (!e.tools.includes('mcp__snaprun__ios_do')) return composed
    return { sections: [...composed.sections, { id: 'snaprun:ios', text: SNAPRUN_PROMPT, scope: 'session' as const }] }
  }).catch(($, e, next) => next(e))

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
    // One goal, or a list run in order in this one call: each starts from
    // where the last ended, and the first one not reached stops the list.
    const goals: { goal: string; success?: string }[] = []
    // Arrives as an array, or as its JSON text from some callers.
    let list: unknown = input.goals
    if (typeof list === 'string') {
      try {
        list = JSON.parse(list)
      } catch {
        list = [list]
      }
    }
    if (Array.isArray(list)) {
      for (const g of list as unknown[]) {
        if (typeof g === 'string' && g) goals.push({ goal: g })
        else if (g && typeof g === 'object' && str((g as Record<string, unknown>).goal)) {
          const r = g as Record<string, unknown>
          goals.push({ goal: str(r.goal)!, success: str(r.success) })
        }
      }
    }
    const single = str(input.goal)
    if (single) goals.unshift({ goal: single, success: str(input.success) })
    if (goals.length === 0) return { deny: 'Give a goal, or goals.' }
    try {
      const model = str(input.model) || str(options.decision_model) || 'opus'
      const decider = await resolveDecider($, model, options)
      if (typeof decider === 'string') return { deny: decider }
      const fallbackName = str(options.fallback_model) || 'opus'
      let fallback: Decider | undefined
      if (fallbackName !== 'none' && fallbackName !== model) {
        const f = await resolveDecider($, fallbackName, options)
        if (typeof f === 'string') return { deny: `fallback_model: ${f}` }
        fallback = f
      }
      const maxSteps = Math.min(Math.max(Number(input.max_steps) || 12, 1), 40)
      if (goals.length === 1) {
        const { ok, text } = await runGoal($, { decider, fallback, ...goals[0]!, maxSteps, udid: str(input.udid) })
        // A goal not reached is still a useful answer (the steps and the
        // screen), so it is a result, not an error.
        return { result: ok ? text : `NOT DONE. ${text}` }
      }
      const parts: string[] = []
      let screen: string | undefined
      let done = 0
      let seconds = 0
      for (const [i, g] of goals.entries()) {
        const last = i === goals.length - 1
        const r = await runGoal($, {
          decider,
          fallback,
          ...g,
          maxSteps,
          udid: str(input.udid),
          startScreen: screen,
          withScreen: false,
        })
        screen = r.screen
        seconds += r.seconds
        parts.push(`Goal ${i + 1}/${goals.length}: ${g.goal}\n${r.ok ? '' : 'NOT DONE. '}${r.text}`)
        if (!r.ok) {
          if (!last) parts.push(`Stopped: goals ${i + 2}–${goals.length} were not tried.`)
          break
        }
        done++
      }
      const head = `${done} of ${goals.length} goals done in ${seconds.toFixed(1)} s.`
      return { result: `${done === goals.length ? '' : 'NOT DONE. '}${head}\n\n${parts.join('\n')}\nFinal screen:\n${screen ?? ''}\n` }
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

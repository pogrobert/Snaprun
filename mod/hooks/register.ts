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
        '@x,y wxh (points, top-left origin), and disabled/offscreen when so. ' +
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

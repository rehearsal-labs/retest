import type { Infer, Path } from '../protocol/schema.ts'
import type {
  LoadedApp,
  LoadedElectronTarget,
  LoadedEmulation,
  LoadedNativeDiagnostics,
  LoadedNativeTarget,
  LoadedProxy,
  LoadedStart,
  LoadedTarget,
  LoadedWebTarget,
} from './loaded.ts'
import type { Problems } from './problems.ts'
import type { CustomEmulation, NativePlatform, Viewport } from './types.ts'
import { configKey } from './problems.ts'
import { folderKey } from '../runner/resources.ts'
import { errorMessage } from '../protocol/failures.ts'
import { resolve } from 'node:path'
import { describeValue, isPlainObject, parse, s } from '../protocol/schema.ts'
import { rawAccessHas } from '../protocol/raw-access.ts'
import { maxTimeout } from '../protocol/timeouts.ts'
import { suggest } from '../cli/suggest.ts'
import { playwrightDeviceNames } from './playwright-devices.ts'
import { nativeRuntimeKey } from './native-targets.ts'
import { colorSchemes, forcedColorsModes, reducedMotions, serviceWorkerModes } from '../protocol/context-settings.ts'
import { loadContextSettings, withoutRefusedKeys } from './read-context.ts'
import { channels } from './types.ts'

/** Where problems go, and the config's folder, which relative paths start from. */
export type ReadContext = { problems: Problems; folder: string }

const pixels = s.number({ integer: true, min: 1 })
const customEmulationSchema = s.object({
  viewport: s.object({ width: pixels, height: pixels }),
  deviceScaleFactor: s.number({ min: 0 }),
  touch: s.boolean(),
  isMobile: s.optional(s.boolean()),
  userAgent: s.optional(s.string()),
})
// A proxy written as its address alone may hold a password, which a schema issue would quote, so the schema
// takes a string and `loadProxy` refuses it.
const proxySchema = s.union([s.object({ server: s.string(), bypass: s.optional(s.array(s.string())) }), s.string()])
// A browser target's context settings by Playwright's names, which read-context.ts checks further (lane D5).
const namedSecret = s.object({ secret: s.string() })
const contextSettingsShape = {
  locale: s.optional(s.string()),
  timezoneId: s.optional(s.string()),
  geolocation: s.optional(s.object({ latitude: s.number(), longitude: s.number(), accuracy: s.optional(s.number({ min: 0 })) })),
  permissions: s.optional(s.array(s.string())),
  colorScheme: s.optional(s.enum(colorSchemes)),
  reducedMotion: s.optional(s.enum(reducedMotions)),
  forcedColors: s.optional(s.enum(forcedColorsModes)),
  screen: s.optional(s.object({ width: pixels, height: pixels })),
  offline: s.optional(s.boolean()),
  serviceWorkers: s.optional(s.enum(serviceWorkerModes)),
  httpCredentials: s.optional(s.object({ username: s.union([s.string(), namedSecret]), password: namedSecret, origin: s.optional(s.string()) })),
}
// A device's name is checked once the schema has read the target, against Playwright's table (`checkedDeviceName`).
const targetSettings = {
  headless: s.optional(s.boolean()),
  emulate: s.optional(s.union([s.string(), customEmulationSchema])),
  viewport: s.optional(s.object({ width: pixels, height: pixels })),
  proxy: s.optional(proxySchema),
  ...contextSettingsShape,
}
const proxySchemes: readonly string[] = ['http:', 'https:', 'socks4:', 'socks5:']
const channel = s.optional(s.enum(channels))
const startSchema = s.object({
  command: s.string(),
  ready: s.string(),
  cwd: s.optional(s.string()),
  timeoutMs: s.optional(s.number({ integer: true, min: 1 })),
})
const appSettings = { baseUrl: s.optional(s.string()), start: s.optional(startSchema) }
const appSettingsSchema = s.object(appSettings)

const executablePath = s.optional(s.string())
// An Electron app has no screen to emulate and no proxy of Retest's: its windows are its own.
const electronShape = {
  browser: s.literal('electron'),
  executablePath: s.string(),
  appPath: s.string(),
  args: s.optional(s.array(s.string())),
  userDataDir: s.optional(s.string()),
}
const targetSchema = s.discriminatedUnion('browser', [
  s.object({ browser: s.literal('chromium'), executablePath, ...targetSettings }),
  s.object({ browser: s.literal('chrome'), channel, ...targetSettings }),
  s.object({ browser: s.literal('edge'), channel, ...targetSettings }),
  s.object({ browser: s.literal('firefox'), executablePath, ...targetSettings }),
  s.object({ browser: s.literal('webkit'), executablePath, ...targetSettings }),
  s.object(electronShape),
])
const standaloneTargetSchema = s.discriminatedUnion('browser', [
  s.object({ browser: s.literal('chromium'), executablePath, ...targetSettings, ...appSettings }),
  s.object({ browser: s.literal('chrome'), channel, ...targetSettings, ...appSettings }),
  s.object({ browser: s.literal('edge'), channel, ...targetSettings, ...appSettings }),
  s.object({ browser: s.literal('firefox'), executablePath, ...targetSettings, ...appSettings }),
  s.object({ browser: s.literal('webkit'), executablePath, ...targetSettings, ...appSettings }),
  s.object({ ...electronShape, ...appSettings }),
])
const nativeDiagnostics = s.object({
  logs: s.optional(s.enum(['stdout', 'none'])),
  network: s.optional(s.object({ path: s.string(), client: s.enum(['ios', 'macos']) })),
})
const nativeLaunch = { arguments: s.optional(s.array(s.string())), environment: s.optional(s.record(s.string())), diagnostics: s.optional(nativeDiagnostics) }
const nativeTargetSchema = s.discriminatedUnion('platform', [
  s.object({ platform: s.literal('ios-simulator'), appPath: s.string(), device: s.string(), runtime: s.string(), driver: s.optional(s.enum(['webdriveragent', 'agent-device'])), ...nativeLaunch }),
  s.object({ platform: s.literal('macos'), appPath: s.string(), ...nativeLaunch }),
  // Android runs through agent-device alone, and its launch settings and diagnostics are not built yet, so it takes none.
  s.object({ platform: s.literal('android'), appPath: s.string(), package: s.string(), device: s.optional(s.string()), serial: s.optional(s.string()), driver: s.optional(s.literal('agent-device')) }),
])

type ParsedTarget = Infer<typeof targetSchema>
type ParsedBrowserTarget = Exclude<ParsedTarget, { browser: 'electron' }>
type ParsedElectronTarget = Extract<ParsedTarget, { browser: 'electron' }>
type ParsedNativeTarget = Infer<typeof nativeTargetSchema>
type ParsedNativeDiagnostics = Infer<typeof nativeDiagnostics>
/** What a target is: a browser, an Electron app, or the native platform it names. */
type Kind = 'web' | 'electron' | NativePlatform
type ParsedStart = Infer<typeof startSchema>
type ParsedProxy = Infer<typeof proxySchema>

/**
 * Reads `apps`: each entry with `targets` is an app, and any other is a target that stands for an app of its
 * own, named after its browser. Returns the apps that read cleanly; the caller checks `problems`.
 */
export function readApps(value: unknown, context: ReadContext): Map<string, LoadedApp> {
  const apps = new Map<string, LoadedApp>()
  if (!isPlainObject(value)) {
    context.problems.add(['apps'], value === undefined ? 'missing required key' : `expected object, received ${describeValue(value)}`)
    return apps
  }
  if (Object.keys(value).length === 0) context.problems.add(['apps'], 'expected at least one app')
  for (const [name, entry] of Object.entries(value)) {
    const appPath = ['apps', name]
    if (!context.problems.checkName(appPath, name)) continue
    const app = isPlainObject(entry) && Object.hasOwn(entry, 'targets')
      ? readApp(name, entry, appPath, context)
      : readStandaloneTarget(name, entry, appPath, context)
    if (app !== undefined) apps.set(name, app)
  }
  checkDataFolders(apps, value, context.problems)
  checkNetworkSources(apps, value, context.problems)
  return apps
}

// A data folder holds one running Electron app at a time, so every launch of a target waits for the one before it on
// its folder. Two targets on one folder would wait on each other's idle app, the one its setup left for its first
// test, for the whole run, so each target needs a folder of its own.
function checkDataFolders(apps: ReadonlyMap<string, LoadedApp>, entries: Record<string, unknown>, problems: Problems): void {
  const folders = [...apps.values()].flatMap((app) => [...app.targets.values()].flatMap((target) => 'browser' in target && target.browser === 'electron' && target.userDataDir !== undefined ? [target.userDataDir] : []))
  const distinct = new Set(folders)
  if (folders.length < 2) return
  const first = new Map<string, string>()
  for (const [appName, app] of apps) {
    const entry = entries[appName]
    const standalone = !(isPlainObject(entry) && Object.hasOwn(entry, 'targets'))
    for (const [targetName, target] of app.targets) {
      if (!('browser' in target) || target.browser !== 'electron' || target.userDataDir === undefined) continue
      const path = standalone ? ['apps', appName] : ['apps', appName, 'targets', targetName]
      let key: string
      try { key = distinct.size === 1 ? target.userDataDir : folderKey(target.userDataDir) } catch (error) {
        problems.add([...path, 'userDataDir'], `could not read the folder or its disk's case rule: ${errorMessage(error)}`)
        continue
      }
      const earlier = first.get(key)
      if (earlier === undefined) first.set(key, path.join('.'))
      else problems.add([...path, 'userDataDir'], `is also the data folder of ${earlier}: give each Electron target a folder of its own`)
    }
  }
}

// A network file's records name their client and nothing else, so a file and client read for one app would hand it
// another's requests too. Two apps may not share one, and neither may two targets of one app that can run at once:
// iOS targets on different simulators. Targets on one simulator, or on the Mac's one desktop, run one at a time.
function checkNetworkSources(apps: ReadonlyMap<string, LoadedApp>, entries: Record<string, unknown>, problems: Problems): void {
  type Declared = { app: string; path: Path; file: string; client: string; runsOn: string }
  const declared: Declared[] = []
  for (const [appName, app] of apps) {
    const entry = entries[appName]
    const standalone = !(isPlainObject(entry) && Object.hasOwn(entry, 'targets'))
    for (const [targetName, target] of app.targets) {
      const network = 'platform' in target ? target.diagnostics?.network : undefined
      if (network === undefined || !('platform' in target)) continue
      const path = [...(standalone ? ['apps', appName] : ['apps', appName, 'targets', targetName]), 'diagnostics', 'network']
      declared.push({ app: appName, path, file: network.path, client: network.client, runsOn: nativeRuntimeKey(target) })
    }
  }
  const first = new Map<string, Declared>()
  for (const entry of declared) {
    if (!declared.some((other) => other !== entry && other.client === entry.client)) continue
    let key: string
    try { key = `${entry.client}:${folderKey(entry.file)}` } catch (error) {
      problems.add([...entry.path, 'path'], `could not read where the file is or its disk's case rule: ${errorMessage(error)}`)
      continue
    }
    const earlier = first.get(key)
    if (earlier === undefined) first.set(key, entry)
    else if (earlier.app !== entry.app) problems.add(entry.path, `is also the network source of ${configKey(earlier.path)} for the client ${entry.client}: the records cannot tell the two apps apart, so give each app a file or client of its own`)
    else if (earlier.runsOn !== entry.runsOn) problems.add(entry.path, `is also the network source of ${configKey(earlier.path)} for the client ${entry.client}, on another simulator that can run at the same time: give each simulator a file or client of its own`)
  }
}

// The settings are checked whatever the targets say, so one pass reports every problem of the app.
function readApp(name: string, entry: Record<string, unknown>, path: Path, context: ReadContext): LoadedApp | undefined {
  const { targets, ...rest } = entry
  const settings = readSettings(rest, path, context)
  const loaded = readTargets(targets, [...path, 'targets'], context)
  if (settings === undefined || loaded === undefined) return undefined
  // A target that did not read says nothing of its kind, so the kinds are checked only once every target has read.
  if (isPlainObject(targets) && loaded.size === Object.keys(targets).length) checkKinds(loaded, settings, path, context.problems)
  return { name, ...settings, targets: loaded }
}

// A test's handle on an app offers what its targets can do, so they are all one kind; a native app has no address,
// and neither has an Electron app, whose first window is the page.
function checkKinds(targets: ReadonlyMap<string, LoadedTarget>, settings: LoadedSettings, path: Path, problems: Problems): void {
  const kinds = new Set([...targets.values()].map(kindOf))
  if (kinds.size > 1) {
    const mixed = [...kinds].map(describeKind).join(' and ')
    const rule = kinds.has('electron') ? "An app's targets are all of one kind" : "An app's targets are all browsers, all iOS simulators, all macOS apps or all Android apps"
    problems.add([...path, 'targets'], `mixes ${mixed}. ${rule}: give each kind an app of its own`)
  }
  if (settings.baseUrl === undefined || kinds.has('web')) return
  const problem = kinds.has('electron')
    ? 'an Electron app has no address: the first window it opens is the page, so it takes no baseUrl'
    : 'a native app has no address, so it takes no baseUrl'
  problems.add([...path, 'baseUrl'], problem)
}

function readStandaloneTarget(name: string, entry: unknown, path: Path, context: ReadContext): LoadedApp | undefined {
  if (!isPlainObject(entry)) {
    context.problems.check(standaloneTargetSchema, entry, path)
    return undefined
  }
  const { baseUrl, start, ...given } = entry
  const settings = readSettings({ ...(baseUrl === undefined ? {} : { baseUrl }), ...(start === undefined ? {} : { start }) }, path, context)
  const shape = browserShape(given, path, context.problems)
  const target = readTargetKind(shape, path, context)
  if (settings === undefined || target === undefined) return undefined
  checkKinds(new Map([[target.name, target]]), settings, path, context.problems)
  return { name, ...settings, targets: new Map([[target.name, target]]) }
}

// A target on its own is named after its browser, or its platform.
function readTargetKind(shape: Record<string, unknown>, path: Path, context: ReadContext): LoadedTarget | undefined {
  if (Object.hasOwn(shape, 'platform')) {
    const native = readNativeShape(shape, path, context.problems)
    return native === undefined ? undefined : loadNativeTarget(native.platform, native, path, context)
  }
  const target = context.problems.check(targetSchema, shape, path)
  return target === undefined ? undefined : loadTarget(target.browser, target, path, context)
}

function readTargets(value: unknown, path: Path, context: ReadContext): Map<string, LoadedTarget> | undefined {
  const { problems } = context
  if (!isPlainObject(value)) {
    problems.add(path, `expected object, received ${describeValue(value)}`)
    return undefined
  }
  if (Object.keys(value).length === 0) problems.add(path, 'expected at least one target')
  const targets = new Map<string, LoadedTarget>()
  for (const [name, entry] of Object.entries(value)) {
    const targetPath = [...path, name]
    if (!problems.checkName(targetPath, name)) continue
    const target = readTargetShape(entry, targetPath, problems)
    if (target === undefined) continue
    targets.set(name, 'platform' in target ? loadNativeTarget(name, target, targetPath, context) : loadTarget(name, target, targetPath, context))
  }
  return targets
}

// Settings that belong to the app would otherwise read as unknown keys, which hides where they go. A target that
// names a platform is a native app's; any other is a browser.
function readTargetShape(entry: unknown, path: Path, problems: Problems): ParsedTarget | ParsedNativeTarget | undefined {
  if (!isPlainObject(entry)) return problems.check(targetSchema, entry, path)
  const { baseUrl, start, ...target } = entry
  for (const [key, value] of Object.entries({ baseUrl, start })) {
    if (value !== undefined) problems.add([...path, key], `${key} belongs to the app, not to one of its targets`)
  }
  if (Object.hasOwn(target, 'platform')) return readNativeShape(target, path, problems)
  return problems.check(targetSchema, browserShape(target, path, problems), path)
}

// A browser target's own keys as its schema reads them: each key Retest refuses by name, and a device name no driver
// knows, taken out after its problem. A native or Electron target's keys are read as they are.
function browserShape(shape: Record<string, unknown>, path: Path, problems: Problems): Record<string, unknown> {
  if (Object.hasOwn(shape, 'platform') || shape['browser'] === 'electron') return shape
  return checkedDeviceName(withoutProxySignIn(withoutRefusedKeys(shape, path, problems), path, problems), path, problems)
}

// Retest signs in to no proxy (C-081, which stays out): a proxy that asks for a sign-in gets no answer to its 407, and
// the page's requests through it fail. Playwright's proxy option signs in with `username` and `password`, so each is refused by name where the
// config names it, and taken out before the schema reads the proxy. No message quotes either value.
const proxySignIn = `is refused: Retest does not sign in to a proxy, so every request through a proxy that asks for a sign-in fails. Give a proxy that needs no sign-in. ${rawAccessHas("a proxy's sign-in")}`

/**
 * A target's keys with a sign-in its proxy names taken out, after a problem for each, by name.
 *
 * @example withoutProxySignIn({ proxy: { server: 'http://p.local', username: 'ada' } }, ['apps', 'web'], problems) // { proxy: { server: 'http://p.local' } }
 */
export function withoutProxySignIn(shape: Record<string, unknown>, path: Path, problems: Problems): Record<string, unknown> {
  const proxy = shape['proxy']
  if (!isPlainObject(proxy)) return shape
  const kept: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(proxy)) {
    if (key === 'username' || key === 'password') problems.add([...path, 'proxy', key], proxySignIn)
    else kept[key] = value
  }
  return { ...shape, proxy: kept }
}

/**
 * A browser target's own keys, with a device name Playwright does not know taken out after its problem, which suggests
 * the nearest name Playwright has.
 */
function checkedDeviceName(shape: Record<string, unknown>, path: Path, problems: Problems): Record<string, unknown> {
  const { emulate, ...rest } = shape
  if (emulate === undefined || isPlainObject(emulate)) return shape
  if (typeof emulate === 'string' && isPlaywrightDevice(emulate)) return shape
  if (typeof emulate !== 'string') {
    problems.add([...path, 'emulate'], `expected one of Playwright's devices or object, received ${describeValue(emulate)}`)
    return rest
  }
  const near = suggest(emulate, playwrightDeviceNames)
  problems.add([...path, 'emulate'], `expected one of Playwright's devices, such as "Pixel 7", or an object, received ${describeValue(emulate)}${near === undefined ? '' : `. Did you mean ${JSON.stringify(near)}?`}`)
  return rest
}

function isPlaywrightDevice(name: string): boolean {
  return playwrightDeviceNames.some((known) => known === name)
}

function loadTarget(name: string, target: ParsedTarget, path: Path, context: ReadContext): LoadedWebTarget | LoadedElectronTarget {
  return target.browser === 'electron' ? loadElectronTarget(name, target, path, context) : loadBrowserTarget(name, target, path, context)
}

function loadBrowserTarget(name: string, target: ParsedBrowserTarget, path: Path, { problems, folder }: ReadContext): LoadedWebTarget {
  const screen = loadScreen(target, path, problems)
  const emulate = screen === undefined ? {} : { emulate: screen }
  const proxy = target.proxy === undefined ? undefined : loadProxy(target.proxy, [...path, 'proxy'], problems)
  const context = loadContextSettings(target, path, problems)
  const base = { name, headless: target.headless ?? true, ...emulate, ...(proxy === undefined ? {} : { proxy }), ...(context === undefined ? {} : { context }) }
  if (target.browser === 'chrome' || target.browser === 'edge') return { ...base, browser: target.browser, channel: target.channel ?? 'stable' }
  if (target.executablePath !== undefined) problems.checkFilled([...path, 'executablePath'], target.executablePath, 'a path')
  const executable = target.executablePath === undefined ? {} : { executablePath: resolve(folder, target.executablePath) }
  return { ...base, browser: target.browser, ...executable }
}

// Retest gives the app its debugging pipe and its data folder. Chromium reads the switches after the app's path too,
// and the last of two wins, so an argument that names either would take the app away from Retest.
function loadElectronTarget(name: string, target: ParsedElectronTarget, path: Path, { problems, folder }: ReadContext): LoadedElectronTarget {
  problems.checkFilled([...path, 'executablePath'], target.executablePath, 'a path')
  problems.checkFilled([...path, 'appPath'], target.appPath, 'a path')
  const args = target.args ?? []
  for (const [index, argument] of args.entries()) {
    const problem = reservedArgumentProblem(argument) ?? loggingArgumentProblem(argument) ?? outsideArgumentProblem(argument)
    if (problem !== undefined) problems.add([...path, 'args', index], problem)
  }
  if (target.userDataDir !== undefined) problems.checkFilled([...path, 'userDataDir'], target.userDataDir, 'a folder')
  const dataFolder = target.userDataDir === undefined ? {} : { userDataDir: resolve(folder, target.userDataDir) }
  const paths = { executablePath: resolve(folder, target.executablePath), appPath: resolve(folder, target.appPath) }
  return { name, browser: 'electron', ...paths, args: [...args], ...dataFolder }
}

// Chromium takes a switch written with one dash or two. The message names the switch, never the value beside it.
function reservedArgumentProblem(argument: string): string | undefined {
  const name = switchName(argument)
  if (name === '--user-data-dir') return 'Retest gives the app its data folder: set userDataDir instead of --user-data-dir'
  if (name.startsWith('--remote-debugging-')) return `Retest drives the app over a debugging pipe of its own, so the app takes no ${name}`
  return undefined
}

// Chromium's logging copies the windows' console lines, typed values among them, into the app's output, or with `=file`
// or `--log-file` into a file Retest never redacts: what the logging variables the app never sees would do. Every form
// is refused, since each turns it on or says where it goes. A native app's arguments are its own, so this is Electron's.
function loggingArgumentProblem(argument: string): string | undefined {
  const name = switchName(argument)
  if (name === '--enable-logging' || name === '--log-file') return `Retest keeps Chromium's logging off in the app, as it keeps Electron's logging variables from it, so the app takes no ${name}`
  return undefined
}

// Switches that make the app write a file Retest never redacts, or open a port or keep a folder Retest does not guard,
// by family: a family's switch is its name, or any name that begins with one of its stems. The names come from Electron's
// list of the command-line switches and Node.js flags it supports, and from Chromium's own switches that write a network
// log, a trace, a crash dump or a cache (base, content, net, tracing and crash reporting). Retest's own inspector and
// debugging port are set by Retest, never from these arguments.
const outsideSwitches: readonly { readonly names: readonly string[]; readonly stems: readonly string[]; readonly reason: string }[] = [
  { names: ['--log-net-log', '--net-log-capture-mode', '--net-log-max-size', '--ssl-key-log-file'], stems: [], reason: "Retest keeps the app's network log off, since it writes every request, the forms the app posts among them, or the keys that open them, to a file Retest never redacts" },

  { names: [], stems: ['--inspect'], reason: "Retest starts the app's inspector itself and keeps its address from every other program" },
  { names: ['--remote-allow-origins'], stems: [], reason: 'Retest drives the app over a debugging pipe of its own, and lets no page reach it' },
  { names: ['--trace-config-file'], stems: ['--trace-startup', '--trace-shutdown', '--trace-to-file', '--enable-tracing'], reason: "Retest keeps Chromium's tracing off in the app, since a trace writes what the app does to a file Retest never redacts" },
  { names: ['--crash-dumps-dir', '--full-memory-crash-report'], stems: ['--enable-crash-reporter'], reason: "Retest keeps the app's crash dumps off, since a dump holds the app's memory, typed text among it, in a file Retest never redacts" },
  { names: ['--disk-cache-dir'], stems: [], reason: "Retest keeps the app's cache in the data folder it removes" },
  { names: ['--diagnostic-dir'], stems: [], reason: "Retest keeps Node's diagnostic files from the app, since a heap snapshot or a report holds the app's memory in a file Retest never redacts" },
]

// V8's own flags that write a file, given through --js-flags: its log, its profiles, a heap snapshot and its compiler's
// traces. A flag that turns one off, as --no-log does, writes nothing.
const fileWritingV8Flag = /^(?:log|prof|ll-prof|perf-basic-prof|perf-prof|heap-snapshot|trace-turbo|redirect-code-traces)/

// A switch Electron's Chromium or Node.js would read and that writes a file or opens a port Retest does not guard, named
// alone, never with its value.
function outsideArgumentProblem(argument: string): string | undefined {
  const name = switchName(argument)
  const family = outsideSwitches.find((each) => each.names.includes(name) || each.stems.some((stem) => name.startsWith(stem)))
  if (family !== undefined) return `${family.reason}, so the app takes no ${name}`
  if (name === '--js-flags' && writesThroughV8(argument)) return "Retest keeps V8's log and profiles off in the app, since they write what the app's code handles to a file Retest never redacts, so the app takes no --js-flags that turns one on"
  return undefined
}

function writesThroughV8(argument: string): boolean {
  const at = argument.indexOf('=')
  if (at < 0) return false
  return argument.slice(at + 1).split(/\s+/).some((flag) => {
    const name = flag.replace(/^-{1,2}/, '').replaceAll('_', '-').toLowerCase()
    return !name.startsWith('no') && fileWritingV8Flag.test(name)
  })
}

// Chromium takes a switch written with one dash or two, and on Windows also with a slash and in any case; Node.js reads
// an underscore in a flag's name as a dash. A name is compared in that one form. Elsewhere a slash begins a path.
function switchName(argument: string, platform: NodeJS.Platform = process.platform): string {
  const name = (argument.split('=', 1)[0] ?? '').toLowerCase().replaceAll('_', '-')
  if (platform === 'win32' && /^\/[a-z]/.test(name)) return `--${name.slice(1)}`
  return name.replace(/^-{1,2}/, '--')
}

function loadNativeTarget(name: string, target: ParsedNativeTarget, path: Path, { problems, folder }: ReadContext): LoadedNativeTarget {
  problems.checkFilled([...path, 'appPath'], target.appPath, 'a path')
  const appPath = resolve(folder, target.appPath)
  if (target.platform === 'android') return loadAndroidTarget(name, target, appPath, path, problems)
  const launch = { ...(target.arguments === undefined ? {} : { arguments: [...target.arguments] }), ...(target.environment === undefined ? {} : { environment: { ...target.environment } }) }
  for (const [index, argument] of (target.arguments ?? []).entries()) {
    const reserved = reservedArgumentProblem(argument)
    if (reserved !== undefined) problems.add([...path, 'arguments', index], reserved)
    if (argument.includes('\0')) problems.add([...path, 'arguments', index], 'takes no null byte')
  }
  for (const [key, value] of Object.entries(target.environment ?? {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) problems.add([...path, 'environment'], 'takes environment variable names only')
    else if (key.startsWith('TEST_RUNNER_') || key.startsWith('SIMCTL_CHILD_') || key.startsWith('DYLD_') || ['USE_PORT', 'USE_IP', 'USE_HOST', 'MJPEG_SERVER_PORT', 'NODE_OPTIONS'].includes(key)) problems.add([...path, 'environment', key], `Retest owns ${key}; the app cannot set it`)
    if (value.includes('\0')) problems.add([...path, 'environment', key], 'takes no null byte')
  }
  const diagnostics = target.diagnostics === undefined ? {} : { diagnostics: loadNativeDiagnostics(target.diagnostics, [...path, 'diagnostics'], { problems, folder }) }
  if (target.platform === 'macos') return { name, platform: 'macos', appPath, ...launch, ...diagnostics }
  problems.checkFilled([...path, 'device'], target.device, 'a device type such as "iPhone 17"')
  problems.checkFilled([...path, 'runtime'], target.runtime, 'an iOS version such as "26.0"')
  if (target.driver !== 'agent-device') return { name, platform: 'ios-simulator', appPath, device: target.device, runtime: target.runtime, ...launch, ...diagnostics }
  // agent-device launches the app with its arguments and no environment of Retest's, and the app's output and network
  // file are read by Retest's own executor path alone, so an agent-device target refuses both by name.
  if (target.environment !== undefined) problems.add([...path, 'environment'], "the agent-device driver launches the app with arguments only, so it takes no environment yet. Remove environment, or use driver: 'webdriveragent'")
  if (target.diagnostics !== undefined) problems.add([...path, 'diagnostics'], "the agent-device driver keeps no app output or network file yet. Remove diagnostics, or use driver: 'webdriveragent'")
  return { name, platform: 'ios-simulator', appPath, device: target.device, runtime: target.runtime, driver: 'agent-device', ...(target.arguments === undefined ? {} : { arguments: [...target.arguments] }) }
}

// An Android app names its device one way: by the name agent-device lists, or by its adb serial. Its package is the
// application id the APK installs, read back from the install, and the one destination a secret may be typed into.
function loadAndroidTarget(name: string, target: Extract<ParsedNativeTarget, { platform: 'android' }>, appPath: string, path: Path, problems: Problems): LoadedNativeTarget {
  problems.checkFilled([...path, 'package'], target.package, 'an application id such as "com.example.tasks"')
  if (target.package !== '' && !/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/.test(target.package)) problems.add([...path, 'package'], 'expected an application id of two or more dot-separated names, such as "com.example.tasks"')
  if ((target.device === undefined) === (target.serial === undefined)) {
    problems.add(path, target.device === undefined ? "names no device: give device, the name agent-device lists, or serial, the adb serial such as 'emulator-5554'" : 'names its device twice: give device or serial, not both')
  }
  if (target.device !== undefined) problems.checkFilled([...path, 'device'], target.device, 'an emulator or device name')
  if (target.serial !== undefined) problems.checkFilled([...path, 'serial'], target.serial, "an adb serial such as 'emulator-5554'")
  const device = target.serial === undefined ? { name: target.device ?? '' } : { serial: target.serial }
  return { name, platform: 'android', appPath, package: target.package, device, driver: 'agent-device' }
}

// The app's standard output unless the config says 'none', and the network file with its path made absolute.
function loadNativeDiagnostics(declared: ParsedNativeDiagnostics, path: Path, { problems, folder }: ReadContext): LoadedNativeDiagnostics {
  const { network } = declared
  if (network !== undefined) problems.checkFilled([...path, 'network', 'path'], network.path, 'a file')
  return { logs: declared.logs ?? 'stdout', ...(network === undefined ? {} : { network: { path: resolve(folder, network.path), client: network.client } }) }
}

function kindOf(target: LoadedTarget): Kind {
  if ('platform' in target) return target.platform
  return target.browser === 'electron' ? 'electron' : 'web'
}

function describeKind(kind: Kind): string {
  if (kind === 'web') return 'browsers'
  if (kind === 'electron') return 'Electron apps'
  if (kind === 'android') return 'Android apps'
  return kind === 'ios-simulator' ? 'iOS simulators' : 'macOS apps'
}

// A viewport alone is the custom emulation it stands for, so it reaches the page, the events and the reports the same
// way. With `emulate` beside it, the two would disagree about the size.
function loadScreen(target: ParsedBrowserTarget, path: Path, problems: Problems): LoadedEmulation | undefined {
  const { emulate, viewport } = target
  if (emulate !== undefined && viewport !== undefined) {
    problems.add([...path, 'viewport'], 'emulate already sets the screen, so give viewport or emulate, not both')
  }
  if (emulate !== undefined) return loadEmulation(emulate, [...path, 'emulate'], problems)
  return viewport === undefined ? undefined : viewportEmulation(viewport)
}

function viewportEmulation({ width, height }: Viewport): LoadedEmulation {
  return { viewport: { width, height }, deviceScaleFactor: 1, touch: false, isMobile: false }
}

function loadEmulation(emulate: string | CustomEmulation, path: Path, problems: Problems): LoadedEmulation {
  if (typeof emulate === 'string') {
    problems.checkFilled(path, emulate, 'a device name such as "Pixel 9"')
    return emulate
  }
  const { viewport, deviceScaleFactor, touch, isMobile, userAgent } = emulate
  if (deviceScaleFactor === 0) problems.add([...path, 'deviceScaleFactor'], 'expected number > 0, received 0')
  if (userAgent !== undefined) problems.checkFilled([...path, 'userAgent'], userAgent, 'a user agent')
  const agent = userAgent === undefined ? {} : { userAgent }
  return { viewport: { width: viewport.width, height: viewport.height }, deviceScaleFactor, touch, isMobile: isMobile ?? false, ...agent }
}

// A proxy address may hold a password, so no message quotes it.
function loadProxy(proxy: ParsedProxy, path: Path, problems: Problems): LoadedProxy | undefined {
  if (typeof proxy === 'string') {
    problems.add(path, "expected an object such as { server: 'http://127.0.0.1:8080' }, received a string")
    return undefined
  }
  const server = proxyServer(proxy.server, [...path, 'server'], problems)
  const bypass = proxy.bypass ?? []
  for (const [index, rule] of bypass.entries()) {
    const problem = bypassProblem(rule)
    if (problem !== undefined) problems.add([...path, 'bypass', index], problem)
  }
  return server === undefined ? undefined : { server, bypass }
}

function proxyServer(text: string, path: Path, problems: Problems): string | undefined {
  const url = URL.parse(text)
  if (url !== null && (url.username !== '' || url.password !== '')) {
    problems.add(path, `holds a user name or password, and Retest does not sign in to a proxy. Give the address alone, of a proxy that needs no sign-in. ${rawAccessHas("a proxy's sign-in")}`)
    return undefined
  }
  const bare = url !== null && (url.pathname === '' || url.pathname === '/') && url.search === '' && url.hash === ''
  if (url !== null && bare && url.hostname !== '' && proxySchemes.includes(url.protocol)) return `${url.protocol}//${url.host}`
  problems.add(path, 'expected a proxy address such as http://127.0.0.1:8080: the scheme http, https, socks4 or socks5, and a host')
  return undefined
}

// Chrome takes the rules as one list joined with ";".
function bypassProblem(rule: string): string | undefined {
  if (rule.includes(';')) return `expected one rule, received ${describeValue(rule)}. List each rule on its own`
  if (rule.trim() === '') return `expected a rule such as localhost or *.internal, received ${describeValue(rule)}`
  return undefined
}

type LoadedSettings = Pick<LoadedApp, 'baseUrl' | 'start'>

function readSettings(value: unknown, path: Path, context: ReadContext): LoadedSettings | undefined {
  const settings = context.problems.check(appSettingsSchema, value, path)
  if (settings === undefined) return undefined
  const { baseUrl, start } = settings
  if (baseUrl !== undefined) context.problems.checkUrl([...path, 'baseUrl'], baseUrl)
  return {
    ...(baseUrl === undefined ? {} : { baseUrl }),
    ...(start === undefined ? {} : { start: loadStart(start, [...path, 'start'], context) }),
  }
}

function loadStart(start: ParsedStart, path: Path, { problems, folder }: ReadContext): LoadedStart {
  problems.checkFilled([...path, 'command'], start.command, 'a command')
  problems.checkUrl([...path, 'ready'], start.ready)
  if (start.cwd !== undefined) problems.checkFilled([...path, 'cwd'], start.cwd, 'a folder')
  if (start.timeoutMs !== undefined && start.timeoutMs > maxTimeout) {
    problems.add([...path, 'timeoutMs'], `expected integer <= ${maxTimeout}, received ${start.timeoutMs}`)
  }
  const timeout = start.timeoutMs === undefined ? {} : { timeoutMs: start.timeoutMs }
  return { command: start.command, ready: start.ready, cwd: resolve(folder, start.cwd ?? '.'), ...timeout }
}

function readNativeShape(value: Record<string, unknown>, path: Path, problems: Problems): ParsedNativeTarget | undefined {
  const parsed = parse(nativeTargetSchema, value)
  if (parsed.ok) return parsed.value
  const android = value['platform'] === 'android'
  for (const issue of parsed.issues) {
    const key = /^\$\.(arguments|environment|diagnostics)\b/.exec(issue.path)?.[1]
    if (android && key !== undefined) problems.add([...path, key], `an Android app takes no ${key === 'diagnostics' ? 'diagnostics' : `launch ${key}`} yet: Retest does not pass them through agent-device`)
    else if (issue.path.startsWith('$.arguments')) problems.add([...path, 'arguments'], 'expected a list of argument strings; argument values are withheld')
    else if (issue.path.startsWith('$.environment')) problems.add([...path, 'environment'], 'expected environment variable names mapped to strings; values are withheld')
    else problems.issues.push({ key: configKey(path) + issue.path.slice(1), message: issue.message })
  }
  return undefined
}

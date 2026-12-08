import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

// One program that plays every macOS tool the native driver runs, chosen by its first argument, with its state in the
// folder FAKE_NATIVE_ROOT names: `tools.json` says how a tool should misbehave, `calls.jsonl` records every call,
// `devices.json` holds the simulators, `processes.json` the runner apps, `apps.json`, shared with the fake executor,
// each app's process, and `signals.txt` every signal a runner app was sent.
// Heavy modules (`native-fake-executor.ts`, `node:net`, `node:crypto`) are loaded lazily only by tools that need them,
// keeping short fake tool invocations fast.

const root = process.env['FAKE_NATIVE_ROOT'] ?? ''
const [tool = '', ...args] = process.argv.slice(2)

type Step = { delayMs?: number; fail?: string; hang?: boolean }
type CoveringWindow = { layer: number; x: number; y: number; width: number; height: number; pid?: number }
type WindowReading = { number?: number; pid?: number; absent?: boolean; twice?: boolean }
type ToolsConfig = {
  xcodeBuild?: string
  simctl?: Record<string, Step>
  executorStart?: 'fail' | 'hang' | 'automation' | 'runner-not-ready'
  createNeverAnswers?: boolean
  runtimes?: { version: string; build: string }[]
  automation?: string
  lsappinfoRunning?: string[]
  dirtySource?: boolean
  untrackedSource?: boolean
  psFails?: boolean
  lsappinfoFails?: boolean
  coveringWindow?: CoveringWindow
  streamIgnoresHold?: boolean
  windowsChange?: boolean
  extraRunnerApp?: boolean
  runnerSurvivesXcodebuild?: boolean
  runnerIgnoresShutdown?: boolean
  shutdownLeavesProcesses?: boolean
  xcodebuildReplacesRecord?: boolean
  windowListReadings?: number
  appWindowReadings?: WindowReading[]
  screencaptureFails?: string
  screencaptureSize?: { width: number; height: number }
  screencaptureHangs?: boolean
  screencaptureHangsAfterImage?: boolean
  screenRecording?: 'on' | 'off' | 'unreadable'
  psUnreadable?: number[]
  psStarts?: Record<string, string>
}
type Device = { udid: string; name: string; state: string; runtime: string }
type RunnerApp = { pid: number; command: string; udid?: string; port?: number }
type FakeApp = { pid?: number; command?: string; installed?: boolean }

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readJsonFile(path: string): unknown {
  try {
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return value
  } catch {
    return undefined
  }
}

function writeJson(path: string, value: unknown): void {
  const temporary = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
  writeFileSync(temporary, JSON.stringify(value))
  renameSync(temporary, path)
}

function alive(pid: number | undefined): boolean {
  if (pid === undefined) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function readApps(folder: string): Record<string, FakeApp> {
  const raw = readJsonFile(join(folder, 'apps.json'))
  if (!isPlainObject(raw)) return {}
  const out: Record<string, FakeApp> = {}
  for (const [key, entry] of Object.entries(raw)) {
    if (!isPlainObject(entry)) continue
    const app: FakeApp = {}
    if (typeof entry['pid'] === 'number') app.pid = entry['pid']
    if (typeof entry['command'] === 'string') app.command = entry['command']
    if (typeof entry['installed'] === 'boolean') app.installed = entry['installed']
    out[key] = app
  }
  return out
}

function parseConfig(raw: unknown): ToolsConfig {
  if (!isPlainObject(raw)) return {}
  const out: ToolsConfig = {}
  if (typeof raw['xcodeBuild'] === 'string') out.xcodeBuild = raw['xcodeBuild']
  if (isPlainObject(raw['simctl'])) {
    const steps: Record<string, Step> = {}
    for (const [key, entry] of Object.entries(raw['simctl'])) {
      if (!isPlainObject(entry)) continue
      const step: Step = {}
      if (typeof entry['delayMs'] === 'number') step.delayMs = entry['delayMs']
      if (typeof entry['fail'] === 'string') step.fail = entry['fail']
      if (typeof entry['hang'] === 'boolean') step.hang = entry['hang']
      steps[key] = step
    }
    out.simctl = steps
  }
  const start = raw['executorStart']
  if (start === 'fail' || start === 'hang' || start === 'automation' || start === 'runner-not-ready') out.executorStart = start
  if (typeof raw['createNeverAnswers'] === 'boolean') out.createNeverAnswers = raw['createNeverAnswers']
  if (Array.isArray(raw['runtimes'])) {
    const runtimes: { version: string; build: string }[] = []
    for (const item of raw['runtimes']) {
      if (isPlainObject(item) && typeof item['version'] === 'string' && typeof item['build'] === 'string') {
        runtimes.push({ version: item['version'], build: item['build'] })
      }
    }
    out.runtimes = runtimes
  }
  if (typeof raw['automation'] === 'string') out.automation = raw['automation']
  if (Array.isArray(raw['lsappinfoRunning']) && raw['lsappinfoRunning'].every((entry): entry is string => typeof entry === 'string')) {
    out.lsappinfoRunning = raw['lsappinfoRunning']
  }
  if (typeof raw['dirtySource'] === 'boolean') out.dirtySource = raw['dirtySource']
  if (typeof raw['untrackedSource'] === 'boolean') out.untrackedSource = raw['untrackedSource']
  if (typeof raw['psFails'] === 'boolean') out.psFails = raw['psFails']
  if (typeof raw['lsappinfoFails'] === 'boolean') out.lsappinfoFails = raw['lsappinfoFails']
  const cw = raw['coveringWindow']
  if (
    isPlainObject(cw)
    && typeof cw['layer'] === 'number'
    && typeof cw['x'] === 'number'
    && typeof cw['y'] === 'number'
    && typeof cw['width'] === 'number'
    && typeof cw['height'] === 'number'
  ) {
    out.coveringWindow = {
      layer: cw['layer'],
      x: cw['x'],
      y: cw['y'],
      width: cw['width'],
      height: cw['height'],
      ...(typeof cw['pid'] === 'number' ? { pid: cw['pid'] } : {}),
    }
  }
  if (typeof raw['streamIgnoresHold'] === 'boolean') out.streamIgnoresHold = raw['streamIgnoresHold']
  if (typeof raw['windowsChange'] === 'boolean') out.windowsChange = raw['windowsChange']
  if (typeof raw['extraRunnerApp'] === 'boolean') out.extraRunnerApp = raw['extraRunnerApp']
  if (typeof raw['runnerSurvivesXcodebuild'] === 'boolean') out.runnerSurvivesXcodebuild = raw['runnerSurvivesXcodebuild']
  if (typeof raw['runnerIgnoresShutdown'] === 'boolean') out.runnerIgnoresShutdown = raw['runnerIgnoresShutdown']
  if (typeof raw['shutdownLeavesProcesses'] === 'boolean') out.shutdownLeavesProcesses = raw['shutdownLeavesProcesses']
  if (typeof raw['xcodebuildReplacesRecord'] === 'boolean') out.xcodebuildReplacesRecord = raw['xcodebuildReplacesRecord']
  if (typeof raw['windowListReadings'] === 'number') out.windowListReadings = raw['windowListReadings']
  if (Array.isArray(raw['appWindowReadings'])) {
    const readings: WindowReading[] = []
    for (const item of raw['appWindowReadings']) {
      if (!isPlainObject(item)) continue
      const reading: WindowReading = {}
      if (typeof item['number'] === 'number') reading.number = item['number']
      if (typeof item['pid'] === 'number') reading.pid = item['pid']
      if (typeof item['absent'] === 'boolean') reading.absent = item['absent']
      if (typeof item['twice'] === 'boolean') reading.twice = item['twice']
      readings.push(reading)
    }
    out.appWindowReadings = readings
  }
  if (typeof raw['screencaptureFails'] === 'string') out.screencaptureFails = raw['screencaptureFails']
  const sz = raw['screencaptureSize']
  if (isPlainObject(sz) && typeof sz['width'] === 'number' && typeof sz['height'] === 'number') {
    out.screencaptureSize = { width: sz['width'], height: sz['height'] }
  }
  if (typeof raw['screencaptureHangs'] === 'boolean') out.screencaptureHangs = raw['screencaptureHangs']
  if (typeof raw['screencaptureHangsAfterImage'] === 'boolean') out.screencaptureHangsAfterImage = raw['screencaptureHangsAfterImage']
  const sr = raw['screenRecording']
  if (sr === 'on' || sr === 'off' || sr === 'unreadable') out.screenRecording = sr
  if (Array.isArray(raw['psUnreadable']) && raw['psUnreadable'].every((entry): entry is number => typeof entry === 'number')) {
    out.psUnreadable = raw['psUnreadable']
  }
  if (isPlainObject(raw['psStarts'])) {
    const starts: Record<string, string> = {}
    for (const [key, value] of Object.entries(raw['psStarts'])) {
      if (typeof value === 'string') starts[key] = value
    }
    out.psStarts = starts
  }
  return out
}

// WebDriverAgent starts its screen stream on every interface and logs a refusal when the port is taken; so does this.
async function bindScreenStream(): Promise<void> {
  const port = Number(process.env['MJPEG_SERVER_PORT'] ?? process.env['TEST_RUNNER_MJPEG_SERVER_PORT'] ?? 0)
  if (port === 0) return
  // A stream that comes up on a port of its own whatever was asked, and logs nothing about the held one.
  if (config().streamIgnoresHold === true) return
  const { createServer } = await import('node:net')
  const server = createServer((socket) => socket.end())
  await new Promise<void>((resolve) => {
    server.once('error', () => {
      process.stdout.write(`Cannot init screenshots broadcaster service on port ${port}. Original error: address in use\n`)
      resolve()
    })
    server.listen({ port, host: '::', ipv6Only: false }, () => resolve())
  })
}

function config(): ToolsConfig {
  return parseConfig(readJsonFile(join(root, 'tools.json')))
}
function devices(): Device[] {
  const raw = readJsonFile(join(root, 'devices.json'))
  if (!Array.isArray(raw)) return []
  const out: Device[] = []
  for (const item of raw) {
    if (
      isPlainObject(item)
      && typeof item['udid'] === 'string'
      && typeof item['name'] === 'string'
      && typeof item['state'] === 'string'
      && typeof item['runtime'] === 'string'
    ) {
      out.push({ udid: item['udid'], name: item['name'], state: item['state'], runtime: item['runtime'] })
    }
  }
  return out
}
function processes(): RunnerApp[] {
  const raw = readJsonFile(join(root, 'processes.json'))
  if (!Array.isArray(raw)) return []
  const out: RunnerApp[] = []
  for (const item of raw) {
    if (isPlainObject(item) && typeof item['pid'] === 'number' && typeof item['command'] === 'string') {
      out.push({
        pid: item['pid'],
        command: item['command'],
        ...(typeof item['udid'] === 'string' ? { udid: item['udid'] } : {}),
        ...(typeof item['port'] === 'number' ? { port: item['port'] } : {}),
      })
    }
  }
  return out
}
function option(name: string): string | undefined {
  const index = args.indexOf(name)
  return index === -1 ? undefined : args[index + 1]
}
// The windows on screen, front to back, as the real list gives them: owner pid, layer, frame and window number. Each
// running app has one window at the frame the fake executor's tree gives, numbered by its pid.
function windowList(reading: WindowReading): number[][] {
  const executorConfig = readJsonFile(join(root, 'config.json'))
  const window = isPlainObject(executorConfig) && isPlainObject(executorConfig['window']) ? executorConfig['window'] : { x: 4, y: 3, width: 20, height: 10 }
  const frame = [window['x'], window['y'], window['width'], window['height']].map(Number)
  const own = reading.absent === true ? [] : Object.values(readApps(root)).filter((app) => app.command !== undefined && alive(app.pid)).flatMap((app) => {
    const listed = [reading.pid ?? app.pid ?? 0, 0, ...frame, reading.number ?? app.pid ?? 0]
    return reading.twice === true ? [listed, [listed[0] ?? 0, 0, ...frame, (listed[6] ?? 0) + 1]] : [listed]
  })
  const covering = config().coveringWindow
  const front = covering === undefined ? [] : [[covering.pid ?? 1, covering.layer, covering.x, covering.y, covering.width, covering.height, 11]]
  const changes = config().windowsChange === true ? [[3, 0, 3000, 3000, 10, readFileSync(join(root, 'osascript-calls.txt'), 'utf8').length, 12]] : []
  return [...front, ...own, ...changes, [2, 0, 0, 0, 4000, 4000, 13]]
}
function plistValue(file: string, key: string): unknown {
  const value = readJsonFile(file)
  return isPlainObject(value) ? value[key] : undefined
}
function finish(code: number, stdout = '', stderr = ''): never {
  if (stdout.length > 0) process.stdout.write(stdout)
  if (stderr.length > 0) process.stderr.write(stderr)
  process.exit(code)
}
async function hangForever(): Promise<never> {
  // A grandchild in the same group, as xcodebuild's own children are, so a test sees whether the group was ended.
  const child = spawn('sleep', ['600'], { stdio: 'ignore' })
  appendFileSync(join(root, 'hung.txt'), `${child.pid}\n`)
  await new Promise(() => undefined)
  process.exit(0)
}

appendFileSync(join(root, 'calls.jsonl'), `${JSON.stringify({ tool, args })}\n`)

async function simctl(command: string, rest: string[]): Promise<never> {
  const step = config().simctl?.[command] ?? {}
  if (step.delayMs !== undefined) await new Promise((resolve) => setTimeout(resolve, step.delayMs))
  if (step.hang === true) return hangForever()
  if (step.fail !== undefined) finish(1, '', `${step.fail}\n`)
  const runtimes = config().runtimes ?? [{ version: '26.5', build: '23F77' }]
  const list = devices()
  const save = (next: Device[]): void => writeJson(join(root, 'devices.json'), next)
  const [first = '', second = ''] = rest
  switch (command) {
    case 'list':
      if (first === 'runtimes') finish(0, JSON.stringify({ runtimes: runtimes.map((runtime) => ({ identifier: `com.apple.CoreSimulator.SimRuntime.iOS-${runtime.version.replace('.', '-')}`, name: `iOS ${runtime.version}`, version: runtime.version, buildversion: runtime.build, platform: 'iOS', isAvailable: true })) }))
      if (first === 'devicetypes') finish(0, JSON.stringify({ devicetypes: [{ identifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17', name: 'iPhone 17' }] }))
      finish(0, JSON.stringify({ devices: Object.fromEntries([...new Set(list.map((device) => device.runtime))].map((runtime) => [runtime, list.filter((device) => device.runtime === runtime).map(({ udid, name, state }) => ({ udid, name, state }))])) }))
      break
    case 'create': {
      const { randomUUID } = await import('node:crypto')
      const udid = randomUUID().toUpperCase()
      save([...list, { udid, name: first, state: 'Shutdown', runtime: rest[2] ?? '' }])
      if (config().createNeverAnswers === true) return hangForever()
      finish(0, `${udid}\n`)
      break
    }
    case 'boot':
      save(list.map((device) => (device.udid === first ? { ...device, state: 'Booted' } : device)))
      finish(0)
      break
    case 'bootstatus':
      finish(list.some((device) => device.udid === first && device.state === 'Booted') ? 0 : 1)
      break
    case 'install': {
      const bundleId = plistValue(join(second, 'Info.plist'), 'CFBundleIdentifier')
      if (typeof bundleId !== 'string') finish(1, '', 'not an app\n')
      // The device keeps a copy of its own, as a simulator's app container does.
      const container = join(root, 'containers', first, `${bundleId}.app`)
      rmSync(container, { recursive: true, force: true })
      mkdirSync(dirname(container), { recursive: true })
      cpSync(second, container, { recursive: true })
      writeJson(join(root, 'apps.json'), { ...readApps(root), [bundleId]: { ...readApps(root)[bundleId], installed: true } })
      finish(0)
      break
    }
    case 'get_app_container': {
      const container = join(root, 'containers', first, `${second}.app`)
      finish(existsSync(container) ? 0 : 2, existsSync(container) ? `${container}\n` : '', existsSync(container) ? '' : 'No such app\n')
      break
    }
    case 'spawn': {
      const lines = Object.entries(readApps(root)).filter(([key, app]) => !key.endsWith('.app') && alive(app.pid)).map(([key, app]) => `${app.pid}\t0\tUIKitApplication:${key}[0x1][rb-legacy]`)
      finish(0, `PID\tStatus\tLabel\n${lines.join('\n')}\n`)
      break
    }
    case 'terminate': {
      const pid = readApps(root)[second]?.pid
      if (pid !== undefined && alive(pid)) process.kill(pid, 'SIGTERM')
      finish(0)
      break
    }
    case 'io': {
      const { solidPng } = await import('./native-fake-executor.ts')
      writeFileSync(rest.at(-1) ?? '', solidPng(12, 26))
      finish(0)
      break
    }
    case 'shutdown':
      if (config().shutdownLeavesProcesses !== true) for (const runner of processes()) if (runner.udid === first && alive(runner.pid)) process.kill(runner.pid, 'SIGKILL')
      save(list.map((device) => (device.udid === first ? { ...device, state: 'Shutdown' } : device)))
      finish(0)
      break
    case 'delete':
      save(list.filter((device) => device.udid !== first))
      finish(0)
      break
    default:
      finish(0)
  }
}

async function xcodebuild(): Promise<never> {
  if (args.includes('-version')) finish(0, `Xcode 26.5\nBuild version ${config().xcodeBuild ?? '17F42'}\n`)
  if (args[0] === 'build-for-testing') {
    const derived = option('-derivedDataPath') ?? ''
    const ios = (option('-destination') ?? '').includes('iOS')
    const products = join(derived, 'Build', 'Products')
    const folder = join(products, ios ? 'Debug-iphonesimulator' : 'Debug')
    const bundleInfo = ios ? join(folder, 'WebDriverAgentRunner-Runner.app', 'PlugIns', 'WebDriverAgentRunner.xctest', 'Info.plist') : join(folder, 'WebDriverAgentRunner-Runner.app', 'Contents', 'PlugIns', 'WebDriverAgentRunner.xctest', 'Contents', 'Info.plist')
    mkdirSync(dirname(bundleInfo), { recursive: true })
    writeFileSync(bundleInfo, JSON.stringify({ DTXcodeBuild: config().xcodeBuild ?? '17F42', DTSDKName: ios ? 'iphonesimulator26.5' : 'macosx26.5' }))
    writeFileSync(join(folder, 'WebDriverAgentRunner-Runner.app', 'runner'), 'fake runner binary')
    writeFileSync(join(products, ios ? 'WebDriverAgentRunner_iphonesimulator26.5-arm64-x86_64.xctestrun' : 'WebDriverAgentRunner_macosx26.5-arm64.xctestrun'), 'fake test run')
    finish(0, '** TEST BUILD SUCCEEDED **\n')
  }
  if (args[0] === 'test-without-building') {
    if (config().xcodebuildReplacesRecord === true) writeJson(join(root, 'desktop.json'), { pid: 1, startedAt: '2026-10-04T00:00:00.000Z', holderCommand: 'node other', runnerApps: [] })
    const mode = config().executorStart
    if (mode === 'fail') finish(65, '** TEST EXECUTE FAILED **\n')
    if (mode === 'automation') process.stdout.write('Timed out while enabling automation mode.\n')
    if (mode === 'hang' || mode === 'automation') return hangForever()
    const port = process.env['TEST_RUNNER_USE_PORT'] ?? ''
    const destination = option('-destination') ?? ''
    const udid = /id=([0-9A-F-]+)/.exec(destination)?.[1]
    const xctestrun = option('-xctestrun') ?? ''
    // Like the real runner app, it runs outside xcodebuild's process group: macOS or the simulator launches it.
    const runnerMode = mode === 'runner-not-ready' ? 'runner-app-silent' : 'runner-app'
    // The runner app writes to xcodebuild's log, as XCTest passes its output on.
    const runner = spawn(process.execPath, ['--conditions=retest-source', process.argv[1] ?? '', runnerMode, port], { detached: true, stdio: ['ignore', 'inherit', 'inherit'], env: process.env })
    const command = udid === undefined ? join(dirname(xctestrun), 'Debug', 'WebDriverAgentRunner-Runner.app', 'Contents', 'MacOS', 'WebDriverAgentRunner-Runner') : `/fake/CoreSimulator/Devices/${udid}/data/Containers/Bundle/Application/X/WebDriverAgentRunner-Runner.app/WebDriverAgentRunner-Runner`
    // xcodebuild is listed too, under a command line of its own, so a lock can record it and a later start match it.
    const self = { pid: process.pid, command: `xcodebuild ${args.join(' ')}` }
    // A second runner app of the same executable, as another start of the same build would bring up meanwhile.
    const extra = config().extraRunnerApp === true ? spawn(process.execPath, ['--conditions=retest-source', process.argv[1] ?? '', 'runner-app-silent', '0'], { detached: true, stdio: 'ignore', env: process.env }) : undefined
    const extraEntry = extra?.pid === undefined ? [] : [{ pid: extra.pid, command }]
    if (runner.pid !== undefined) writeJson(join(root, 'processes.json'), [...processes(), self, { pid: runner.pid, command, port: Number(port), ...(udid === undefined ? {} : { udid }) }, ...extraEntry])
    process.on('SIGTERM', () => {
      if (config().runnerSurvivesXcodebuild !== true && runner.pid !== undefined && alive(runner.pid)) process.kill(runner.pid, 'SIGKILL')
      process.exit(143)
    })
    runner.on('exit', (code) => process.exit(code === 0 ? 0 : 65))
    await new Promise(() => undefined)
  }
  finish(64, '', `unknown xcodebuild call ${args.join(' ')}\n`)
}

// A runner app notes each SIGTERM it is sent, so a test sees which process ended it.
function noteSignals(): void {
  process.on('SIGTERM', () => {
    appendFileSync(join(root, 'signals.txt'), `${process.pid} SIGTERM\n`)
    process.exit(143)
  })
}

async function main(): Promise<never> {
  switch (tool) {
    case 'xcrun':
      if (args[0] !== 'simctl') finish(64)
      return simctl(args[1] ?? '', args.slice(2).filter((arg) => arg !== '-j'))
    case 'xcodebuild':
      return xcodebuild()
    case 'runner-app': {
      noteSignals()
      await bindScreenStream()
      const { startFakeExecutor } = await import('./native-fake-executor.ts')
      await startFakeExecutor({ folder: root, port: Number(args[0]), onShutdown: () => {
          if (config().runnerIgnoresShutdown !== true) process.exit(0)
        },
      })
      return new Promise(() => undefined)
    }
    case 'runner-app-silent':
      noteSignals()
      // Stays up and serves nothing, as a runner app that never comes ready.
      setInterval(() => undefined, 1000)
      return new Promise(() => undefined)
    case 'plutil': {
      const file = args.at(-1) ?? ''
      if (args[0] === '-extract') {
        const value = plistValue(file, args[1] ?? '')
        if (value === undefined) finish(1, '', 'No value at that key path\n')
        finish(0, `${String(value)}\n`)
      }
      finish(0, readFileSync(file, 'utf8'))
      break
    }
    case 'git': {
      const folder = option('-C') ?? ''
      const state = readJsonFile(join(folder, '.fake-git.json'))
      const head = isPlainObject(state) && typeof state['head'] === 'string' ? state['head'] : undefined
      if (head === undefined) finish(128, '', 'fatal: not a git repository\n')
      if (args.includes('rev-parse')) finish(0, `${head}\n`)
      const untracked = config().untrackedSource === true && args.includes('--untracked-files=all') ? '?? WebDriverAgentLib/Extra.m\n' : ''
      finish(0, `${config().dirtySource === true ? ' M WebDriverAgentLib/FBSession.m\n' : ''}${untracked}`)
      break
    }
    case 'codesign':
      finish(0, '', `Identifier=io.appium.WebDriverAgentRunner.xctrunner\nCDHash=${Buffer.from(basename(args.at(-1) ?? '')).toString('hex').slice(0, 40)}\nSignature=adhoc\n`)
      break
    case 'lsof': {
      const port = Number(/:(\d+)$/.exec(args.find((arg) => arg.startsWith('-iTCP')) ?? '')?.[1])
      const listener = processes().find((entry) => entry.port === port && alive(entry.pid))
      finish(listener === undefined ? 1 : 0, listener === undefined ? '' : `p${listener.pid}\n`)
      break
    }
    case 'osascript': {
      if (args.some((arg) => arg.includes('CGPreflightScreenCaptureAccess'))) {
        const answer = config().screenRecording ?? 'on'
        if (answer === 'unreadable') finish(1, '', 'execution error: Error: the CoreGraphics bridge did not answer (-2700)\n')
        finish(0, `${answer === 'on'}\n`)
      }
      const readings = config().windowListReadings
      if (readings !== undefined) {
        appendFileSync(join(root, 'window-list-readings.txt'), 'x')
        if (readFileSync(join(root, 'window-list-readings.txt'), 'utf8').length > readings) finish(1, '', 'execution error: the window server did not answer (-1712)\n')
      }
      // A window that differs at each reading, as a notification banner coming in would.
      if (config().windowsChange === true) appendFileSync(join(root, 'osascript-calls.txt'), 'x')
      let reading: WindowReading = {}
      const scripted = config().appWindowReadings
      if (scripted !== undefined) {
        appendFileSync(join(root, 'app-window-readings.txt'), 'x')
        reading = scripted[readFileSync(join(root, 'app-window-readings.txt'), 'utf8').length - 1] ?? {}
      }
      finish(0, JSON.stringify(windowList(reading)))
      break
    }
    case 'screencapture': {
      const number = Number(option('-l'))
      const file = args.at(-1) ?? ''
      const failure = config().screencaptureFails
      if (failure !== undefined) finish(1, '', `${failure}\n`)
      if (config().screencaptureHangs === true) {
        process.on('SIGTERM', () => undefined)
        // Noted once it hangs, so a test can tell a hanging call from one that read its settings after they changed.
        appendFileSync(join(root, 'screencapture-hangs.txt'), 'x')
        setInterval(() => undefined, 1000)
        await new Promise(() => undefined)
      }
      // The window as the list shows it without a scripted reading: the image is that window's, whatever lies over it.
      const window = windowList({}).find((entry) => entry[6] === number)
      if (window === undefined) finish(1, '', 'could not create image from window\n')
      const executorConfig = readJsonFile(join(root, 'config.json'))
      const screen = isPlainObject(executorConfig) && isPlainObject(executorConfig['screen']) ? executorConfig['screen'] : {}
      const scale = typeof screen['scale'] === 'number' ? screen['scale'] : 2
      const size = config().screencaptureSize ?? { width: (window[4] ?? 0) * scale, height: (window[5] ?? 0) * scale }
      const { solidPng } = await import('./native-fake-executor.ts')
      // `-t jpg` gets a JPEG's start of image and frame header, which is all a size reading needs.
      const jpeg = Uint8Array.of(0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, size.height >> 8, size.height & 0xff, size.width >> 8, size.width & 0xff, 0x03, 0xff, 0xd9)
      writeFileSync(file, option('-t') === 'jpg' ? jpeg : solidPng(size.width, size.height))
      if (config().screencaptureHangsAfterImage === true) {
        process.on('SIGTERM', () => undefined)
        setInterval(() => undefined, 1000)
        await new Promise(() => undefined)
      }
      finish(0)
      break
    }
    case 'ps': {
      if (config().psFails === true) finish(1, '', 'ps: could not run\n')
      const listed = [...processes().filter((entry) => alive(entry.pid)), ...Object.values(readApps(root)).flatMap((app) => (app.command !== undefined && app.pid !== undefined && alive(app.pid) ? [{ pid: app.pid, command: app.command }] : []))]
      // `-p` reads one pid, and ps answers 1 with nothing printed when no process has it; `-o args=` prints the command
      // line alone.
      const one = option('-p')
      const chosen = one === undefined ? listed : listed.filter((entry) => entry.pid === Number(one))
      // A fake tool that has not written itself down yet shows under the tool's name and its arguments, as the real
      // tool would.
      if (one !== undefined && chosen.length === 0) {
        const real = spawnSync('/bin/ps', ['-ww', '-o', 'args=', '-p', one], { encoding: 'utf8' }).stdout.trim()
        const fake = /native-fake-tool\.ts (\S+)(?: (.*))?$/.exec(real)
        if (fake?.[1] !== undefined) chosen.push({ pid: Number(one), command: `${fake[1]} ${fake[2] ?? ''}`.trim() })
        // A wrapper keeps its shell alive while Node runs the fake. Its stable command names the same tool even
        // before that child writes a process record, including the hang and automation-failure modes.
        const wrapperPrefix = `/bin/sh ${join(root, 'bin')}/`
        if (chosen.length === 0 && real.startsWith(wrapperPrefix)) {
          const invocation = real.slice(wrapperPrefix.length)
          const separator = invocation.indexOf(' ')
          const name = separator < 0 ? invocation : invocation.slice(0, separator)
          const argumentsText = separator < 0 ? '' : invocation.slice(separator + 1)
          if (name !== '' && !name.includes('/')) chosen.push({ pid: Number(one), command: `${name} ${argumentsText}`.trim() })
        }
      }
      if (one !== undefined && chosen.length === 0) finish(1)
      // The columns asked for, in order, as `-o pid=,lstart=,args=` asks. Starts are the processes' real ones.
      const columns = (option('-o') ?? 'pid=,args=').split(',').map((column) => column.replace(/=$/, ''))
      const starts = new Map<number, string>()
      if (columns.includes('lstart') && chosen.length > 0) {
        const real = spawnSync('/bin/ps', ['-o', 'pid=,lstart=', '-p', chosen.map((entry) => entry.pid).join(',')], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', TZ: 'UTC0' } }).stdout
        for (const line of real.split('\n')) {
          const match = /^\s*(\d+)\s+(.+?)\s*$/.exec(line)
          if (match?.[1] !== undefined && match[2] !== undefined) starts.set(Number(match[1]), match[2])
        }
      }
      const unreadable = config().psUnreadable ?? []
      const shown = (entry: { pid: number; command: string }, column: string): string => {
        if (column === 'pid') return String(entry.pid)
        if (column === 'lstart') return config().psStarts?.[String(entry.pid)] ?? starts.get(entry.pid) ?? ''
        if (column === 'args') return unreadable.includes(entry.pid) ? `(${basename(entry.command.split(' ')[0] ?? '').slice(0, 16)})` : entry.command
        return ''
      }
      finish(0, `${chosen.map((entry) => columns.map((column) => shown(entry, column)).join(' ')).join('\n')}\n`)
      break
    }
    case 'lsappinfo': {
      if (config().lsappinfoFails === true) finish(1, '', 'lsappinfo: could not run\n')
      // Launch Services knows each Mac app that runs by its bundle id, wherever it was launched from; a copy named in
      // `lsappinfoRunning` is one that runs elsewhere and whose process cannot be read.
      const running = Object.entries(readApps(root)).flatMap(([key, app]) => {
        if (!key.endsWith('.app') || app.pid === undefined || !alive(app.pid)) return []
        const bundleId = plistValue(join(key, 'Contents', 'Info.plist'), 'CFBundleIdentifier')
        return typeof bundleId === 'string' ? [{ pid: app.pid, bundleId }] : []
      })
      if (args[0] === 'find') {
        const wanted = (args[1] ?? '').replace('bundleid=', '')
        const own = running.filter((entry) => entry.bundleId === wanted).map((entry) => `ASN:0x0-0x${entry.pid.toString(16)}-"${wanted}":`)
        const elsewhere = (config().lsappinfoRunning ?? []).includes(wanted) ? [`ASN:0x0-0x1-"${wanted}":`] : []
        finish(0, [...own, ...elsewhere].map((line) => `${line}\n`).join(''))
      }
      if (args[0] === 'info') {
        const pid = Number.parseInt(/0x0-0x([0-9a-f]+)/.exec(args.at(-1) ?? '')?.[1] ?? '', 16)
        const app = running.find((entry) => entry.pid === pid)
        finish(0, app === undefined ? '' : `[ NULL ]  ASN:0x0-0x${pid.toString(16)}: \n    bundleID="${app.bundleId}"\n    pid = ${pid} type=[ NULL ]\n`)
      }
      finish(64)
      break
    }
    case 'sw_vers':
      finish(0, args[0] === '-productVersion' ? '27.0.1\n' : '26A434\n')
      break
    case 'automationmodetool':
      finish(0, `${config().automation ?? 'Automation Mode is disabled.\nThis device DOES NOT REQUIRE user authentication to enable Automation Mode.'}\n`)
      break
    default:
      finish(64, '', `unknown tool ${tool}\n`)
  }
}

await main()

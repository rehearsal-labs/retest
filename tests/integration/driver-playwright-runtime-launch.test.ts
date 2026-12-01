import type { ChildProcess } from 'node:child_process'
import type { TestContext } from 'node:test'
import type { OwnedProcessGroup, OwnedProcessIdentity } from '../../src/shared/process-ownership.ts'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { once } from 'node:events'
import { dirname } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { playwrightExecutable } from '../../src/driver/playwright/index.ts'
import { holdLaunch, prepareOwnedLaunch } from '../../src/shared/process-system.ts'
import { browserPath, servePages } from './browser-harness.ts'

// A measurement for lane B7, on every system and engine: does a browser that Playwright starts end with the process
// that started it, and how, by each of Playwright's two public ways to start one: `launch()`, which speaks to the
// browser over a pipe and hands back no process, and `launchServer()`, which Retest's driver uses today to learn the
// browser's process. Each case starts a small program that starts the browser and opens a page, then ends that program
// the way a run can end: it closes the browser, it exits without closing it, it is killed outright, or the browser stops
// answering and the program closes it. Every process of the browser is recorded beneath the program while it runs (on
// Windows, in a job of this test's own, which outlives the program, so only the browser itself can end what it holds),
// and the case asserts that nothing of it is left. Each case says in its diagnostics what it found and how long it took.

type Engine = 'chromium' | 'firefox' | 'webkit'
type Route = 'launch' | 'server'

// The program a run stands for: it starts the browser by the route asked, opens a page, says `ready`, then does what
// each line on its input asks: `close` closes the browser and says how long it took, `exit` exits at once with 3.
const program = String.raw`
const library = await import('playwright')
const type = library[process.env.MEASURE_ENGINE]
const options = { headless: true, handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false, ...(process.env.MEASURE_EXECUTABLE ? { executablePath: process.env.MEASURE_EXECUTABLE } : {}), ...(process.env.MEASURE_LAUNCH ? JSON.parse(process.env.MEASURE_LAUNCH) : {}) }
let browser
let server
if (process.env.MEASURE_ROUTE === 'server') {
  server = await type.launchServer({ ...options, host: '127.0.0.1' })
  browser = await type.connect(server.wsEndpoint())
} else {
  browser = await type.launch(options)
}
if (process.env.MEASURE_NO_PAGE !== '1') {
  const context = await browser.newContext()
  const page = await context.newPage()
  await page.goto(process.env.MEASURE_URL)
}
process.stdout.write('ready ' + (server === undefined ? 0 : server.process().pid) + '\n')
process.stdin.setEncoding('utf8')
process.stdin.on('data', async (text) => {
  for (const word of text.split('\n').map((line) => line.trim()).filter((line) => line !== '')) {
    if (word === 'exit') process.exit(3)
    if (word === 'close') {
      const started = performance.now()
      await browser.close().catch(() => undefined)
      if (server !== undefined) await server.close().catch(() => undefined)
      process.stdout.write('closed ' + Math.round(performance.now() - started) + '\n')
    }
  }
})
setInterval(() => {}, 1000)
`

type Started = { readonly engine: Engine; readonly child: ChildProcess; readonly exited: Promise<unknown[]>; readonly ownership: OwnedProcessGroup; readonly lines: AsyncIterator<string>; readonly helpersBefore: ReadonlySet<number>; readonly ours: Set<number> }

const engines: readonly Engine[] = ['chromium', 'firefox', 'webkit']
const routes: readonly Route[] = ['launch', 'server']

// How long a browser may take to end once the process that started it is gone, before the case counts it as left.
const endWaitMs = 15_000
// How long the processes of a closed browser may take to go once the close returned.
const closeGraceMs = 2000

// Playwright's own Firefox and WebKit builds, which CI installs only for runs on the Playwright driver: a machine without
// one skips that engine's measurement by name. Chromium runs at RETEST_TEST_BROWSER on either driver.
const installed = new Map(await Promise.all(engines.map(async (engine) => [engine, engine === 'chromium' || existsSync(await playwrightExecutable(engine))] as const)))

for (const engine of engines) {
  const skip = installed.get(engine) === true ? false : `Playwright's ${engine} build is not installed on this machine; CI installs it for runs on the Playwright driver`
  for (const route of routes) {
    const named = `${engine} through ${route === 'launch' ? 'launch(), over a pipe' : 'launchServer()'}`

    test(`${named}: closing the browser leaves none of its processes`, { skip }, async (t) => {
      const started = await startProgram(t, engine, route)
      const tree = await recordTree(t, started)
      started.child.stdin?.write('close\n')
      const closed = await nextLine(started.lines, 30_000, 'the program never said it closed the browser')
      t.diagnostic(`${named}: ${closed}, with ${tree.length} processes recorded`)
      const left = await leftAfter(t, started, closeGraceMs)
      assert.deepEqual(left, [], `${named}: processes left once the close returned`)
    })

    test(`${named}: a program that exits without closing the browser leaves none of its processes`, { skip }, async (t) => {
      const started = await startProgram(t, engine, route)
      await recordTree(t, started)
      started.child.stdin?.write('exit\n')
      const [code] = await started.exited
      assert.equal(code, 3)
      const left = await leftAfter(t, started, endWaitMs)
      assert.deepEqual(left, [], `${named}: processes left after the program exited`)
    })

    test(`${named}: a program killed outright ${outlivesKill(engine) ? 'leaves Chrome running on macOS' : "leaves none of the browser's processes"}`, { skip }, async (t) => {
      const started = await startProgram(t, engine, route)
      await recordTree(t, started)
      started.child.kill('SIGKILL')
      await started.exited
      const left = await leftAfter(t, started, endWaitMs)
      assertLeftAfterKill(engine, left, named)
    })

    test(`${named}: a browser that stops answering is ended by the close, and says how long that took`, { timeout: 120_000, skip }, async (t) => {
      const started = await startProgram(t, engine, route)
      const tree = await recordTree(t, started)
      const main = tree.find((entry) => entry.parentPid === started.child.pid)
      assert.ok(main !== undefined, `${named}: the browser's main process is recorded beneath the program`)
      await stopAnswering(main.pid)
      const asked = performance.now()
      started.child.stdin?.write('close\n')
      const closed = await nextLine(started.lines, 90_000, 'the program never said it closed the browser that stopped answering')
      const tookMs = Math.round(performance.now() - asked)
      const left = await leftAfter(t, started, closeGraceMs)
      t.diagnostic(`${named}: a browser that stopped answering: ${closed}, ${tookMs} ms after the close was asked, ${left.length} processes left`)
      assert.deepEqual(left, [], `${named}: processes left once the close of a browser that stopped answering returned`)
    })
  }
}

// Chrome on macOS outlived a program killed outright through either of Playwright's routes. The cases with a page open
// assert that on macOS, as the record of why the Playwright driver starts a watcher that ends the browser when Retest
// is killed (D94), which driver-playwright-runtime-killed.test.ts holds on every system: if Chrome stops outliving its
// owner, these fail and say so. One variant tells whether the switch Playwright turns off that a browser's close hangs
// on, DestroyProfileOnBrowserClose, keeps it: Playwright's switches with that feature left on. Playwright 1.65.1 turns
// these features off, in this order.
const playwrightDisabledFeatures = ['AvoidUnnecessaryBeforeUnloadCheckSync', 'DestroyProfileOnBrowserClose', 'HttpsUpgrades', 'HttpsFirstBalancedModeAutoEnable', 'LensOverlay', 'MediaRouter', 'PaintHolding', 'ThirdPartyStoragePartitioning', 'AvoidCorsURLLoaderRestartOnRedirect', 'TcpPortRandomizationWin', 'OptimizationHints', 'NetworkTimeServiceQuerying', 'AimEnabled', 'PreconnectToSearch', 'msForceBrowserSignIn', 'msEdgeUpdateLaunchServicesPreferredVersion']

const chromeVariants: readonly { readonly named: string; readonly launch: () => Readonly<Record<string, unknown>> }[] = [
  {
    named: "Playwright's switches with DestroyProfileOnBrowserClose left on",
    launch: () => ({
      ignoreDefaultArgs: [`--disable-features=${playwrightDisabledFeatures.join(',')}`],
      args: [`--disable-features=${playwrightDisabledFeatures.filter((feature) => feature !== 'DestroyProfileOnBrowserClose').join(',')}`],
    }),
  },
]

// A killed owner with no page open before the kill.
test("chromium through launch() with no page open: a program killed outright leaves none of the browser's processes", async (t) => {
  const started = await startProgram(t, 'chromium', 'launch', {}, false)
  await recordTree(t, started)
  started.child.kill('SIGKILL')
  await started.exited
  const left = await leftAfter(t, started, endWaitMs)
  t.diagnostic(`chromium with no page open: ${left.length} processes left after the program was killed`)
  assert.deepEqual(left, [], 'chromium with no page open: processes left after the program was killed')
})

for (const variant of chromeVariants) {
  test(`chromium through launch() with ${variant.named}: a program killed outright ${outlivesKill('chromium') ? 'leaves Chrome running on macOS' : "leaves none of the browser's processes"}`, async (t) => {
    const started = await startProgram(t, 'chromium', 'launch', variant.launch())
    await recordTree(t, started)
    started.child.kill('SIGKILL')
    await started.exited
    const left = await leftAfter(t, started, endWaitMs)
    t.diagnostic(`chromium with ${variant.named}: ${left.length} processes left after the program was killed`)
    assertLeftAfterKill('chromium', left, `chromium with ${variant.named}`)
  })
}

// Whether a browser with a page open outlives a program killed outright on this system (lane B7's measurement).
function outlivesKill(engine: Engine): boolean {
  return engine === 'chromium' && process.platform === 'darwin'
}

function assertLeftAfterKill(engine: Engine, left: readonly string[], named: string): void {
  if (outlivesKill(engine)) assert.ok(left.length > 0, `${named}: Chrome on macOS ended with the killed program, which lane B7 measured it did not; the watcher of D94 may no longer be needed there`)
  else assert.deepEqual(left, [], `${named}: processes left after the program was killed`)
}

async function startProgram(t: TestContext, engine: Engine, route: Route, launch: Readonly<Record<string, unknown>> = {}, page = true): Promise<Started> {
  const site = await servePages(t, { '/': '<!doctype html><title>Here</title><p>Here</p>' })
  const executable = engine === 'chromium' ? browserPath() : ''
  const helpersBefore = new Set((await webKitHelpers(engine)).map((entry) => entry.pid))
  prepareOwnedLaunch()
  const child = spawn(process.execPath, ['--input-type=module', '-e', program], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, MEASURE_ENGINE: engine, MEASURE_ROUTE: route, MEASURE_EXECUTABLE: executable, MEASURE_URL: `${site.url}/`, MEASURE_LAUNCH: JSON.stringify(launch), MEASURE_NO_PAGE: page ? '' : '1' },
  })
  const exited = once(child, 'exit')
  const ownership = holdLaunch(child)
  assert.deepEqual(ownership.capture(), [], 'the program is recorded as this test launched it')
  t.after(async () => {
    ownership.signal('SIGKILL')
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await exited
  })
  const { stdout } = child
  assert.ok(stdout !== null)
  stdout.setEncoding('utf8')
  const lines = linesOf(stdout)
  const ready = await nextLine(lines, 60_000, 'the program never said the browser was ready')
  assert.match(ready, /^ready \d+$/)
  return { engine, child, exited, ownership, lines, helpersBefore, ours: new Set(child.pid === undefined ? [] : [child.pid]) }
}

// Records the browser's processes beneath the program, a few times over while its page is open, so the helpers it
// starts for the page are in the record too.
async function recordTree(t: TestContext, started: Started): Promise<readonly OwnedProcessIdentity[]> {
  for (let reading = 0; reading < 5; reading++) {
    assert.deepEqual(await started.ownership.captureAsync(), [])
    await delay(200) // the page's helpers start a moment after it loads, and each reading records those running then
  }
  const tree = started.ownership.stillThere.filter((entry) => entry.pid !== started.child.pid)
  for (const entry of tree) started.ours.add(entry.pid)
  t.diagnostic(`recorded beneath the program: ${tree.map((entry) => `${entry.pid} ${shortCommand(entry.command)}`).join('; ')}`)
  assert.ok(tree.length > 0, 'the browser is recorded beneath the program')
  return tree
}

// What is still running, after up to `waitMs`, of the browser's processes on record, and of the helper programs macOS
// starts for WebKit apart from the browser, which no record beneath the program can hold.
async function leftAfter(t: TestContext, started: Started, waitMs: number): Promise<string[]> {
  const asked = performance.now()
  const end = asked + waitMs
  for (;;) {
    const recorded = (await started.ownership.remainsAsync()) ? (started.ownership.lastLook !== undefined && 'running' in started.ownership.lastLook ? started.ownership.lastLook.running : []) : []
    const own = recorded.filter((entry) => entry.pid !== started.child.pid)
    const helpers = (await webKitHelpers(started.engine, started.ours)).filter((entry) => !started.helpersBefore.has(entry.pid) && !own.some((recordedEntry) => recordedEntry.pid === entry.pid))
    const left = [...own, ...helpers].map((entry) => `${entry.pid} ${shortCommand(entry.command)}`)
    if (left.length === 0) {
      t.diagnostic(`nothing left ${Math.round(performance.now() - asked)} ms after the ending`)
      return []
    }
    if (performance.now() >= end) return left
    await delay(100) // a process ends on its own time, which nothing here can be told of
  }
}

// The helper programs macOS starts for Playwright's WebKit, by their command lines, which name the build's folder. Given
// the pids of a program and of what is recorded beneath it, only the processes that may be that program's: the first
// process above one that is not of the build's folder is the program, a process recorded beneath it, or launchd, which
// starts macOS's helpers and takes in what a killed program left. A browser another live program started, as another copy
// of this file running at the same time does, is that program's, and is left out (repeat runs on macOS, 2 December). So
// is a process in the group of a WebKit browser none of ours, as another copy's browser is in the moment after that
// copy's program ended and before its group is ended, when launchd holds it (the re-check of lane E, finding 6).
async function webKitHelpers(engine: Engine, ours?: ReadonlySet<number>): Promise<readonly OwnedProcessIdentity[]> {
  if (engine !== 'webkit' || process.platform !== 'darwin') return []
  const program = await playwrightExecutable('webkit')
  const folder = dirname(program)
  const { stdout } = await promisify(execFile)('ps', ['-axww', '-o', 'pid=,ppid=,pgid=,command='], { maxBuffer: 256 * 1024 * 1024 })
  const table = new Map(stdout.split('\n').flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line)
    if (match === null) return []
    const entry: OwnedProcessIdentity = { pid: Number(match[1]), parentPid: Number(match[2]), groupId: Number(match[3]), startedAt: '', command: match[4] ?? '' }
    return [[entry.pid, entry] as const]
  }))
  const ofBuild = (entry: OwnedProcessIdentity): boolean => entry.command.includes(folder)
  const mayBeOurs = (entry: OwnedProcessIdentity): boolean => {
    if (ours === undefined || ours.has(entry.pid)) return true
    let parent = table.get(entry.parentPid)
    for (let seen = 0; parent !== undefined && ofBuild(parent) && !ours.has(parent.pid) && seen < 32; seen++) parent = table.get(parent.parentPid)
    return parent === undefined || parent.pid === 1 || ours.has(parent.pid)
  }
  const inAnothersGroup = (entry: OwnedProcessIdentity): boolean => {
    const leader = table.get(entry.groupId)
    return ours !== undefined && leader !== undefined && !ours.has(leader.pid) && leader.command.startsWith(program)
  }
  return [...table.values()].filter((entry) => ofBuild(entry) && mayBeOurs(entry) && !inAnothersGroup(entry))
}

// Makes the browser's main process stop answering without ending it: stopped on macOS and Linux, suspended on Windows.
async function stopAnswering(pid: number): Promise<void> {
  if (process.platform !== 'win32') {
    process.kill(pid, 'SIGSTOP')
    return
  }
  const script = `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class Suspender { [DllImport("ntdll.dll")] public static extern int NtSuspendProcess(IntPtr handle); }'; $process = [System.Diagnostics.Process]::GetProcessById(${pid}); $status = [Suspender]::NtSuspendProcess($process.Handle); if ($status -ne 0) { throw "NtSuspendProcess answered $status" }`
  await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script])
}

function shortCommand(command: string): string {
  return command.length <= 120 ? command : `${command.slice(0, 117)}...`
}

async function* linesOf(stream: NodeJS.ReadableStream): AsyncGenerator<string> {
  let pending = ''
  for await (const chunk of stream) {
    pending += String(chunk)
    for (let end = pending.indexOf('\n'); end !== -1; end = pending.indexOf('\n')) {
      yield pending.slice(0, end)
      pending = pending.slice(end + 1)
    }
  }
}

async function nextLine(lines: AsyncIterator<string>, timeoutMs: number, message: string): Promise<string> {
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new assert.AssertionError({ message })), timeoutMs)
  })
  try {
    const next = await Promise.race([lines.next(), late])
    if (next.done === true) assert.fail(`${message}: the program ended its output`)
    return next.value
  } finally {
    clearTimeout(timer)
  }
}

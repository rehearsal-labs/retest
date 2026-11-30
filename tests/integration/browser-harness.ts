import type { TestContext } from 'node:test'
import type { OutgoingMessage, Transport } from '../../src/browser/cdp/transport.ts'
import type { BrowserCommand, NewPageOptions, OwnedBrowser, OwnedPage } from '../../src/browser/contract.ts'
import type { AriaRole } from '../../src/protocol/aria-role.ts'
import type { CommandResult, Observation } from '../../src/protocol/commands.ts'
import type { Failure } from '../../src/protocol/failures.ts'
import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import type { SupervisedProcess } from '../../src/shared/process-supervisor.ts'
import type { TaskApp, TaskAppOptions } from '../../fixtures/task-app/server.ts'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { startTaskApp } from '../../fixtures/task-app/server.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { isRecord } from '../../src/browser/cdp/message.ts'
import { PipeTransport } from '../../src/browser/cdp/transport.ts'
import { signalGroup } from '../../src/browser/chromium-process.ts'
import { launchBrowser } from '../../src/browser/launch.ts'
import { describeLocator } from '../../src/protocol/locator.ts'
import { sendAction } from '../../src/runner/before-action.ts'
import { heldLaunches, launchesHeldByJob } from '../../src/shared/process-system.ts'
import { drivenByPlaywright, engineUnderTest } from './engines.ts'

/**
 * The budgets these tests give opening a page and closing the browser: the ones users get. A step that works ends when
 * the browser says it is done, so a budget is only how long a step that never ends is given, and a shorter one failed
 * tests on a busy CI machine whose steps were working, only slowly.
 */
export const setupMs: number = defaultTimeouts.setup
export const closeMs: number = defaultTimeouts.cleanup

import { browserPath } from '../support/test-browser.ts'

export { browserPath }

// Each test's scratch folders, by the test that made them. A test closes what it started, such as a browser that logs
// into its folder, in hooks it adds after it made the folder, and Node runs a test's hooks in the order they were added
// and skips the rest after one that fails. So the folders are removed once the file's tests and all their hooks have
// run, by the file's own last hook, where a removal that fails skips no close and is still a failure.
const scratchFolders: { readonly folder: string; readonly test: string }[] = []
after(async () => {
  const failed: string[] = []
  for (const { folder, test } of scratchFolders.splice(0)) {
    await rm(folder, { recursive: true, force: true, maxRetries: 3 }).catch((error: unknown) => {
      failed.push(`${folder} of "${test}": ${error instanceof Error ? error.message : String(error)}`)
    })
  }
  assert.deepEqual(failed, [], 'every scratch folder is removed once the tests that used it have closed what they started')
})

/** A folder for one test's files, removed once the file's tests, and every hook that closes what they started, have run. */
export async function scratchFolder(t: TestContext): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), 'retest-browser-test-'))
  scratchFolders.push({ folder, test: t.fullName })
  return folder
}

/** Launches a headless browser of the engine under test that is closed, and its process group checked, after the test. */
export async function launch(t: TestContext): Promise<OwnedBrowser> {
  const engine = engineUnderTest()
  if (engine.name === 'chromium' && !drivenByPlaywright()) return launchThrough(t, (pipe) => new PipeTransport(pipe))
  const folder = await scratchFolder(t)
  return closedAfter(t, await engine.launch({ logFile: join(folder, 'browser.log'), headless: true }, setupMs))
}

/**
 * What a test may do to the messages between Retest and the browser: hold a command back, and watch everything
 * the browser sends. It lets a test put a message exactly where a race would.
 */
export type Gate = {
  /** A promise to hold the command back for, by method and parameters, or undefined to let it go at once. */
  hold?: (method: string, params: unknown) => Promise<void> | undefined
  /** Sees every message from the browser before Retest does. */
  watch?: (message: Record<string, unknown>) => void
}

/**
 * Launches a headless browser whose messages pass through `gate`, closed and checked after the test. The gate holds
 * DevTools messages of Retest's own Chromium driver, so with RETEST_DRIVER=playwright it fails by name rather than test
 * the old driver in the Playwright driver's place.
 */
export function launchGated(t: TestContext, gate: Gate): Promise<OwnedBrowser> {
  if (drivenByPlaywright()) return Promise.reject(new Error("This case holds back DevTools messages of Retest's own Chromium driver, which the Playwright driver does not speak; it runs without RETEST_DRIVER=playwright."))
  return launchThrough(t, (pipe) => gatedTransport(new PipeTransport(pipe), gate))
}

async function launchThrough(t: TestContext, transport: Parameters<typeof launchBrowser>[2]): Promise<OwnedBrowser> {
  const folder = await scratchFolder(t)
  return closedAfter(t, await launchBrowser({ executablePath: browserPath(), logFile: join(folder, 'browser.log'), headless: true }, undefined, transport))
}

function closedAfter(t: TestContext, browser: OwnedBrowser): OwnedBrowser {
  t.diagnostic(`browser ${browser.product} ${browser.version}, pid and process group ${browser.pid}`)
  t.after(async () => {
    await browser.close(closeMs)
    assert.equal(groupExists(browser.pid), false, `process group ${browser.pid} should be gone`)
  })
  return browser
}

function gatedTransport(inner: Transport, gate: Gate): Transport {
  return {
    listen(handlers) {
      inner.listen({
        ...handlers,
        message(text) {
          const message: unknown = JSON.parse(text)
          if (!isRecord(message)) return handlers.message(text)
          gate.watch?.(message)
          handlers.message(text)
        },
      })
    },
    send(text) {
      const message: unknown = JSON.parse(text)
      const method = isRecord(message) ? message['method'] : undefined
      const held = typeof method === 'string' && isRecord(message) ? gate.hold?.(method, message['params']) : undefined
      if (held === undefined) return inner.send(text)
      return heldMessage(held, () => inner.send(text))
    },
    close: () => inner.close(),
  }
}

// A message that goes out once the hold ends, unless it was withdrawn by then.
function heldMessage(held: Promise<void>, send: () => OutgoingMessage): OutgoingMessage {
  let sent: OutgoingMessage | undefined
  let withdrawn = false
  void held.then(() => {
    if (!withdrawn) sent = send()
  })
  return {
    get written() {
      return sent?.written ?? false
    },
    withdraw() {
      withdrawn = true
      sent?.withdraw()
    },
  }
}

/** One browser for every test in a file, as a run has, closed and checked after the last test. */
export function sharedBrowser(): () => OwnedBrowser {
  let browser: OwnedBrowser | undefined
  let folder: string | undefined
  before(async () => {
    folder = await mkdtemp(join(tmpdir(), 'retest-browser-test-'))
    browser = await launchEngine(join(folder, 'browser.log'))
  })
  after(async () => {
    if (browser !== undefined) {
      await browser.close(closeMs)
      assert.equal(groupExists(browser.pid), false, `process group ${browser.pid} should be gone`)
    }
    if (folder !== undefined) await rm(folder, { recursive: true, force: true })
  })
  return () => {
    assert.ok(browser !== undefined, 'the shared browser did not launch')
    return browser
  }
}

/**
 * Launches a headless browser of the engine under test, as `sharedBrowser` and a file of its own launch one: Chromium at
 * the test browser's path, any other engine as its entry in `engines.ts` says.
 */
export function launchEngine(logFile: string): Promise<OwnedBrowser> {
  const engine = engineUnderTest()
  if (engine.name === 'chromium' && !drivenByPlaywright()) return launchBrowser({ executablePath: browserPath(), logFile, headless: true })
  return engine.launch({ logFile, headless: true }, setupMs)
}

// Pages opened with a touch screen, as the run knows an app's target emulates one: the helpers below tell the runner's
// look so, and on a touch screen the runner sends a click as a tap (R7, lane C2).
const touchScreens = new WeakSet<OwnedPage>()

export async function openPage(t: TestContext, browser: OwnedBrowser, baseUrl?: string, options: Omit<NewPageOptions, 'baseUrl'> = {}): Promise<OwnedPage> {
  const page = await browser.newPage(baseUrl === undefined ? options : { ...options, baseUrl }, setupMs)
  t.after(() => page.dispose(closeMs))
  if (options.emulation?.touch === true) touchScreens.add(page)
  return page
}

function act(page: OwnedPage, command: BrowserCommand, timeoutMs: number): Promise<CommandResult> {
  return sendAction(page, command, timeoutMs, { touch: touchScreens.has(page) })
}

export async function openApp(t: TestContext, options?: TaskAppOptions): Promise<TaskApp> {
  const app = await startTaskApp(options)
  t.after(() => app.close())
  return app
}

export type Pages = { url: string; posts(path: string): number }

/** `hold` gives a promise each page request waits for before it is answered, as a slow or silent server would. */
export type ServeOptions = { hold?: () => Promise<void> }

/** Serves fixed HTML at each path, counts POST requests by path, and never finishes a response to `/hang`. */
export async function servePages(t: TestContext, pages: Record<string, string>, options: ServeOptions = {}): Promise<Pages> {
  const posts = new Map<string, number>()
  const server = createServer(async (request, response) => {
    const path = request.url ?? '/'
    if (request.method === 'POST') {
      posts.set(path, (posts.get(path) ?? 0) + 1)
      response.end()
      return
    }
    await options.hold?.()
    if (path === '/hang') {
      response.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' })
      return
    }
    const html = pages[path]
    response.writeHead(html === undefined ? 404 : 200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    response.end(html ?? 'Not found')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  return { url: `http://127.0.0.1:${address.port}`, posts: (path) => posts.get(path) ?? 0 }
}

/** A locator, or the test id of one, which is how most of these tests name elements. */
export type Target = string | LocatorRecipe

/** An option as a test names it: a label, or `{ value }`. */
export type OptionChoice = string | { value: string }

export function byTestId(value: string): LocatorRecipe {
  return { by: 'testId', value }
}

export function byRole(role: AriaRole, name?: string, exact?: boolean): LocatorRecipe {
  return { by: 'role', role, ...(name === undefined ? {} : { name }), ...(exact === undefined ? {} : { exact }) }
}

export function byLabel(text: string, exact?: boolean): LocatorRecipe {
  return { by: 'label', text, ...(exact === undefined ? {} : { exact }) }
}

export function byText(text: string, exact?: boolean): LocatorRecipe {
  return { by: 'text', text, ...(exact === undefined ? {} : { exact }) }
}

function locatorOf(target: Target): LocatorRecipe {
  return typeof target === 'string' ? byTestId(target) : target
}

export function goto(page: OwnedPage, url: string, timeoutMs: number = defaultTimeouts.navigation): Promise<CommandResult> {
  return page.execute({ kind: 'goto', url }, timeoutMs)
}

export function click(page: OwnedPage, target: Target, timeoutMs: number = defaultTimeouts.action): Promise<CommandResult> {
  return act(page, { kind: 'click', locator: locatorOf(target) }, timeoutMs)
}

export function tap(page: OwnedPage, target: Target, timeoutMs: number = defaultTimeouts.action): Promise<CommandResult> {
  return act(page, { kind: 'tap', locator: locatorOf(target) }, timeoutMs)
}

export function fill(page: OwnedPage, target: Target, value: string, timeoutMs: number = defaultTimeouts.action): Promise<CommandResult> {
  return act(page, { kind: 'fill', locator: locatorOf(target), value }, timeoutMs)
}

/** Presses a key on the element `target` names, or, with none, on the page's keyboard. */
export function press(page: OwnedPage, target: Target | undefined, key: string, timeoutMs: number = defaultTimeouts.action): Promise<CommandResult> {
  const locator = target === undefined ? {} : { locator: locatorOf(target) }
  return act(page, { kind: 'press', ...locator, key }, timeoutMs)
}

/** Selects options by label, a string, or by `{ value }`. A list goes as the test's list, `multiple`. */
export function select(page: OwnedPage, target: Target, choice: OptionChoice | readonly OptionChoice[], timeoutMs: number = defaultTimeouts.action): Promise<CommandResult> {
  const list = Array.isArray(choice)
  const choices = (list ? [...choice] : [choice]).map((item: OptionChoice) => (typeof item === 'string' ? { label: item } : item))
  return act(page, { kind: 'select', locator: locatorOf(target), choices, ...(list ? { multiple: true } : {}) }, timeoutMs)
}

export function check(page: OwnedPage, target: Target, timeoutMs: number = defaultTimeouts.action): Promise<CommandResult> {
  return act(page, { kind: 'check', locator: locatorOf(target) }, timeoutMs)
}

export function uncheck(page: OwnedPage, target: Target, timeoutMs: number = defaultTimeouts.action): Promise<CommandResult> {
  return act(page, { kind: 'uncheck', locator: locatorOf(target) }, timeoutMs)
}

/** Turns the wheel on the element `target` names, or, with none, at the centre of the viewport. */
export function scroll(page: OwnedPage, target: Target | undefined, delta: { x?: number; y?: number }, timeoutMs: number = defaultTimeouts.action): Promise<CommandResult> {
  const locator = target === undefined ? {} : { locator: locatorOf(target) }
  return act(page, { kind: 'scroll', ...locator, x: delta.x ?? 0, y: delta.y ?? 0 }, timeoutMs)
}

export async function observe(page: OwnedPage, target: Target): Promise<Observation> {
  const result = await page.execute({ kind: 'observe', locator: locatorOf(target) }, defaultTimeouts.action)
  assert.ok(result.ok && result.kind === 'observe', JSON.stringify(result))
  return result.observation
}

/**
 * Waits, within the setup budget, until a page that has just loaded answers a look that finds `target` once. Chrome
 * styles and lays out a new document, and builds its accessibility tree, on the first look that needs them, while the
 * page draws its first frame, so a test whose looks are timed waits for it here.
 *
 * @example assertOk(await goto(page, '/locators')); await awaitFirstLook(page, byRole('heading', 'Locators'))
 */
export async function awaitFirstLook(page: OwnedPage, target: Target): Promise<void> {
  const result = await page.execute({ kind: 'observe', locator: locatorOf(target) }, setupMs)
  assert.ok(result.ok && result.kind === 'observe' && result.observation.count === 1, `the page did not show ${describeLocator(locatorOf(target))} once within ${setupMs} ms: ${JSON.stringify(result)}`)
}

/** Looks again, as an assertion would, until the observation satisfies `expected` or the time runs out. */
export async function observeUntil(
  page: OwnedPage,
  target: Target,
  expected: (observation: Observation) => boolean,
  timeoutMs: number = defaultTimeouts.assertion,
): Promise<Observation> {
  const end = performance.now() + timeoutMs
  for (;;) {
    const observation = await observe(page, target)
    if (expected(observation)) return observation
    if (performance.now() > end) assert.fail(`${describeLocator(locatorOf(target))} still reads ${JSON.stringify(observation)}`)
    await delay(25)
  }
}

export function assertOk(result: CommandResult): void {
  assert.equal(result.ok, true, JSON.stringify(result))
}

export function failureOf(result: CommandResult): Failure {
  assert.ok(!result.ok, `expected a failure, received ${JSON.stringify(result)}`)
  return result.failure
}

export async function timed<T>(work: Promise<T>): Promise<{ value: T; ms: number }> {
  const start = performance.now()
  const value = await work
  return { value, ms: performance.now() - start }
}

/**
 * Reports whether any process of a group this test started is still there, reaped or not. On Windows, which has no
 * groups, a launch this process holds is read from its job, and any other pid, such as one a command under test
 * reported, only as that one process: what it started is the command's own to confirm ended, and ends with its job.
 */
export function groupExists(pgid: number): boolean {
  return signalGroup(pgid, 0)
}

/** Waits until the server has counted `count` POST requests to `path`, which the page sends as a signal. */
export async function awaitPosts(site: Pages, path: string, count: number, timeoutMs = 5000): Promise<void> {
  const end = performance.now() + timeoutMs
  while (site.posts(path) < count) {
    if (performance.now() > end) assert.fail(`the page sent ${site.posts(path)} of ${count} POST requests to ${path}`)
    await delay(10)
  }
}

/** Waits for `promise`, failing with `message` if it has not settled within `timeoutMs`. */
export function within<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new assert.AssertionError({ message })), timeoutMs)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

export async function waitForGroupEnd(pgid: number, timeoutMs = 5000): Promise<void> {
  const end = performance.now() + timeoutMs
  while (groupExists(pgid)) {
    if (performance.now() > end) assert.fail(`process group ${pgid} still exists after ${timeoutMs} ms`)
    await delay(20)
  }
}

// Windows has no `ps`; its own process list gives each process's command line through PowerShell.
async function windowsCommandLines(filter: string): Promise<string> {
  const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Get-CimInstance Win32_Process ${filter} | ForEach-Object { "$($_.ProcessId) 0 $($_.CommandLine)" }`], { maxBuffer: 256 * 1024 * 1024 })
  return stdout
}

function stillRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * The process group of each line `processesUsing` gave: its own field on macOS and Linux; on Windows, which has no
 * groups, the pid of the launch held by this process that holds that process, in its job or by its parent, or 0 for
 * none. A process that ended after it was listed is left out.
 */
export function groupsOf(lines: readonly string[]): string[] {
  const pidOf = (line: string): number => Number(line.trim().split(/\s+/)[0])
  if (!launchesHeldByJob) return lines.map((line) => line.trim().split(/\s+/)[1] ?? '')
  const holder = launchHoldings()
  // The launches are read after the lines were listed: a process listed that has ended since was the browser's while it
  // ran, but nothing is left of it to read, so it has no group; one still running outside every launch reads as 0.
  return lines.flatMap((line) => {
    const pid = pidOf(line)
    const root = holder.get(pid)
    if (root !== undefined) return [String(root)]
    return stillRunning(pid) ? ['0'] : []
  })
}

// What this harness found each launch held by its parents at its last look there, by job, with when it looked: its own
// record, never the launch's, which a reading here would change.
const looks = new Map<string, { readonly at: number; readonly held: ReadonlyMap<number, string> }>()
// The bound within which a look counts what a browser gone since its last look started, as the launch's own reading does.
const lateMs = 10_000

// Each process a launch holds, by the pid of the launch that holds it, read with the supervisor itself and judged here
// by the rule the launch's own readings follow, written again apart from them so a run on Windows checks it: its job's
// members, and, while it holds processes by their parents, what the runner's job shows of them by their starts on
// record, what names the launch's folder as a whole part of a path, and what a process of the launch running in the same
// reading, or a browser it held that was running at the look a moment before, started after it. A claim that rests on
// a folder or on such a browser leaves alone what another launch holds.
function launchHoldings(): Map<number, number> {
  const supervisor = heldLaunches()?.supervisor
  const holder = new Map<number, number>()
  if (supervisor === undefined) return holder
  const launches = supervisor.launches
  const members = new Map(launches.map((launch) => [launch.job, supervisor.members(launch.job)]))
  let runnerJob: readonly SupervisedProcess[] | undefined
  for (const launch of launches) {
    const own = members.get(launch.job) ?? []
    for (const member of own) holder.set(member.pid, launch.root.pid)
    const last = looks.get(launch.job)
    const record = last?.held ?? new Map(launch.byParent.map((entry) => [entry.pid, entry.startedAt]))
    if (record.size === 0) continue
    runnerJob ??= supervisor.members(supervisor.runnerJob)
    const now = performance.now()
    const late = last === undefined || now - last.at > lateMs ? new Set<number>() : new Set(launch.byParent.filter((entry) => record.get(entry.pid) === entry.startedAt).map((entry) => entry.pid))
    let found = heldThrough({ record, members: own, reading: runnerJob, markers: launch.markers, late, elsewhere: new Set() })
    if (found.weak) {
      const elsewhere = new Set(launches.flatMap((other) => other.job === launch.job ? [] : [...(members.get(other.job) ?? []), ...other.byParent].map((entry) => entry.pid)))
      found = heldThrough({ record, members: own, reading: runnerJob, markers: launch.markers, late, elsewhere })
    }
    looks.set(launch.job, { at: now, held: found.held })
    for (const pid of found.held.keys()) holder.set(pid, launch.root.pid)
  }
  return holder
}

function heldThrough(options: { readonly record: ReadonlyMap<number, string>; readonly members: readonly SupervisedProcess[]; readonly reading: readonly SupervisedProcess[]; readonly markers: readonly string[]; readonly late: ReadonlySet<number>; readonly elsewhere: ReadonlySet<number> }): { readonly held: ReadonlyMap<number, string>; readonly weak: boolean } {
  const { record, reading, elsewhere } = options
  const shown = new Map(reading.map((entry) => [entry.pid, entry.startedAt]))
  const memberPids = new Set(options.members.map((entry) => entry.pid))
  const running = new Map(options.members.filter((entry) => shown.get(entry.pid) === entry.startedAt).map((entry) => [entry.pid, entry.startedAt]))
  const gone = new Map([...record].filter(([pid]) => options.late.has(pid) && !shown.has(pid)))
  const held = new Map<number, string>()
  let weak = false
  const open = (entry: SupervisedProcess): boolean => !memberPids.has(entry.pid) && !running.has(entry.pid) && !elsewhere.has(entry.pid)
  const take = (entry: SupervisedProcess): void => {
    running.set(entry.pid, entry.startedAt)
    held.set(entry.pid, entry.startedAt)
  }
  for (const entry of reading) {
    if (!open(entry)) continue
    if (record.get(entry.pid) === entry.startedAt) take(entry)
    else if (options.markers.some((marker) => namesFolderHere(entry.commandLine ?? '', marker))) {
      take(entry)
      weak = true
    }
  }
  for (let grew = true; grew;) {
    grew = false
    for (const entry of reading) {
      if (!open(entry) || entry.parentPid === undefined) continue
      const parent = running.get(entry.parentPid) ?? gone.get(entry.parentPid)
      if (parent === undefined || BigInt(parent) > BigInt(entry.startedAt)) continue
      weak ||= !running.has(entry.parentPid)
      take(entry)
      grew = true
    }
  }
  return { held, weak }
}

// Whether a command line names the folder `marker` as a whole part of a path, whatever its case.
function namesFolderHere(commandLine: string, marker: string): boolean {
  const escaped = marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`[\\\\/]${escaped}(?=$|[\\\\/"'\\s])`, 'i').test(commandLine)
}

/** The profile folder a running browser was started with, read from its command line. */
export async function profileOf(pid: number): Promise<string> {
  const { stdout } = process.platform === 'win32' ? { stdout: await windowsCommandLines(`-Filter "ProcessId=${pid}"`) } : await promisify(execFile)('ps', ['-ww', '-o', 'command=', '-p', String(pid)])
  const match = /--user-data-dir=(\S+)/.exec(stdout)
  assert.ok(match?.[1] !== undefined, `pid ${pid} has no --user-data-dir`)
  return match[1]
}

/**
 * Lines of `ps` that mention a path, which every browser process carries in its command line. On Windows each line is
 * `<pid> 0 <command line>`, the 0 standing for a process group, which Windows does not have.
 */
export async function processesUsing(path: string): Promise<string[]> {
  // Windows lists a process that has ended while anything still holds it open; only a running one is in use.
  if (process.platform === 'win32') return (await windowsCommandLines('')).split(/\r?\n/).filter((line) => line.includes(path) && stillRunning(Number(line.trim().split(/\s+/)[0])))
  // Every process's whole command line: on a busy machine the table runs to megabytes, past execFile's default buffer.
  const { stdout } = await promisify(execFile)('ps', ['-axww', '-o', 'pid=,pgid=,command='], { maxBuffer: 256 * 1024 * 1024 })
  return stdout.split('\n').filter((line) => line.includes(path))
}

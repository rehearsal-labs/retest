import type { ChildProcess, ExecFileException } from 'node:child_process'
import type { TestContext } from 'node:test'
import type { RetestEvent } from '../../src/protocol/events.ts'
import type { RunResult, TestResult } from '../../src/protocol/result.ts'
import type { SupervisedProcess } from '../../src/shared/process-supervisor.ts'
import type { Timeouts } from '../../src/protocol/timeouts.ts'
import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { agentVariables } from '../../src/cli/agent-detection.ts'
import { locateSupervisor } from '../../src/cli/install/supervisor-locate.ts'
import { retestEventSchema } from '../../src/protocol/events.ts'
import { layoutMatchers } from '../../src/protocol/layout-checks.ts'
import { runResultSchema } from '../../src/protocol/result.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { childLogFile, eventsFile, resultFile, statesFolder } from '../../src/protocol/run-folder.ts'
import { parse, type Schema } from '../../src/protocol/schema.ts'
import { errorCode } from '../../src/shared/error-code.ts'
import { OwnedProcessGroup } from '../../src/shared/process-ownership.ts'
import { consoleHost } from '../../src/shared/process-supervisor.ts'
import { heldLaunches, holdLaunch, launchesHeldByJob, prepareOwnedLaunch } from '../../src/shared/process-system.ts'
import { readEvents as readInterruptedEvents } from '../../src/store/read-run-folder.ts'
import { npmCommand } from '../support/npm-command.ts'
import { tempFolder } from '../support/temp-folder.ts'
import { browserPath, groupExists, processesUsing, waitForGroupEnd } from './browser-harness.ts'
import { engineUnderTest, type TestEngine } from './engines.ts'

export const repositoryRoot: string = fileURLToPath(new URL('../../', import.meta.url))

/** Retest run from its source, the way `npm test` runs it. */
export const sourceCommand: readonly string[] = [
  process.execPath,
  '--conditions=retest-source',
  join(repositoryRoot, 'src/cli/main.ts'),
]

/** The example from the brief, run by most checks. */
export const exampleFile = 'examples/task.retest.ts'

/** A scenario file in `tests/fixtures/tests`, relative to the repository root. */
export function scenario(name: string): string {
  return `tests/fixtures/tests/${name}.retest.ts`
}

// The budgets users get. A step that works ends as soon as the browser says it is done, so a budget costs a passing test
// nothing; it is only how long a step that never ends is given. Shorter ones failed tests on a busy CI machine whose
// steps were working, only slowly. A test whose subject is a budget running out gives that budget itself.
const runBudgets: Timeouts = { ...defaultTimeouts }

/** The budgets users get, as `--timeouts`, with some replaced. */
export function budgets(overrides: Partial<Timeouts> = {}): string {
  return Object.entries({ ...runBudgets, ...overrides })
    .map(([name, milliseconds]) => `${name}=${milliseconds}`)
    .join(',')
}

/** Waits for a fixture's state, looking every few milliseconds, and fails after `timeoutMs`. */
export async function waitFor(what: string, condition: () => boolean, timeoutMs = 10_000): Promise<void> {
  const end = performance.now() + timeoutMs
  while (!condition()) {
    if (performance.now() > end) assert.fail(`${what} did not happen within ${timeoutMs} ms`)
    await delay(10)
  }
}

export type Exit = { code: number | null; signal: NodeJS.Signals | null }

/**
 * How a command `RetestProcess.killOutright` ended exits: by SIGKILL on macOS and Linux. Windows has no signal to kill
 * with; retest-supervisor's terminate ends the process with its exit code for an ended process, 137, as a shell reports
 * a SIGKILL, and Node reports no signal for a process it did not end through its own handle.
 */
export const killedExit: Exit = process.platform === 'win32' ? { code: 137, signal: null } : { code: null, signal: 'SIGKILL' }

const sigkilled: Exit = { code: null, signal: 'SIGKILL' }

/**
 * Whether a run was killed outright, as observed: the system reported SIGKILL, which on Windows it does for a kill
 * through Node's own handle; or, on Windows, this harness ended it with `killOutright` and it exited 137, as that ends
 * one. The code alone is never taken for a kill: the harness's record of the kill goes with it.
 */
export function wasKilledOutright(run: { readonly exit: Exit; readonly killedOutright?: boolean }): boolean {
  return isDeepStrictEqual(run.exit, sigkilled) || (run.killedOutright === true && isDeepStrictEqual(run.exit, killedExit))
}

export type EventType = RetestEvent['type']
export type EventOf<Type extends EventType> = Extract<RetestEvent, { type: Type }>

const profilePrefix = 'retest-profile-'
const retestPrefix = 'retest-'
const releaseWaitMs = 5000

/** A temporary folder removed after the test, even when it fails, under the test process's own root. */
export async function scratchFolder(t: TestContext, prefix = 'retest-cli-'): Promise<string> {
  const folder = tempFolder(prefix)
  // On Windows a file in the folder can still be held for a moment after the command and what it started have ended,
  // and refuses removal meanwhile (EBUSY). Everywhere, a test's process left by a run killed outright writes Node's
  // compile cache into the folder as it exits, which can land while the folder is removed (ENOTEMPTY, seen on macOS).
  // The removal is asked again then.
  t.after(() => rm(folder, { recursive: true, force: true, maxRetries: 10 }))
  return folder
}

export type StartOptions = {
  args: readonly string[]
  /** Default: the repository root. */
  cwd?: string
  /** What runs before the arguments. Default: Retest from source. */
  command?: readonly string[]
  /** The folder Retest gets as TMPDIR, where its browser profiles go. Default: a new one. */
  tmp?: string
  env?: Readonly<Record<string, string>>
}

/**
 * One `retest` command, started as the leader of its own process group with a temporary folder of its
 * own, so that every process and profile it leaves can be found afterwards. Only the command itself and the
 * processes the process table shows it launched are ever signalled, each checked against its record first.
 */
export class RetestProcess {
  readonly pid: number
  readonly tmp: string
  readonly exited: Promise<Exit>
  readonly #child: ChildProcess
  /** The command and every process recorded beneath it while it ran, as the runner records the browsers it launches. */
  #ownership: OwnedProcessGroup | undefined
  readonly #startedAt = performance.now()
  /** Each browser and app server process group the command reported, with what it is, for a failure that names it. */
  readonly #groups = new Map<number, string>()
  readonly #waiters = new Set<() => void>()
  readonly #printed: RetestEvent[] = []
  #stdout = ''
  #partialLine = ''
  #stderr = ''
  #durationMs: number | undefined
  // On Windows, the job this harness holds the command in, which holds everything the command starts, its own jobs
  // nested inside; and what that job held besides the command as the command printed the end of its run.
  readonly #held: string | undefined
  #atRunEnd: { readonly commandRunning: boolean; readonly others: readonly SupervisedProcess[] } | undefined
  #killedOutright = false

  private constructor(child: ChildProcess, tmp: string) {
    const { pid } = child
    assert.ok(pid !== undefined, 'retest did not start')
    this.pid = pid
    this.tmp = tmp
    this.#child = child
    if (launchesHeldByJob) {
      assert.deepEqual(holdLaunch(child).capture(), [], 'this harness holds the command it starts')
      this.#held = heldLaunches()?.launchOf(pid)?.job
    }
    child.stdout?.setEncoding('utf8').on('data', (text: string) => this.#read(text))
    child.stderr?.setEncoding('utf8').on('data', (text: string) => {
      this.#stderr += text
    })
    this.exited = new Promise((resolve) => {
      child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
        this.#durationMs = performance.now() - this.#startedAt
        this.#notify()
        resolve({ code, signal })
      })
    })
  }

  static async start(t: TestContext, options: StartOptions): Promise<RetestProcess> {
    const tmp = options.tmp ?? join(await scratchFolder(t), 'tmp')
    await mkdir(tmp, { recursive: true })
    const [executable = process.execPath, ...leading] = options.command ?? sourceCommand
    if (launchesHeldByJob) prepareOwnedLaunch()
    // On Windows the command runs on a console of its own with no window, which Ctrl+C and Ctrl+Break can be pressed on.
    const child = spawn(executable, [...leading, ...options.args], {
      cwd: options.cwd ?? repositoryRoot,
      env: environment(tmp, options.env ?? {}),
      detached: !launchesHeldByJob,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const retest = new RetestProcess(child, tmp)
    t.after(() => retest.#release(t))
    return retest
  }

  get stdout(): string {
    return this.#stdout
  }

  get stderr(): string {
    return this.#stderr
  }

  /** Milliseconds from start to exit. */
  get durationMs(): number {
    assert.ok(this.#durationMs !== undefined, 'retest is still running')
    return this.#durationMs
  }

  /**
   * Sends a signal to the retest process alone, not to its children. Windows has signals for no process: there SIGINT is
   * Ctrl+C and SIGTERM is Ctrl+Break, each pressed on the command's own console, which a person stops a console program
   * with, and any other signal ends the command outright, as `taskkill /F` does. Ctrl+C reaches a command only while it
   * has Ctrl+C turned on, which a command started from a service, as an SSH session or a CI step is, inherits turned off.
   */
  signal(signal: NodeJS.Signals): void {
    sendStop(this.#child, signal)
  }

  /**
   * Ends the command outright, as a crash would, and records that this harness did. On macOS and Linux it is SIGKILL
   * through the command's own handle. On Windows it is retest-supervisor's terminate, in the job this harness holds the
   * command in, which ends the process only while it is the one that started then, and answers that it did.
   */
  killOutright(): void {
    const supervisor = heldLaunches()?.supervisor
    if (this.#held === undefined || supervisor === undefined) {
      this.#killedOutright = true
      this.#child.kill('SIGKILL')
      return
    }
    const running = supervisor.process(this.pid).process
    assert.ok(running !== undefined, `retest ${this.pid} is running as this harness kills it`)
    assert.equal(supervisor.terminate(this.#held, this.pid, running.startedAt), 'terminated', 'retest-supervisor ended the command')
    this.#killedOutright = true
  }

  /** Whether `killOutright` ended the command. */
  get killedOutright(): boolean {
    return this.#killedOutright
  }

  /** Stops reading stdout, as a reader that went away would. */
  closeStdout(): void {
    this.#child.stdout?.destroy()
  }

  /** Stops reading stderr, as a reader that went away would. */
  closeStderr(): void {
    this.#child.stderr?.destroy()
  }

  /**
   * A browser or app server process group this command reported, so the harness can check that it ended, and end it
   * if it is still there after the test. The reported pid alone is never signalled: while the command runs, a process
   * it launched is its child in the process table, which is what records it as the command's own.
   */
  ownGroup(pid: number, what: string = this.#groups.get(pid) ?? 'a process group the run reported'): void {
    this.#groups.set(pid, what)
    this.#recordLaunched()
  }

  /**
   * On Windows, every process the job this harness holds the command in holds now, the command included: everything
   * the command started and has not ended. Empty elsewhere.
   */
  heldNow(): readonly SupervisedProcess[] {
    const supervisor = heldLaunches()?.supervisor
    if (this.#held === undefined || supervisor === undefined) return []
    try {
      return supervisor.members(this.#held)
    } catch {
      // A job nothing holds any more holds no process.
      return []
    }
  }

  /**
   * On Windows, what the command's job held besides the command, its own questions to retest-supervisor and console
   * hosts as the command printed the `run.finished` of the last run it had started, read before the command ended,
   * while its own job could still hide nothing; and whether the command was still running then. Undefined elsewhere, or
   * before the end of every run was printed.
   */
  get heldAtRunEnd(): { readonly commandRunning: boolean; readonly others: readonly SupervisedProcess[] } | undefined {
    return this.#atRunEnd
  }

  /** Resolves with the first event of this type on stdout, as the JSONL reporter prints it. */
  waitForEvent<Type extends EventType>(type: Type, matches: (event: EventOf<Type>) => boolean = () => true): Promise<EventOf<Type>> {
    const { promise, resolve, reject } = Promise.withResolvers<EventOf<Type>>()
    const check = (): void => {
      const found = eventsOf(this.#printed, type).find(matches)
      if (found !== undefined) {
        this.#waiters.delete(check)
        resolve(found)
      } else if (this.#durationMs !== undefined) {
        this.#waiters.delete(check)
        reject(new Error(`retest exited without printing ${type}. ${this.#endingSaid()} stderr:\n${this.#stderr}`))
      }
    }
    this.#waiters.add(check)
    check()
    return promise
  }

  // Keeps each whole stdout line that is an event, and the process groups they report.
  #read(text: string): void {
    this.#stdout += text
    const lines = `${this.#partialLine}${text}`.split('\n')
    this.#partialLine = lines.pop() ?? ''
    for (const line of lines) {
      const parsed = parse(retestEventSchema, parseJson(line))
      if (!parsed.ok) continue
      this.#printed.push(parsed.value)
      if (parsed.value.type === 'run.finished' && this.#held !== undefined && this.#atRunEnd === undefined && this.#everyRunFinished()) this.#atRunEnd = this.#readAtRunEnd()
      for (const { pid, what } of reportedProcesses([parsed.value])) this.ownGroup(pid, what)
    }
    this.#notify()
  }

  #notify(): void {
    for (const check of [...this.#waiters]) check()
  }

  // What the run printed about its own end, for a failure that has only stdout to go on: the JSONL reporter writes
  // nothing to stderr.
  #endingSaid(): string {
    const finished = eventsOf(this.#printed, 'run.finished')[0]
    if (finished === undefined) return 'It printed no run.finished.'
    const failed = eventsOf(this.#printed, 'test.finished').flatMap((event) => event.failure === undefined ? [] : [`${event.testId}: ${event.failure.class} ${event.failure.message}`])
    return `Its run.finished: ${JSON.stringify({ status: finished.status, exitCode: finished.exitCode, failure: finished.failure })}.${failed.length === 0 ? '' : ` Its failed tests: ${failed.join('; ')}.`}`
  }

  // A host may hold several runs at once, each printing its own events; until the last of them has ended, what the
  // command's job holds includes the processes of a run still going.
  #everyRunFinished(): boolean {
    const finished = new Set(eventsOf(this.#printed, 'run.finished').map((event) => event.runId))
    return eventsOf(this.#printed, 'run.started').every((event) => finished.has(event.runId))
  }

  #readAtRunEnd(): { readonly commandRunning: boolean; readonly others: readonly SupervisedProcess[] } {
    const held = this.heldNow()
    // The command's own: a question it is asking retest-supervisor. A console host, the command's or one beside a test
    // file's process that has just ended, is its console's programs' own, as the run's end reads it.
    const asking = (entry: SupervisedProcess): boolean => entry.parentPid === this.pid && entry.image?.toLowerCase().endsWith('\\retest-supervisor.exe') === true
    return { commandRunning: held.some((entry) => entry.pid === this.pid), others: held.filter((entry) => entry.pid !== this.pid && !asking(entry) && !consoleHost(entry)) }
  }

  // On Windows, each process the job this harness holds the command in still holds once the command has ended, given
  // `timeoutMs` to go: something the command's own job did not hold, since that job ended everything it held with the
  // command. Named by pid and executable, without command lines.
  async #heldLeft(timeoutMs: number): Promise<string[]> {
    const end = performance.now() + timeoutMs
    let held = this.heldNow()
    while (held.length > 0 && performance.now() < end) {
      await delay(50)
      held = this.heldNow()
    }
    return held.map((entry) => `Process ${entry.pid} (${entry.image ?? 'unnamed'}), started under the command, is still running after the test.`)
  }

  // Records the command and what it has launched since the last record, only while Node has not reaped it, so its pid
  // cannot yet belong to anything else. The command is first recorded once it reports something, by when a launcher
  // such as `/usr/bin/env` has long been replaced by the program the record must hold.
  #recordLaunched(): void {
    // Windows has no `ps` to record from. There the command's own job holds what it launched and ends it with the
    // command, which `#release` ends through its own handle.
    if (process.platform === 'win32') return
    if (this.#child.exitCode !== null || this.#child.signalCode !== null) return
    this.#ownership ??= new OwnedProcessGroup(this.pid)
    this.#ownership.capture()
  }

  // The last resort after a failed assertion. A command still running is ended through its own handle, which never
  // names a reaped pid, once what it launched is recorded; then each recorded process still there is ended after its
  // identity is checked again. Anything of the run left after that was not this harness's to end, and fails the test.
  // node:test keeps only the test's own failure when its body failed too, so what is left is also written as a
  // diagnostic of the test and to stderr first, where it survives.
  async #release(t: TestContext): Promise<void> {
    if (this.#durationMs === undefined) {
      this.#recordLaunched()
      this.#child.kill('SIGKILL')
    }
    const ownership = this.#ownership
    const report = ownership?.remains() === true ? ownership.signalReport('SIGKILL') : { problems: [], identityRefusals: [] }
    const left = this.#held === undefined ? await groupsLeft(new Map([[this.pid, 'the command with its test file processes'], ...this.#groups]), releaseWaitMs) : await this.#heldLeft(releaseWaitMs)
    if (left.length === 0) return
    const message = [...left, 'The harness ends only what it recorded beneath the command, each process checked against its record.', ...report.problems, ...report.identityRefusals].join('\n')
    t.diagnostic(message)
    process.stderr.write(`${message}\n`)
    assert.fail(message)
  }
}

type ReportedProcess = { pid: number; what: string }

// A browser and a server the run started each lead a process group of their own.
function reportedProcesses(events: readonly RetestEvent[]): ReportedProcess[] {
  return events.flatMap((event): ReportedProcess[] => {
    if (event.type === 'browser.started') return [{ pid: event.pid, what: `the ${event.product} browser${event.app === undefined ? '' : ` of ${event.app}`} the run reported` }]
    if (event.type === 'app.started') return [{ pid: event.pid, what: `the server of ${event.app} the run reported` }]
    return []
  })
}

function reportedGroups(events: readonly RetestEvent[]): number[] {
  return reportedProcesses(events).map((reported) => reported.pid)
}

// Each group still there after `timeoutMs`, named with the pid and executable name of every process in it. Command
// lines are left out, since an app server's may carry what its config passed it.
async function groupsLeft(groups: ReadonlyMap<number, string>, timeoutMs: number): Promise<string[]> {
  const end = performance.now() + timeoutMs
  const left: string[] = []
  for (const [group, what] of groups) {
    while (groupExists(group) && performance.now() < end) await delay(20)
    if (!groupExists(group)) continue
    // Windows has neither process groups nor `ps`; a command this harness holds is read from its job instead
    // (`#heldLeft`), and a group named here is one process.
    if (process.platform === 'win32') {
      left.push(`Process ${group}, ${what}, is still there after the test.`)
      continue
    }
    const listed = await runProgram('/bin/ps', ['-ax', '-o', 'pid=,pgid=,comm='], repositoryRoot)
    const members = listed.stdout.split('\n').map((line) => line.trim().split(/\s+/)).filter(([, pgid]) => pgid === String(group))
    const named = members.map(([pid, , ...name]) => `${pid} ${name.join(' ')}`).join(', ')
    left.push(`Process group ${group}, ${what}, is still there after the test: ${named}.`)
  }
  return left
}

function environment(tmp: string, extra: Readonly<Record<string, string>>): NodeJS.ProcessEnv {
  // Node's tmpdir() reads TMPDIR on macOS and Linux and TEMP and TMP on Windows; the command gets its folder as each.
  const env: NodeJS.ProcessEnv = { ...environmentOutsideJob(), TMPDIR: tmp, ...(process.platform === 'win32' ? { TEMP: tmp, TMP: tmp } : {}), ...supervisorNamed() }
  for (const name of agentVariables) delete env[name]
  return { ...env, ...extra }
}

// The variables a GitHub Actions job sets that make `retest run` print annotations and add a table to the job's
// summary. A check that tests that output names them itself, with a summary file of its own.
const jobVariables = ['GITHUB_ACTIONS', 'GITHUB_STEP_SUMMARY', 'GITHUB_WORKSPACE']

/**
 * This process's environment without the variables of the GitHub Actions job running the checks, for each Retest
 * command a check starts. A run in a CI job then prints no annotation and writes nothing into the job's summary.
 *
 * @example spawn(executable, args, { env: { ...environmentOutsideJob(), TMPDIR: tmp } })
 */
export function environmentOutsideJob(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  for (const name of jobVariables) delete env[name]
  return env
}

// On Windows every process Retest starts goes through retest-supervisor, which the CLI finds from
// RETEST_SUPERVISOR_BINARY or else in the cache under LOCALAPPDATA. A check that gives the CLI under test a home of its
// own gives it a LOCALAPPDATA with no supervisor in it, so the one this harness finds is named to the CLI by its path; a
// check can still name another, or none, in its own variables. Where none is found the CLI says how to install one.
let supervisorFound: Record<string, string> | undefined

function supervisorNamed(): Record<string, string> {
  if (process.platform !== 'win32') return {}
  if (supervisorFound !== undefined) return supervisorFound
  try {
    supervisorFound = { RETEST_SUPERVISOR_BINARY: locateSupervisor(process.env).command }
  } catch {
    supervisorFound = {}
  }
  return supervisorFound
}

export type RunRequest = {
  files: readonly string[]
  baseUrl?: string
  /** Such as `action=500,test=3000`. Default: `budgets()`. `false` preserves the project configuration. */
  timeouts?: string | false
  /** Default: the test browser. `false` runs from the config in `cwd`, without `--browser`. */
  browser?: string | false
  /** Default: jsonl, so stdout can be read as events. `html` writes `report.html`, `junit` writes `junit.xml`. */
  reporter?: 'jsonl' | 'human' | 'agent' | 'html' | 'junit'
  args?: readonly string[]
} & Omit<StartOptions, 'args'>

export type StartedRun = { retest: RetestProcess; output: string }

/**
 * Sends a signal to a command this test started through the seam (`prepareOwnedLaunch`, then `holdLaunch`) on a console
 * of its own (`windowsHide`), as `RetestProcess` starts one. On Windows SIGINT is Ctrl+C and SIGTERM is Ctrl+Break,
 * pressed on that console, and any other signal ends the command outright; elsewhere it is the signal itself.
 *
 * @example sendStop(retest, 'SIGTERM')
 */
export function sendStop(child: ChildProcess, signal: NodeJS.Signals): void {
  const supervisor = heldLaunches()?.supervisor
  const { pid } = child
  const job = pid === undefined ? undefined : heldLaunches()?.launchOf(pid)?.job
  if (pid === undefined || job === undefined || supervisor === undefined || (signal !== 'SIGINT' && signal !== 'SIGTERM')) {
    child.kill(signal)
    return
  }
  supervisor.interrupt(job, { pid, key: signal === 'SIGINT' ? 'c' : 'break' })
}

/** Starts `retest run` with a new output folder. */
export async function startRun(t: TestContext, request: RunRequest): Promise<StartedRun> {
  const folder = await scratchFolder(t)
  const output = join(folder, 'run')
  // A run on the test browser runs, on another engine, from a config whose one app is that engine's target.
  const engine = engineUnderTest()
  const engineConfig = request.browser === undefined && engine.name !== 'chromium' ? await writeEngineConfig(join(folder, 'engine'), engine) : undefined
  const browser = engineConfig === undefined ? (request.browser ?? browserPath()) : false
  const args = [
    'run',
    ...request.files,
    ...(browser === false ? [] : ['--browser', browser]),
    ...(engineConfig === undefined ? [] : ['--config', engineConfig]),
    '--reporter',
    request.reporter ?? 'jsonl',
    '--output',
    output,
    ...(request.timeouts === false ? [] : ['--timeouts', request.timeouts ?? budgets()]),
    ...(request.baseUrl === undefined ? [] : ['--base-url', request.baseUrl]),
    ...(request.args ?? []),
  ]
  const env = { ...engine.environment, ...(request.env ?? {}) }
  const retest = await RetestProcess.start(t, { ...request, args, env, tmp: request.tmp ?? join(folder, 'tmp') })
  return { retest, output }
}

/** A config whose one app, `web`, is the engine's target, in a folder that resolves Retest by its package name. */
async function writeEngineConfig(folder: string, engine: TestEngine): Promise<string> {
  const file = join(folder, 'retest.config.ts')
  await writeFiles(folder, { 'retest.config.ts': `import { defineConfig } from 'retest'\n\nexport default defineConfig({ apps: { web: ${engine.target()} } })\n` })
  await linkPackage(folder, 'retest', repositoryRoot)
  return file
}

export type FinishedRun = {
  exit: Exit
  stdout: string
  stderr: string
  durationMs: number
  output: string
  /** Validated `events.jsonl`; only a confirmed killed run may omit a torn final line. Empty before the folder exists. */
  events: RetestEvent[]
  /** `result.json`, validated, when the run wrote it. */
  result: RunResult | undefined
  /** Whether this harness ended the command with `RetestProcess.killOutright`. */
  killedOutright?: boolean
}

/** Waits for the run to end, reads its folder, and checks that it left no process, profile, server or state behind. */
export async function finishRun(started: StartedRun): Promise<FinishedRun> {
  const run = await readFinishedRun(started)
  await assertReleased(started.retest, run.events, started.output)
  return run
}

/** Starts a run and finishes it. */
export async function runRetest(t: TestContext, request: RunRequest): Promise<FinishedRun> {
  return finishRun(await startRun(t, request))
}

/**
 * Waits for the run to end and reads its folder, without checking what it left behind. Every passed assertion must
 * say who judged it (`assertJudged`).
 */
export async function readFinishedRun({ retest, output }: StartedRun): Promise<FinishedRun> {
  const exit = await retest.exited
  const hasResult = existsSync(join(output, resultFile))
  const { killedOutright } = retest
  const read = wasKilledOutright({ exit, killedOutright }) && !hasResult ? readKilledEvents : readEvents
  const events = existsSync(join(output, eventsFile)) ? read(readFileSync(join(output, eventsFile), 'utf8')) : []
  for (const { pid, what } of reportedProcesses(events)) retest.ownGroup(pid, what)
  assertJudged(events)
  const result = hasResult ? readResult(readFileSync(join(output, resultFile), 'utf8')) : undefined
  const { stdout, stderr, durationMs } = retest
  return { exit, stdout, stderr, durationMs, output, events, result, killedOutright }
}

/**
 * Checks who judged each passed assertion. A locator assertion is judged by the parent, on the look it names: an
 * `observation` the parent wrote earlier in the same attempt, for the same app and locator. A page assertion is judged
 * by the parent on a look at the page, which has no event of its own, so it names a look and records the page. A layout
 * assertion is judged by the parent on a layout look, which has no event of its own either, so it names that look and
 * records what it measured. A screenshot assertion is judged by the parent on a picture it took, which has no event
 * of its own either, so it names that look and records the picture. A value assertion's pass is the test process's
 * claim, and names no look.
 */
export function assertJudged(events: readonly RetestEvent[]): void {
  for (const [index, event] of events.entries()) {
    if (event.type !== 'assertion.passed') continue
    const passed = `assertion.passed ${event.matcher} at sequence ${event.sequence}`
    if (layoutMatchers.some((matcher) => event.matcher === matcher || event.matcher === `not.${matcher}`)) {
      assert.equal(event.judgedBy, 'parent', `${passed} was judged by the parent`)
      assert.match(event.observationId ?? '', /^o\d+$/, `${passed} names the layout look it rested on`)
      assert.ok(event.layout !== undefined, `${passed} records what that look measured`)
      continue
    }
    if (event.matcher === 'toHaveScreenshot') {
      assert.equal(event.judgedBy, 'parent', `${passed} was judged by the parent`)
      assert.match(event.observationId ?? '', /^o\d+$/, `${passed} names the picture it rested on`)
      assert.equal(event.screenshot?.settled, true, `${passed} records a picture that settled`)
      continue
    }
    if (event.locator === undefined && /^(not\.)?toHave(URL|Title)$/.test(event.matcher)) {
      assert.equal(event.judgedBy, 'parent', `${passed} was judged by the parent`)
      assert.match(event.observationId ?? '', /^o\d+$/, `${passed} names the look it rested on`)
      assert.ok(event.pageUrl !== undefined, `${passed} records the page it read`)
      continue
    }
    if (event.locator === undefined) {
      assert.deepEqual([event.judgedBy, event.observationId], ['child', undefined], `${passed} is the test process's claim`)
      continue
    }
    assert.equal(event.judgedBy, 'parent', `${passed} was judged by the parent`)
    const look = eventsOf(events.slice(0, index), 'observation').find(
      (earlier) => earlier.attemptId === event.attemptId && earlier.observationId === event.observationId,
    )
    assert.ok(look !== undefined, `${passed} names ${event.observationId}, a look the parent wrote earlier in its attempt`)
    assert.deepEqual([look.origin, look.session, look.locator], ['parent', event.session, event.locator], `${passed} rests on a look at its own locator`)
  }
}

/**
 * Checks that nothing the command started is left: no process in its own group (the test file processes), no
 * browser or app server process group it reported, nothing of Retest's in its temporary folder, such as a
 * browser profile, no process using that folder and, given the run folder, no saved sign-in state.
 */
export async function assertReleased(retest: RetestProcess, events: readonly RetestEvent[], output?: string): Promise<void> {
  await waitForGroupEnd(retest.pid, releaseWaitMs)
  // On Windows the command's job, read as it printed the end of its run, holds nothing it started; and once it has
  // ended, nothing it started is left in the job this harness holds it in.
  const atRunEnd = retest.heldAtRunEnd
  if (atRunEnd?.commandRunning === true) assert.deepEqual(atRunEnd.others.map((entry) => `${entry.pid} ${entry.image ?? ''}`), [], 'nothing the command started was still running as its run ended')
  if (launchesHeldByJob) assert.deepEqual(retest.heldNow().filter((entry) => !consoleHost(entry)).map((entry) => `${entry.pid} ${entry.image ?? ''}`), [], 'nothing the command started is left once it has ended')
  assert.deepEqual(retestEntriesIn(retest.tmp), [], 'no browser profile or other Retest folder is left in the temporary folder')
  assert.deepEqual(await processesUsing(retest.tmp), [], 'no process uses the run temporary folder')
  for (const group of reportedGroups(events)) await waitForGroupEnd(group, releaseWaitMs)
  if (output !== undefined) assert.deepEqual(statesLeftIn(output), [], 'no saved sign-in state is left in the run folder')
}

/** The browser profiles a run of Retest made in a folder: its own, and on the Playwright driver Playwright's. */
export function profilesIn(folder: string): string[] {
  return readdirSync(folder).filter((name) => name.startsWith(profilePrefix) || (holdsPlaywrightProfile(join(folder, name))))
}

// On the Playwright driver a browser's profile is the folder Playwright makes for it, inside the folder of its launch,
// which is Retest's own (lane B10, D118); the launch's folder stands for the profile.
const launchFolder = /^retest-browser-\d+-[A-Za-z0-9]{6}$/
const playwrightProfile = /^playwright_(?:chromium|firefox|webkit)dev_profile-/

function holdsPlaywrightProfile(path: string): boolean {
  if (!launchFolder.test(basename(path))) return false
  try {
    return readdirSync(path).some((name) => playwrightProfile.test(name))
  } catch {
    return false
  }
}

/** Everything in a folder that Retest names as its own: browser profiles, and any other `retest-` folder or file. */
export function retestEntriesIn(folder: string): string[] {
  return readdirSync(folder).filter((name) => name.startsWith(retestPrefix))
}

/** The saved sign-in states a run folder still holds. A run deletes them when it ends. */
export function statesLeftIn(output: string): string[] {
  const folder = join(output, statesFolder)
  return existsSync(folder) ? readdirSync(folder, { recursive: true, encoding: 'utf8' }) : []
}

/** Every line of an events file, validated against the version 1 schema, in sequence order. */
export function readEvents(text: string): RetestEvent[] {
  const lines = text.split('\n')
  assert.equal(lines.pop(), '', 'the events end with a whole line')
  const events = lines.map((line, index) => parseLine(retestEventSchema, line, `event line ${index + 1}`))
  assert.deepEqual(
    events.map((event) => event.sequence),
    events.map((_event, index) => index),
    'events are numbered in order from 0',
  )
  assert.equal(new Set(events.map((event) => event.runId)).size <= 1, true, 'events come from one run')
  return events
}

// A fatal interruption can cut only the final write short; complete saved and delivered events remain contiguous.
function readKilledEvents(text: string): RetestEvent[] {
  const reading = readInterruptedEvents(text)
  assert.ok(reading.ok, `the killed event stream is readable: ${reading.ok ? '' : reading.problem}`)
  assert.deepEqual(
    reading.events.map((event) => event.sequence),
    reading.events.map((_event, index) => index),
    'killed events are numbered in order from 0',
  )
  return reading.events
}

/** A run result, validated against the version 1 schema. */
export function readResult(text: string): RunResult {
  return parseLine(runResultSchema, text, 'the run result')
}

/** The complete lines of a stream, without the one still being written. */
export function completeLines(text: string): string[] {
  const lines = text.split('\n')
  lines.pop()
  return lines
}

export function parseLine<T>(schema: Schema<T>, text: string, what: string): T {
  const json = parseJson(text)
  assert.notEqual(json, undefined, `${what} is JSON: ${text.slice(0, 200)}`)
  const parsed = parse(schema, json)
  assert.ok(parsed.ok, `${what} matches its schema: ${parsed.ok ? '' : JSON.stringify(parsed.issues)}`)
  return parsed.value
}

function parseJson(text: string): unknown {
  try {
    const value: unknown = JSON.parse(text)
    return value
  } catch {
    return undefined
  }
}

export function eventsOf<Type extends EventType>(events: readonly RetestEvent[], type: Type): EventOf<Type>[] {
  return events.filter((event): event is EventOf<Type> => event.type === type)
}

/** The one event of a type. */
export function onlyEvent<Type extends EventType>(events: readonly RetestEvent[], type: Type): EventOf<Type> {
  const found = eventsOf(events, type)
  assert.equal(found.length, 1, `one ${type} event`)
  const [event] = found
  assert.ok(event !== undefined)
  return event
}

/** The run result, which every run that reached its end writes. */
export function resultOf(run: FinishedRun): RunResult {
  assert.ok(run.result !== undefined, `the run wrote ${resultFile}. stderr:\n${run.stderr}`)
  return run.result
}

/** The result of the test with this name. */
export function testNamed(run: FinishedRun, name: string): TestResult {
  const found = resultOf(run)
  const test = found.files.flatMap((file) => file.tests).find((candidate) => candidate.name === name)
  assert.ok(test !== undefined, `a test named ${JSON.stringify(name)} is in the result`)
  return test
}

/** The only test in the run. */
export function onlyTest(run: FinishedRun): TestResult {
  const tests = resultOf(run).files.flatMap((file) => file.tests)
  assert.equal(tests.length, 1, 'the run has one test')
  const [test] = tests
  assert.ok(test !== undefined)
  return test
}

/** What a test file's process printed, from the run folder. */
export function childLog(run: FinishedRun, file: string): string {
  return readFileSync(join(run.output, childLogFile(file)), 'utf8')
}

/** What a test file's process printed, from a run folder, or nothing when it printed nothing and so left no log. */
export function childLogIfAny(run: Pick<FinishedRun, 'output'>, file: string): string {
  const path = join(run.output, childLogFile(file))
  return existsSync(path) ? readFileSync(path, 'utf8') : ''
}

/**
 * Prints a test file's process log as a diagnostic when it says the process, after it had finished, ended badly or was
 * ended by Retest for not exiting in time, which fails nothing, so a run's output shows that it happened and what the
 * process wrote as it ended. Nothing is asserted: both happen on Windows only now and then.
 */
export function showEndingAfterFinishing(t: TestContext, run: Pick<FinishedRun, 'output'>, file: string): void {
  const log = childLogIfAny(run, file)
  if (log.includes('had finished its work')) t.diagnostic(`The process log of ${file}:\n${log}`)
}

/** The process ids a test file printed as `pid <n>`. */
export function printedPids(text: string): number[] {
  return [...text.matchAll(/pid (\d+)/g)].map((match) => Number(match[1]))
}

/** Whether a process this suite started is still there. */
export function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (errorCode(error) === 'ESRCH') return false
    throw error
  }
}

/** Whether a browser has ended: its main process, and on macOS and Linux every process of the group it leads. */
export function browserGone(pid: number): boolean {
  if (isRunning(pid)) return false
  if (process.platform === 'win32') return true
  try {
    process.kill(-pid, 0)
    return false
  } catch (error) {
    return errorCode(error) === 'ESRCH'
  }
}

/** Starts `retest inspect` and returns the run result it prints with `--json`. */
export async function inspectJson(t: TestContext, output: string): Promise<{ exit: Exit; result: RunResult; stderr: string }> {
  const retest = await RetestProcess.start(t, { args: ['inspect', output, '--json'] })
  const exit = await retest.exited
  await assertReleased(retest, [])
  return { exit, result: readResult(retest.stdout), stderr: retest.stderr }
}

export type CommandRun = { exit: Exit; stdout: string; stderr: string }

/** Runs a `retest` command other than `run` to its end, and checks that it left nothing behind. */
export async function runCli(t: TestContext, args: readonly string[], options: Omit<StartOptions, 'args'> = {}): Promise<CommandRun> {
  const retest = await RetestProcess.start(t, { ...options, args })
  const exit = await retest.exited
  await assertReleased(retest, [])
  return { exit, stdout: retest.stdout, stderr: retest.stderr }
}

/** A host's run: what `finishRun` reads, and the result `runFiles` returned to the host, which it printed. */
export type HostRun = FinishedRun & { returned: RunResult }

export type HostRequest = {
  cwd: string
  /** The program and the arguments before the run folder, which comes last. */
  command: readonly string[]
  env?: Readonly<Record<string, string>>
}

/**
 * Starts a host's own program, one that calls `runFiles` itself, with a new run folder as its last argument, in its
 * own process group with its own temporary folder. Its stdout is the events its reporter received, as JSON lines, so
 * `waitForEvent` reads them as they arrive.
 */
export async function startHost(t: TestContext, request: HostRequest): Promise<StartedRun> {
  const output = join(await scratchFolder(t), 'run')
  const [executable = process.execPath, ...leading] = request.command
  const retest = await RetestProcess.start(t, { cwd: request.cwd, command: [executable], args: [...leading, output], env: request.env ?? {} })
  return { retest, output }
}

/** Runs a host's own program to its end, as `startHost` starts it and `finishHost` checks it. */
export async function runHost(t: TestContext, request: HostRequest): Promise<HostRun> {
  return finishHost(await startHost(t, request))
}

/**
 * Waits for a host's program to end. Besides what `finishRun` checks, stdout must be exactly the events its reporter
 * received, as JSON lines, and the result it printed on stderr as `result <json>` must be `result.json`.
 */
export async function finishHost(started: StartedRun): Promise<HostRun> {
  const run = await finishRun(started)
  assertStdoutIsEvents(run)
  const printed = /^result (.+)$/m.exec(run.stderr)?.[1]
  assert.ok(printed !== undefined, `the host printed the result runFiles returned. stderr:\n${run.stderr}`)
  const returned = parseLine(runResultSchema, printed, 'the result runFiles returned')
  assert.deepEqual(returned, resultOf(run), 'the result runFiles returned is result.json')
  assert.equal(run.exit.code, returned.exitCode, 'the host exits with the run exit code')
  return { ...run, returned }
}

export type HostScript = {
  /** The object `defineConfig` receives, as TypeScript source. */
  config: string
  files: readonly string[]
  /** More `RunOptions`, as TypeScript source, such as `hostChecks: { ... }`. */
  options?: string
}

/**
 * The source of a host's script, which imports Retest by its package name: it builds `config` in memory, validates
 * it under a label with no file behind it, resolves its secrets, and runs `files` from the project folder with short
 * budgets and `options`. Its reporter prints each event as a JSON line as it arrives, and at the end it prints the
 * result `runFiles` returned, as `runHost` reads them, and exits with the run's exit code.
 */
export function hostScript(script: HostScript): string {
  return `import type { Reporter } from 'retest/runner'
import { chrome, defineConfig, firefox, webkit } from 'retest'
import { resolveSecrets, runFiles, validateConfig } from 'retest/runner'

const outputDir = process.argv.at(-1) ?? ''
const loaded = validateConfig(defineConfig(${script.config}), \`\${process.cwd()}/host.config.ts\`)
if (!loaded.ok) throw new Error(loaded.failure.message)
const secrets = resolveSecrets(loaded.config, {})
if (!secrets.ok) throw new Error(secrets.failure.message)
const reporter: Reporter = {
  name: 'host',
  onEvent: (event) => void process.stdout.write(\`\${JSON.stringify(event)}\\n\`),
  onRunEnd: () => undefined,
}
const result = await runFiles(
  {
    files: ${JSON.stringify(script.files)},
    rootDir: process.cwd(),
    apps: { kind: 'config', config: loaded.config, secrets: secrets.secrets },
    timeouts: ${JSON.stringify(runBudgets)},
    outputDir,
    headless: true,
    signal: new AbortController().signal,
    ${script.options ?? ''}
  },
  [reporter],
)
process.stderr.write(\`result \${JSON.stringify(result)}\\n\`)
process.exitCode = result.exitCode
`
}

const defaultSecondBrowser = join(
  homedir(),
  'Library/Caches/ms-playwright/chromium-1243/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
)

/**
 * The second browser the milestone 2 checks run on, a plain Chromium build: `RETEST_TEST_SECOND_BROWSER`, or
 * Chrome for Testing where it was unpacked on the machine the checks were written on. Never skipped.
 */
export function secondBrowserPath(): string {
  const configured = process.env['RETEST_TEST_SECOND_BROWSER']
  if (configured) return configured
  if (existsSync(defaultSecondBrowser)) return defaultSecondBrowser
  throw new Error(`No second browser to test with: set RETEST_TEST_SECOND_BROWSER, or unpack Chrome for Testing at ${defaultSecondBrowser}`)
}

const versions = new Map<string, string>()

/**
 * The version a browser gives for itself with `--version`, such as `154.0.8037.92`, or on Windows, where Chrome prints
 * nothing for that switch, the version its executable file carries. It is read without Retest, so a check can hold
 * what Retest reports against it, whichever builds the machine has.
 */
export function browserVersion(executablePath: string): string {
  const known = versions.get(executablePath)
  if (known !== undefined) return known
  const printed = process.platform === 'win32'
    ? execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Item -LiteralPath '${executablePath.replaceAll("'", "''")}').VersionInfo.ProductVersion`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 })
    : execFileSync(executablePath, ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 })
  const version = /\b\d+\.\d+\.\d+\.\d+\b/.exec(printed)?.[0]
  assert.ok(version !== undefined, `${executablePath} --version printed no version: ${printed}`)
  versions.set(executablePath, version)
  return version
}

export type ProjectFiles = Readonly<Record<string, string>>

/**
 * A project outside the repository, removed after the test, whose files import Retest by its package name. The
 * name leads to this checkout, so a run from source loads its source.
 */
export async function writeProject(t: TestContext, files: ProjectFiles): Promise<string> {
  const root = await scratchFolder(t, 'retest-project-')
  await writeFiles(root, files)
  await linkPackage(root, 'retest', repositoryRoot)
  return root
}

/** Writes each file under `root`, making its folders. */
export async function writeFiles(root: string, files: ProjectFiles): Promise<void> {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true })
    await writeFile(join(root, path), text)
  }
}

/** Makes a package installed elsewhere visible in a project's `node_modules`, without installing anything. */
export async function linkPackage(root: string, name: string, target: string): Promise<void> {
  const link = join(root, 'node_modules', name)
  await mkdir(dirname(link), { recursive: true })
  await symlink(target, link, 'dir')
}

/** A `retest.config.ts` whose default export is `defineConfig(body)`, with every constructor imported. */
export function configSource(body: string): string {
  return `import { app, chrome, chromium, defineConfig, env } from 'retest'\n\nexport default defineConfig(${body})\n`
}

export type ProjectRunRequest = Omit<RunRequest, 'cwd' | 'browser' | 'files'> & { files?: readonly string[] }

/**
 * Runs a project from the config in its root, every test file under it unless `files` names some, and checks
 * that JSONL output is exactly the run's events, besides what `finishRun` checks.
 */
export async function runProject(t: TestContext, root: string, request: ProjectRunRequest = {}): Promise<FinishedRun> {
  const run = await runRetest(t, { ...request, files: request.files ?? [], cwd: root, browser: false })
  if ((request.reporter ?? 'jsonl') === 'jsonl') assertStdoutIsEvents(run)
  return run
}

/** Checks that stdout, as the JSONL reporter printed it, is every event of `events.jsonl`, each line valid. */
export function assertStdoutIsEvents(run: FinishedRun): void {
  assert.ok(run.stdout === '' || run.stdout.endsWith('\n'), 'stdout ends with a whole line')
  const printed = completeLines(run.stdout).map((line, index) => parseLine(retestEventSchema, line, `stdout line ${index + 1}`))
  assert.deepEqual(printed, run.events, 'stdout carries exactly the events in events.jsonl')
}

/** A killed reporter may stop delivering after a durable event, including midway through its final stdout line. */
export function assertKilledStdoutIsEventPrefix(run: FinishedRun): void {
  assert.ok(wasKilledOutright(run), `the runner was fatally killed, not ended with ${JSON.stringify(run.exit)}${run.killedOutright === true ? '' : ' by a kill this harness made'}`)
  assert.equal(run.result, undefined, 'the killed runner wrote no settled result')
  const printed = readKilledEvents(run.stdout)
  assert.deepEqual(printed, run.events.slice(0, printed.length), 'stdout carries an uninterrupted prefix of the saved events')
}

/** The results of the tests with this name, one for each variant that ran, in the order they ran. */
export function resultsNamed(run: FinishedRun, name: string): TestResult[] {
  const found = resultOf(run).files.flatMap((file) => file.tests).filter((test) => test.name === name)
  assert.ok(found.length > 0, `a test named ${JSON.stringify(name)} is in the result`)
  return found
}

/** The forms a secret could be written in: as it is, and as a URL or a form encodes it. */
function writtenForms(value: string): Buffer[] {
  return [...new Set([value, encodeURIComponent(value), value.replaceAll(' ', '+')])].map((form) => Buffer.from(form))
}

/** Every file under `folder` that holds `value` in any form it could be written in, as paths relative to it. */
export function filesHolding(folder: string, value: string): string[] {
  const forms = writtenForms(value)
  return readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter((path) => {
    const file = join(folder, path)
    if (!statSync(file).isFile()) return false
    const bytes = readFileSync(file)
    return forms.some((form) => bytes.includes(form))
  })
}

/** Whether `text` holds `value` in any form it could be written in. */
export function textHolds(text: string, value: string): boolean {
  const bytes = Buffer.from(text)
  return writtenForms(value).some((form) => bytes.includes(form))
}

/** A loopback port nothing listens on at the moment it is returned. */
export async function freePort(): Promise<number> {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  await new Promise<void>((resolve, reject) => server.close((error) => (error === undefined ? resolve() : reject(error))))
  return address.port
}

/** Whether an HTTP server answers at `url` within a second. */
export async function answersAt(url: string): Promise<boolean> {
  try {
    await fetch(url, { signal: AbortSignal.timeout(1000) })
    return true
  } catch {
    return false
  }
}

const appServerScript = join(repositoryRoot, 'tests/fixtures/app-server/cli.ts')

export type AppServerFlags = { delayMs?: number; neverListen?: boolean; ignoreTerm?: boolean; child?: boolean; printEnv?: string }

function appServerArgs(port: number, flags: AppServerFlags): string[] {
  return [
    appServerScript,
    '--port',
    String(port),
    ...(flags.delayMs === undefined ? [] : ['--delay-ms', String(flags.delayMs)]),
    ...(flags.neverListen === true ? ['--never-listen'] : []),
    ...(flags.ignoreTerm === true ? ['--ignore-term'] : []),
    ...(flags.child === true ? ['--child'] : []),
    ...(flags.printEnv === undefined ? [] : ['--print-env', flags.printEnv]),
  ]
}

/**
 * The shell command that starts `tests/fixtures/app-server` on `port`, for a config's `start.command`: quoted for `sh`, or on
 * Windows for `cmd.exe`, which runs an app's start command there and reads only double quotes.
 */
export function appServerCommand(port: number, flags: AppServerFlags = {}): string {
  const words = [process.execPath, ...appServerArgs(port, flags)]
  if (process.platform === 'win32') {
    for (const word of words) assert.ok(!word.includes('"'), `${word} holds a double quote, which cmd.exe has no way to quote`)
    return words.map((word) => `"${word}"`).join(' ')
  }
  return words.map((word) => `'${word.replaceAll("'", `'\\''`)}'`).join(' ')
}

/**
 * The lines of `ps` for `tests/fixtures/app-server` on `port`, and for the child process it starts with `--child`. The server's
 * command line names the port as `--port 4310`, or on Windows, where `appServerCommand` quotes every word for cmd.exe,
 * as `"--port" "4310"`; its child's, which Node quotes only where a word needs it, as `--port 4310` everywhere.
 */
export async function appServersOn(port: number): Promise<string[]> {
  const named = new RegExp(`(?:--port |"--port" ")${port}(?:"|\\s|$)`)
  return (await processesUsing('--port')).filter((line) => line.includes('app-server') && named.test(line))
}

/**
 * Starts `tests/fixtures/app-server` on `port` as a process group of this test's own, and waits until it listens.
 * It is killed after the test if it is still there, through the record this test made of its launch.
 */
export async function startAppServerFixture(t: TestContext, port: number): Promise<{ pid: number; url: string }> {
  // On Windows the server is held in a job of this test's own, which its record is read from; `ps` exists elsewhere.
  if (launchesHeldByJob) prepareOwnedLaunch()
  const child = spawn(process.execPath, appServerArgs(port, {}), { detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
  await once(child, 'spawn')
  const { pid } = child
  assert.ok(pid !== undefined, 'the app server did not start')
  const ownership = launchesHeldByJob ? holdLaunch(child) : new OwnedProcessGroup(pid)
  ownership.capture()
  t.after(() => {
    if (ownership.remains()) assert.deepEqual(ownership.signalReport('SIGKILL').problems, [], 'the app server this test started was ended')
  })
  let printed = ''
  child.stdout.setEncoding('utf8').on('data', (text: string) => {
    printed += text
  })
  const url = `http://127.0.0.1:${port}`
  await waitFor(`the app server listening on ${url}`, () => printed.includes(`listening on ${url}`))
  return { pid, url }
}

export type ProgramRun = { code: number; stdout: string; stderr: string }

/** Runs a program to its end and keeps what it printed. A program that could not run has a code of 1. */
export function runProgram(file: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv = process.env): Promise<ProgramRun> {
  return new Promise((resolve) => {
    execFile(file, args, { cwd, env, maxBuffer: 16 * 1024 * 1024 }, (error: ExecFileException | null, stdout, stderr) => {
      const code = error === null ? 0 : typeof error.code === 'number' ? error.code : 1
      resolve({ code, stdout, stderr })
    })
  })
}

/** Runs npm with `args` in `cwd`, as `npmCommand` starts it on this platform. */
export function runNpm(args: readonly string[], cwd: string, env: NodeJS.ProcessEnv = process.env): Promise<ProgramRun> {
  const [npm, ...before] = npmCommand(env)
  return runProgram(npm, [...before, ...args], cwd, env)
}

export function assertSucceeded(result: ProgramRun, what: string): void {
  assert.equal(result.code, 0, `${what} failed:\n${result.stdout}\n${result.stderr}`)
}

/** The two TypeScript compilers every type check runs on. */
export const compilers: Readonly<Record<string, string>> = {
  'TypeScript 6': join(repositoryRoot, 'node_modules/typescript/bin/tsc'),
  'TypeScript 7': join(repositoryRoot, 'node_modules/typescript-7/bin/tsc'),
}

/** Type-checks a project with one compiler. */
export function typecheck(compiler: string, project: string, tsconfig = 'tsconfig.json'): Promise<ProgramRun> {
  return runProgram(process.execPath, [compiler, '-p', tsconfig, '--pretty', 'false'], project)
}

export type Packed = { tarball: string; npmEnv: NodeJS.ProcessEnv; dependencies: Readonly<Record<string, string>> }

// Retest's dependency, playwright, and its own, playwright-core (D146): an install here never reaches the network, so
// each is packed from this checkout's node_modules and the project's overrides point the dependency at that tarball.
const packedDependencies = ['playwright-core', 'playwright'] as const

/**
 * Builds Retest and packs it into `folder`, with an npm cache of its own there, which keeps every install away
 * from the person's cache.
 */
export async function packRetest(folder: string): Promise<Packed> {
  const pack = join(folder, 'pack')
  await mkdir(pack, { recursive: true })
  const npmEnv = { ...process.env, npm_config_cache: join(folder, 'npm-cache'), npm_config_update_notifier: 'false' }
  assertSucceeded(await runNpm(['run', 'build'], repositoryRoot, npmEnv), 'npm run build')
  assertSucceeded(await runNpm(['pack', '--pack-destination', pack], repositoryRoot, npmEnv), 'npm pack')
  const [tarball, ...others] = readdirSync(pack)
  assert.ok(tarball !== undefined && others.length === 0, 'npm pack made one tarball')
  const dependencies: Record<string, string> = {}
  await mkdir(join(folder, 'dependencies'), { recursive: true })
  for (const name of packedDependencies) {
    const source = join(repositoryRoot, 'node_modules', name)
    const packed = await runNpm(['pack', '--ignore-scripts', '--pack-destination', join(folder, 'dependencies'), source], repositoryRoot, npmEnv)
    assertSucceeded(packed, `npm pack ${name}`)
    const file = packed.stdout.trim().split('\n').at(-1) ?? ''
    dependencies[name] = join(folder, 'dependencies', file)
  }
  return { tarball: join(pack, tarball), npmEnv, dependencies }
}

/**
 * The command that runs the Retest a project installed: its `node_modules/.bin/retest` on macOS and Linux. On Windows
 * npm writes that entry as a shell script and a batch file, and Node starts a batch file only through a shell, so the
 * package's own bin file runs under this Node, as the batch file runs it.
 *
 * @example const [retest, ...before] = installedRetest(project); runProgram(retest, [...before, 'init', '--yes'], project)
 */
export function installedRetest(project: string, platform: NodeJS.Platform = process.platform): [string, ...string[]] {
  if (platform !== 'win32') return [join(project, 'node_modules/.bin/retest')]
  const installed = join(project, 'node_modules', 'retest')
  const manifest: unknown = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'))
  const bin = typeof manifest === 'object' && manifest !== null && 'bin' in manifest && typeof manifest.bin === 'object' && manifest.bin !== null && 'retest' in manifest.bin ? manifest.bin.retest : undefined
  assert.ok(typeof bin === 'string', `${installed} names its retest bin`)
  return [process.execPath, join(installed, bin)]
}

/**
 * Installs the packed tarball into a project with no network. Retest's one dependency, `playwright`, and its own come
 * from tarballs of this checkout's, which the project's overrides point at, as an offline install takes them.
 */
export async function installPacked(project: string, packed: Packed): Promise<void> {
  await overrideDependencies(project, packed)
  const install = ['install', '--offline', '--no-audit', '--no-fund', packed.tarball]
  assertSucceeded(await runNpm(install, project, packed.npmEnv), 'npm install --offline')
}

// Points the project's overrides at the tarballs of Retest's dependencies, so an offline install takes them as npm would
// take them from the registry: beside Retest in node_modules, and listed by nothing of the project's own.
async function overrideDependencies(project: string, packed: Packed): Promise<void> {
  const path = join(project, 'package.json')
  const manifest: unknown = existsSync(path) ? JSON.parse(await readFile(path, 'utf8')) : {}
  assert.ok(typeof manifest === 'object' && manifest !== null, `${path} holds an object`)
  const overrides = Object.fromEntries(Object.entries(packed.dependencies).map(([name, tarball]) => [name, `file:${tarball}`]))
  await writeFile(path, `${JSON.stringify({ ...manifest, overrides }, null, 2)}\n`)
}

/**
 * Makes this checkout's Node types visible to a project, as `npm i -D @types/node` would, since installing them
 * would need the network. TypeScript follows the link, so their own dependencies resolve here too.
 */
export function linkNodeTypes(project: string): Promise<void> {
  return linkPackage(project, '@types/node', join(repositoryRoot, 'node_modules/@types/node'))
}

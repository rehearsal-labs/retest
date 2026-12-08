import type { ChildProcess } from 'node:child_process'
import type { Failure } from '../protocol/failures.ts'
import type { ChildMessage, ParentMessage } from '../protocol/messages.ts'
import type { ProcessExit } from '../shared/process-exit.ts'
import { fork } from 'node:child_process'
import { extname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { testProcessFlags } from '../loader/node.ts'
import { playwrightArgument } from '../loader/resolve.ts'
import { failure } from '../protocol/failures.ts'
import { childMessageSchema } from '../protocol/messages.ts'
import { parse } from '../protocol/schema.ts'
import { foldCase, withoutVariables } from '../shared/environment.ts'
import { holdOwnChild, prepareOwnedLaunch } from '../shared/process-system.ts'

/**
 * A message about the file or the test running in it. Errors outside any test, the `afterAll` hooks still due, and the
 * answer to a request to close, are kept by the process.
 */
export type TestFileMessage = Exclude<ChildMessage, { type: 'process-error' | 'after-all-due' | 'finished' }>

/** Everything a test file's process can tell the parent. Messages are validated before they arrive here. */
export type ProcessEvent =
  | { kind: 'message'; message: TestFileMessage }
  | { kind: 'invalid'; problem: string }
  | { kind: 'exit'; exit: ProcessExit }

/**
 * How a process ended once it was asked to close. `forced` means it had not ended within the grace
 * period and Retest killed it. `finished` means it said it had finished, after Retest asked it to close.
 */
export type ClosedProcess = { exit: ProcessExit; forced: boolean; finished: boolean }

/** What an `invalid` event says of a `finished` that came before Retest asked the process to close. */
export const unaskedFinished = 'finished came before Retest asked the process to close'

export type SpawnOptions = {
  /** The file is a Playwright test file: its imports of `@playwright/test` resolve to Retest's own subpath. */
  playwright?: boolean
  /** Receives the process's stdout and stderr. Without it, both are discarded. */
  onOutput?: (stream: 'stdout' | 'stderr', text: string) => void
  /** Environment variables the process must not see, such as the ones secrets are read from. */
  hiddenVariables?: readonly string[]
  /** The process's whole environment, in place of this process's own. The hidden variables are left out of it too. */
  environment?: Readonly<Record<string, string>>
}

/**
 * The environment a test file's process starts with: this process's, or `environment`, without the hidden variables. On
 * Windows NODE_COMPILE_CACHE is left out too: Node turns the compile cache on as it starts when that variable is set, and
 * the test file's process keeps the cache off there (`child.ts`).
 *
 * On Windows a process started with an environment that leaves out one of a few variables gets this process's value of
 * it from libuv (`copiedOnWindows`). So there each such variable that is hidden, or that `environment` leaves out, is
 * given empty: a hidden name stays hidden, and a given environment is the whole environment, as on every other system.
 * Windows' own folder (`SYSTEMROOT`, `WINDIR`, `SYSTEMDRIVE`) is the exception for a given environment, since a process
 * needs it to start; a hidden one is still given empty.
 *
 * @example testFileEnvironment({ environment: { NODE_COMPILE_CACHE: 'C:\\cache' } }, 'win32') // { PATH: '', TEMP: '', … }
 */
export function testFileEnvironment(options: Pick<SpawnOptions, 'environment' | 'hiddenVariables'>, platform: NodeJS.Platform = process.platform): Record<string, string | undefined> {
  const hidden = platform === 'win32' ? [...(options.hiddenVariables ?? []), 'NODE_COMPILE_CACHE'] : options.hiddenVariables
  const kept = withoutVariables(options.environment ?? process.env, hidden, platform)
  if (platform !== 'win32') return kept
  const named = new Set(Object.keys(kept).map(foldCase))
  const hiddenNames = new Set((options.hiddenVariables ?? []).map(foldCase))
  const emptied = copiedOnWindows.filter((name) => !named.has(name) && (hiddenNames.has(name) || (options.environment !== undefined && !windowsOwnFolder.has(name))))
  return { ...kept, ...Object.fromEntries(emptied.map((name) => [name, ''])) }
}

// The variables libuv copies from the parent into a Windows process whose environment leaves them out
// (`make_program_env` in libuv's src/win/process.c), in Windows' own case.
const copiedOnWindows = ['HOMEDRIVE', 'HOMEPATH', 'LOGONSERVER', 'PATH', 'SYSTEMDRIVE', 'SYSTEMROOT', 'TEMP', 'USERDOMAIN', 'USERNAME', 'USERPROFILE', 'WINDIR']

// Where Windows itself is: a process needs it to start.
const windowsOwnFolder: ReadonlySet<string> = new Set(['SYSTEMDRIVE', 'SYSTEMROOT', 'WINDIR'])

// The entry beside this module: child.ts when running from source, child.js once built.
const childEntry = fileURLToPath(new URL(`./child${extname(fileURLToPath(import.meta.url))}`, import.meta.url))

const liveChildren = new Set<ChildProcess>()
let exitHookInstalled = false

// How long after the process has exited its output is still read before its pipes are let go. A process a test
// started with the test file's own stdio, such as a server, holds the pipes open after the test file has gone, and
// `close` never comes while it does; nothing of the test file's own arrives that late.
const outputGraceMs = 1000

/**
 * The process one test file runs in. The parent owns it: it is killed when the run gives up on it, and,
 * as a last resort, when the parent process exits.
 */
export class TestFileProcess {
  readonly #child: ChildProcess
  readonly #closed: Promise<ProcessExit>
  readonly #errors: Failure[] = []
  #listener: ((event: ProcessEvent) => void) | undefined
  #exit: ProcessExit | undefined
  #killed = false
  #closeRequested = false
  #finished = false
  #afterAllDue: readonly string[] = []

  private constructor(child: ChildProcess) {
    this.#child = child
    const closed = Promise.withResolvers<ProcessExit>()
    this.#closed = closed.promise
    child.on('message', (raw: unknown) => this.#receive(raw))
    child.on('exit', (code, signal) => {
      this.#ended({ code, signal })
      const timer = setTimeout(() => {
        child.stdout?.destroy()
        child.stderr?.destroy()
        closed.resolve(this.#exit ?? { code, signal })
      }, outputGraceMs)
      timer.unref()
      void closed.promise.then(() => clearTimeout(timer))
    })
    // A process that never started emits only `error`.
    child.on('error', () => {
      if (child.pid === undefined) this.#ended({ code: null, signal: null })
    })
    // `close` comes after the last message and the last output.
    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      this.#ended({ code, signal })
      closed.resolve(this.#exit ?? { code, signal })
    })
  }

  /**
   * Starts a process for one test file, with the same export conditions as this one, Node's TypeScript transformer
   * and source maps, and this process's environment unless `environment` replaces it.
   */
  static spawn(options: SpawnOptions = {}): TestFileProcess {
    const output = options.onOutput
    // On Windows the runner is held before its first test file's process starts, and each one is held as a launch of
    // its own, so whatever a test starts below it is held too, and ends with Retest.
    prepareOwnedLaunch()
    const child = fork(childEntry, options.playwright === true ? [playwrightArgument] : [], {
      execArgv: [...conditionArguments(process.execArgv), ...testProcessFlags],
      env: testFileEnvironment(options),
      serialization: 'json',
      stdio: output === undefined ? ['ignore', 'ignore', 'ignore', 'ipc'] : ['ignore', 'pipe', 'pipe', 'ipc'],
      // On Windows a console of its own with no window, so a key pressed on Retest's console stops the run as Retest
      // decides, rather than each test file's process at once; Node ignores it elsewhere.
      windowsHide: true,
    })
    own(child)
    const holding = holdOwnChild(child)
    if (output !== undefined) {
      child.stdout?.setEncoding('utf8').on('data', (text: string) => output('stdout', text))
      child.stderr?.setEncoding('utf8').on('data', (text: string) => output('stderr', text))
    }
    const spawned = new TestFileProcess(child)
    for (const problem of holding) spawned.#errors.push(failure('setup_failed', `Retest could not hold the test file's process: ${problem}`))
    return spawned
  }

  get pid(): number | undefined {
    return this.#child.pid
  }

  get alive(): boolean {
    return this.#exit === undefined
  }

  /** How the process ended, once it has. */
  get exit(): ProcessExit | undefined {
    return this.#exit
  }

  /** Whether Retest killed the process. */
  get killed(): boolean {
    return this.#killed
  }

  /** Errors the process reported while no test was running, in order. All have arrived once it has closed. */
  get errors(): readonly Failure[] {
    return this.#errors
  }

  /** The blocks whose `afterAll` hooks have still to run in the process, as it last said. */
  get afterAllDue(): readonly string[] {
    return this.#afterAllDue
  }

  /** Resolves once the process has exited and its messages and output have all arrived. */
  get closed(): Promise<ProcessExit> {
    return this.#closed
  }

  /** Routes every later event to one listener, replacing the last. */
  listen(listener: ((event: ProcessEvent) => void) | undefined): void {
    this.#listener = listener
  }

  /** Sends a message if the process can still receive one. A process that is gone reports its exit instead. */
  send(message: ParentMessage): void {
    if (!this.#child.connected) return
    this.#child.send(message, (error: Error | null) => {
      if (error !== null && this.alive) this.#child.kill('SIGKILL')
    })
  }

  /** Kills the process at once and waits until it is gone. */
  kill(): Promise<ProcessExit> {
    if (this.alive) {
      this.#killed = true
      this.#child.kill('SIGKILL')
    }
    return this.#closed
  }

  /** Asks the process to finish, and kills it if it has not within `graceMs`. */
  async close(graceMs: number): Promise<ClosedProcess> {
    if (!this.alive) return { exit: await this.#closed, forced: false, finished: this.#finished }
    this.#closeRequested = true
    this.send({ type: 'close' })
    let forced = false
    const timer = setTimeout(() => {
      // A process that has exited and is only being read out needs no kill, and was not forced.
      if (!this.alive) return
      forced = true
      void this.kill()
    }, graceMs)
    try {
      const exit = await this.#closed
      return { exit, forced, finished: this.#finished }
    } finally {
      clearTimeout(timer)
    }
  }

  #receive(raw: unknown): void {
    const parsed = parse(childMessageSchema, raw)
    if (!parsed.ok) {
      this.#listener?.({ kind: 'invalid', problem: parsed.issues.map((issue) => `${issue.path} ${issue.message}`).join('; ') })
      return
    }
    const message = parsed.value
    if (message.type === 'process-error') this.#errors.push(message.failure)
    else if (message.type === 'finished') this.#finishedReceived()
    else if (message.type === 'after-all-due') this.#afterAllDue = message.blocks
    else this.#listener?.({ kind: 'message', message })
  }

  // Test code runs in this process and can send `finished` itself. That is harmless only because it counts after
  // Retest's own request to close, which comes once every test of the file has reported: all it can excuse then is how
  // the process ends. One that comes before the request is no answer to anything, so it is reported as a message Retest
  // could not read, never kept.
  #finishedReceived(): void {
    if (this.#closeRequested) this.#finished = true
    else this.#listener?.({ kind: 'invalid', problem: unaskedFinished })
  }

  #ended(exit: ProcessExit): void {
    if (this.#exit !== undefined) return
    this.#exit = exit
    liveChildren.delete(this.#child)
    this.#listener?.({ kind: 'exit', exit })
  }
}

/** Whether a process ended by itself with nothing wrong. */
export function endedCleanly(exit: ProcessExit): boolean {
  return exit.code === 0 && exit.signal === null
}

/**
 * The `--conditions` arguments among Node's own, so the child resolves the same Retest (source or built)
 * as the parent. Other arguments, such as `--test`, stay behind.
 *
 * @example conditionArguments(['--test', '--conditions=retest-source']) // ['--conditions=retest-source']
 */
export function conditionArguments(execArgv: readonly string[]): string[] {
  const kept: string[] = []
  for (const [index, argument] of execArgv.entries()) {
    if (argument.startsWith('--conditions=') || argument.startsWith('-C=')) kept.push(argument)
    const next = execArgv[index + 1]
    if ((argument === '--conditions' || argument === '-C') && next !== undefined) kept.push(argument, next)
  }
  return kept
}

function own(child: ChildProcess): void {
  liveChildren.add(child)
  if (exitHookInstalled) return
  exitHookInstalled = true
  // Runs synchronously as the parent exits, whatever ended it short of SIGKILL.
  process.on('exit', () => {
    for (const live of liveChildren) live.kill('SIGKILL')
  })
}

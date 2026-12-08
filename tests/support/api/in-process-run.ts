import type { AppPage } from '../../../src/api/app-page.ts'
import type { RunTime } from '../../../src/api/run-time.ts'
import type { Hook, RunnableTest, RuntimeBody, RuntimeContext } from '../../../src/api/test-body.ts'
import type { Verdict } from '../../../src/api/test-run.ts'
import type { CommandResult, PageCommand } from '../../../src/protocol/commands.ts'
import type { ChildEvent } from '../../../src/protocol/events.ts'
import type { CheckAnswer, ChildMessage } from '../../../src/protocol/messages.ts'
import type { Timeouts } from '../../../src/protocol/timeouts.ts'
import { hostTime } from '../../../src/api/run-time.ts'
import { TestRun } from '../../../src/api/test-run.ts'
import { runCheck } from '../../../src/assertions/check-loop.ts'
import { runRead } from '../../../src/runner/reads.ts'
import { childMessageSchema, singleAppName } from '../../../src/protocol/messages.ts'
import { parse } from '../../../src/protocol/schema.ts'
import { observationOf } from '../observation.ts'
import { quickTimeouts, rootDir } from '../run-harness.ts'

/** Answers a page command sent to an app, or returns undefined to leave it unanswered. */
export type Responder = (command: PageCommand, app: string) => CommandResult | Promise<CommandResult> | undefined

export type SentCommand = { app: string; command: PageCommand }

export type InProcessOptions = {
  /** The apps the parent opened, as its `run` message lists them. Milestone 1's single app by default. */
  apps?: readonly string[]
  timeouts?: Partial<Timeouts>
  /** Where the test's file lives, when it is not in this repository. */
  rootDir?: string
  /** The clock and waits of the run, the host's by default. */
  time?: RunTime
  /** Lane D9: the test asked for raw Playwright access. */
  raw?: boolean
  /** The whole address of each app's page whose driver tells it, as the parent's `run` message gives it (lane D6). */
  addresses?: Readonly<Record<string, string>>
}

export type TestParts = { body: RuntimeBody; apps?: readonly string[]; beforeEach?: readonly Hook[]; afterEach?: readonly Hook[] }

export type InProcessRun = {
  run: TestRun
  messages: ChildMessage[]
  commands: PageCommand[]
  sent: SentCommand[]
  events: () => ChildEvent[]
  /** Runs a test that declares no apps; its function receives the page. */
  runPage: (body: (context: { page: AppPage }) => unknown) => Promise<Verdict>
  /** Runs a test with the apps it declared and its hooks, as the child runs a collected test. */
  runTest: (parts: TestParts) => Promise<Verdict>
}

/**
 * A test run in this process, as the child would hold it. Every message it sends is validated as the parent
 * would, and commands are answered after a turn of the event loop, as over IPC. A check is made as the parent makes it,
 * with the same loop, its looks answered by `respond` and timed on the run's clock; its assertion is kept among the
 * messages as an event, where the parent would write it, and the run hears how it ended.
 */
export function inProcessRun(file: string, respond: Responder, options: InProcessOptions = {}): InProcessRun {
  const messages: ChildMessage[] = []
  const sent: SentCommand[] = []
  const commands: PageCommand[] = []
  let lastCommandId = 0
  const run: TestRun = new TestRun({
    testId: `${file} > in process`,
    attemptId: 'attempt-1',
    name: 'in process',
    file,
    rootDir: options.rootDir ?? rootDir,
    timeouts: { ...quickTimeouts, ...options.timeouts },
    apps: options.apps ?? [singleAppName],
    nextCommandId: () => ++lastCommandId,
    ...(options.time === undefined ? {} : { time: options.time }),
    ...(options.raw === true ? { raw: true } : {}),
    ...(options.addresses === undefined ? {} : { addresses: options.addresses }),
    send: (message) => {
      const parsed = parse(childMessageSchema, message)
      if (!parsed.ok) throw new Error(`The run sent an invalid message: ${JSON.stringify(parsed.issues)}`)
      messages.push(message)
      if (message.type === 'check') return void check(message)
      if (message.type === 'read') return void read(message)
      if (message.type !== 'command') return
      sent.push({ app: message.app, command: message.command })
      commands.push(message.command)
      setImmediate(async () => {
        const result = await respond(message.command, message.app)
        if (result !== undefined) run.resolveCommand(message.id, result)
      })
    },
  })
  // A look is answered after a turn of the event loop, as a command is; one `respond` leaves unanswered never ends.
  const look = (command: PageCommand, app: string): Promise<CommandResult> => {
    sent.push({ app, command })
    commands.push(command)
    return new Promise((resolve) => {
      setImmediate(async () => {
        const result = await respond(command, app)
        if (result !== undefined) resolve(result)
      })
    })
  }
  const check = async (message: Extract<ChildMessage, { type: 'check' }>): Promise<void> => {
    const { testId, attemptId, id, app, check: record, locator, timeoutMs, location, stepId } = message
    const request = { testId, attemptId, stepId, app, check: record, locator, timeoutMs, location, soft: message.soft === true }
    const outcome = await runCheck(request, { look: (command) => look(command, app), time: options.time ?? hostTime })
    messages.push({ type: 'event', event: outcome.assertion })
    const answer: CheckAnswer = outcome.failure === undefined ? { ok: true } : { ok: false, failure: outcome.failure, ...(outcome.soft ? { soft: true as const } : {}) }
    run.resolveCheck(id, answer)
  }
  // A read or a wait is made as the parent makes it (lane D6), with the same loop, its looks answered by `respond`.
  const read = async (message: Extract<ChildMessage, { type: 'read' }>): Promise<void> => {
    const answer = await runRead(message.request, message.timeoutMs, { look: (command) => look(command, message.app), time: options.time ?? hostTime })
    run.resolveRead(message.id, answer)
  }
  const runTest = ({ body, apps, beforeEach = [], afterEach = [] }: TestParts): Promise<Verdict> => {
    const test: RunnableTest = { body, hooks: { beforeEach, afterEach }, ...(apps === undefined ? {} : { apps }) }
    return run.execute(test)
  }
  return {
    run,
    messages,
    sent,
    commands,
    events: () => messages.flatMap((message) => (message.type === 'event' ? [message.event] : [])),
    runPage: (body) => runTest({ body: (context) => body({ page: appOf(context, 'page') }) }),
    runTest,
  }
}

/** The page a test's context holds for `name`, failing loudly when it has none. */
export function appOf(context: RuntimeContext, name: string): AppPage {
  const page = context[name]
  if (page === undefined) throw new Error(`The context has no ${name}.`)
  return page
}

/** A hook declared at `line` of `file`. */
export function hookAt(file: string, line: number, body: RuntimeBody): Hook {
  return { body, location: { file, line, column: 1 } }
}

/** Answers every command as a page where each locator matches one visible element with this text. */
export function pageWithText(text: string): Responder {
  return (command) => {
    if (command.kind === 'observe') return { ok: true, kind: 'observe', observation: observationOf([{ text, visible: true }]) }
    if (command.kind === 'observePage') return { ok: true, kind: 'observePage', observation: { url: 'http://127.0.0.1:4173/', title: text } }
    if (command.kind === 'observeLayout') return { ok: false, failure: { class: 'unsupported', message: 'This fake page measures no layout.' } }
    if (command.kind === 'observeScreenshot') return { ok: false, failure: { class: 'unsupported', message: 'This fake page takes no pictures.' } }
    if (command.kind === 'goto' || command.kind === 'reload' || command.kind === 'goBack' || command.kind === 'goForward') {
      return { ok: true, kind: command.kind, url: 'http://127.0.0.1:4173/' }
    }
    if (command.kind === 'select' || command.kind === 'check' || command.kind === 'uncheck') return { ok: true, kind: command.kind, changed: true }
    if (command.kind === 'dragTo') return { ok: true, kind: 'dragTo', through: 'mouse' }
    if (command.kind === 'request') return { ok: false, failure: { class: 'unsupported', message: 'This fake page sends no requests.' } }
    return { ok: true, kind: command.kind }
  }
}

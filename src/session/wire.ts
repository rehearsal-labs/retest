import type { ExitCode } from '../protocol/events.ts'
import type { Failure, FailureClass, FailureDetail } from '../protocol/failures.ts'
import type { Schema } from '../protocol/schema.ts'
import type { ShortTrace, TraceScreen } from '../reporters/trace.ts'
import type { RunOptions } from '../runner/contract.ts'
import { exitCodeSchema } from '../protocol/events.ts'
import { failure, failureSchema } from '../protocol/failures.ts'
import { describeValue, isPlainObject, parse, s } from '../protocol/schema.ts'
import { shortTraceSchema, traceScreenSchema } from '../reporters/trace.ts'

// The session wire: what a door and the session holder say to each other. One call is one connection, one JSON line
// each way, with the wire's name and version in both. README.md beside this file is the written contract; the command
// line and the MCP server both speak it through `client.ts`.

/** The name every message of the wire carries, so nothing else listening on a socket is taken for a holder. */
export const wireName = 'retest-session'

/** The version of the wire. A holder answers a call of another version with a refusal that names both. */
export const wireVersion = 1

/** The longest message either side reads, in bytes, its newline included. */
export const longestMessage: number = 4 * 1024 * 1024

/** Every call the wire names. */
export const callNames = ['hello', 'open', 'close', 'list', 'run', 'end', 'look', 'try'] as const

export type CallName = (typeof callNames)[number]

/**
 * The variable a holder's start mark arrives in. The client that starts a holder puts a random mark there; the holder
 * takes it out of its environment at once, and only calls that carry it type the secrets of that environment.
 */
export const startVariable = 'RETEST_SESSION_START'

/**
 * What a starting holder tells the client that started it, once, over the start channel: it is ready; another holder
 * of the project answers, so this one ended; or why it could not start.
 */
export type HolderStartMessage = { readonly kind: 'ready'; readonly pid: number } | { readonly kind: 'lost' } | { readonly kind: 'failed'; readonly message: string }

/** The calls that start a holder when none answers. Every other call answers that no session is open. */
export const startingCalls: ReadonlySet<CallName> = new Set(['open'])

export type OpenArgs = { app?: string; target?: string }
export type CloseArgs = { session?: string }

/**
 * A run of one test: its file, relative to the config's folder or absolute; the line its test is declared on and the
 * row of a `test.for` there; `app=target` pairs that pick its target, as `--target` takes them; and `keep: 'on-failure'`
 * to keep the screen of a test that fails as a session.
 */
// `strict` is typed by the runner's own option, so a rename there is a rename here.
export type RunArgs = { file: string; line?: number; row?: number; targets?: string[]; strict?: NonNullable<RunOptions['strict']>; keep?: 'on-failure' }

/** The run folder whose short trace a look with `trace` gives again, absolute or relative to the config's folder. */
export type TraceArgs = { run: string }

/**
 * Ending the project's holder: `why` is `run` when a plain `retest run` of the project ends it, so that the run never
 * reuses an app server a session holds; the holder's sessions then end as `run`. Absent: a run that keeps its screen
 * ends it to run in a holder of its own, and they end as `stopped`.
 */
export type EndArgs = { why?: 'run' }

/**
 * A look at a session's screen: the session, or the only one open; and `in`, one part of the page to look inside,
 * written as a line of the look names it, such as `region "Cookies"`.
 */
export type LookArgs = { session?: string; in?: string; trace?: boolean }

/** One line of test code to run on a session's screen: the session, or the only one open, and the line. */
export type TryArgs = { session?: string; line: string }

/** One call and its arguments. */
export type SessionCall =
  | { readonly call: 'hello' | 'list'; readonly args: Readonly<Record<string, never>> }
  | { readonly call: 'end'; readonly args: EndArgs }
  | { readonly call: 'open'; readonly args: OpenArgs }
  | { readonly call: 'close'; readonly args: CloseArgs }
  | { readonly call: 'run'; readonly args: RunArgs }
  | { readonly call: 'look'; readonly args: LookArgs }
  | { readonly call: 'try'; readonly args: TryArgs }

/**
 * What every call carries beside its arguments: its id, the caller's Retest version, the config file it names (its
 * absolute, real path), and, from the process that started the holder only, the holder's start mark.
 */
export type CallContext = { readonly id: string; readonly retest: string; readonly config: string; readonly starter?: string }

/** A call as it travels. */
export type SessionRequest = CallContext & SessionCall & { readonly wire: typeof wireName; readonly version: typeof wireVersion }

/** An answer as it travels: the call's answer, or a failure. */
export type SessionReply = { readonly wire: typeof wireName; readonly version: typeof wireVersion; readonly id: string } & ({ readonly ok: true; readonly answer: unknown } | { readonly ok: false; readonly failure: Failure })

/** A call's own answer, before the wire wraps it. */
export type CallAnswer = { readonly ok: true; readonly answer: unknown } | { readonly ok: false; readonly failure: Failure }

/** What a holder says of itself. `config` is the config it read, null before its first open. */
export type HolderFacts = { pid: number; startedAt: string; retest: string; project: string; config: string | null; sessions: number }

export type BrowserFacts = { product: string; version: string; processIds: number[] }

/** How a session ended, as `AgentSession` says it. */
export type EndingKind = 'ended' | 'held_too_long' | 'caller_silent' | 'stopped' | 'lost' | 'run'

export const endingKinds: readonly EndingKind[] = ['ended', 'held_too_long', 'caller_silent', 'stopped', 'lost', 'run']

/** Where a kept screen came from: the run folder of the run that kept it, and the file and line of its test's failure. */
export type KeptFrom = { runFolder: string; file: string; line: number }

/**
 * One open session. `address` is the page's origin and path as the browser last told Retest, null before it has one;
 * `secrets` are the names the session may type. `kept` is there for the screen a run kept, and says which run.
 */
export type SessionFacts = {
  id: string
  app: string
  target: string
  engine: 'chromium' | 'firefox' | 'webkit'
  address: string | null
  baseUrl: string | null
  openedAt: string
  lastCallAt: string
  secrets: string[]
  browser: BrowserFacts
  kept?: KeptFrom
}

/** A session that ended, and how. `message` is Retest's sentence for an ending that was not a close. */
export type EndedSession = { id: string; app: string; ending: EndingKind; message?: string }

/** Why a holder ended. */
export type HolderEndReason = 'last-session-ended' | 'idle' | 'empty' | 'stopped' | 'failed' | 'run'

/** What a client found of the holder before, when none answered: one that died, or one that ended on its own. */
export type LastHolder =
  | { kind: 'died'; pid: number; startedAt: string }
  | { kind: 'ended'; endedAt: string; why: HolderEndReason; sessions: EndedSession[] }

/** `open`'s answer: the session, the config's secrets it may not type, and the holder. */
export type OpenAnswer = { session: SessionFacts; withheld: string[]; holder: HolderFacts }

/** A session a close ended, and how it ended. */
export type ClosedSession = { id: string; ending: EndingKind }

/** `close`'s answer: the session and how it ended, what went wrong closing it, and whether the holder now ends. */
/**
 * `close`'s answer: the session it closed; or, when no session was open and a run was going, the run it stopped, whose
 * result is written and whose screen is not kept.
 */
export type CloseAnswer = { session?: ClosedSession; stoppedRun?: string; problem?: string; holderEnding: boolean }

/** `list`'s answer. With no holder, `holder` is null and `sessions` is empty. */
export type ListAnswer = { sessions: SessionFacts[]; holder: HolderFacts | null }

export type HelloAnswer = { holder: HolderFacts }

/**
 * `run`'s answer: the run folder, absolute; the run's own exit code, as `retest run` exits with it; the run's report,
 * as `retest run --reporter agent` prints it; the short trace of its first test that did not pass, or null when every
 * test passed; where that test's screen is; the session the screen was kept as, or null; and the holder. `keepRun` is
 * the run call that runs that test again and keeps its screen, given when the call did not ask to keep one and `keep`
 * can keep that test's.
 */
export type RunAnswer = { runFolder: string; exitCode: ExitCode; report: string; trace: ShortTrace | null; screen: TraceScreen; session: SessionFacts | null; holder: HolderFacts; keepRun?: RunArgs }

/**
 * `trace`'s answer: the run folder, the run's exit code, the short trace of its first test that did not pass or null,
 * where that test's screen is, and the run's own failure, when it had one.
 */
export type TraceAnswer = { runFolder: string; exitCode: ExitCode; trace: ShortTrace | null; screen: TraceScreen; failure?: string }

/** `end`'s answer: the holder that ended, and how each of its sessions ended. */
export type EndAnswer = { pid: number; sessions: EndedSession[] }

/**
 * One line of a look's tree: a node's role and name, how deep it sits, the value it shows, its states, and for a
 * password field or a field Retest typed a secret into `valueWithheld`, with no value at all, filled or not (R1, D143).
 * `unread` marks a field whose value was not shown, since Retest could not tell whether it was a password field.
 */
export type TreeLine = { role: string; name: string; depth: number; value?: string; states: string[]; valueWithheld?: 'password' | 'secret'; unread?: true }

/** The page's tree as a look read it, at most sixty lines and how many more there were; or why it was not read. */
export type LookTree = { state: 'read'; lines: TreeLine[]; left: number } | { state: 'not-read'; reason: string }

/** A console error a look found: its text, and where the page says it came from. */
export type LookConsoleError = { text: string; place?: string }

/** The page's console errors since the last look, the first few of them; or why none are captured. */
export type LookConsole = { state: 'captured'; count: number; errors: LookConsoleError[] } | { state: 'not-captured'; reason: string }

/** A request that failed: its method and path, and the HTTP status it got or how it failed. */
export type LookRequest = { method: string; path: string; status?: number; failed?: string }

/** The requests that failed since the last look, the first few of them; or why none are captured. */
export type LookNetwork = { state: 'captured'; count: number; failed: LookRequest[] } | { state: 'not-captured'; reason: string }

/** What a look's records count from: the session's opening, the run that kept its screen, or the last look. */
export type LookSince = 'opened' | 'kept' | 'look'

/**
 * `look`'s answer: the session, its app, and the run that kept it when a run did; the page's address, cut to its origin
 * and path, and its title; the part of the page it looked inside; the tree; the dialogs Retest answered; and the console
 * errors and failed requests, each since `since`. Every text is redacted, and no password field's value is in it.
 */
export type LookAnswer = {
  session: string
  app: string
  kept?: KeptFrom
  address: string | null
  title: string | null
  within?: string
  tree: LookTree
  dialogs: string[]
  console: LookConsole
  network: LookNetwork
  since: LookSince
}

/** An action or a check a line made: its call, written short, and how it ended. */
export type TryStep = { label: string; outcome: 'done' | 'passed' | 'failed'; durationMs: number }

/**
 * `try`'s answer: the session, whether the line passed, each action and check it made, its failure as a test would
 * get it, redacted, and what it printed. `keep` is the line to keep in the test, given back only when it passed, as it
 * was written; `notKept` says why a line that passed is not given back.
 */
export type TryAnswer = {
  session: string
  status: 'passed' | 'failed'
  steps: TryStep[]
  failure?: Failure
  keep?: string
  notKept?: string
  /**
   * Each locator a check of the line passed on while it matched nothing at any point in the session, as the record
   * writes it. Such a line is not given back to keep.
   */
  neverMatched?: string[]
  /** The line ran on the screen a failed test kept, which shows the app as it fails: no line of it is one to keep. */
  failingScreen?: true
  printed?: string
  durationMs: number
}

const engines = ['chromium', 'firefox', 'webkit'] as const
const endingSchema = s.enum(['ended', 'held_too_long', 'caller_silent', 'stopped', 'lost', 'run'])

export const holderFactsSchema: Schema<HolderFacts> = s.object({
  pid: s.number({ integer: true, min: 1 }),
  startedAt: s.string(),
  retest: s.string(),
  project: s.string(),
  config: s.nullable(s.string()),
  sessions: s.number({ integer: true, min: 0 }),
})

export const browserFactsSchema: Schema<BrowserFacts> = s.object({ product: s.string(), version: s.string(), processIds: s.array(s.number({ integer: true, min: 0 })) })

const keptFromSchema: Schema<KeptFrom> = s.object({ runFolder: s.string(), file: s.string(), line: s.number({ integer: true, min: 1 }) })

export const sessionFactsSchema: Schema<SessionFacts> = s.object({
  id: s.string(),
  app: s.string(),
  target: s.string(),
  engine: s.enum(engines),
  address: s.nullable(s.string()),
  baseUrl: s.nullable(s.string()),
  openedAt: s.string(),
  lastCallAt: s.string(),
  secrets: s.array(s.string()),
  browser: browserFactsSchema,
  kept: s.optional(keptFromSchema),
})

export const endedSessionSchema: Schema<EndedSession> = s.object({ id: s.string(), app: s.string(), ending: endingSchema, message: s.optional(s.string()) })

export const lastHolderSchema: Schema<LastHolder> = s.discriminatedUnion('kind', [
  s.object({ kind: s.literal('died'), pid: s.number({ integer: true, min: 1 }), startedAt: s.string() }),
  s.object({ kind: s.literal('ended'), endedAt: s.string(), why: s.enum(['last-session-ended', 'idle', 'empty', 'stopped', 'failed', 'run']), sessions: s.array(endedSessionSchema) }),
])

export const openAnswerSchema: Schema<OpenAnswer> = s.object({ session: sessionFactsSchema, withheld: s.array(s.string()), holder: holderFactsSchema })

const closedSessionSchema: Schema<ClosedSession> = s.object({ id: s.string(), ending: endingSchema })

export const closeAnswerSchema: Schema<CloseAnswer> = s.object({ session: s.optional(closedSessionSchema), stoppedRun: s.optional(s.string()), problem: s.optional(s.string()), holderEnding: s.boolean() })

export const listAnswerSchema: Schema<ListAnswer> = s.object({ sessions: s.array(sessionFactsSchema), holder: s.nullable(holderFactsSchema) })

export const helloAnswerSchema: Schema<HelloAnswer> = s.object({ holder: holderFactsSchema })

const runArgsSchema: Schema<RunArgs> = s.object({
  file: s.string(),
  line: s.optional(s.number({ integer: true, min: 1 })),
  row: s.optional(s.number({ integer: true, min: 1 })),
  targets: s.optional(s.array(s.string())),
  strict: s.optional(s.boolean()),
  keep: s.optional(s.literal('on-failure')),
})

export const runAnswerSchema: Schema<RunAnswer> = s.object({
  runFolder: s.string(),
  exitCode: exitCodeSchema,
  report: s.string(),
  trace: s.nullable(shortTraceSchema),
  screen: traceScreenSchema,
  session: s.nullable(sessionFactsSchema),
  holder: holderFactsSchema,
  keepRun: s.optional(runArgsSchema),
})

export const traceAnswerSchema: Schema<TraceAnswer> = s.object({
  runFolder: s.string(),
  exitCode: exitCodeSchema,
  trace: s.nullable(shortTraceSchema),
  screen: traceScreenSchema,
  failure: s.optional(s.string()),
})

export const endAnswerSchema: Schema<EndAnswer> = s.object({ pid: s.number({ integer: true, min: 1 }), sessions: s.array(endedSessionSchema) })

const treeLineSchema: Schema<TreeLine> = s.object({
  role: s.string(),
  name: s.string(),
  depth: s.number({ integer: true, min: 0 }),
  value: s.optional(s.string()),
  states: s.array(s.string()),
  valueWithheld: s.optional(s.enum(['password', 'secret'])),
  unread: s.optional(s.literal(true)),
})

export const lookTreeSchema: Schema<LookTree> = s.discriminatedUnion('state', [
  s.object({ state: s.literal('read'), lines: s.array(treeLineSchema), left: s.number({ integer: true, min: 0 }) }),
  s.object({ state: s.literal('not-read'), reason: s.string() }),
])

const lookConsoleSchema: Schema<LookConsole> = s.discriminatedUnion('state', [
  s.object({ state: s.literal('captured'), count: s.number({ integer: true, min: 0 }), errors: s.array(s.object({ text: s.string(), place: s.optional(s.string()) })) }),
  s.object({ state: s.literal('not-captured'), reason: s.string() }),
])

const lookRequestSchema: Schema<LookRequest> = s.object({ method: s.string(), path: s.string(), status: s.optional(s.number({ integer: true, min: 0 })), failed: s.optional(s.string()) })

const lookNetworkSchema: Schema<LookNetwork> = s.discriminatedUnion('state', [
  s.object({ state: s.literal('captured'), count: s.number({ integer: true, min: 0 }), failed: s.array(lookRequestSchema) }),
  s.object({ state: s.literal('not-captured'), reason: s.string() }),
])

export const lookAnswerSchema: Schema<LookAnswer> = s.object({
  session: s.string(),
  app: s.string(),
  kept: s.optional(keptFromSchema),
  address: s.nullable(s.string()),
  title: s.nullable(s.string()),
  within: s.optional(s.string()),
  tree: lookTreeSchema,
  dialogs: s.array(s.string()),
  console: lookConsoleSchema,
  network: lookNetworkSchema,
  since: s.enum(['opened', 'kept', 'look']),
})

const tryStepSchema: Schema<TryStep> = s.object({ label: s.string(), outcome: s.enum(['done', 'passed', 'failed']), durationMs: s.number({ min: 0 }) })

export const tryAnswerSchema: Schema<TryAnswer> = s.object({
  session: s.string(),
  status: s.enum(['passed', 'failed']),
  steps: s.array(tryStepSchema),
  failure: s.optional(failureSchema),
  keep: s.optional(s.string()),
  notKept: s.optional(s.string()),
  neverMatched: s.optional(s.array(s.string())),
  failingScreen: s.optional(s.literal(true)),
  printed: s.optional(s.string()),
  durationMs: s.number({ min: 0 }),
})

const requestKeys: ReadonlySet<string> = new Set(['wire', 'version', 'id', 'retest', 'config', 'starter', 'call', 'args'])
const replyKeys: ReadonlySet<string> = new Set(['wire', 'version', 'id', 'ok', 'answer', 'failure'])
const longestId = 100

const openArgsSchema: Schema<OpenArgs> = s.object({ app: s.optional(s.string()), target: s.optional(s.string()) })
const closeArgsSchema: Schema<CloseArgs> = s.object({ session: s.optional(s.string()) })
const lookArgsSchema: Schema<LookArgs> = s.object({ session: s.optional(s.string()), in: s.optional(s.string()), trace: s.optional(s.boolean()) })
const tryArgsSchema: Schema<TryArgs> = s.object({ session: s.optional(s.string()), line: s.string() })

/** A call read from a line, or the failure to answer it with, and the id it carried when it carried one. */
export type ReadRequest = { readonly ok: true; readonly request: SessionRequest } | { readonly ok: false; readonly id: string; readonly failure: Failure }

/**
 * Reads one line as a call of this wire: its name and version, its context and its arguments, each checked. A line that
 * is not one is answered with a refusal that says why, under the id it carried, or an empty one.
 *
 * @example readRequest('{"wire":"retest-session","version":1,"id":"c1","retest":"0.6.0","config":"/w/retest.config.ts","call":"list","args":{}}').ok // true
 */
export function readRequest(line: string): ReadRequest {
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch {
    return notRead('', 'The message is not JSON.')
  }
  if (!isPlainObject(value) || value['wire'] !== wireName) return notRead('', `The message is not a call of the Retest session wire: it has no "wire": "${wireName}".`)
  const given = value['id']
  const id = typeof given === 'string' && given !== '' && given.length <= longestId ? given : ''
  if (value['version'] !== wireVersion) {
    const message = `This session holder speaks version ${wireVersion} of the session wire, and the call came in version ${describeValue(value['version'])}. Use the same Retest for the command and the holder.`
    return { ok: false, id, failure: refusal('usage', message, 'wire-version', { version: wireVersion }) }
  }
  const problems: string[] = []
  for (const key of Object.keys(value)) if (!requestKeys.has(key)) problems.push(`${key}: unknown key`)
  if (id === '') problems.push(`id: expected text of 1 to ${longestId} characters, received ${describeValue(value['id'])}`)
  for (const key of ['retest', 'config']) if (typeof value[key] !== 'string' || value[key] === '') problems.push(`${key}: expected text, received ${describeValue(value[key])}`)
  const starter = value['starter']
  if (starter !== undefined && (typeof starter !== 'string' || starter === '')) problems.push(`starter: expected the holder's start mark, received ${describeValue(starter)}`)
  const call = value['call']
  if (typeof call !== 'string' || !isCallName(call)) {
    const failed = refusal('usage', `There is no session call ${describeValue(call)}. The calls are ${callNames.join(', ')}.`, 'unknown-call')
    return { ok: false, id, failure: problems.length === 0 ? failed : badRequest([...problems, `call: ${failed.message}`]) }
  }
  const args = value['args']
  if (!isPlainObject(args)) problems.push(`args: expected an object, received ${describeValue(args)}`)
  if (problems.length > 0 || !isPlainObject(args)) return { ok: false, id, failure: badRequest(problems) }
  const context: CallContext = { id, retest: String(value['retest']), config: String(value['config']), ...(typeof starter === 'string' ? { starter } : {}) }
  const read = readCall(call, args)
  if (!read.ok) return { ok: false, id, failure: badRequest(read.problems) }
  return { ok: true, request: { wire: wireName, version: wireVersion, ...context, ...read.call } }
}

/**
 * The line a call travels as: the call with the wire's name and version, as JSON, and a newline.
 *
 * @example writeRequest({ id: 'c1', retest: '0.6.0', config: '/w/retest.config.ts' }, { call: 'list', args: {} })
 */
export function writeRequest(context: CallContext, call: SessionCall): string {
  return `${JSON.stringify({ wire: wireName, version: wireVersion, ...context, call: call.call, args: call.args })}\n`
}

/**
 * The line an answer travels as.
 *
 * @example writeReply('c1', { ok: true, answer: { sessions: [], holder: null } })
 */
export function writeReply(id: string, answer: CallAnswer): string {
  const body = answer.ok ? { ok: true, answer: answer.answer } : { ok: false, failure: answer.failure }
  return `${JSON.stringify({ wire: wireName, version: wireVersion, id, ...body })}\n`
}

/** An answer read from a line, or why the line is not one. */
export type ReadReply = { readonly ok: true; readonly reply: SessionReply } | { readonly ok: false; readonly problem: string }

/**
 * Reads one line as an answer of this wire. Its answer is left for the call's own schema to read; a failure must be one
 * of Retest's failures.
 *
 * @example readReply('{"wire":"retest-session","version":1,"id":"c1","ok":true,"answer":{}}').ok // true
 */
export function readReply(line: string): ReadReply {
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch {
    return { ok: false, problem: 'The holder answered with something that is not JSON.' }
  }
  if (!isPlainObject(value) || value['wire'] !== wireName) return { ok: false, problem: 'The answer is not one of the Retest session wire.' }
  if (value['version'] !== wireVersion) return { ok: false, problem: `The holder answered in version ${describeValue(value['version'])} of the session wire, and this command speaks version ${wireVersion}.` }
  const unknown = Object.keys(value).filter((key) => !replyKeys.has(key))
  if (unknown.length > 0) return { ok: false, problem: `The answer has unknown keys: ${unknown.join(', ')}.` }
  const id = value['id']
  if (typeof id !== 'string') return { ok: false, problem: 'The answer carries no id.' }
  if (value['ok'] === true && 'answer' in value && !('failure' in value)) return { ok: true, reply: { wire: wireName, version: wireVersion, id, ok: true, answer: value['answer'] } }
  if (value['ok'] === false && !('answer' in value)) {
    const failed = parse(failureSchema, value['failure'])
    if (failed.ok) return { ok: true, reply: { wire: wireName, version: wireVersion, id, ok: false, failure: failed.value } }
    return { ok: false, problem: `The answer's failure is not one of Retest's: ${failed.issues.map((issue) => `${issue.path} ${issue.message}`).join('; ')}.` }
  }
  return { ok: false, problem: 'The answer is neither an answer nor a failure.' }
}

/**
 * A refusal by name: a failure of `kind` whose `details.refused` is `refused`, with any other details given.
 *
 * @example refusal('usage', 'There is no session s7.', 'unknown-session', { session: 's7' }).details?.refused // 'unknown-session'
 */
export function refusal(kind: FailureClass, message: string, refused: string, details: Readonly<Record<string, FailureDetail>> = {}): Failure {
  return { ...failure(kind, message), details: { refused, ...details } }
}

/** What a failure was refused as, when it was refused by name. */
export function refusedAs(problem: Failure): string | undefined {
  const refused = problem.details?.['refused']
  return typeof refused === 'string' ? refused : undefined
}

/** Whether a name is one of the wire's calls. */
export function isCallName(name: string): name is CallName {
  return callNames.some((each) => each === name)
}

function readCall(call: CallName, args: Record<string, unknown>): { ok: true; call: SessionCall } | { ok: false; problems: string[] } {
  if (call === 'end') {
    const keys = Object.keys(args).filter((key) => key !== 'why')
    if (keys.length > 0) return { ok: false, problems: keys.map((key) => `args.${key}: end takes only why`) }
    const why = args['why']
    if (why === undefined) return { ok: true, call: { call, args: {} } }
    return why === 'run' ? { ok: true, call: { call, args: { why } } } : { ok: false, problems: ["args.why: expected 'run'"] }
  }
  if (call === 'hello' || call === 'list') {
    const keys = Object.keys(args)
    return keys.length === 0 ? { ok: true, call: { call, args: {} } } : { ok: false, problems: keys.map((key) => `args.${key}: ${call} takes no arguments`) }
  }
  if (call === 'open') {
    const parsed = parse(openArgsSchema, args)
    return parsed.ok ? { ok: true, call: { call, args: parsed.value } } : { ok: false, problems: parsed.issues.map((issue) => `args${issue.path.slice(1)}: ${issue.message}`) }
  }
  if (call === 'close') {
    const parsed = parse(closeArgsSchema, args)
    return parsed.ok ? { ok: true, call: { call, args: parsed.value } } : { ok: false, problems: argumentProblems(parsed.issues) }
  }
  if (call === 'run') {
    const parsed = parse(runArgsSchema, args)
    if (!parsed.ok) return { ok: false, problems: argumentProblems(parsed.issues) }
    if (parsed.value.row !== undefined && parsed.value.line === undefined) return { ok: false, problems: ['args.row: a row is of the test.for on a line, so it needs args.line'] }
    return { ok: true, call: { call, args: parsed.value } }
  }
  if (call === 'look') {
    const parsed = parse(lookArgsSchema, args)
    return parsed.ok ? { ok: true, call: { call, args: parsed.value } } : { ok: false, problems: argumentProblems(parsed.issues) }
  }
  const parsed = parse(tryArgsSchema, args)
  return parsed.ok ? { ok: true, call: { call, args: parsed.value } } : { ok: false, problems: argumentProblems(parsed.issues) }
}

function argumentProblems(issues: readonly { readonly path: string; readonly message: string }[]): string[] {
  return issues.map((issue) => `args${issue.path.slice(1)}: ${issue.message}`)
}

function badRequest(problems: readonly string[]): Failure {
  const message = problems.length === 1 ? `The call is not one of the session wire: ${problems[0]}.` : `The call is not one of the session wire. It has ${problems.length} problems:\n${problems.map((each) => `  ${each}`).join('\n')}`
  return refusal('usage', message, 'bad-request')
}

function notRead(id: string, message: string): ReadRequest {
  return { ok: false, id, failure: refusal('usage', message, 'bad-request') }
}

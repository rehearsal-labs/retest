import type { ExitCode } from '../protocol/events.ts'
import type { Failure, FailureClass, FailureDetail } from '../protocol/failures.ts'
import type { Schema } from '../protocol/schema.ts'
import type { ShortTrace, TraceScreen } from '../reporters/trace.ts'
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
export const callNames = ['hello', 'open', 'close', 'list', 'run', 'trace', 'end', 'look', 'try'] as const

export type CallName = (typeof callNames)[number]

/** The calls other lanes of the door build. Until each is built, it answers that it is not built yet, by name. */
export const laterCalls = ['look', 'try'] as const

export type LaterCall = (typeof laterCalls)[number]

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
export type RunArgs = { file: string; line?: number; row?: number; targets?: string[]; keep?: 'on-failure' }

/** The short trace of a finished run, again: its run folder, absolute or relative to the config's folder. */
export type TraceArgs = { run: string }

/** One call and its arguments. */
export type SessionCall =
  | { readonly call: 'hello' | 'list' | 'end'; readonly args: Readonly<Record<string, never>> }
  | { readonly call: 'open'; readonly args: OpenArgs }
  | { readonly call: 'close'; readonly args: CloseArgs }
  | { readonly call: 'run'; readonly args: RunArgs }
  | { readonly call: 'trace'; readonly args: TraceArgs }
  | { readonly call: LaterCall; readonly args: Readonly<Record<string, unknown>> }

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
export type EndingKind = 'ended' | 'held_too_long' | 'caller_silent' | 'stopped' | 'lost'

export const endingKinds: readonly EndingKind[] = ['ended', 'held_too_long', 'caller_silent', 'stopped', 'lost']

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
export type HolderEndReason = 'last-session-ended' | 'idle' | 'empty' | 'stopped' | 'failed'

/** What a client found of the holder before, when none answered: one that died, or one that ended on its own. */
export type LastHolder =
  | { kind: 'died'; pid: number; startedAt: string }
  | { kind: 'ended'; endedAt: string; why: HolderEndReason; sessions: EndedSession[] }

/** `open`'s answer: the session, the config's secrets it may not type, and the holder. */
export type OpenAnswer = { session: SessionFacts; withheld: string[]; holder: HolderFacts }

/** A session a close ended, and how it ended. */
export type ClosedSession = { id: string; ending: EndingKind }

/** `close`'s answer: the session and how it ended, what went wrong closing it, and whether the holder now ends. */
export type CloseAnswer = { session: ClosedSession; problem?: string; holderEnding: boolean }

/** `list`'s answer. With no holder, `holder` is null and `sessions` is empty. */
export type ListAnswer = { sessions: SessionFacts[]; holder: HolderFacts | null }

export type HelloAnswer = { holder: HolderFacts }

/**
 * `run`'s answer: the run folder, absolute; the run's own exit code, as `retest run` exits with it; the run's report,
 * as `retest run --reporter agent` prints it; the short trace of its first test that did not pass, or null when every
 * test passed; where that test's screen is; the session the screen was kept as, or null; and the holder.
 */
export type RunAnswer = { runFolder: string; exitCode: ExitCode; report: string; trace: ShortTrace | null; screen: TraceScreen; session: SessionFacts | null; holder: HolderFacts }

/**
 * `trace`'s answer: the run folder, the run's exit code, the short trace of its first test that did not pass or null,
 * where that test's screen is, and the run's own failure, when it had one.
 */
export type TraceAnswer = { runFolder: string; exitCode: ExitCode; trace: ShortTrace | null; screen: TraceScreen; failure?: string }

/** `end`'s answer: the holder that ended, and how each of its sessions ended. */
export type EndAnswer = { pid: number; sessions: EndedSession[] }

const engines = ['chromium', 'firefox', 'webkit'] as const
const endingSchema = s.enum(['ended', 'held_too_long', 'caller_silent', 'stopped', 'lost'])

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
  s.object({ kind: s.literal('ended'), endedAt: s.string(), why: s.enum(['last-session-ended', 'idle', 'empty', 'stopped', 'failed']), sessions: s.array(endedSessionSchema) }),
])

export const openAnswerSchema: Schema<OpenAnswer> = s.object({ session: sessionFactsSchema, withheld: s.array(s.string()), holder: holderFactsSchema })

const closedSessionSchema: Schema<ClosedSession> = s.object({ id: s.string(), ending: endingSchema })

export const closeAnswerSchema: Schema<CloseAnswer> = s.object({ session: closedSessionSchema, problem: s.optional(s.string()), holderEnding: s.boolean() })

export const listAnswerSchema: Schema<ListAnswer> = s.object({ sessions: s.array(sessionFactsSchema), holder: s.nullable(holderFactsSchema) })

export const helloAnswerSchema: Schema<HelloAnswer> = s.object({ holder: holderFactsSchema })

export const runAnswerSchema: Schema<RunAnswer> = s.object({
  runFolder: s.string(),
  exitCode: exitCodeSchema,
  report: s.string(),
  trace: s.nullable(shortTraceSchema),
  screen: traceScreenSchema,
  session: s.nullable(sessionFactsSchema),
  holder: holderFactsSchema,
})

export const traceAnswerSchema: Schema<TraceAnswer> = s.object({
  runFolder: s.string(),
  exitCode: exitCodeSchema,
  trace: s.nullable(shortTraceSchema),
  screen: traceScreenSchema,
  failure: s.optional(s.string()),
})

export const endAnswerSchema: Schema<EndAnswer> = s.object({ pid: s.number({ integer: true, min: 1 }), sessions: s.array(endedSessionSchema) })

const requestKeys: ReadonlySet<string> = new Set(['wire', 'version', 'id', 'retest', 'config', 'starter', 'call', 'args'])
const replyKeys: ReadonlySet<string> = new Set(['wire', 'version', 'id', 'ok', 'answer', 'failure'])
const longestId = 100

const openArgsSchema: Schema<OpenArgs> = s.object({ app: s.optional(s.string()), target: s.optional(s.string()) })
const closeArgsSchema: Schema<CloseArgs> = s.object({ session: s.optional(s.string()) })
const runArgsSchema: Schema<RunArgs> = s.object({
  file: s.string(),
  line: s.optional(s.number({ integer: true, min: 1 })),
  row: s.optional(s.number({ integer: true, min: 1 })),
  targets: s.optional(s.array(s.string())),
  keep: s.optional(s.literal('on-failure')),
})
const traceArgsSchema: Schema<TraceArgs> = s.object({ run: s.string() })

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

/** Whether a call is one another lane builds. */
export function isLaterCall(name: CallName): name is LaterCall {
  return laterCalls.some((each) => each === name)
}

function readCall(call: CallName, args: Record<string, unknown>): { ok: true; call: SessionCall } | { ok: false; problems: string[] } {
  if (call === 'hello' || call === 'list' || call === 'end') {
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
  if (call === 'trace') {
    const parsed = parse(traceArgsSchema, args)
    return parsed.ok ? { ok: true, call: { call, args: parsed.value } } : { ok: false, problems: argumentProblems(parsed.issues) }
  }
  // A later call's arguments are its lane's to read.
  return { ok: true, call: { call, args } }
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

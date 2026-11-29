import type { ClientAnswer, SessionClientOptions } from '../../session/client.ts'
import type { EndedSession, LastHolder, SessionCall, SessionFacts } from '../../session/wire.ts'
import type { ParsedArguments } from '../arguments.ts'
import type { CliDependencies, Command } from '../command.ts'
import type { Schema } from '../../protocol/schema.ts'
import { resolve } from 'node:path'
import { parse } from '../../protocol/schema.ts'
import { retestCommand } from '../../reporters/commands.ts'
import { interruptedExitCode } from '../../runner/outcome.ts'
import { endingWords, holderEndWords } from '../../session/endings.ts'
import { holdVariable, idleVariable } from '../../session/settings.ts'
import { closeAnswerSchema, listAnswerSchema, openAnswerSchema } from '../../session/wire.ts'
import { listWords } from '../../shared/list-words.ts'
import { flag, parseArguments, value } from '../arguments.ts'
import { defaultConfigFile, missingConfig } from '../config-file.ts'
import { CliError, UsageError } from '../errors.ts'
import { statIfPresent } from '../file-system.ts'
import { suggest } from '../suggest.ts'

// `retest session`: the command line's door to the session holder. Each command reads its arguments, makes one call
// through the session client, and prints the answer. Everything a session does is the holder's; nothing here decides.

const actions = ['open', 'close', 'list'] as const

const options = {
  config: value({ placeholder: '<path>', description: `Config file. Default: ${defaultConfigFile}` }),
  app: value({ placeholder: '<name>', description: "With open: the app to open.\nDefault: the config's default app" }),
  target: value({ placeholder: '<name>', description: "With open: the app's target to open it in.\nDefault: its first browser target" }),
  json: flag('Print the answer as one JSON document'),
}

type Parsed = ParsedArguments<typeof options>

/** Makes the client a command makes its call through. */
export type ConnectSession = (options: SessionClientOptions) => Promise<{ call(call: SessionCall): Promise<ClientAnswer> }>

// The client loads only when a session command runs.
const connectClient: ConnectSession = async (clientOptions) => new (await import('../../session/client.ts')).SessionClient(clientOptions)

/**
 * The `session` command, calling through `connect`.
 *
 * @example const command = sessionCommandWith(async () => fakeClient)
 */
export function sessionCommandWith(connect: ConnectSession): Command {
  return {
    name: 'session',
    usage: '<open|close|list> [id] [options]',
    summary: 'Keep a browser open between commands',
    description: [
      'Keeps a browser open between commands, for a coding agent that runs one command at a time.',
      'open opens a session on an app of the config and prints its id. list prints the open sessions. close closes one.',
      'close needs no id when one session is open.',
      'The first open starts a session holder for this folder, which keeps the browsers. It ends when its last session closes.',
      `A session closes after 30 minutes with no call, and after 2 hours. ${idleVariable} and ${holdVariable} change that, in milliseconds.`,
      "Only sessions opened by the command that started the holder type the config's secrets.",
    ].join('\n'),
    options,
    notes: 'Exit codes: 0 done, 2 the session holder refused the call or could not be reached, 130 interrupted.',
    async run(args, dependencies) {
      const parsed = parseArguments(options, args)
      const call = readCall(parsed)
      const config = configFile(parsed.value('config'), dependencies)
      const client = await connect({ config, env: dependencies.env, signal: dependencies.signal })
      const answer = await client.call(call)
      if (dependencies.signal.aborted) return interruptedExitCode(dependencies.signal)
      if (parsed.flag('json')) {
        dependencies.stdout.write(`${JSON.stringify(answer)}\n`)
        return answer.ok ? 0 : 2
      }
      const said = lastHolderLines(answer.lastHolder, Date.now())
      if (!answer.ok) throw new CliError([answer.failure.message, ...said].join('\n'))
      dependencies.stdout.write([...said, ...printed(call, answer.answer)].map((line) => `${line}\n`).join(''))
      return 0
    },
  }
}

export const sessionCommand: Command = sessionCommandWith(connectClient)

function readCall(parsed: Parsed): SessionCall {
  const [action, ...rest] = parsed.positionals
  if (action === undefined) throw new UsageError(`Name what to do: ${listWords(actions.map((each) => `session ${each}`))}.`)
  if (action !== 'open' && (parsed.value('app') !== undefined || parsed.value('target') !== undefined)) throw new UsageError('--app and --target go with session open only.')
  if (action === 'open') {
    if (rest.length > 0) throw new UsageError('session open takes no id. Name the app with --app.')
    const app = parsed.value('app')
    const target = parsed.value('target')
    return { call: 'open', args: { ...(app === undefined ? {} : { app }), ...(target === undefined ? {} : { target }) } }
  }
  if (action === 'close') {
    const [session, ...extra] = rest
    if (extra.length > 0) throw new UsageError(`session close closes one session, and received ${rest.length} ids.`)
    return { call: 'close', args: session === undefined ? {} : { session } }
  }
  if (action === 'list') {
    if (rest.length > 0) throw new UsageError('session list takes no id.')
    return { call: 'list', args: {} }
  }
  const guess = suggest(action, actions)
  throw new UsageError(`Unknown session command ${action}.${guess === undefined ? ` Use ${listWords([...actions])}.` : ` Did you mean ${guess}?`}`)
}

// The config file every call names: --config, or retest.config.ts in this folder. The holder reads it, not the command.
function configFile(given: string | undefined, dependencies: Pick<CliDependencies, 'cwd'>): string {
  const shown = given ?? defaultConfigFile
  const path = resolve(dependencies.cwd, shown)
  const stats = statIfPresent(path)
  if (stats === undefined) {
    if (given === undefined) throw missingConfig('A session opens an app of the config.')
    throw new CliError(`No config at ${shown}.`)
  }
  if (!stats.isFile()) throw new CliError(`${shown} is not a file.`)
  return path
}

function printed(call: SessionCall, answer: unknown): string[] {
  if (call.call === 'open') {
    const { session, withheld } = read(openAnswerSchema, answer)
    const browser = `${session.browser.product} ${session.browser.version}`
    const secrets = session.secrets.length === 0 ? [] : [`It may type the secrets ${listWords(session.secrets, 'and')}.`]
    const kept = withheld.length === 0 ? [] : [`It types no secret: this command did not start the session holder. To type ${listWords(withheld, 'and')}, close every session, then open again.`]
    return [
      `Session ${session.id} is open: the app ${session.app}, target ${session.target}, in ${browser}.`,
      ...(session.baseUrl === null ? [] : [`Relative addresses go to ${session.baseUrl}.`]),
      ...secrets,
      ...kept,
      `Close it with: ${retestCommand} session close ${session.id}`,
    ]
  }
  if (call.call === 'close') {
    const closed = read(closeAnswerSchema, answer)
    return [
      `Session ${closed.session.id} is closed.`,
      ...(closed.problem === undefined ? [] : [`It did not close cleanly: ${closed.problem}`]),
      ...(closed.holderEnding ? ['No session is open now, so the session holder ends.'] : []),
    ]
  }
  const { sessions } = read(listAnswerSchema, answer)
  if (sessions.length === 0) return ['No session is open.']
  const now = Date.now()
  return sessions.map((session) => sessionLine(session, now))
}

function sessionLine(session: SessionFacts, now: number): string {
  const where = session.address ?? 'no page yet'
  return `${session.id}  ${session.app}  ${session.target}  ${where}  opened ${ago(session.openedAt, now)}, last called ${ago(session.lastCallAt, now)}`
}

// What became of the holder before, when none answered.
function lastHolderLines(last: LastHolder | undefined, now: number): string[] {
  if (last === undefined) return []
  if (last.kind === 'died') return [`The session holder for this project died (process ${last.pid}), and its sessions ended with it.`]
  const unclosed = last.sessions.filter((session: EndedSession) => session.ending !== 'ended').slice(-5)
  return [`The last session holder ended ${ago(last.endedAt, now)}: ${holderEndWords(last.why)}.`, ...unclosed.map((session) => `Session ${session.id} ended: ${endingWords(session.ending)}.`)]
}

function ago(iso: string, now: number): string {
  const seconds = Math.max(0, Math.round((now - Date.parse(iso)) / 1000))
  if (!Number.isFinite(seconds)) return 'at an unknown time'
  if (seconds < 60) return `${seconds} ${seconds === 1 ? 'second' : 'seconds'} ago`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'} ago`
  const hours = Math.round(minutes / 60)
  return `${hours} ${hours === 1 ? 'hour' : 'hours'} ago`
}

function read<T>(schema: Schema<T>, answer: unknown): T {
  const parsed = parse(schema, answer)
  if (parsed.ok) return parsed.value
  throw new CliError(`The session holder answered in a shape this command does not read: ${parsed.issues.map((issue) => `${issue.path} ${issue.message}`).join('; ')}.`)
}

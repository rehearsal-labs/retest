import type { Readable } from 'node:stream'
import type { CallOptions, ClientAnswer, SessionClientOptions } from '../../session/client.ts'
import type { SessionCall } from '../../session/wire.ts'
import type { ParsedArguments } from '../arguments.ts'
import type { CliDependencies, Command } from '../command.ts'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { text } from 'node:stream/consumers'
import { errorMessage } from '../../protocol/failures.ts'
import { interruptedExitCode } from '../../runner/outcome.ts'
import { answerText, shellLines } from '../../session/answer-text.ts'
import { holdVariable, idleVariable } from '../../session/settings.ts'
import { listWords } from '../../shared/list-words.ts'
import { flag, parseArguments, value } from '../arguments.ts'
import { defaultConfigFile, missingConfig } from '../config-file.ts'
import { CliError, UsageError } from '../errors.ts'
import { statIfPresent } from '../file-system.ts'
import { suggest } from '../suggest.ts'

// `retest session`: the command line's door to the session holder. Each command reads its arguments, makes one call
// through the session client, and prints the answer. Everything a session does is the holder's; nothing here decides.

const actions = ['open', 'look', 'try', 'close', 'list'] as const

const options = {
  config: value({ placeholder: '<path>', description: `Config file. Default: ${defaultConfigFile}` }),
  app: value({ placeholder: '<name>', description: "With open: the app to open.\nDefault: the config's default app" }),
  target: value({ placeholder: '<name>', description: "With open: the app's target to open it in.\nDefault: its first browser target" }),
  in: value({ placeholder: '<part>', description: 'With look: one part of the page, as a line of the look names it,\nsuch as \'region "Cookies"\'' }),
  trace: flag('With look: the short trace of the run that kept the screen, again'),
  from: value({ placeholder: '<file>', description: 'With try: read the line from a file, or from standard input\nwhen <file> is -' }),
  json: flag('Print the answer as one JSON document'),
}

type Parsed = ParsedArguments<typeof options>

/** Makes the client a command makes its call through. */
export type ConnectSession = (options: SessionClientOptions) => Promise<{ call(call: SessionCall, options?: CallOptions): Promise<ClientAnswer> }>

// The client loads only when a session command runs.
const connectClient: ConnectSession = async (clientOptions) => new (await import('../../session/client.ts')).SessionClient(clientOptions)

// What a try's answer says in JSON beside the call's own answer, as its text says it in its last line.
const tryVerdict = 'none: a try is not a pass, and only run decides whether the test passes'

/**
 * The `session` command, calling through `connect`. `input` is the standard input `try --from -` reads its line from.
 *
 * @example const command = sessionCommandWith(async () => fakeClient)
 */
export function sessionCommandWith(connect: ConnectSession, input: () => Readable = () => process.stdin): Command {
  return {
    name: 'session',
    usage: '<open|look|try|close|list> [id] [options]',
    summary: 'Keep a browser open between commands',
    description: [
      'Keeps a browser open between commands, for a coding agent that runs one command at a time.',
      "open opens a session on an app of the config and prints its id. look reads its screen. try '<line>' runs one line",
      'of test code on it and prints the line to keep. list prints the open sessions. close closes one.',
      'Put a line in single quotes, so the shell leaves its $, backticks and backslashes alone, or pass it with --from.',
      'look, try and close need no id when one session is open. A screen retest run --keep kept is a session too.',
      'Retest names each next step as a call, such as look s1: here that is retest session look s1.',
      'The first open starts a session holder for this folder, which keeps the browsers. It ends when its last session closes.',
      `A session closes after 30 minutes with no call, and after 2 hours. ${idleVariable} and ${holdVariable} change that, in milliseconds.`,
      "Only sessions opened by the command that started the holder type the config's secrets.",
    ].join('\n'),
    options,
    notes: 'Exit codes: 0 done, 1 the line try ran failed, 2 the session holder refused the call or could not be reached, 130 interrupted.',
    async run(args, dependencies) {
      const parsed = parseArguments(options, args)
      const read = readCall(parsed)
      const call = read.from === undefined ? read.call : await withLineFrom(read.call, read.from, dependencies.cwd, input)
      const config = configFile(parsed.value('config'), dependencies)
      const client = await connect({ config, env: dependencies.env, signal: dependencies.signal })
      const answer = await client.call(call)
      if (dependencies.signal.aborted) return interruptedExitCode(dependencies.signal)
      const shown = answerText(call, answer, Date.now())
      // The JSON form exits as the text does, and a try's says too that it is not a pass.
      if (parsed.flag('json')) {
        dependencies.stdout.write(`${JSON.stringify(call.call === 'try' && answer.ok ? { ...answer, verdict: tryVerdict } : answer)}\n`)
        return shown.ok ? (shown.exitCode ?? 0) : 2
      }
      if (!shown.ok) throw new CliError(shown.text)
      const shell = read.from === undefined ? shellLines(call, answer) : []
      dependencies.stdout.write(`${[shown.text, ...shell].join('\n')}\n`)
      return shown.exitCode ?? 0
    },
  }
}

export const sessionCommand: Command = sessionCommandWith(connectClient)

// A call as its arguments name it, and, for a try that takes its line from a file or standard input, where from.
type ReadCall = { readonly call: SessionCall; readonly from?: string }

function readCall(parsed: Parsed): ReadCall {
  const [action, ...rest] = parsed.positionals
  if (action === undefined) throw new UsageError(`Name what to do: ${listWords(actions.map((each) => `session ${each}`))}.`)
  if (action !== 'open' && (parsed.value('app') !== undefined || parsed.value('target') !== undefined)) throw new UsageError('--app and --target go with session open only.')
  if (action !== 'look' && parsed.value('in') !== undefined) throw new UsageError('--in goes with session look only.')
  if (action !== 'look' && parsed.flag('trace')) throw new UsageError('--trace goes with session look only.')
  if (action !== 'try' && parsed.value('from') !== undefined) throw new UsageError('--from goes with session try only.')
  if (action === 'try') return readTry(rest, parsed.value('from'))
  return { call: readOtherCall(action, rest, parsed) }
}

function readOtherCall(action: string, rest: readonly string[], parsed: Parsed): SessionCall {
  if (action === 'open') {
    if (rest.length > 0) throw new UsageError('session open takes no id. Name the app with --app.')
    const app = parsed.value('app')
    const target = parsed.value('target')
    return { call: 'open', args: { ...(app === undefined ? {} : { app }), ...(target === undefined ? {} : { target }) } }
  }
  if (action === 'look') {
    const [session, ...extra] = rest
    if (extra.length > 0) throw new UsageError(`session look looks at one session, and received ${rest.length} ids. Name a part of the page with --in.`)
    const part = parsed.value('in')
    return { call: 'look', args: { ...(session === undefined ? {} : { session }), ...(part === undefined ? {} : { in: part }), ...(parsed.flag('trace') ? { trace: true } : {}) } }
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

// A try: an id and the line, or the id alone when `--from` names where the line is.
function readTry(rest: readonly string[], from: string | undefined): ReadCall {
  if (from !== undefined) {
    if (rest.length > 1) throw new UsageError(`session try --from reads the line from ${from}, so it takes at most an id, and received ${rest.length} words.`)
    const [session] = rest
    return { call: { call: 'try', args: { ...(session === undefined ? {} : { session }), line: '' } }, from }
  }
  if (rest.length === 0) throw new UsageError("session try takes the line of test code to run, in single quotes, such as retest session try 'await page.getByRole(\"button\").click()', or from a file with --from <file>.")
  if (rest.length > 2) throw new UsageError(`session try takes an id and one line, and received ${rest.length} words. Put the line in single quotes.`)
  const [first = '', second] = rest
  return { call: { call: 'try', args: second === undefined ? { line: first } : { session: first, line: second } } }
}

// A try's call with its line read from a file, as a path from the folder the command runs in, or from standard input
// for `-`. One line break at its end is the file's, not the line's.
async function withLineFrom(call: SessionCall, from: string, cwd: string, input: () => Readable): Promise<SessionCall> {
  if (call.call !== 'try') return call
  let read: string
  try {
    read = from === '-' ? await text(input()) : await readFile(resolve(cwd, from), 'utf8')
  } catch (error) {
    throw new CliError(`Retest could not read the line from ${from === '-' ? 'standard input' : from}: ${errorMessage(error)}`)
  }
  const line = read.replace(/\r?\n$/, '')
  if (line.trim() === '') throw new UsageError(`${from === '-' ? 'Standard input' : from} holds no line of test code.`)
  return { call: 'try', args: { ...call.args, line } }
}

/**
 * The config file every call names: `--config`, or retest.config.ts in this folder, as an absolute path. The holder
 * reads it, not the command. `retest mcp` names it the same way, before each call.
 *
 * @example configFile(undefined, { cwd: '/work/shop' }) // '/work/shop/retest.config.ts'
 */
export function configFile(given: string | undefined, dependencies: Pick<CliDependencies, 'cwd'>): string {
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

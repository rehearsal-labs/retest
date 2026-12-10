import type { Readable } from 'node:stream'
import type { CommandCall } from '../../mcp/tools.ts'
import type { AnswerText } from '../../session/answer-text.ts'
import type { CliDependencies, Command } from '../command.ts'
import type { Terminal } from '../terminal.ts'
import type { ConnectSession } from './session.ts'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { McpServer } from '../../mcp/server.ts'
import { isPlainObject } from '../../protocol/schema.ts'
import { interruptedExitCode } from '../../runner/outcome.ts'
import { parseArguments, value } from '../arguments.ts'
import { defaultConfigFile, missingConfig } from '../config-file.ts'
import { CliError, UsageError } from '../errors.ts'
import { statIfPresent } from '../file-system.ts'
import { scoreCommand } from './score.ts'
import { configFile } from './session.ts'
import { verifyCommand } from './verify.ts'

// `retest mcp`: the session commands as a Model Context Protocol server, for a coding agent's MCP client. It reads
// one message per line from standard input and writes only messages to standard output; its own lines go to standard
// error. Each tool is one call through the session client, as `retest session` makes it. It ends when its input does,
// or when it is interrupted, and first closes the sessions its own calls opened.

const options = {
  config: value({ placeholder: '<path>', description: `Config file. Default: ${defaultConfigFile} in this folder` }),
}

/** Where `retest mcp` reads its messages, and how it makes its session client. */
export type McpCommandParts = { readonly input: () => Readable; readonly connect: ConnectSession }

// The client loads only when a tool is first called.
const connectClient: ConnectSession = async (clientOptions) => new (await import('../../session/client.ts')).SessionClient(clientOptions)

/**
 * The `mcp` command, reading from `parts.input` and calling through `parts.connect`.
 *
 * @example const command = mcpCommandWith({ input: () => stream, connect: async () => fakeClient })
 */
export function mcpCommandWith(parts: McpCommandParts): Command {
  return {
    name: 'mcp',
    usage: '[options]',
    summary: 'Serve run, session, verify and score tools to a coding agent over MCP',
    description: [
      'Serves run, open, look, try, close, verify and score to a coding agent, as an MCP server on standard input and output.',
      'Each tool makes the same call as the command of its name, and answers with the same text.',
      'verify and score answer the JSON their --json prints. score with url reads no config.',
      'The skill that retest guide prints is its instructions, and each topic is a resource.',
      "An agent's MCP client starts it in the project's folder, or names the config with --config.",
      "Sessions it opens type the config's secrets from its own environment, when it started the session holder.",
      'A request the client cancels stops its call. When its input ends it closes the sessions it opened, then exits.',
      "The client's settings must pass on every variable the config's secrets read, PATH, and the temporary folder",
      '(TMPDIR, and TEMP and TMP on Windows) as a terminal has it, so both reach one session holder.',
      'A run can take minutes: give the tools a timeout of 600 seconds, as Codex takes with tool_timeout_sec = 600.',
      "Every run is strict unless the config says strict: false. A strict run fails on a rule's warning. The run tool's strict: false lets such a run pass, as --no-strict does.",
    ].join('\n'),
    options,
    notes: 'Exit codes: 0 its input ended, 2 the command line is wrong, 130 interrupted.',
    async run(args, dependencies) {
      const parsed = parseArguments(options, args)
      if (parsed.positionals.length > 0) throw new UsageError(`mcp takes no arguments, and received ${parsed.positionals.join(' ')}. Name the config with --config.`)
      const given = parsed.value('config')
      const config = resolve(dependencies.cwd, given ?? defaultConfigFile)
      // Each tool's call carries a signal of its own, which the server stops when the request is cancelled or the server
      // ends, so the client takes none for its life: the server's last calls close the sessions it opened.
      const server = new McpServer({
        version: dependencies.version,
        connect: () => parts.connect({ config, env: dependencies.env }),
        checkConfig: () => configProblem(given, dependencies),
        runCommand: (command, signal) => runHere(command, { ...dependencies, signal }, given),
        send: (line) => {
          dependencies.stdout.write(line)
        },
        log: (line) => {
          dependencies.stderr.write(`${line}\n`)
        },
      })
      const problem = configProblem(given, dependencies)
      const serving = problem === undefined ? `serving ${config} on standard input and output` : 'serving on standard input and output, with no config yet'
      dependencies.stderr.write(`retest mcp ${dependencies.version}: ${serving}.\n`)
      if (problem !== undefined) dependencies.stderr.write(`retest mcp: ${problem} Each tool says so until it is there.\n`)
      await serve(parts.input(), server, dependencies.signal)
      return dependencies.signal.aborted ? interruptedExitCode(dependencies.signal) : 0
    },
  }
}

export const mcpCommand: Command = mcpCommandWith({ input: () => process.stdin, connect: connectClient })

// Why a tool cannot call now, in the sentence `retest session` gives for the same config, or nothing when it can.
function configProblem(given: string | undefined, dependencies: Pick<CliDependencies, 'cwd'>): string | undefined {
  try {
    configFile(given, dependencies)
    return undefined
  } catch (error) {
    if (error instanceof CliError) return error.message
    throw error
  }
}

const commands: Readonly<Record<CommandCall['command'], Command>> = { verify: verifyCommand, score: scoreCommand }

// verify and score run here, as `retest verify --json` and `retest score --json` run in this folder, with the config
// the server was given when the command reads one. The answer is the JSON they print, with any lines written to
// standard error attached as `errors` (or returned as an error when stdout is empty). A command line they refuse
// answers the sentence they refuse it with.
async function runHere({ command, args, noConfig }: CommandCall, dependencies: CliDependencies, config: string | undefined): Promise<AnswerText> {
  const run = commands[command]
  const printed = { stdout: '', stderr: '' }
  const into = (stream: keyof typeof printed): Terminal => ({ isTTY: false, write: (text: string) => (printed[stream] += text) })
  const named = config !== undefined && noConfig !== true && Object.hasOwn(run.options, 'config') ? ['--config', config] : []
  // A tool takes no --browser, so with no config the one way on is a config.
  if (noConfig !== true && config === undefined && statIfPresent(resolve(dependencies.cwd, defaultConfigFile)) === undefined) return { ok: false, text: missingConfig(`${command} runs the tests with the config.`).message }
  try {
    await run.run(['--json', ...named, ...args], { ...dependencies, stdout: into('stdout'), stderr: into('stderr') })
  } catch (error) {
    if (error instanceof CliError) return { ok: false, text: error.message }
    throw error
  }
  return commandAnswer(printed.stdout, printed.stderr)
}

/** Formats captured `--json` stdout and stderr without corrupting JSON output. */
export function commandAnswer(stdout: string, stderr: string): AnswerText {
  const out = stdout.trim()
  const err = stderr.trim()
  if (out === '') return { ok: false, text: stderr.trimEnd() || 'Command produced no output.' }
  if (err === '') return { ok: true, text: stdout.trimEnd() }
  const errors = err.split(/\r?\n/)
  try {
    const parsed: unknown = JSON.parse(out)
    if (isPlainObject(parsed)) return { ok: true, text: JSON.stringify({ ...parsed, errors }) }
  } catch {
    // Fall back safely when stdout is not JSON.
  }
  return { ok: true, text: `${stdout.trimEnd()}\n${err}` }
}

// Hands each line of `input` to the server until the input ends, the command is interrupted or the server can no
// longer write, then ends the server.
async function serve(input: Readable, server: McpServer, signal: AbortSignal): Promise<void> {
  const lines = createInterface({ input, crlfDelay: Infinity, terminal: false })
  const closed = Promise.withResolvers<void>()
  let open = true
  const stop = (): void => {
    if (!open) return
    open = false
    lines.close()
  }
  lines.on('line', (line) => server.receive(line))
  lines.once('close', () => {
    open = false
    closed.resolve()
  })
  signal.addEventListener('abort', stop, { once: true })
  void server.ended.then(stop)
  if (signal.aborted) stop()
  await closed.promise
  signal.removeEventListener('abort', stop)
  await server.end()
}

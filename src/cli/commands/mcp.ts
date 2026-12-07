import type { Readable } from 'node:stream'
import type { CliDependencies, Command } from '../command.ts'
import type { ConnectSession } from './session.ts'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { McpServer } from '../../mcp/server.ts'
import { interruptedExitCode } from '../../runner/outcome.ts'
import { parseArguments, value } from '../arguments.ts'
import { defaultConfigFile } from '../config-file.ts'
import { CliError, UsageError } from '../errors.ts'
import { configFile } from './session.ts'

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
    summary: 'Serve the session commands to a coding agent over MCP',
    description: [
      'Serves run, open, look, try and close to a coding agent, as an MCP server on standard input and output.',
      'Each tool makes the same call as the command of its name, and answers with the same text.',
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
        send: (line) => {
          dependencies.stdout.write(line)
        },
        log: (line) => {
          dependencies.stderr.write(`${line}\n`)
        },
      })
      const problem = configProblem(given, dependencies)
      dependencies.stderr.write(`retest mcp ${dependencies.version}: serving ${config} on standard input and output.\n`)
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

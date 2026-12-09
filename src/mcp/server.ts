import type { CallOptions, ClientAnswer } from '../session/client.ts'
import type { AnswerText } from '../session/answer-text.ts'
import type { SessionCall } from '../session/wire.ts'
import type { Guide } from './guide.ts'
import type { RequestId, RpcError } from './messages.ts'
import type { CommandCall } from './tools.ts'
import { errorMessage } from '../protocol/failures.ts'
import { isPlainObject, parse } from '../protocol/schema.ts'
import { answerText } from '../session/answer-text.ts'
import { closeAnswerSchema, openAnswerSchema, runAnswerSchema } from '../session/wire.ts'
import { skillGuide } from './guide.ts'
import { errorLine, isRequestId, legacyVersions, metaKeys, modernVersions, readMessage, resultLine, rpcCodes } from './messages.ts'
import { findTool, tools } from './tools.ts'

// `retest mcp`: a Model Context Protocol server with seven tools and the guide, spoken directly over standard input and
// output. It speaks both eras of the protocol, as 2026-07-28 lets a server do: a client that sends `initialize` gets a
// handshake revision for the life of the process, and a request that names 2026-07-28 in its `_meta` is answered on
// its own. A session tool makes one call through the session client and answers with the text `retest session` prints
// for the same call; verify and score run here, as their commands do. A cancelled request stops its call. The server
// decides nothing about a session; it remembers which ones its own calls opened, and closes those when it ends, so a
// client that starts it again is not held back by the sessions of the one before.

/** What every tool's call goes through: the session client, or a fake of it. `options.signal` stops one call. */
export type SessionCaller = { call(call: SessionCall, options?: CallOptions): Promise<ClientAnswer> }

/**
 * How a server is made. `connect` makes the session client, once, at the first tool call. `checkConfig` reads the
 * config file's place before each session call and gives the sentence the command line gives when it is not there.
 * `runCommand` runs verify or score in this process, until `signal` stops it, and gives the text to answer. `send`
 * writes one whole line to standard output and `log` one line to standard error; nothing else is written anywhere.
 */
export type McpServerOptions = {
  readonly version: string
  readonly connect: () => Promise<SessionCaller>
  readonly checkConfig: () => string | undefined
  readonly runCommand: (command: CommandCall, signal: AbortSignal) => Promise<AnswerText>
  readonly send: (line: string) => void
  readonly log: (line: string) => void
  readonly guide?: Guide
  readonly now?: () => number
}

/** The era a request is answered in: a handshake revision the process agreed on, or 2026-07-28 and after. */
type Era = 'legacy' | 'modern'

type Params = Readonly<Record<string, unknown>>

/** How long a client may keep a list or a resource before reading it again: none, so it is never stale. */
const ttlMs = 0

/** How long the server waits, as it ends, for the sessions it opened to close. */
const closeOnEndWithinMs = 15_000

const capabilities = { tools: {}, resources: {} }

/**
 * The server: it reads one line at a time and answers each request on standard output. Requests run side by side; a
 * cancelled one is stopped and left unanswered. `end` stops every call, closes the sessions the server's calls opened,
 * and settles once each request has.
 *
 * @example const server = new McpServer({ version, connect, checkConfig, send, log }); lines.on('line', (line) => server.receive(line))
 */
export class McpServer {
  readonly #options: McpServerOptions
  readonly #guide: Guide
  readonly #running = new Map<string, AbortController>()
  readonly #pending = new Set<Promise<void>>()
  readonly #ended = Promise.withResolvers<void>()
  // The sessions this server's calls opened or kept, which it closes as it ends.
  readonly #opened = new Set<string>()
  #legacy: string | undefined
  #ending = false
  #endingWork: Promise<void> | undefined
  #caller: Promise<SessionCaller> | undefined

  constructor(options: McpServerOptions) {
    this.#options = options
    this.#guide = options.guide ?? skillGuide()
  }

  /** Settles once the server has ended: `end` was called, or standard output could not be written. */
  get ended(): Promise<void> {
    return this.#ended.promise
  }

  /** Reads one line from standard input and answers it. A blank line is not a message and gets nothing. */
  receive(line: string): void {
    if (this.#ending || line.trim() === '') return
    const message = readMessage(line)
    switch (message.kind) {
      case 'invalid':
        this.#options.log(`retest mcp: a line on standard input is not a message it can read, answered with error ${message.error.code}.`)
        this.#send(errorLine(message.id, message.error))
        return
      case 'unanswered':
        return
      case 'notification':
        this.#notification(message.method, message.params)
        return
      case 'request':
        this.#request(message.id, message.method, message.params)
    }
  }

  /**
   * Stops every running call, sends nothing more, closes the sessions its own calls opened that are still open, and
   * settles once each request has. A second call waits for the first.
   */
  end(): Promise<void> {
    this.#ending = true
    this.#endingWork ??= this.#end()
    return this.#endingWork
  }

  async #end(): Promise<void> {
    for (const controller of this.#running.values()) controller.abort()
    await Promise.allSettled([...this.#pending])
    await this.#closeOpened()
    this.#ended.resolve()
  }

  // Closes each session this server opened, within `closeOnEndWithinMs` in all. One closed meanwhile by another client
  // answers that it ended, which is nothing to do.
  async #closeOpened(): Promise<void> {
    const caller = this.#caller
    if (caller === undefined || this.#opened.size === 0) return
    const signal = AbortSignal.timeout(closeOnEndWithinMs)
    try {
      const client = await caller
      for (const session of [...this.#opened]) {
        const closed = await client.call({ call: 'close', args: { session } }, { signal })
        this.#opened.delete(session)
        if (closed.ok) this.#options.log(`retest mcp: closed session ${session}, which it opened, as it ended.`)
      }
    } catch (error) {
      this.#options.log(`retest mcp: could not close the sessions it opened: ${errorMessage(error)}`)
    }
  }

  #notification(method: string, params: Params): void {
    // `notifications/initialized` says the client is ready. This server sends no requests, so it waits on nothing.
    // Every other notification but a cancel is one this server has no use for, and JSON-RPC answers none.
    if (method !== 'notifications/cancelled') return
    const requestId = params['requestId']
    if (isRequestId(requestId)) this.#running.get(idKey(requestId))?.abort()
  }

  #request(id: RequestId, method: string, params: Params): void {
    if (this.#running.has(idKey(id))) return this.#error(id, invalidRequest(`Request ${JSON.stringify(id)} is still running. Each request needs an id of its own.`))
    if (method === 'initialize') return this.#initialize(id, params)
    const era = this.#eraOf(method, params)
    if (!era.ok) return this.#error(id, era.error)
    this.#serve(id, method, params, era.era)
  }

  // A request before any `initialize` speaks 2026-07-28 or later, and names its version and capabilities in `_meta`.
  // A ping may come before `initialize` in the handshake revisions.
  #eraOf(method: string, params: Params): { ok: true; era: Era } | { ok: false; error: RpcError } {
    if (this.#legacy !== undefined) return { ok: true, era: 'legacy' }
    const given = params['_meta']
    const meta: Readonly<Record<string, unknown>> = isPlainObject(given) ? given : {}
    const version = meta[metaKeys.protocolVersion]
    if (version === undefined && method === 'ping') return { ok: true, era: 'legacy' }
    if (version === undefined) return { ok: false, error: invalidParams(`The server is not initialized, and the request names no protocol version in params._meta["${metaKeys.protocolVersion}"]. Send initialize first, or name the version.`) }
    if (typeof version !== 'string') return { ok: false, error: invalidParams(`params._meta["${metaKeys.protocolVersion}"] must be text, such as "${modernVersions[0]}".`) }
    if (!modernVersions.includes(version)) return { ok: false, error: { code: rpcCodes.unsupportedProtocolVersion, message: 'Unsupported protocol version', data: { supported: [...modernVersions], requested: version } } }
    if (!isPlainObject(meta[metaKeys.clientCapabilities])) return { ok: false, error: invalidParams(`The request names no client capabilities in params._meta["${metaKeys.clientCapabilities}"].`) }
    return { ok: true, era: 'modern' }
  }

  #serve(id: RequestId, method: string, params: Params, era: Era): void {
    switch (method) {
      case 'ping':
        if (era === 'legacy') return this.#complete(id, era, {})
        break
      case 'server/discover':
        if (era === 'modern') return this.#discover(id, era)
        break
      case 'tools/list':
        return this.#listed(id, era, params, () => ({ tools: tools.map((each) => each.definition) }))
      case 'tools/call':
        return this.#callTool(id, era, params)
      case 'resources/list':
        return this.#listed(id, era, params, () => ({ resources: this.#guide.resources() }))
      case 'resources/templates/list':
        return this.#listed(id, era, params, () => ({ resourceTemplates: [] }))
      case 'resources/read':
        return this.#readResource(id, era, params)
    }
    this.#error(id, { code: rpcCodes.methodNotFound, message: `Method not found: ${method}. This server has tools and resources only.` })
  }

  #initialize(id: RequestId, params: Params): void {
    if (this.#legacy !== undefined) return this.#error(id, invalidRequest('The server is already initialized. A process is initialized once.'))
    const requested = params['protocolVersion']
    if (typeof requested !== 'string') return this.#error(id, invalidParams('initialize needs "protocolVersion", the newest revision the client speaks.'))
    // A revision this server speaks is answered with itself; any other with the newest it speaks, which the client
    // takes or leaves.
    const version = legacyVersions.includes(requested) ? requested : legacyVersions[0]
    const instructions = this.#read(id, () => this.#guide.instructions())
    if (instructions === undefined) return
    this.#legacy = version
    this.#send(resultLine(id, { protocolVersion: version, capabilities, serverInfo: this.#serverInfo(), instructions }))
  }

  #discover(id: RequestId, era: Era): void {
    const instructions = this.#read(id, () => this.#guide.instructions())
    if (instructions === undefined) return
    this.#cacheable(id, era, { supportedVersions: [...modernVersions], capabilities, instructions })
  }

  // A list comes in one page: this server hands out no cursor, so any cursor is one it never gave.
  #listed(id: RequestId, era: Era, params: Params, list: () => Record<string, unknown>): void {
    if (params['cursor'] !== undefined) return this.#error(id, invalidParams('This list has one page, so there is no cursor to give.'))
    const body = this.#read(id, list)
    if (body !== undefined) this.#cacheable(id, era, body)
  }

  #readResource(id: RequestId, era: Era, params: Params): void {
    const uri = params['uri']
    if (typeof uri !== 'string') return this.#error(id, invalidParams('resources/read needs the resource\'s "uri".'))
    const text = this.#read(id, () => this.#guide.read(uri) ?? null)
    if (text === undefined) return
    if (text === null) {
      const code = era === 'legacy' ? rpcCodes.resourceNotFound : rpcCodes.invalidParams
      return this.#error(id, { code, message: `Resource not found: ${uri}. The guide's resources are listed by resources/list.`, data: { uri } })
    }
    this.#cacheable(id, era, { contents: [{ uri, mimeType: 'text/markdown', text }] })
  }

  #callTool(id: RequestId, era: Era, params: Params): void {
    const name = params['name']
    if (typeof name !== 'string') return this.#error(id, invalidParams('tools/call needs the tool\'s "name".'))
    const tool = findTool(name)
    if (tool === undefined) return this.#error(id, invalidParams(`Unknown tool: ${name}. The tools are ${tools.map((each) => each.definition.name).join(', ')}.`))
    const read = tool.read(params['arguments'] === undefined ? {} : params['arguments'])
    if (!read.ok) return this.#complete(id, era, toolResult({ ok: false, text: read.problem }))
    const { call } = read
    // verify and score follow their own command's rule for the config.
    const problem = 'command' in call ? undefined : this.#options.checkConfig()
    if (problem !== undefined) return this.#complete(id, era, toolResult({ ok: false, text: problem }))
    const key = idKey(id)
    const controller = new AbortController()
    this.#running.set(key, controller)
    const settled = (): boolean => this.#ending || controller.signal.aborted
    // A command runs in this process, so a cancelled one is waited for until it has stopped, as an interrupt stops it.
    const answering: Promise<AnswerText | undefined> = 'command' in call ? this.#options.runCommand(call, controller.signal) : this.#answer(call, controller.signal)
    const work: Promise<void> = answering
      .then(
        (shown) => {
          if (shown !== undefined && !settled()) this.#complete(id, era, toolResult(shown))
        },
        (error: unknown) => {
          if (settled()) return
          this.#options.log(`retest mcp: the ${name} tool failed: ${errorMessage(error)}`)
          this.#error(id, { code: rpcCodes.internalError, message: `Retest's MCP server failed on the ${name} tool: ${errorMessage(error)}` })
        },
      )
      .finally(() => {
        this.#running.delete(key)
        this.#pending.delete(work)
      })
    this.#pending.add(work)
  }

  // One call through the session client, and the text `retest session` prints for its answer too. Undefined when the
  // request was cancelled first: the call is stopped in the holder, and nobody is told.
  async #answer(call: SessionCall, signal: AbortSignal): Promise<AnswerText | undefined> {
    this.#caller ??= this.#options.connect()
    const caller = await this.#caller
    const answer = await untilAborted(caller.call(call, { signal }), signal)
    if (answer === undefined) return undefined
    this.#remember(call, answer)
    return answerText(call, answer, (this.#options.now ?? Date.now)())
  }

  // Which sessions the server's own calls opened, from their answers: an open's session, a run's kept screen; and
  // which of them a close of its own closed.
  #remember(call: SessionCall, answer: ClientAnswer): void {
    if (!answer.ok) return
    if (call.call === 'open') {
      const opened = parse(openAnswerSchema, answer.answer)
      if (opened.ok) this.#opened.add(opened.value.session.id)
    } else if (call.call === 'run') {
      const ran = parse(runAnswerSchema, answer.answer)
      if (ran.ok && ran.value.session !== null) this.#opened.add(ran.value.session.id)
    } else if (call.call === 'close') {
      const closed = parse(closeAnswerSchema, answer.answer)
      if (closed.ok && closed.value.session !== undefined) this.#opened.delete(closed.value.session.id)
    }
  }

  // A result in the era's shape. 2026-07-28 asks for `resultType` on every result and lets the server name itself.
  #complete(id: RequestId, era: Era, body: Record<string, unknown>): void {
    const result = era === 'modern' ? { resultType: 'complete', ...body, _meta: { [metaKeys.serverInfo]: this.#serverInfo() } } : body
    this.#send(resultLine(id, result))
  }

  // A list, the discovery and a resource carry how long they may be kept in 2026-07-28.
  #cacheable(id: RequestId, era: Era, body: Record<string, unknown>): void {
    this.#complete(id, era, era === 'modern' ? { ...body, ttlMs, cacheScope: 'public' } : body)
  }

  #error(id: RequestId | undefined, error: RpcError): void {
    this.#send(errorLine(id, error))
  }

  // Reads the guide or a list for an answer. A guide that cannot be read is an internal error, answered and logged.
  #read<T>(id: RequestId, reading: () => T): T | undefined {
    try {
      return reading()
    } catch (error) {
      this.#options.log(`retest mcp: ${errorMessage(error)}`)
      this.#error(id, { code: rpcCodes.internalError, message: errorMessage(error) })
      return undefined
    }
  }

  #serverInfo(): { name: string; version: string } {
    return { name: 'retest', version: this.#options.version }
  }

  // Standard output that cannot be written ends the server: no answer can reach the client any more.
  #send(line: string): void {
    if (this.#ending) return
    try {
      this.#options.send(line)
    } catch (error) {
      this.#options.log(`retest mcp: standard output could not be written, so the server ends: ${errorMessage(error)}`)
      void this.end()
    }
  }
}

function toolResult(shown: AnswerText): Record<string, unknown> {
  return { content: [{ type: 'text', text: shown.text }], ...(shown.ok ? {} : { isError: true }) }
}

function invalidParams(message: string): RpcError {
  return { code: rpcCodes.invalidParams, message: `Invalid params: ${message}` }
}

function invalidRequest(message: string): RpcError {
  return { code: rpcCodes.invalidRequest, message: `Invalid request: ${message}` }
}

// "1" and 1 are two ids.
function idKey(id: RequestId): string {
  return `${typeof id}:${String(id)}`
}

// What `work` gives, or undefined as soon as `signal` aborts.
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  if (signal.aborted) return Promise.resolve(undefined)
  const stopped = Promise.withResolvers<undefined>()
  const stop = (): void => stopped.resolve(undefined)
  signal.addEventListener('abort', stop, { once: true })
  return Promise.race([work, stopped.promise]).finally(() => signal.removeEventListener('abort', stop))
}

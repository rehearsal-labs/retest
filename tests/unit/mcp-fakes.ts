import type { Guide } from '../../src/mcp/guide.ts'
import type { RequestId } from '../../src/mcp/messages.ts'
import type { McpServerOptions } from '../../src/mcp/server.ts'
import type { CallOptions, ClientAnswer } from '../../src/session/client.ts'
import type { OpenAnswer, SessionCall } from '../../src/session/wire.ts'
import assert from 'node:assert/strict'
import { McpServer } from '../../src/mcp/server.ts'
import { isPlainObject } from '../../src/protocol/schema.ts'

// An MCP server over a fake session client, for the `mcp-*` unit tests: every message it writes is read back from its
// own line, every call its tools make is kept, and each call is answered by the test. Nothing starts a holder or a
// browser.

/** How the fake session client answers a call, given the options it was called with. */
export type Answers = (call: SessionCall, options: CallOptions) => ClientAnswer | Promise<ClientAnswer>

/** A message the server wrote, read from its line. */
export type Written = Readonly<Record<string, unknown>>

export type Served = {
  readonly server: McpServer
  readonly calls: SessionCall[]
  /** The signal each call was made with, in the order of `calls`. */
  readonly signals: (AbortSignal | undefined)[]
  readonly logs: string[]
  /** Every message the server wrote so far. */
  readonly written: Written[]
  /** Sends a message as one line, as an MCP client writes it. */
  send(message: unknown): void
  /** Sends a line as it is. */
  line(text: string): void
  /** The answer to the request of `id`, once the server has written it. */
  answer(id: RequestId): Promise<Written>
  /** The result of the request of `id`; fails when the answer is an error. */
  result(id: RequestId): Promise<Written>
  /** The error of the request of `id`; fails when the answer is a result. */
  error(id: RequestId): Promise<{ code: number; message: string; data?: unknown }>
}

export type ServeOptions = {
  readonly answers?: Answers
  /** How verify and score are answered. Default: a failure, since a session test runs neither. */
  readonly runCommand?: McpServerOptions['runCommand']
  readonly configProblem?: string
  readonly guide?: Guide
  readonly now?: () => number
}

export const legacyRevision = '2025-11-25'

export const modernRevision = '2026-07-28'

/** The `_meta` a 2026-07-28 request carries. */
export const modernMeta: Readonly<Record<string, unknown>> = {
  'io.modelcontextprotocol/protocolVersion': modernRevision,
  'io.modelcontextprotocol/clientCapabilities': {},
  'io.modelcontextprotocol/clientInfo': { name: 'a test', version: '1.0.0' },
}

/** An open answer of session s1 on the web app, which may type the secret password. */
export const openAnswer: OpenAnswer = {
  session: {
    id: 's1',
    app: 'web',
    target: 'chromium',
    engine: 'chromium',
    address: null,
    baseUrl: 'http://127.0.0.1:4173',
    openedAt: '2026-11-29T10:00:00.000Z',
    lastCallAt: '2026-11-29T10:00:00.000Z',
    secrets: ['password'],
    browser: { product: 'HeadlessChrome', version: '140.0.7339.0', processIds: [4242] },
  },
  withheld: [],
  holder: { pid: 4141, startedAt: '2026-11-29T10:00:00.000Z', retest: '0.6.0', project: '/work/shop', config: '/work/shop/retest.config.ts', sessions: 1 },
}

/**
 * A server whose session client is a fake that `answers` each call. Each line it writes must be one JSON-RPC message
 * and its newline, and nothing else.
 */
export function serve(options: ServeOptions = {}): Served {
  const calls: SessionCall[] = []
  const signals: (AbortSignal | undefined)[] = []
  const logs: string[] = []
  const written: Written[] = []
  const waiting = new Map<string, (message: Written) => void>()
  const answers: Answers = options.answers ?? (() => ({ ok: true, answer: openAnswer }))
  const server = new McpServer({
    version: '0.0.0',
    connect: async () => ({
      call: async (call, callOptions = {}) => {
        calls.push(call)
        signals.push(callOptions.signal)
        return answers(call, callOptions)
      },
    }),
    checkConfig: () => options.configProblem,
    runCommand: options.runCommand ?? (() => Promise.reject(new Error('This test runs no command.'))),
    send: (line) => {
      assert.ok(line.endsWith('\n') && line.indexOf('\n') === line.length - 1, `one message per line: ${JSON.stringify(line)}`)
      const message: unknown = JSON.parse(line)
      assert.ok(isPlainObject(message) && message['jsonrpc'] === '2.0', `a JSON-RPC message: ${line}`)
      written.push(message)
      const id = message['id']
      if (typeof id === 'string' || typeof id === 'number') waiting.get(key(id))?.(message)
    },
    log: (line) => logs.push(line),
    ...(options.guide === undefined ? {} : { guide: options.guide }),
    ...(options.now === undefined ? {} : { now: options.now }),
  })
  const answer = (id: RequestId): Promise<Written> => {
    const found = written.find((message) => message['id'] === id)
    if (found !== undefined) return Promise.resolve(found)
    return new Promise((resolve) => waiting.set(key(id), resolve))
  }
  return {
    server,
    calls,
    signals,
    logs,
    written,
    send: (message) => server.receive(JSON.stringify(message)),
    line: (text) => server.receive(text),
    answer,
    async result(id) {
      const message = await answer(id)
      const result = message['result']
      assert.ok(isPlainObject(result), `request ${id} has a result: ${JSON.stringify(message)}`)
      return result
    },
    async error(id) {
      const message = await answer(id)
      const error = message['error']
      assert.ok(isPlainObject(error), `request ${id} has an error: ${JSON.stringify(message)}`)
      const code = error['code']
      const text = error['message']
      assert.ok(typeof code === 'number' && typeof text === 'string', JSON.stringify(error))
      return { code, message: text, ...(error['data'] === undefined ? {} : { data: error['data'] }) }
    },
  }
}

/** A server that has been through the handshake of `revision`. */
export async function initialized(options: ServeOptions = {}, revision: string = legacyRevision): Promise<Served> {
  const served = serve(options)
  served.send({ jsonrpc: '2.0', id: 'init', method: 'initialize', params: { protocolVersion: revision, capabilities: {}, clientInfo: { name: 'a test', version: '1.0.0' } } })
  await served.result('init')
  served.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
  return served
}

/** Calls a tool and gives its result's text and whether it is an error. */
export async function callTool(served: Served, id: RequestId, name: string, args: unknown, meta?: unknown): Promise<{ text: string; isError: boolean; result: Written }> {
  const params = { name, arguments: args, ...(meta === undefined ? {} : { _meta: meta }) }
  served.send({ jsonrpc: '2.0', id, method: 'tools/call', params })
  const result = await served.result(id)
  return { ...toolText(result), result }
}

/** A tool result's one text and its error flag. */
export function toolText(result: Written): { text: string; isError: boolean } {
  const content = result['content']
  assert.ok(Array.isArray(content) && content.length === 1, `one content item: ${JSON.stringify(result)}`)
  const item: unknown = content[0]
  assert.ok(isPlainObject(item) && item['type'] === 'text', JSON.stringify(item))
  const text = item['text']
  assert.ok(typeof text === 'string', JSON.stringify(item))
  const isError = result['isError']
  assert.ok(isError === undefined || isError === true, 'isError is set only on an error')
  return { text, isError: isError === true }
}

function key(id: RequestId): string {
  return `${typeof id}:${String(id)}`
}

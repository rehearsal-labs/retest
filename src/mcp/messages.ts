import { isPlainObject } from '../protocol/schema.ts'

// JSON-RPC 2.0 as the Model Context Protocol uses it over standard input and output: one message per line, a request
// with an id the answer carries back, a notification with none, and no batches. README.md beside this file names the
// revisions of the protocol this server speaks and where each rule comes from.

/** A request's id: text or a whole number. MCP never allows `null`. */
export type RequestId = string | number

/** A JSON-RPC error: a code, one short sentence, and anything more. */
export type RpcError = { readonly code: number; readonly message: string; readonly data?: unknown }

/** The error codes this server answers with. */
export const rpcCodes = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
  /** A resource that is not there, in the revisions with an `initialize` handshake. 2026-07-28 says `invalidParams`. */
  resourceNotFound: -32002,
  /** A request names a protocol version this server does not speak, in 2026-07-28. */
  unsupportedProtocolVersion: -32022,
} as const

/** The revisions where every request names its version in `_meta` and nothing is negotiated first, newest first. */
export const modernVersions: readonly [string, ...string[]] = ['2026-07-28']

/**
 * The revisions with an `initialize` handshake that this server speaks, newest first. 2025-03-26 is left out: it is
 * the one revision that asks a server to take a batch of messages, and a client that asks for it is offered the newest.
 */
export const legacyVersions: readonly [string, ...string[]] = ['2025-11-25', '2025-06-18', '2024-11-05']

/** The keys of `_meta` that 2026-07-28 reserves for the protocol. */
export const metaKeys = {
  protocolVersion: 'io.modelcontextprotocol/protocolVersion',
  clientCapabilities: 'io.modelcontextprotocol/clientCapabilities',
  serverInfo: 'io.modelcontextprotocol/serverInfo',
} as const

/** One line read: a request, a notification, a line to leave unanswered, or the error a line that is neither gets. */
export type Message =
  | { readonly kind: 'request'; readonly id: RequestId; readonly method: string; readonly params: Readonly<Record<string, unknown>> }
  | { readonly kind: 'notification'; readonly method: string; readonly params: Readonly<Record<string, unknown>> }
  | { readonly kind: 'unanswered'; readonly why: string }
  | { readonly kind: 'invalid'; readonly id?: RequestId; readonly error: RpcError }

/**
 * Reads one line as a JSON-RPC message. A line that is not one is an error to answer, under the id it carried when
 * that id can be read. A response, which this server never asked for, and a notification it cannot read are left
 * unanswered, as JSON-RPC asks.
 *
 * @example readMessage('{"jsonrpc":"2.0","id":1,"method":"ping"}') // { kind: 'request', id: 1, method: 'ping', params: {} }
 */
export function readMessage(line: string): Message {
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch {
    return { kind: 'invalid', error: { code: rpcCodes.parseError, message: 'Parse error: the line is not JSON.' } }
  }
  if (Array.isArray(value)) return invalid(undefined, 'Invalid request: this server takes one message per line, and no batch.')
  if (!isPlainObject(value)) return invalid(undefined, 'Invalid request: a message is a JSON object.')
  const hasId = Object.hasOwn(value, 'id')
  const id = value['id']
  const readId = isRequestId(id) ? id : undefined
  if (value['jsonrpc'] !== '2.0') return invalid(readId, 'Invalid request: "jsonrpc" must be "2.0".')
  const method = value['method']
  if (method === undefined) {
    if (hasId && (Object.hasOwn(value, 'result') || Object.hasOwn(value, 'error'))) return { kind: 'unanswered', why: 'a response, and this server sends no requests' }
    return invalid(readId, 'Invalid request: a message without a method is a response, with an id and a result or an error.')
  }
  if (hasId && readId === undefined) return invalid(undefined, 'Invalid request: an id is text or a whole number, never null.')
  if (typeof method !== 'string') return hasId ? invalid(readId, 'Invalid request: "method" must be text.') : { kind: 'unanswered', why: 'a notification whose method is not text' }
  const params = value['params'] === undefined ? {} : value['params']
  if (!isPlainObject(params)) {
    if (readId === undefined) return { kind: 'unanswered', why: `a ${method} notification whose params are not an object` }
    return { kind: 'invalid', id: readId, error: { code: rpcCodes.invalidParams, message: `Invalid params: the params of ${method} must be an object.` } }
  }
  if (readId === undefined) return { kind: 'notification', method, params }
  return { kind: 'request', id: readId, method, params }
}

/** Whether a value can be a request's id. */
export function isRequestId(value: unknown): value is RequestId {
  return typeof value === 'string' || (typeof value === 'number' && Number.isInteger(value))
}

/**
 * The line a result travels as, its newline included.
 *
 * @example resultLine(1, {}) // '{"jsonrpc":"2.0","id":1,"result":{}}\n'
 */
export function resultLine(id: RequestId, result: Readonly<Record<string, unknown>>): string {
  return `${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`
}

/**
 * The line an error travels as. With no id that could be read, the error carries none, as MCP's schema writes it.
 *
 * @example errorLine(undefined, { code: -32700, message: 'Parse error: the line is not JSON.' })
 */
export function errorLine(id: RequestId | undefined, error: RpcError): string {
  return `${JSON.stringify({ jsonrpc: '2.0', ...(id === undefined ? {} : { id }), error })}\n`
}

function invalid(id: RequestId | undefined, message: string): Message {
  const error: RpcError = { code: rpcCodes.invalidRequest, message }
  return id === undefined ? { kind: 'invalid', error } : { kind: 'invalid', id, error }
}

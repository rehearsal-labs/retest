import type { CallContext, SessionCall, SessionReply } from './wire.ts'
import { connect } from 'node:net'
import { errorCode } from '../shared/error-code.ts'
import { longestMessage, readReply, writeRequest } from './wire.ts'

// One call on one connection: connect to a holder's socket or pipe, write the call's line, read the answer's line, and
// close. Every way it can go is an answer, never a throw, and nothing it opened outlives it.

/**
 * How one call went: `answered`, with the holder's answer; `absent`, nobody listens there (`code` is the system's,
 * such as `ENOENT` or `ECONNREFUSED`); `cut`, a holder took the call and closed or broke before it answered, or its
 * answer was not one of the wire; `stopped`, the caller's signal stopped it.
 */
export type Exchanged =
  | { readonly kind: 'answered'; readonly reply: SessionReply }
  | { readonly kind: 'absent'; readonly code: string | undefined }
  | { readonly kind: 'cut'; readonly problem: string }
  | { readonly kind: 'stopped' }

/** How long to wait for the connection, and then for the answer; `signal` stops the call. */
export type ExchangeOptions = { readonly connectWithinMs: number; readonly answerWithinMs: number; readonly signal?: AbortSignal }

/**
 * Makes one call at `address` and reads its one answer.
 *
 * @example await exchange(place.address, { id: 'c1', retest, config }, { call: 'list', args: {} }, { connectWithinMs: 2000, answerWithinMs: 60_000 })
 */
export function exchange(address: string, context: CallContext, call: SessionCall, options: ExchangeOptions): Promise<Exchanged> {
  const { promise, resolve } = Promise.withResolvers<Exchanged>()
  if (options.signal?.aborted === true) {
    resolve({ kind: 'stopped' })
    return promise
  }
  const socket = connect(address)
  const chunks: Buffer[] = []
  let size = 0
  let connected = false
  let settled = false
  let timer: NodeJS.Timeout | undefined
  const finish = (outcome: Exchanged): void => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', stop)
    socket.destroy()
    resolve(outcome)
  }
  const stop = (): void => finish({ kind: 'stopped' })
  options.signal?.addEventListener('abort', stop, { once: true })
  timer = setTimeout(() => finish({ kind: 'absent', code: 'ETIMEDOUT' }), options.connectWithinMs)
  socket.once('connect', () => {
    connected = true
    clearTimeout(timer)
    timer = setTimeout(() => finish({ kind: 'cut', problem: `The session holder did not answer within ${options.answerWithinMs} ms.` }), options.answerWithinMs)
    socket.write(writeRequest(context, call))
  })
  socket.on('data', (chunk: Buffer) => {
    const newline = chunk.indexOf(0x0a)
    const kept = newline === -1 ? chunk : chunk.subarray(0, newline)
    size += kept.length
    if (size >= longestMessage) {
      finish({ kind: 'cut', problem: `The session holder's answer is longer than ${longestMessage} bytes.` })
      return
    }
    chunks.push(kept)
    if (newline === -1) return
    const read = readReply(Buffer.concat(chunks).toString('utf8'))
    if (!read.ok) finish({ kind: 'cut', problem: read.problem })
    else if (read.reply.id !== context.id && read.reply.id !== '') finish({ kind: 'cut', problem: `The session holder answered call ${read.reply.id}, not this call, ${context.id}.` })
    else finish({ kind: 'answered', reply: read.reply })
  })
  socket.on('error', (error: Error) => {
    finish(connected ? { kind: 'cut', problem: `The connection to the session holder broke: ${error.message}` } : { kind: 'absent', code: errorCode(error) })
  })
  socket.on('close', () => {
    finish(connected ? { kind: 'cut', problem: 'The session holder closed the connection before it answered.' } : { kind: 'absent', code: undefined })
  })
  return promise
}

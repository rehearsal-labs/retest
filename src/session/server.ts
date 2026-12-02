import type { Server, Socket } from 'node:net'
import type { HolderEnding, SessionHolder } from './holder.ts'
import type { HolderPlace, PlaceSystem } from './place.ts'
import type { CallAnswer } from './wire.ts'
import { randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { errorMessage } from '../protocol/failures.ts'
import { exchange } from './exchange.ts'
import { markEnding, takeLock, writeEnding, writeRecord } from './holder-files.ts'
import { currentAddress, listeningAddress, preparePlace, thisSystem } from './place.ts'
import { longestMessage, readRequest, refusal, writeReply } from './wire.ts'

// The holder's socket. One project has one holder: a starting holder takes the project's lock, asks whoever listens at
// the project's address who it is, and gives up when a holder answers. Only when none does, it removes a socket left
// behind by one that died and listens. Each connection carries one call and its answer. The holder stops listening as
// soon as it begins to end, so a new holder can take the address while the old one closes its browsers.

/** A holder that listens, and settles with how it ended once it has; or one that found another holder, or could not start. */
export type Served = { readonly ok: true; readonly closed: Promise<HolderEnding> } | { readonly ok: false; readonly kind: 'lost' } | { readonly ok: false; readonly kind: 'failed'; readonly message: string }

/** How long a caller has to send its call once connected. */
export const requestWithinMs = 10_000

/** How often an ending holder renews the mark on its record, so a client waits for it for as long as it ends. */
export const endingMarkEveryMs = 5000

// How long a starting holder waits for the holder already at the address to say who it is.
const helloWithinMs = 5000

/**
 * Starts listening for `holder` at its project's place, unless another holder of the project answers there.
 *
 * @example const served = await serveHolder(holder, holderPlace(project)); if (served.ok) await served.closed
 */
export async function serveHolder(holder: SessionHolder, place: HolderPlace, system: PlaceSystem = thisSystem()): Promise<Served> {
  const prepared = preparePlace(place, system)
  if (prepared !== undefined) return { ok: false, kind: 'failed', message: prepared.message }
  const lock = await takeLock(place.lock)
  if (!lock.ok) return { ok: false, kind: 'failed', message: lock.message }
  try {
    const context = { id: `hello-${randomUUID()}`, retest: holder.facts().retest, config: place.project }
    const current = currentAddress(place, system)
    const other = current === undefined ? undefined : await exchange(current, context, { call: 'hello', args: {} }, { connectWithinMs: helloWithinMs, answerWithinMs: helloWithinMs })
    if (other?.kind === 'answered' && other.reply.ok) return { ok: false, kind: 'lost' }
    // Nothing answers: a socket left there is a dead holder's. A named pipe goes with the process that made it.
    if (system.platform !== 'win32') rmSync(place.address, { force: true })
    const address = listeningAddress(place, system)
    const server = createServer((socket) => serveConnection(holder, socket))
    const listening = await listen(server, address)
    if (listening !== undefined) return { ok: false, kind: 'failed', message: `The session holder could not listen at ${address}: ${listening}` }
    writeRecord(place, holder.facts(), address)
    rmSync(place.ended, { force: true })
    return { ok: true, closed: closeWhenEnding(holder, server, place) }
  } finally {
    lock.release()
  }
}

// Marks its record as ending and stops listening as the holder begins to end, renews the mark until it has ended, waits
// for its last connection to close, then writes how it ended.
async function closeWhenEnding(holder: SessionHolder, server: Server, place: HolderPlace): Promise<HolderEnding> {
  const closed = Promise.withResolvers<void>()
  void holder.endingStarted.then(() => {
    markEnding(place, holder.pid)
    const renewing = setInterval(() => markEnding(place, holder.pid), endingMarkEveryMs)
    void holder.ended.finally(() => clearInterval(renewing))
    server.close(() => closed.resolve())
  })
  const ending = await holder.ended
  await closed.promise
  writeEnding(place, ending, holder.pid)
  return ending
}

function listen(server: Server, address: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    const failed = (error: Error): void => resolve(errorMessage(error))
    server.once('error', failed)
    server.listen(address, () => {
      server.off('error', failed)
      // A connection's own errors are answered on the connection; the server's later ones end nothing.
      server.on('error', () => undefined)
      resolve(undefined)
    })
  })
}

// One connection: one call read within its time, its answer written, and the connection closed. A caller that closes
// its connection before the answer has gone away, which stops a run it was waiting for.
function serveConnection(holder: SessionHolder, socket: Socket): void {
  holder.arrived()
  const gone = new AbortController()
  socket.once('close', () => {
    gone.abort()
    holder.left()
  })
  socket.on('error', () => undefined)
  void readLine(socket).then(async (line) => {
    if (line.kind === 'none') {
      socket.destroy()
      return
    }
    const tooLong: CallAnswer = { ok: false, failure: refusal('usage', `A call is at most ${longestMessage} bytes.`, 'bad-request') }
    const read = line.kind === 'line' ? readRequest(line.text) : undefined
    const id = read === undefined ? '' : read.ok ? read.request.id : read.id
    const answer: CallAnswer = read === undefined ? tooLong : read.ok ? await holder.answer(read.request, gone.signal) : { ok: false, failure: read.failure }
    if (socket.destroyed) return
    try {
      socket.end(writeReply(id, answer))
    } catch (error) {
      socket.end(writeReply(id, { ok: false, failure: refusal('test_error', `The session holder could not write its answer: ${errorMessage(error)}`, 'bad-answer') }))
    }
  })
}

type Line = { readonly kind: 'line'; readonly text: string } | { readonly kind: 'too-long' } | { readonly kind: 'none' }

// The first line a caller sends, within `requestWithinMs`.
function readLine(socket: Socket): Promise<Line> {
  const { promise, resolve } = Promise.withResolvers<Line>()
  const chunks: Buffer[] = []
  let size = 0
  const finish = (line: Line): void => {
    clearTimeout(timer)
    socket.off('data', read)
    socket.off('end', ended)
    socket.off('close', ended)
    resolve(line)
  }
  const read = (chunk: Buffer): void => {
    const newline = chunk.indexOf(0x0a)
    const kept = newline === -1 ? chunk : chunk.subarray(0, newline)
    size += kept.length
    if (size >= longestMessage) return finish({ kind: 'too-long' })
    chunks.push(kept)
    if (newline !== -1) finish({ kind: 'line', text: Buffer.concat(chunks).toString('utf8') })
  }
  const ended = (): void => finish({ kind: 'none' })
  const timer = setTimeout(ended, requestWithinMs)
  socket.on('data', read)
  socket.once('end', ended)
  socket.once('close', ended)
  return promise
}

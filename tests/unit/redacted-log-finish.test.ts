import type { OutputRedactor } from '../../src/driver/contract.ts'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { writeRedactedLog } from '../../src/driver/playwright/redacted-log.ts'
import { Redactor } from '../../src/runner/redactor.ts'

// The redacted log's own finish, as an Electron app's log uses it when Retest stops reading output a process left: a
// known secret's start is never written at the cut, and every loss, failure and bound is named.

const cutoff = '\n[retest] Browser output reading stopped after verified process shutdown; later inherited output was not collected.\n'

function capturedLog() {
  const lines: string[] = []
  let closed = false
  return { lines, closed: () => closed, writeFile: async (text: string) => { lines.push(text) }, close: async () => { closed = true } }
}

function observedOutput(streams: readonly PassThrough[], file: ReturnType<typeof capturedLog>, redactor?: Redactor) {
  const supplied = redactor ?? new Redactor()
  const output = writeRedactedLog(streams, file, (text) => supplied.redact(text), () => supplied.stream())
  const finished = Promise.withResolvers<void>()
  let finishes = 0
  let cancellations = 0
  return {
    finished: finished.promise,
    finishes: () => finishes,
    cancellations: () => cancellations,
    output: {
      closed: output.closed,
      writersRemain: () => streams.some((stream) => !stream.readableEnded && !stream.destroyed),
      finishReading: () => {
        finishes += 1
        assert.ok('finishReading' in output && typeof output.finishReading === 'function')
        output.finishReading()
        finished.resolve()
      },
      cancel: () => { cancellations += 1; output.cancel() },
    },
  }
}

test('reader finish preserves full multiline secrets and ordinary partial lines without releasing known prefixes', async () => {
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const file = capturedLog()
  const redactor = new Redactor()
  redactor.learn('password', 'sensitive-prefix\nsensitive-suffix')
  redactor.learn('token', 'tok-5512')
  const observed = observedOutput([stdout, stderr], file, redactor)
  stdout.write('typed sensitive-prefix\n')
  stdout.write('sensitive-suffix\nnormal tail')
  stderr.write('another tok-55')
  observed.output.finishReading()
  assert.deepEqual(await observed.output.closed, [])
  assert.equal(file.lines.join(''), `typed {{password}}\nnormal tailanother ${cutoff}`)
  assert.equal(file.lines.join('').includes('sensitive'), false)
  assert.equal(file.lines.join('').includes('tok-55'), false)
  assert.equal(file.closed(), true)
})

test('a redactor without safe cutoff support reports its withheld tail rather than releasing it', async () => {
  const stream = new PassThrough()
  const file = capturedLog()
  const redacting: OutputRedactor = { write: (text) => text, end: () => 'unsafe-prefix' }
  const output = writeRedactedLog([stream], file, (text) => text, () => redacting)
  stream.write('unsafe-prefix')
  assert.ok('finishReading' in output && typeof output.finishReading === 'function')
  output.finishReading()
  assert.deepEqual(await output.closed, [
    'The browser output redactor cannot safely finish a cut stream; its tail was dropped.',
    'The browser output redactor cannot safely redact a cutoff report; the report was dropped.',
  ])
  assert.equal(file.lines.join(''), '')
})

test('a line-only redactor cannot release a cut partial line that may be an unfinished known value', async () => {
  const stream = new PassThrough()
  const file = capturedLog()
  const redactor = new Redactor()
  redactor.learn('password', 'hunter2')
  const output = writeRedactedLog([stream], file, (text) => redactor.redact(text))
  stream.write('complete hunter2\nsafe hunt')
  assert.ok('finishReading' in output && typeof output.finishReading === 'function')
  output.finishReading()
  assert.deepEqual(await output.closed, [
    'A cut output line could not be checked for an unfinished secret without a streaming redactor, so it was dropped.',
    'The browser output redactor cannot safely redact a cutoff report; the report was dropped.',
  ])
  assert.equal(file.lines.join(''), 'complete {{password}}\n')
  assert.equal(file.lines.join('').includes('hunt'), false)
})

test('reader finish retains read errors while flushing accepted redacted lines and closing the log', async () => {
  const stream = new PassThrough()
  const file = capturedLog()
  const redactor = new Redactor()
  redactor.learn('password', 'hunter2')
  const observed = observedOutput([stream], file, redactor)
  stream.write('accepted hunter2\n')
  stream.emit('error', new Error('fixture read failed'))
  observed.output.finishReading()
  assert.deepEqual(await observed.output.closed, ["Could not read the browser's output: fixture read failed"])
  assert.equal(file.lines.join(''), `accepted {{password}}\n${cutoff}`)
  assert.equal(file.closed(), true)
})

test('reader finish preserves redactor failures at construction, data, cutoff and its own marker', async (context) => {
  for (const stage of ['construct', 'data', 'cut', 'marker'] as const) {
    await context.test(stage, async () => {
      const stream = new PassThrough()
      const file = capturedLog()
      const output = writeRedactedLog([stream], file, (text) => {
        if (stage === 'marker' && text === cutoff) throw new Error('private marker data')
        return text
      }, () => {
        if (stage === 'construct') throw new Error('private construction data')
        return {
          write: (text: string) => {
            if (stage === 'data' || (stage === 'marker' && text === cutoff)) throw new Error('private data')
            return text
          },
          end: () => '',
          cut: () => { if (stage === 'cut') throw new Error('private cutoff data'); return '' },
        }
      })
      stream.write('ordinary line\n')
      assert.ok('finishReading' in output && typeof output.finishReading === 'function')
      output.finishReading()
      assert.deepEqual(await output.closed, ['The browser output redactor failed; its output was dropped.'])
      assert.equal(file.lines.join('').includes('private'), false)
      assert.equal(file.closed(), true)
    })
  }
})

test('a failed redactor stays disabled for later partial secret text at cutoff', async (context) => {
  for (const stage of ['construct', 'data'] as const) {
    await context.test(stage, async () => {
      const stream = new PassThrough()
      const file = capturedLog()
      const writes: string[] = []
      let constructions = 0
      const output = writeRedactedLog([stream], file, (text) => text, () => {
        constructions += 1
        if (constructions > 1) return new Redactor().stream()
        if (stage === 'construct') throw new Error('private constructor failure')
        return {
          write: (text: string) => { writes.push(text); if (writes.length === 1) throw new Error('private data failure'); return text },
          end: () => '',
          cut: () => '',
        }
      })
      if (stage === 'data') stream.write('first\n')
      stream.write('hunter2')
      assert.ok('finishReading' in output && typeof output.finishReading === 'function')
      output.finishReading()
      const problems = await output.closed
      assert.deepEqual(problems, ['The browser output redactor failed; its output was dropped.'])
      assert.deepEqual(writes, stage === 'data' ? ['first\n'] : [])
      assert.equal(file.lines.join(''), cutoff)
      assert.equal(file.lines.join('').includes('hunter2'), false)
      assert.equal(problems.join(' ').includes('private'), false)
    })
  }
})

test('cutoff and loss markers use streaming cut so a known incomplete prefix is withheld', async () => {
  const stream = new PassThrough()
  const file = capturedLog()
  const redactor = new Redactor()
  redactor.learn('first', 'output was not collected.\nremaining-secret')
  redactor.learn('second', 'from the browser log.\nremaining-secret')
  const observed = observedOutput([stream], file, redactor)
  stream.write('x'.repeat(70 * 1024))
  observed.output.finishReading()
  assert.match((await observed.output.closed).join(' '), /oversized/)
  assert.equal(file.lines.join('').includes('output was not collected.'), false)
  assert.equal(file.lines.join('').includes('from the browser log.'), false)
  assert.ok(file.lines[0]?.endsWith('later inherited '))
  assert.ok(file.lines[1]?.endsWith(' '))
})

test('a loss-marker redactor exception is reported without retaining its private exception text', async () => {
  const stream = new PassThrough()
  const file = capturedLog()
  const output = writeRedactedLog([stream], file, (text) => {
    if (text.startsWith('[retest] Retest dropped')) throw new Error('private loss marker exception')
    return text
  })
  stream.end(`${'x'.repeat(70 * 1024)}\n`)
  const problems = await output.closed
  assert.match(problems.join(' '), /oversized/)
  assert.ok(problems.includes('The browser output redactor failed; its output was dropped.'))
  assert.equal(problems.join(' ').includes('private'), false)
  assert.equal(file.lines.join('').includes('private'), false)
})

test('reader finish returns file write, cutoff report and close errors', async () => {
  const stream = new PassThrough()
  const output = writeRedactedLog([stream], {
    writeFile: async () => { throw new Error('disk full') },
    close: async () => { throw new Error('close failed') },
  }, (text) => text, () => new Redactor().stream())
  stream.write('one\n')
  assert.ok('finishReading' in output && typeof output.finishReading === 'function')
  output.finishReading()
  assert.deepEqual(await output.closed, [
    "Could not write the browser's redacted output: disk full",
    "Could not write the browser log's cutoff report: disk full",
    'Could not close the browser log: close failed',
  ])
})

test('reader finish retains the queue byte and line bounds and reports both overflow and cutoff', async () => {
  const stream = new PassThrough()
  const first = Promise.withResolvers<void>()
  const file = capturedLog()
  const output = writeRedactedLog([stream], { writeFile: async (text) => { await first.promise; await file.writeFile(text) }, close: file.close }, (text) => text, () => new Redactor().stream())
  for (let line = 0; line < 4000; line += 1) stream.write(`${'x'.repeat(1000)}\n`)
  assert.ok('finishReading' in output && typeof output.finishReading === 'function')
  output.finishReading()
  first.resolve()
  assert.match((await output.closed).join(' '), /pending log limit/)
  assert.ok(file.lines.length <= 1026)
  assert.ok(Buffer.byteLength(file.lines.join('')) < 1024 * 1024 + 1024)
  assert.ok(file.lines.includes(cutoff), 'the one bounded cutoff marker survives queue overflow')
  assert.match(file.lines.at(-1) ?? '', /Retest dropped/)
})

test('reader finish preserves oversized-line loss and never joins a held secret prefix across the loss', async () => {
  const stream = new PassThrough()
  const file = capturedLog()
  const redactor = new Redactor()
  redactor.learn('password', 'sensitive-prefix\nsensitive-suffix')
  const observed = observedOutput([stream], file, redactor)
  stream.write('typed sensitive-prefix\n')
  stream.write('x'.repeat(70 * 1024))
  observed.output.finishReading()
  assert.match((await observed.output.closed).join(' '), /1 oversized output lines/)
  assert.equal(file.lines.join('').includes('sensitive-prefix'), false)
  assert.ok(file.lines.includes(cutoff))
  assert.match(file.lines.at(-1) ?? '', /Retest dropped/)
})

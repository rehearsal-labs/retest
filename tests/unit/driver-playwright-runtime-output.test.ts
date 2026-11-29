import assert from 'node:assert/strict'
import { once } from 'node:events'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { keepBrowserOutput, outputLineLimit } from '../../src/driver/playwright/runtime-output.ts'

// The browser's own output on the Playwright driver reaches its log a whole line at a time, through the run's
// redactor, so a secret the pipe splits between two reads is still redacted, and a line too long to keep whole is left
// out rather than cut where a secret could be split.

const secret = 'CANARY-93f1-password'
const redact = (text: string): string => text.replaceAll(secret, '{{password}}')

async function written(chunks: readonly (string | Buffer)[]): Promise<string[]> {
  const stream = new PassThrough()
  const lines: string[] = []
  keepBrowserOutput([stream, null], (line) => lines.push(line), redact)
  for (const chunk of chunks) stream.write(chunk)
  stream.end()
  await once(stream, 'end')
  return lines
}

test("a secret the pipe splits between two reads is redacted in the line it belongs to", async () => {
  const lines = await written(['first line\nthe page typed CANARY-93', 'f1-password into a field\nlast'])
  assert.deepEqual(lines, ['first line', 'the page typed {{password}} into a field', 'last'])
  assert.ok(lines.every((line) => !line.includes('CANARY')))
})

test('a character split between two reads and a line that ends in a carriage return reach the log whole', async () => {
  const bytes = Buffer.from('zoë said hi\r\n', 'utf8')
  const split = bytes.indexOf(0xc3) + 1
  assert.deepEqual(await written([bytes.subarray(0, split), bytes.subarray(split)]), ['zoë said hi'])
})

test('a line longer than the log keeps is left out, saying so, and the next line is kept', async () => {
  const long = `${'x'.repeat(outputLineLimit)}${secret}${'y'.repeat(10)}`
  const lines = await written([long.slice(0, outputLineLimit + 5), `${long.slice(outputLineLimit + 5)}\nnext\n`])
  assert.deepEqual(lines, [`[retest] A line of the browser's output longer than ${outputLineLimit} characters was left out.`, 'next'])
})

test('without a redactor each line is written as the browser printed it', async () => {
  const stream = new PassThrough()
  const lines: string[] = []
  keepBrowserOutput([stream], (line) => lines.push(line), undefined)
  stream.end('one\ntwo')
  await once(stream, 'end')
  assert.deepEqual(lines, ['one', 'two'])
})

import type { CapturedFrame } from '../../src/media/capture.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { readPng } from '../../src/shared/png.ts'
import { servePages } from './browser-harness.ts'
import { agentHost, assertActed, openOn } from './agent-harness.ts'

// R1 for an agent session's pictures, which its host shows to people and models: a frame taken while a field shows a
// typed secret is refused under R1, and the live frame source hands none on, as a test's pictures and recording are
// withheld. The page is blue, red while its field holds text, and green once it is empty again. The Firefox and WebKit
// files run this suite on those engines.

// No part of ten characters of the value is a word the session could write for another reason.
const apiKey = 'pk-live-9Xc4m27QwRt8LzB'

const page = `<!doctype html><html><head><meta charset="utf-8"><title>Key</title><link rel="icon" href="data:,"></head>
<body style="margin:0;background:rgb(0,0,255)"><input data-testid="key" type="text" style="position:absolute;left:10px;top:10px"
oninput="document.body.style.background = this.value === '' ? 'rgb(0,255,0)' : 'rgb(255,0,0)'"></body></html>`

type Colour = readonly number[]
const isRed = ([red = 0, green = 0, blue = 0]: Colour): boolean => red > green + blue + 80
const isGreen = ([red = 0, green = 0, blue = 0]: Colour): boolean => green > red + blue + 80

// A picture's colour away from the field.
function colourOf(png: Uint8Array): Colour {
  const image = readPng(png)
  const at = (200 * image.width + 300) * 4
  return [...image.data.subarray(at, at + 3)]
}

test("a frame taken while a field shows a typed secret is refused under R1, the live source hands none on, and both come back once the field is empty", { timeout: 120_000 }, async (t) => {
  const site = await servePages(t, { '/': page })
  const { host } = await agentHost(t, { secrets: { values: { apiKey: { value: apiKey } } } })
  const session = await openOn(host, { app: 'web', purpose: 'discovery', baseUrl: site.url, viewport: { width: 640, height: 400 } })
  assertActed(await session.act({ kind: 'goto', url: '/' }), 'opened the page')
  const granted = session.frameSource()
  assert.ok(granted.ok, granted.ok ? '' : granted.failure.message)
  const clock = (): number => Math.round(performance.now() * 1000)
  const frames: CapturedFrame[] = []
  const started = await granted.source.start({ fps: 10, clock, deliver: (frame) => frames.push(frame), ended: () => undefined, timeoutMs: defaultTimeouts.setup })
  assert.ok(started.ok, started.ok ? '' : started.reason)
  const before = await session.frame()
  assert.ok(before.ok, before.ok ? '' : before.failure.message)

  assertActed(await session.act({ kind: 'fill', locator: { by: 'testId', value: 'key' }, value: { secret: 'apiKey' } }), 'typed the key')
  const typedUs = clock()
  const during = await session.frame()
  await sleep(1500) // the page stays red with the key in its field
  const heldUs = clock()
  assert.ok(!during.ok, 'no frame is handed over while the field shows the key')
  assert.equal(during.failure.details?.['rule'], 'R1')
  assert.match(during.failure.message, /^Refused: R1 secret-stays-out\n/)
  assert.equal(during.failure.message.includes(apiKey), false)
  const inside = frames.filter((frame) => frame.timestampUs > typedUs && frame.timestampUs < heldUs)
  assert.deepEqual(inside.map((frame) => frame.timestampUs), [], 'no live frame arrived while the field showed the key')

  assertActed(await session.act({ kind: 'fill', locator: { by: 'testId', value: 'key' }, value: '' }), 'emptied the field')
  const emptiedUs = clock()
  const deadline = performance.now() + 10_000
  while (!frames.some((frame) => frame.timestampUs > emptiedUs) && performance.now() < deadline) await sleep(50) // the source is read again for a frame it has yet to send
  assert.ok(frames.some((frame) => frame.timestampUs > emptiedUs), 'live frames come again once the field is empty')
  const after = await session.frame()
  assert.ok(after.ok, after.ok ? '' : after.failure.message)
  assert.ok(isGreen(colourOf(after.frame.bytes)), `the frame shows the emptied page: ${JSON.stringify(colourOf(after.frame.bytes))}`)
  assert.equal(isRed(colourOf(after.frame.bytes)), false)
  await granted.source.stop(defaultTimeouts.cleanup)
})

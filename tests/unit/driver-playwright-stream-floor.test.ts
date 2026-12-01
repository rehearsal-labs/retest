import type { CapturedFrame, StartCapture } from '../../src/media/capture.ts'
import type { PageSession } from '../../src/driver/playwright/session.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { paintFloorMs, PlaywrightStreamSource, restartHoldMs } from '../../src/driver/playwright/capture-frames.ts'
import { microsecondsSince } from '../../src/media/capture.ts'

// The floor under Playwright's frame stream (lane E, 2 December 2026): Chrome sends a frame only when the page paints,
// and can send none of a new document's first paint. A stream that hands on no frame painted after the page's main frame
// committed or loaded a document gets a picture of the page instead, never while frames are withheld. The page here is
// made of what the source reaches, so Chrome's loss is made on purpose: its stream sends the first frame and then only
// what a case sends.

type Listener = (value: unknown) => void

// A picture's bytes, told apart from a stream frame's by their first byte.
const pictureBytes = Buffer.from([0x70, 0x69, 0x63])
const streamBytes = Buffer.from([0x73, 0x74, 0x72])

type FakePage = {
  readonly session: PageSession
  /** Sends a stream frame Chrome painted at `paintedAt`, on the wall clock in milliseconds. */
  paint(paintedAt?: number): void
  /** The main frame commits a document, as Playwright's `framenavigated` tells it. */
  navigate(): void
  /** How many pictures were asked for. */
  readonly pictures: () => number
  /** Holds the next picture until `release` is called. */
  holdPictures(): () => void
  /** Makes every picture fail from now on, as one a dialog holds. */
  failPictures(): void
}

function fakePage(): FakePage {
  const listeners = new Map<string, Set<Listener>>()
  let onFrame: ((frame: { data: Buffer; timestamp: number }) => void) | undefined
  let asked = 0
  let hold: Promise<void> | undefined
  let failing = false
  const emit = (event: string, value: unknown): void => {
    for (const listener of listeners.get(event) ?? []) listener(value)
  }
  const page = {
    viewportSize: () => ({ width: 1280, height: 720 }),
    on: (event: string, listener: Listener): void => {
      const set = listeners.get(event) ?? new Set<Listener>()
      set.add(listener)
      listeners.set(event, set)
    },
    off: (event: string, listener: Listener): void => void listeners.get(event)?.delete(listener),
    screencast: {
      start: async (options: { onFrame: (frame: { data: Buffer; timestamp: number }) => void }) => {
        onFrame = options.onFrame
        // Chrome sends the page as it stands when a stream starts.
        setTimeout(() => onFrame?.({ data: streamBytes, timestamp: Date.now() }), 5)
      },
      stop: async () => {
        onFrame = undefined
      },
    },
    screenshot: async () => {
      asked += 1
      if (hold !== undefined) await hold
      if (failing) throw new Error('Timeout 5000ms exceeded.')
      return pictureBytes
    },
  }
  // Only what the frame source reaches is made; Playwright's own types hold much more.
  const session = { engine: 'chromium', page, lost: () => undefined } as unknown as PageSession
  return {
    session,
    paint: (paintedAt = Date.now()) => onFrame?.({ data: streamBytes, timestamp: paintedAt }),
    navigate: () => emit('framenavigated', { parentFrame: () => null }),
    pictures: () => asked,
    failPictures: () => {
      failing = true
    },
    holdPictures: () => {
      const { promise, resolve } = Promise.withResolvers<void>()
      hold = promise
      return () => {
        hold = undefined
        resolve()
      }
    },
  }
}

type Started = { readonly source: PlaywrightStreamSource; readonly frames: CapturedFrame[]; withhold(held: boolean): void }

async function started(page: FakePage): Promise<Started> {
  const identity = { testId: 'floor', attemptId: 'floor1', app: 'web', sessionId: 'floor1:web' }
  const source = new PlaywrightStreamSource(page.session, identity, { holdMs: 0, refused: undefined })
  const frames: CapturedFrame[] = []
  let withheld = false
  const watchers = new Set<(held: boolean) => void>()
  const capture: StartCapture = {
    fps: 10,
    clock: microsecondsSince(performance.now()),
    deliver: (frame) => void frames.push(frame),
    ended: () => undefined,
    timeoutMs: 5000,
    withheld: () => withheld,
    onWithholdingChange: (listener) => {
      watchers.add(listener)
      return () => void watchers.delete(listener)
    },
  }
  const answer = await source.start(capture)
  assert.ok(answer.ok, JSON.stringify(answer))
  await delay(150) // the start's own frame is handed on
  frames.splice(0)
  return {
    source,
    frames,
    withhold: (held) => {
      withheld = held
      for (const watcher of watchers) watcher(held)
    },
  }
}

const pictured = (frames: readonly CapturedFrame[]): CapturedFrame[] => frames.filter((frame) => frame.bytes[0] === pictureBytes[0])

describe('the floor under the frame stream', () => {
  test('a new document the stream sends no frame of is pictured within the floor\'s time and handed on as a frame', async () => {
    const page = fakePage()
    const { source, frames } = await started(page)
    page.navigate()
    await delay(paintFloorMs + 300)
    const [picture] = pictured(frames)
    assert.ok(picture !== undefined, `a picture of the new document was handed on: ${frames.length} frames`)
    assert.equal(picture.format, 'jpeg')
    assert.ok((picture.earliestUs ?? 0) <= picture.timestampUs, 'the picture\'s read window runs from its request to its answer')
    const stats = await source.stop(1000)
    assert.equal(stats.pictures, 1)
  })

  test('a frame Chrome painted after the change answers it, and nothing is pictured', async () => {
    const page = fakePage()
    const { source, frames } = await started(page)
    page.navigate()
    await delay(20)
    page.paint()
    await delay(paintFloorMs + 300)
    assert.equal(page.pictures(), 0)
    assert.equal(frames.length, 1)
    assert.equal((await source.stop(1000)).pictures, undefined)
  })

  test('a frame Chrome painted before the change does not answer it', async () => {
    const page = fakePage()
    const { source, frames } = await started(page)
    const before = Date.now() - 5
    page.navigate()
    page.paint(before) // the old document's frame, still on its way when the new one committed
    await delay(paintFloorMs + 300)
    assert.equal(pictured(frames).length, 1)
    await source.stop(1000)
  })

  test('nothing is pictured while frames are withheld; once the stream starts again the floor waits from then', async () => {
    const page = fakePage()
    const { source, frames, withhold } = await started(page)
    withhold(true)
    page.navigate()
    await delay(paintFloorMs + 300)
    assert.equal(page.pictures(), 0, 'no picture is asked for inside a stretch')
    withhold(false)
    // The stream starts again after its hold and Chrome sends the page as it stands, which answers the floor.
    await delay(restartHoldMs + paintFloorMs + 300)
    assert.equal(page.pictures(), 0, 'the frame the restart brought answered the change')
    assert.ok(frames.length > 0)
    await source.stop(1000)
  })

  test('a picture a stretch began during is dropped and never handed on', async () => {
    const page = fakePage()
    const { source, frames, withhold } = await started(page)
    const release = page.holdPictures()
    page.navigate()
    await delay(paintFloorMs + 100)
    assert.equal(page.pictures(), 1, 'the picture was asked for')
    withhold(true)
    release()
    await delay(100)
    assert.equal(pictured(frames).length, 0, 'no picture taken across the start of a stretch is handed on')
    withhold(false)
    const stats = await source.stop(1000)
    assert.equal(stats.pictures, undefined)
    assert.ok(stats.dropped >= 1)
  })

  test('a stretch that begins and ends while a picture is taken drops it, though frames flow again when it comes', async () => {
    const page = fakePage()
    const { source, frames, withhold } = await started(page)
    const release = page.holdPictures()
    page.navigate()
    await delay(paintFloorMs + 100)
    withhold(true)
    withhold(false)
    await delay(restartHoldMs + 200) // the stream has started again after its hold
    release()
    await delay(100)
    assert.equal(pictured(frames).length, 0)
    await source.stop(1000)
  })

  test('a picture that fails is not asked for again until the page changes again, and is named', async () => {
    const page = fakePage()
    const { source } = await started(page)
    page.failPictures()
    page.navigate()
    await delay(paintFloorMs * 3)
    assert.equal(page.pictures(), 1)
    page.navigate()
    await delay(paintFloorMs + 200)
    assert.equal(page.pictures(), 2)
    const stats = await source.stop(1000)
    assert.match(stats.problems.join(' '), /A picture of the page, taken because its stream sent no frame after it changed, failed/)
  })

  test('a stopped source asks for nothing more', async () => {
    const page = fakePage()
    const { source } = await started(page)
    page.navigate()
    await source.stop(1000)
    await delay(paintFloorMs + 200)
    assert.equal(page.pictures(), 0)
  })
})

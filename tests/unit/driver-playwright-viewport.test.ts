import type { Edges, FrameView, InView } from '../../src/driver/playwright/finders-viewport.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { frameWindow, inViewRatio, within } from '../../src/driver/playwright/finders-viewport.ts'

// Lane D2, `toBeInViewport` (review finding 5): what a person could see of an element is its own document's part, cut by
// every frame on the way up to the top page's viewport. The parts are read in the browser; these are the sums.

const edges = (left: number, top: number, right: number, bottom: number): Edges => ({ left, top, right, bottom })

// An element's box in its document, and the part of it that document's own viewport, 300 by 300 here, shows.
function inFrame(top: number, height: number, viewport = 300): InView {
  const box = edges(0, top, 100, top + height)
  return { box, shown: within(box, edges(0, 0, viewport, viewport)) }
}

// A frame 300 wide whose content box starts at `y` in its parent, and the part of it the parent's viewport shows.
function frameAt(y: number, height: number, parentViewport: number): FrameView {
  return { x: 0, y, shown: within(edges(0, y, 300, y + height), edges(0, 0, 1280, parentViewport)) }
}

describe('what a person could see of an element in frames', () => {
  test('outside any frame, the part its document shows', () => {
    assert.equal(inViewRatio({ box: edges(0, 0, 10, 10), shown: edges(0, 5, 10, 10) }, undefined), 0.5)
    assert.equal(inViewRatio(null, undefined), 0)
  })

  test('a frame below the fold shows none of a button its own viewport shows whole', () => {
    const window = frameWindow([frameAt(2220, 100, 720)])
    assert.equal(inViewRatio(inFrame(0, 40), undefined), 1)
    assert.equal(inViewRatio(inFrame(0, 40), window), 0)
  })

  test('a frame cut by the fold shows what is above it, none of what is below it, and part of what crosses it', () => {
    // The frame starts 100 pixels above the fold of a 720-pixel viewport, so its first 100 pixels are seen.
    const window = frameWindow([frameAt(620, 300, 720)])
    assert.deepEqual(window, edges(0, 0, 300, 100))
    assert.equal(inViewRatio(inFrame(10, 40), window), 1)
    assert.equal(inViewRatio(inFrame(200, 40), window), 0)
    assert.equal(inViewRatio(inFrame(90, 40), window), 0.25)
  })

  test('a frame inside a frame is cut by the outer frame as well as by the page', () => {
    // The outer frame, 400 high, starts at the top of the page; the inner one starts 300 down in it, so the outer frame
    // shows the first 100 pixels of the inner one, though the inner frame's own viewport is 300 high.
    const window = frameWindow([frameAt(0, 400, 720), frameAt(300, 300, 400)])
    assert.deepEqual(window, edges(0, 0, 300, 100))
    assert.equal(inViewRatio(inFrame(20, 40), window), 1)
    assert.equal(inViewRatio(inFrame(200, 40), window), 0)
  })

  test('a frame scrolled out of its parent shows nothing, however its own document lies', () => {
    const outOfView = frameWindow([{ x: 0, y: -500, shown: within(edges(0, -500, 300, -200), edges(0, 0, 1280, 720)) }])
    assert.equal(inViewRatio(inFrame(0, 40), outOfView), 0)
  })

  test('an element of no size shows all of itself inside the window and none outside it', () => {
    const window = frameWindow([frameAt(620, 300, 720)])
    assert.equal(inViewRatio(inFrame(50, 0), window), 1)
    assert.equal(inViewRatio(inFrame(150, 0), window), 0)
  })

  test('a frame beside the viewport cuts sideways too', () => {
    const view: FrameView = { x: 1200, y: 0, shown: within(edges(1200, 0, 1500, 300), edges(0, 0, 1280, 720)) }
    const window = frameWindow([view])
    assert.deepEqual(window, edges(0, 0, 80, 300))
    assert.equal(inViewRatio({ box: edges(40, 0, 120, 40), shown: edges(40, 0, 120, 40) }, window), 0.5)
  })
})

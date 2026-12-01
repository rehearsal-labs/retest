import type { PageCommand } from '../../src/protocol/commands.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { retestChromiumCapabilities } from '../../src/browser/capabilities.ts'
import { commandCapabilities, notSupported } from '../../src/driver/capabilities.ts'
import { playwrightCapabilities } from '../../src/driver/playwright/capabilities.ts'
import { comparedAs } from '../../src/driver/playwright/capture.ts'
import { stateOf } from '../../src/driver/playwright/pictures-fields.ts'
import { paintMasks } from '../../src/driver/playwright/pictures-mask.ts'
import { readPng, writePng } from '../../src/shared/png.ts'

// Lane D7: how the Playwright driver takes the picture a screenshot check compares (C-060, C-061), what a picture's
// options need of a driver, and how a read of a watched field is told to the policy (C-063, C-064).

test("a compared picture is taken as Playwright's toHaveScreenshot takes it unless the check says otherwise", () => {
  assert.deepEqual(comparedAs({}), { animations: 'disabled', caret: 'hide', scale: 'css' })
  assert.deepEqual(comparedAs({ animations: 'allow', caret: 'initial', scale: 'device' }), { animations: 'allow', caret: 'initial', scale: 'device' })
})

test('masks are painted over the picture at their boxes, widened to whole pixels, at the picture\'s own scale', () => {
  // A white picture of 8 by 4 pixels, of an area of 4 by 2 CSS pixels: two pixels for each CSS pixel.
  const white = writePng({ width: 8, height: 4, data: new Uint8Array(8 * 4 * 4).fill(255) })
  const painted = readPng(paintMasks(white, [{ left: 0.5, top: 0, right: 1.2, bottom: 1 }], { left: 0, top: 0, right: 4, bottom: 2 }, '#00f'))
  const at = (x: number, y: number): number[] => [...painted.data.subarray((y * 8 + x) * 4, (y * 8 + x) * 4 + 4)]
  assert.deepEqual(at(1, 0), [0, 0, 255, 255])
  assert.deepEqual(at(2, 1), [0, 0, 255, 255], 'the box widened to the whole pixel its edge falls in')
  assert.deepEqual(at(3, 0), [255, 255, 255, 255])
  assert.deepEqual(at(1, 2), [255, 255, 255, 255])
  // An element's picture is measured from its clip; a box past the picture's edge is cut at it.
  const element = readPng(paintMasks(white, [{ left: 12, top: 10, right: 30, bottom: 30 }], { left: 10, top: 10, right: 14, bottom: 12 }, '#ff00ff'))
  assert.deepEqual([...element.data.subarray(((0 * 8) + 4) * 4, ((0 * 8) + 4) * 4 + 4)], [255, 0, 255, 255])
  assert.deepEqual([...element.data.subarray(((3 * 8) + 7) * 4, ((3 * 8) + 7) * 4 + 4)], [255, 0, 255, 255])
  assert.deepEqual([...element.data.subarray(0, 4)], [255, 255, 255, 255])
  assert.equal(paintMasks(white, [], { left: 0, top: 0, right: 4, bottom: 2 }, '#ff00ff'), white, 'nothing to paint leaves the picture as it was')
})

test("a picture's options need what only the Playwright driver declares, and options that ask for what every picture is need nothing", () => {
  const button = { by: 'testId', value: 'save' } as const
  const cases: readonly [PageCommand, readonly string[]][] = [
    [{ kind: 'observeScreenshot', name: 'home', animations: 'allow', caret: 'initial', scale: 'device' }, []],
    [{ kind: 'observeScreenshot', name: 'home', mask: [button] }, ['maskedPicture']],
    [{ kind: 'observeScreenshot', name: 'home', mask: [] }, []],
    [{ kind: 'observeScreenshot', name: 'home', animations: 'disabled' }, ['stillPicture']],
    [{ kind: 'observeScreenshot', name: 'home', caret: 'hide' }, ['stillPicture']],
    [{ kind: 'observeScreenshot', name: 'home', scale: 'css' }, ['cssScalePicture']],
    [{ kind: 'observeScreenshot', name: 'save', locator: button, mask: [{ by: 'testId', value: 'ad', frame: [{ by: 'css', selector: 'iframe' }] }] }, ['elementPicture', 'maskedPicture', 'frames']],
  ]
  for (const [command, needed] of cases) assert.deepEqual(commandCapabilities(command), needed, JSON.stringify(command))
  for (const engine of ['chromium', 'firefox', 'webkit'] as const) {
    const declared = playwrightCapabilities(engine, 'linux').capabilities
    for (const capability of ['maskedPicture', 'stillPicture', 'cssScalePicture', 'secretFieldMask'] as const) assert.ok(declared.has(capability), `${engine} ${capability}`)
  }
  const old = retestChromiumCapabilities
  assert.equal(old.capabilities.has('maskedPicture'), false)
  assert.equal(notSupported(old, { capability: 'cssScalePicture' }).message, "Not supported: cssScalePicture\nRetest's own Chromium driver cannot take a picture at CSS scale.\nLeave out scale, or set scale: 'device'.")
})

test('a read of a watched field tells the policy whether it masks, shows, holds nothing or left its document', () => {
  const field = { known: true as const, kind: 'input' as const, inputType: 'password', connected: true, empty: false, changes: 0 }
  assert.equal(stateOf(field), 'masks')
  assert.equal(stateOf({ ...field, inputType: 'PASSWORD' }), 'masks')
  assert.equal(stateOf({ ...field, inputType: 'text' }), 'shows')
  assert.equal(stateOf({ ...field, kind: 'textarea', inputType: null }), 'shows')
  assert.equal(stateOf({ ...field, kind: 'editable', inputType: null }), 'shows')
  assert.equal(stateOf({ ...field, connected: false }), 'gone')
  assert.equal(stateOf({ ...field, connected: false, empty: true }), 'empty')
  assert.equal(stateOf({ known: false }), 'ended')
  // Review finding 10: on Edge's channels a password field counts as one that shows its text.
  assert.equal(stateOf(field, { reveals: true }), 'shows')
})

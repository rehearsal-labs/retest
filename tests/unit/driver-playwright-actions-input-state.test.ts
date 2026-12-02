import type { InputAction } from '../../src/driver/playwright/input-state.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { lastFailedCheck, mobileWheel } from '../../src/driver/playwright/actions-failures.ts'
import { playwrightCapabilities } from '../../src/driver/playwright/capabilities.ts'
import { callLog, inputAfterFailure, readInputState } from '../../src/driver/playwright/input-state.ts'

// How far an action's input got, read from the call log Playwright 1.65.1 attaches to its errors, by the rule probe A2
// measured (R4). The logs below are Playwright's own, word for word, from the probe's runs; the integration test
// driver-playwright-actions-input-signs.test.ts provokes each on the real library and fails when a release changes one.

// An error as Playwright throws it: its first line, then the call log in the message and as `log`.
function playwrightError(first: string, log: readonly string[], name = 'Error'): Error {
  const error = new Error(`${first}\nCall log:\n${log.join('\n')}`)
  error.name = name
  return Object.assign(error, { log: [...log] })
}

const resolved = ['  - waiting for locator(\'#target\')', '    - locator resolved to <button id="target" class="spot">Press me</button>']

test('a covered click cut by its time before any input was not sent', () => {
  const error = playwrightError(
    'locator.click: Timeout 2000ms exceeded.',
    [...resolved, '  - attempting click action', '    2 × waiting for element to be visible, enabled and stable', '      - element is visible, enabled and stable', '      - scrolling into view if needed', '      - done scrolling', '      - <div class="overlay" id="overlay-target"></div> intercepts pointer events', '    - retrying click action', '    - waiting 20ms'],
    'TimeoutError',
  )
  assert.equal(inputAfterFailure(error, 'click'), 'not_sent')
  assert.equal(lastFailedCheck(callLog(error)), 'hit-target')
})

test('a click cut between its press and its release, a crash during it, and a stop after it are unknown', () => {
  const performing = [...resolved, '  - attempting click action', '    - waiting for element to be visible, enabled and stable', '    - element is visible, enabled and stable', '    - scrolling into view if needed', '    - done scrolling', '    - performing click action']
  assert.equal(inputAfterFailure(playwrightError('locator.click: Timeout 3000ms exceeded.', performing, 'TimeoutError'), 'click'), 'unknown')
  assert.equal(inputAfterFailure(playwrightError('locator.click: Target crashed ', performing), 'click'), 'unknown')
  assert.equal(inputAfterFailure(playwrightError('locator.click: the runner stopped the action', [...performing, '  - operation was aborted: the runner stopped the action'], 'AbortError'), 'click'), 'unknown')
})

test("a pointer action whose log says it finished was sent, and one that never reached its input wasn't", () => {
  const done = [...resolved, '  - attempting click action', '    - performing click action', '    - click action done', '    - waiting for scheduled navigations to finish']
  assert.equal(readInputState('click', playwrightError('locator.click: Target page, context or browser has been closed', done)).state, 'sent')
  const hidden = [...resolved, '  - attempting hover action', '    2 × waiting for element to be visible and stable', '      - element is not visible', '    - retrying hover action']
  assert.equal(readInputState('hover', playwrightError('locator.hover: Target crashed ', hidden)).state, 'not_sent')
  assert.equal(lastFailedCheck(callLog(playwrightError('locator.hover: Timeout 50ms exceeded.', hidden))), 'visible')
})

test('a drag that pressed at the source and timed out over a covered target was sent: the button is down', () => {
  const log = [
    "  - waiting for locator('#source')",
    '    - locator resolved to <div id="source" class="spot">drag</div>',
    '  - attempting move and down action',
    '    - performing move and down action',
    '    - move and down action done',
    "  - waiting for locator('#dest')",
    '    - locator resolved to <div id="dest" class="spot">drop</div>',
    '  - attempting move and up action',
    '    - <div class="overlay" id="overlay-dest"></div> intercepts pointer events',
    '    - retrying move and up action',
  ]
  assert.equal(inputAfterFailure(playwrightError('locator.dragTo: Timeout 2000ms exceeded.', log, 'TimeoutError'), 'dragTo'), 'sent')
  // Once the release began, the drop may or may not have gone.
  const releasing = [...log.slice(0, 8), '    - performing move and up action']
  assert.equal(inputAfterFailure(playwrightError('locator.dragTo: Timeout 2000ms exceeded.', releasing, 'TimeoutError'), 'dragTo'), 'unknown')
})

test('fill: a failed last check sent nothing, and a check passed or cut short may have typed', () => {
  const checking = ["  - waiting for locator('#text')", '    - locator resolved to <input value="" id="text" type="text" class="spot"/>', '    - fill("hello")', '  - attempting fill action', '    - waiting for element to be visible, enabled and editable']
  assert.equal(inputAfterFailure(playwrightError('locator.fill: Timeout 1500ms exceeded.', [...checking, '      - element is not editable'], 'TimeoutError'), 'fill'), 'not_sent')
  assert.equal(inputAfterFailure(playwrightError('locator.fill: Target crashed ', checking), 'fill'), 'unknown')
  assert.equal(inputAfterFailure(playwrightError('locator.fill: stopped', [...checking, '  - operation was aborted: stopped'], 'AbortError'), 'fill'), 'unknown')
  assert.equal(inputAfterFailure(playwrightError('locator.fill: Timeout 1500ms exceeded.', checking.slice(0, 1), 'TimeoutError'), 'fill'), 'not_sent')
  assert.equal(lastFailedCheck(callLog(playwrightError('locator.fill: Timeout 1500ms exceeded.', [...checking, '      - element is not editable']))), 'editable')
})

test('press and setInputFiles may have acted once they found their element, and an error raised before input sent nothing', () => {
  assert.equal(inputAfterFailure(playwrightError('locator.press: Timeout 3000ms exceeded.', ["  - waiting for locator('#text')", '    - locator resolved to <input/>', '  - elementHandle.press("a")'], 'TimeoutError'), 'press'), 'unknown')
  assert.equal(inputAfterFailure(playwrightError('locator.press: Timeout 1500ms exceeded.', ["  - waiting for locator('#nothing')"], 'TimeoutError'), 'press'), 'not_sent')
  assert.equal(inputAfterFailure(playwrightError('locator.setInputFiles: Timeout 1500ms exceeded.', ["  - waiting for locator('#nothing')"], 'TimeoutError'), 'setInputFiles'), 'not_sent')
  assert.equal(inputAfterFailure(playwrightError('locator.setInputFiles: Error: Node is not an HTMLInputElement', resolved), 'setInputFiles'), 'not_sent')
  assert.equal(inputAfterFailure(playwrightError('locator.setInputFiles: Timeout 1500ms exceeded.', resolved, 'TimeoutError'), 'setInputFiles'), 'unknown')
})

test('a log line the rule does not know, as a later release would word one, reads unknown, never not sent (review of phase B, finding 6)', () => {
  const reworded = [...resolved, '  - attempting tap action', '    - dispatching tap action']
  assert.equal(readInputState('tap', playwrightError('locator.tap: Timeout 1500ms exceeded.', reworded, 'TimeoutError')).state, 'unknown')
  assert.equal(readInputState('click', playwrightError('locator.click: Target crashed ', [...resolved, '  - clicking at the element'])).state, 'unknown')
  assert.equal(readInputState('setInputFiles', playwrightError('locator.setInputFiles: Timeout 1500ms exceeded.', ["  - waiting for locator('#file')", '    - found <input id="file" type="file">'], 'TimeoutError')).state, 'unknown')
  assert.equal(readInputState('press', playwrightError('locator.press: Timeout 1500ms exceeded.', [...resolved, '  - pressing the key'], 'TimeoutError')).state, 'unknown')
  // The lines Playwright logs before any input still read not sent.
  assert.equal(readInputState('tap', playwrightError('locator.tap: Timeout 1500ms exceeded.', [...resolved, '  - attempting tap action', '    - waiting for element to be visible, enabled and stable', '    - element is not visible', '  - retrying tap action, attempt #2', '    - waiting 20ms'], 'TimeoutError')).state, 'not_sent')
})

test('a failure with no call log never ran in Playwright, and one of no named action counts as unknown', () => {
  const actions = ['click', 'dblclick', 'hover', 'tap', 'check', 'dragTo', 'press', 'fill', 'setInputFiles'] as const satisfies readonly InputAction[]
  for (const action of actions) assert.equal(inputAfterFailure(new Error('locator.click: Target closed'), action), 'not_sent', action)
  assert.equal(inputAfterFailure(new Error('keyboard.press: Target crashed')), 'unknown')
})

test('the call log is read from the message when the error carries no log field, colour codes and compression marks removed', () => {
  const error = new Error('locator.click: Timeout 50ms exceeded.\nCall log:\n\u001b[2m  - attempting click action\u001b[22m\n\u001b[2m    3 × waiting for element to be visible, enabled and stable\u001b[22m\n')
  assert.deepEqual(callLog(error), ['attempting click action', 'waiting for element to be visible, enabled and stable'])
})

test('each check Playwright names in its log is the check Retest names, the last one counting', () => {
  const cases: readonly [string, string][] = [
    ['element is not visible', 'visible'],
    ['element is not enabled', 'enabled'],
    ['element is not editable', 'editable'],
    ['element is not stable', 'stable'],
    ['element is inert', 'inert'],
    ['<span class="cover"></span> intercepts pointer events', 'hit-target'],
    ['element is outside of the viewport', 'in-view'],
    ['element was detached from the DOM, retrying', 'attached'],
  ]
  for (const [line, check] of cases) assert.equal(lastFailedCheck(['attempting click action', line]), check, line)
  assert.equal(lastFailedCheck(['element is not visible', 'element is not stable']), 'stable')
  assert.equal(lastFailedCheck(['attempting click action', 'performing click action']), undefined)
})

test("Playwright's WebKit refusing the wheel on a page laid out as a phone is the one error for scroll, in the words of release 1.65.1", () => {
  const webkit = playwrightCapabilities('webkit')
  assert.deepEqual(mobileWheel('Mouse wheel is not supported in mobile WebKit', "scroll getByTestId('terms')", webkit, true), {
    class: 'unsupported',
    message: "Not supported: scroll\nThe Playwright driver on WebKit cannot scroll getByTestId('terms') with the mouse wheel on a page laid out as a phone, which Playwright does not support on WebKit.\nScroll with keys there, give this WebKit target a screen with isMobile false, or run it on Chromium.",
    // The mouse moved onto the element before the wheel was refused, so the call says it sent input.
    details: { capability: 'scroll', driver: 'playwright', drives: 'webkit', inputSent: true },
  })
  assert.equal(mobileWheel('Target page, context or browser has been closed', "scroll getByTestId('terms')", webkit, true), undefined)
})

test('a pointer action that holds keys presses them after "done scrolling", so a log that stops there is unknown (lane D3)', () => {
  const checks = [...resolved, '  - attempting click action', '    - waiting for element to be visible, enabled and stable', '    - element is visible, enabled and stable', '    - scrolling into view if needed']
  const atKeys = playwrightError('locator.click: Timeout 1500ms exceeded.', [...checks, '    - done scrolling'], 'TimeoutError')
  const holding: InputAction = { action: 'click', holding: ['Shift'] }
  // Without the keys nothing goes between that line and "performing click action"; with them, the keys do.
  assert.equal(inputAfterFailure(atKeys, 'click'), 'not_sent')
  assert.deepEqual(readInputState(holding, atKeys), { state: 'unknown', reason: 'the call log stops at "done scrolling", after which Playwright presses Shift' })
  // A log that stops earlier, or one that went on to the cover's line and a retry, sent no key; one past "performing" reads as its action does.
  const waiting = playwrightError('locator.click: Timeout 1500ms exceeded.', checks, 'TimeoutError')
  assert.equal(inputAfterFailure(waiting, holding), 'not_sent')
  const covered = playwrightError('locator.dblclick: Timeout 1500ms exceeded.', [...checks, '    - done scrolling', '    - <div class="overlay"></div> intercepts pointer events', '  - retrying dblclick action'], 'TimeoutError')
  assert.equal(inputAfterFailure(covered, { action: 'dblclick', holding: ['Control', 'Meta'] }), 'not_sent')
  const pressed = playwrightError('locator.dblclick: Timeout 1500ms exceeded.', [...checks, '    - done scrolling', '    - performing dblclick action'], 'TimeoutError')
  assert.deepEqual(readInputState({ action: 'dblclick', holding: ['Alt'] }, pressed), { state: 'unknown', reason: '"performing dblclick action" with no "done" after it' })
})

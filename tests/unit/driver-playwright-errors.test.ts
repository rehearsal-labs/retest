import type { Failure } from '../../src/protocol/failures.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { DeadlineReached } from '../../src/driver/playwright/call.ts'
import {
  closedReason,
  commandStopped,
  connectionEnded,
  failureFromPlaywright,
  isAborted,
  isBetweenDocuments,
  isTimeout,
  navigationErrorText,
  playwrightErrorText,
  timedOut,
} from '../../src/driver/playwright/errors.ts'

// The errors below are written as Playwright 1.65.1 throws them: the call's name, its message, and its call log after a
// line break. A TimeoutError and an AbortError carry their class in `name`; a closed page is a plain error by its words.

const click = "click getByTestId('save')"

function thrown(message: string, name?: string): Error {
  const error = new Error(message)
  if (name !== undefined) error.name = name
  return error
}

const refused = thrown('page.goto: net::ERR_CONNECTION_REFUSED at http://127.0.0.1:5173/?token=secret#top\nCall log:\n  - navigating to "http://127.0.0.1:5173/?token=secret#top", waiting until "load"\n')
const timedOutClick = thrown("locator.click: Timeout 500ms exceeded.\nCall log:\n  - waiting for getByTestId('save')\n", 'TimeoutError')
const closed = thrown('locator.click: Target page, context or browser has been closed\nBrowser logs:\n\n<launching> /opt/google/chrome/chrome --user-data-dir=/tmp/x')
const crashed = thrown('page.goto: Navigation failed because page crashed!')
const aborted = thrown('locator.click: The operation was aborted', 'AbortError')
const strict = thrown("locator.click: Error: strict mode violation: getByTestId('save') resolved to 2 elements:\n    1) <button data-testid=\"save\">Save</button>")
const destroyed = thrown('locator.evaluateAll: Execution context was destroyed, most likely because of a navigation')

describe('the words of a Playwright error that may go into a failure', () => {
  test('are its first line, without the call and with every address cut to its origin and path', () => {
    assert.equal(playwrightErrorText(refused), 'net::ERR_CONNECTION_REFUSED at http://127.0.0.1:5173/')
    assert.equal(playwrightErrorText(strict), "strict mode violation: getByTestId('save') resolved to 2 elements:")
  })

  test('never hold the call log, a query or the browser log', () => {
    for (const error of [refused, timedOutClick, closed]) {
      const text = playwrightErrorText(error)
      assert.doesNotMatch(text, /Call log|token=secret|Browser logs|user-data-dir/)
    }
  })

  test("of a navigation are the browser's own words, without the address Playwright adds", () => {
    assert.equal(navigationErrorText(refused), 'net::ERR_CONNECTION_REFUSED')
    assert.equal(navigationErrorText(thrown('page.goto: NS_ERROR_CONNECTION_REFUSED')), 'NS_ERROR_CONNECTION_REFUSED')
    assert.equal(navigationErrorText(thrown('page.goto: Could not connect to server')), 'Could not connect to server')
  })

  test('are read from anything thrown, an error or not', () => {
    assert.equal(playwrightErrorText('page.title: nothing there'), 'nothing there')
  })
})

describe('what a Playwright error says', () => {
  test("a timeout is told by its class, and by Retest's own bound around a call", () => {
    assert.equal(isTimeout(timedOutClick), true)
    assert.equal(isTimeout(new DeadlineReached('out of time')), true)
    assert.equal(isTimeout(thrown('locator.click: Timeout 500ms exceeded.')), false, 'only the class tells a timeout, never the words')
  })

  test('an aborted call is told by its class', () => {
    assert.equal(isAborted(aborted), true)
    assert.equal(isAborted(timedOutClick), false)
  })

  test('a closed page, context or browser, and a crashed page, are read from the first line', () => {
    assert.equal(closedReason(closed), 'the page, its context or its browser was closed')
    assert.equal(closedReason(crashed), 'the page crashed')
    assert.equal(closedReason(timedOutClick), undefined)
    assert.equal(closedReason(thrown('locator.click: Timeout 500ms exceeded.\nCall log:\n  - Target closed earlier')), undefined)
  })

  test("a document that went while a read ran is told apart, and Retest's own timeout is not one", () => {
    assert.equal(isBetweenDocuments(destroyed), true)
    assert.equal(isBetweenDocuments(thrown('page.screenshot: Protocol error (Page.captureScreenshot): Unable to capture screenshot')), true)
    assert.equal(isBetweenDocuments(new DeadlineReached('Execution context was destroyed')), false)
    assert.equal(isBetweenDocuments(timedOutClick), false)
  })
})

describe('the failure a Playwright error becomes', () => {
  const ranOut: Failure = { class: 'timeout', message: 'The test ran longer than its 400 ms budget.' }

  test('is the stop first, whatever the error, with the class the stop gives', () => {
    const controller = new AbortController()
    controller.abort(ranOut)
    const failure = failureFromPlaywright(closed, { command: click, timeoutMs: 500, inputSent: true, signal: controller.signal })
    assert.equal(failure.class, 'timeout')
    assert.equal(failure.message, "The test ran longer than its 400 ms budget. Retest had already begun to click getByTestId('save'). Input it sent is not taken back, so it may have taken effect.")
    assert.deepEqual(failure.details, { inputSent: true })
  })

  test('is a lost page when the page went, an unknown outcome once input may have gone', () => {
    assert.deepEqual(failureFromPlaywright(closed, { command: click, timeoutMs: 500, inputSent: false }), connectionEnded(click, false, 'the page, its context or its browser was closed'))
    assert.equal(failureFromPlaywright(closed, { command: click, timeoutMs: 500, inputSent: true }).class, 'outcome_unknown')
  })

  test("names the reason the page already gave for its loss before the error's own words", () => {
    const failure = failureFromPlaywright(timedOutClick, { command: click, timeoutMs: 500, inputSent: true, lost: 'the page crashed' })
    assert.deepEqual(failure, {
      class: 'outcome_unknown',
      message: "Retest lost the page after it began to click getByTestId('save'), so it cannot tell whether that took effect: the page crashed.",
      details: { reason: 'the page crashed', lost: true },
    })
  })

  test('is a timeout that says whether input went', () => {
    assert.deepEqual(failureFromPlaywright(timedOutClick, { command: click, timeoutMs: 500, inputSent: false }), timedOut({ command: click, timeoutMs: 500, inputSent: false }))
    assert.deepEqual(failureFromPlaywright(timedOutClick, { command: click, timeoutMs: 500, inputSent: true }), {
      class: 'timeout',
      message: "Retest began to click getByTestId('save'), but the page did not confirm it within 500 ms. It may or may not have taken effect.",
      details: { inputSent: true },
    })
  })

  test('before the hand-over says what the browser said and that nothing was sent', () => {
    assert.deepEqual(failureFromPlaywright(strict, { command: click, timeoutMs: 500, inputSent: false }), {
      class: 'not_actionable',
      message: "Could not click getByTestId('save'): strict mode violation: getByTestId('save') resolved to 2 elements:",
      details: { inputSent: false },
    })
  })

  test('after the hand-over leaves the outcome unknown (R4)', () => {
    const failure = failureFromPlaywright(strict, { command: click, timeoutMs: 500, inputSent: true })
    assert.equal(failure.class, 'outcome_unknown')
    assert.deepEqual(failure.details, { inputSent: true })
  })

  test('never quotes the query or the call log of the error it came from', () => {
    const failure = failureFromPlaywright(refused, { command: 'open http://127.0.0.1:5173/', timeoutMs: 500, inputSent: true })
    assert.doesNotMatch(JSON.stringify(failure), /token=secret|Call log|navigating to/)
  })

  test('of a stop with a reason that is no failure reads as the command running out of time', () => {
    assert.deepEqual(commandStopped(click, false, 'gone'), {
      class: 'timeout',
      message: "The time to click getByTestId('save') ran out. Retest stopped before it could click getByTestId('save'), and sent nothing.",
      details: { inputSent: false },
    })
  })
})

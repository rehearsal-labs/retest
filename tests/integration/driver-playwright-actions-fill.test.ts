import type { TestContext } from 'node:test'
import type { BrowserCommand, OwnedPage } from '../../src/browser/contract.ts'
import type { CommandResult } from '../../src/protocol/commands.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { assertOk, byTestId, failureOf, goto, observe, openPage, servePages, sharedBrowser } from './browser-harness.ts'
import { drivenByPlaywright, engineUnderTest } from './engines.ts'

// What fill takes on the Playwright driver (lane D3: C-014), on the engine RETEST_TEST_ENGINE names: an element the
// page lets a person type into, a line break in a one-line field, which goes in as the browser takes it, and a date,
// time, month, week, range or colour field, set by script as Playwright sets it (R7's named exception) and read back.
// The page notes each input and change event its window hears, and whether the browser or a script sent it.

const skip = drivenByPlaywright() ? false : 'what fill takes here is the Playwright driver one; run with RETEST_DRIVER=playwright'
const browser = sharedBrowser()

const heard = `<p data-testid="heard"></p><script>
  const heardList = []
  for (const type of ['input', 'change']) {
    addEventListener(type, (event) => {
      const on = event.target && event.target.dataset ? event.target.dataset.testid || event.target.localName : 'none'
      heardList.push(type + '@' + on + (event.isTrusted ? '' : ':script'))
      document.querySelector('[data-testid="heard"]').textContent = heardList.join(' ')
    }, true)
  }
</script>`

async function pageWith(t: TestContext, body: string): Promise<{ readonly page: OwnedPage; readonly origin: string }> {
  const site = await servePages(t, { '/': `<!doctype html><meta charset="utf-8"><body>${body}${heard}</body>` })
  const page = await openPage(t, browser(), site.url)
  assertOk(await goto(page, '/'))
  return { page, origin: new URL(site.url).origin }
}

function fill(page: OwnedPage, testId: string, value: string, timeoutMs: number = defaultTimeouts.action): Promise<CommandResult> {
  const command: BrowserCommand = { kind: 'fill', locator: byTestId(testId), value }
  return page.execute(command, timeoutMs)
}

async function heardOf(page: OwnedPage): Promise<readonly string[]> {
  const text = (await observe(page, 'heard')).text ?? ''
  return text === '' ? [] : text.split(' ')
}

const scripted = `<input type="date" data-testid="date" aria-label="Date">
<input type="time" data-testid="time" aria-label="Time">
<input type="datetime-local" data-testid="moment" aria-label="Moment">
<input type="month" data-testid="month" aria-label="Month">
<input type="week" data-testid="week" aria-label="Week">
<input type="range" data-testid="range" aria-label="Range" min="0" max="100">
<input type="color" data-testid="color" aria-label="Colour">
<p data-testid="types"></p><script>
  document.querySelector('[data-testid="types"]').textContent = [...document.querySelectorAll('input')].map((input) => input.type).join(' ')
</script>`

test("an element the page lets a person type into is filled as a field is, by the browser's own input", { skip }, async (t) => {
  const { page } = await pageWith(t, `<div data-testid="note" contenteditable>Old</div>`)
  assertOk(await fill(page, 'note', 'New words'))
  assert.equal((await observe(page, 'note')).text, 'New words')
  assert.ok((await heardOf(page)).includes('input@note'), (await heardOf(page)).join(' '))
})

test('a line break goes into a textarea whole, and into a one-line field as the browser takes it', { skip }, async (t) => {
  const { page } = await pageWith(t, `<textarea data-testid="notes" aria-label="Notes"></textarea><input data-testid="title" aria-label="Title">`)
  assertOk(await fill(page, 'notes', 'one\ntwo'))
  assert.equal((await observe(page, 'notes')).value, 'one\ntwo')
  const result = await fill(page, 'title', 'one\ntwo')
  assertOk(result)
  // Each browser keeps a space where the line break was.
  assert.equal((await observe(page, 'title')).value, 'one two')
  assert.ok(result.ok && !('input' in result && result.input === 'script'), 'typed, not set by script')
})

test('a date, time, month, week, range or colour field is set by script, as Playwright sets it, and the answer says so', { skip }, async (t) => {
  const { page } = await pageWith(t, scripted)
  // A browser without a month or week field, as Firefox and WebKit, shows a text field, which is typed into.
  const types = ((await observe(page, 'types')).text ?? '').split(' ')
  t.diagnostic(`${engineUnderTest().label}: ${types.join(' ')}`)
  const values: readonly [string, string][] = [['date', '2026-12-01'], ['time', '13:45'], ['moment', '2026-12-01T13:45'], ['month', '2026-12'], ['week', '2026-W49'], ['range', '40'], ['color', '#FF8800']]
  for (const [index, [testId, value]] of values.entries()) {
    const result = await fill(page, testId, value)
    assertOk(result)
    const expected = types[index] === 'text' ? undefined : 'script'
    assert.equal(result.ok && 'input' in result ? result.input : undefined, expected, testId)
  }
  assert.deepEqual(
    await Promise.all(values.map(async ([testId]) => (await observe(page, testId)).value)),
    ['2026-12-01', '13:45', '2026-12-01T13:45', '2026-12', '2026-W49', '40', types[6] === 'text' ? '#FF8800' : '#ff8800'],
  )
  const notes = await heardOf(page)
  assert.ok(notes.includes('input@date:script') && notes.includes('change@date:script'), notes.join(' '))
})

test('a value the field does not keep fails, naming what it holds, and never passes as done', { skip }, async (t) => {
  const { page } = await pageWith(t, scripted)
  const tomorrow = failureOf(await fill(page, 'date', 'tomorrow'))
  assert.deepEqual([tomorrow.class, tomorrow.message, tomorrow.details], [
    'not_actionable',
    "Could not fill getByTestId('date'): Retest set it to 'tomorrow' by script, and it is empty. A date field takes a value such as 2026-12-01.",
    { check: 'value', input: 'script', inputSent: true },
  ])
  const above = failureOf(await fill(page, 'range', '150'))
  assert.equal(above.message, "Could not fill getByTestId('range'): Retest set it to '150' by script, and it holds '100'. A range field takes a value such as 40.")
})

test('a date field the page disables is not set, and a secret is never set in one', { skip }, async (t) => {
  const { page, origin } = await pageWith(t, `<input type="date" data-testid="date" aria-label="Date" disabled><input type="date" data-testid="birthday" aria-label="Birthday">`)
  const disabled = failureOf(await fill(page, 'date', '2026-12-01', 1000))
  assert.equal(disabled.class, 'not_actionable', JSON.stringify(disabled))
  assert.equal((await observe(page, 'date')).value, '')
  const secret = failureOf(await page.execute({ kind: 'fill', locator: byTestId('birthday'), value: '2026-12-01', secret: 'birthday', allowedOrigins: [origin] }, 1000))
  t.diagnostic(`${engineUnderTest().label}: ${secret.class}: ${secret.message}`)
  assert.equal(secret.class, 'unsupported', JSON.stringify(secret))
  assert.ok(!secret.message.includes('2026-12-01'), 'the failure never holds the secret')
  assert.equal((await observe(page, 'birthday')).value, '')
  assert.deepEqual(await heardOf(page), [])
})

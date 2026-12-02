import type { TestContext } from 'node:test'
import type { BrowserCommand, OwnedPage } from '../../src/driver/contract.ts'
import type { CommandResult } from '../../src/protocol/commands.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { assertOk, byTestId, failureOf, goto, observe, openPage, servePages, sharedBrowser, timed } from './browser-harness.ts'
import { engineUnderTest } from './engines.ts'

// What fill takes on the Playwright driver (lane D3: C-014), on the engine RETEST_TEST_ENGINE names: an element the
// page lets a person type into, a line break in a one-line field, which goes in as the browser takes it, and a date,
// time, month, week, range or colour field, set by script as Playwright sets it (R7's named exception) and read back.
// The page notes each input and change event its window hears, and whether the browser or a script sent it. And a plain
// fill puts its text in at once on every engine (C-015): the page hears one input and no key, so no Shift for capitals.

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

test("an element the page lets a person type into is filled as a field is, by the browser's own input", async (t) => {
  const { page } = await pageWith(t, `<div data-testid="note" contenteditable>Old</div>`)
  assertOk(await fill(page, 'note', 'New words'))
  assert.equal((await observe(page, 'note')).text, 'New words')
  assert.ok((await heardOf(page)).includes('input@note'), (await heardOf(page)).join(' '))
})

test('a plain fill reaches the field as one input, with no key, so no Shift for its capitals', async (t) => {
  const { page } = await pageWith(t, `<input data-testid="name" aria-label="Name" value="Grace"><p data-testid="told"></p><script>
    const toldList = []
    const tell = (entry) => {
      toldList.push(entry)
      document.querySelector('[data-testid="told"]').textContent = toldList.join(' ')
    }
    for (const type of ['keydown', 'keypress', 'keyup']) addEventListener(type, (event) => tell(type + ':' + event.key + (event.shiftKey ? '+Shift' : '')), true)
    document.querySelector('[data-testid="name"]').addEventListener('input', (event) => tell('input:' + event.inputType))
  </script>`)
  assertOk(await fill(page, 'name', 'Ada Lovelace'))
  assert.equal((await observe(page, 'name')).value, 'Ada Lovelace')
  // Firefox puts the text in as one finished composition, as Playwright's own fill does there: still one input, no key.
  const inputType = engineUnderTest().name === 'firefox' ? 'insertCompositionText' : 'insertText'
  assert.equal((await observe(page, 'told')).text, `input:${inputType}`, `${engineUnderTest().label}: the page heard a key, or more than one input`)
  assert.deepEqual(await heardOf(page), ['input@name'])
})

test('a line break goes into a textarea whole, and into a one-line field as the browser takes it', async (t) => {
  const { page } = await pageWith(t, `<textarea data-testid="notes" aria-label="Notes"></textarea><input data-testid="title" aria-label="Title">`)
  assertOk(await fill(page, 'notes', 'one\ntwo'))
  assert.equal((await observe(page, 'notes')).value, 'one\ntwo')
  const result = await fill(page, 'title', 'one\ntwo')
  assertOk(result)
  // Each browser keeps a space where the line break was.
  assert.equal((await observe(page, 'title')).value, 'one two')
  assert.ok(result.ok && !('input' in result && result.input === 'script'), 'typed, not set by script')
})

test('a date, time, month, week, range or colour field is set by script, as Playwright sets it, and the answer says so', async (t) => {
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
    // The answer names the field's type, which the runner judges against R7's exception (review finding 10).
    assert.equal(result.ok && 'field' in result ? result.field : undefined, expected === undefined ? undefined : types[index], testId)
  }
  assert.deepEqual(
    await Promise.all(values.map(async ([testId]) => (await observe(page, testId)).value)),
    ['2026-12-01', '13:45', '2026-12-01T13:45', '2026-12', '2026-W49', '40', types[6] === 'text' ? '#FF8800' : '#ff8800'],
  )
  const notes = await heardOf(page)
  const fromScript = types[0] === 'text' ? ['input@date', 'input@range:script'] : ['input@date:script', 'change@date:script']
  assert.ok(fromScript.every((note) => notes.includes(note)), notes.join(' '))
})

// What the browser shows for each scripted field of a page, by its order: WebKit on Windows shows a text field for a
// date, time or colour input, which is typed into as any text field is.
async function typesOf(page: OwnedPage): Promise<readonly string[]> {
  return ((await observe(page, 'types')).text ?? '').split(' ')
}

// The read after a fill (lane E). The guard counts text as arrived once the first listener of the field's document hears
// it, and a later listener can still cancel it. Before this read such a fill answered done with the field as it was, on
// every engine: an empty fill's Delete key on all three, and text on Chromium and WebKit.
const refused = "To check that the field refuses this text, type it with pressSequentially() and check its value."

test("an empty fill whose Delete key the page cancels keeps the field's text, and is not done", async (t) => {
  const { page } = await pageWith(t, `<input data-testid="name" aria-label="Name" value="Grace"><script>
    document.querySelector('[data-testid="name"]').addEventListener('keydown', (event) => { if (event.key === 'Delete') event.preventDefault() })
  </script>`)
  const kept = failureOf(await fill(page, 'name', ''))
  assert.deepEqual([kept.class, kept.message, kept.details], [
    'not_actionable',
    "Could not fill getByTestId('name'): Retest pressed Delete to empty it, and the field kept its text. Retest pressed it once and does not press it again.",
    { check: 'value', inputSent: true },
  ])
  assert.equal((await observe(page, 'name')).value, 'Grace')
  assert.deepEqual(await heardOf(page), [])
})

test('a fill whose text a listener of the page cancels is not done, and a secret is named by its placeholder alone', async (t) => {
  const { page } = await pageWith(t, `<input data-testid="refusing" aria-label="Refusing"><input data-testid="name" aria-label="Name"><input type="password" data-testid="pass" aria-label="Password"><script>
    for (const field of document.querySelectorAll('input')) field.addEventListener('beforeinput', (event) => event.preventDefault())
  </script>`)
  // The way such a failure names, to check that a field refuses a text: typed key by key, the page hears each key.
  assertOk(await page.execute({ kind: 'fill', locator: byTestId('refusing'), value: 'Ada', sequentially: true }, defaultTimeouts.action))
  assert.equal((await observe(page, 'refusing')).value, '')
  const text = await fill(page, 'name', 'Ada')
  const secret = await page.execute({ kind: 'fill', locator: byTestId('pass'), value: 'pin-7f3a', secret: 'password' }, defaultTimeouts.action)
  if (engineUnderTest().name === 'firefox') {
    // Firefox gives a fill's text as one finished composition, whose beforeinput no listener can cancel: the field takes it.
    assertOk(text)
    assertOk(secret)
    assert.equal((await observe(page, 'name')).value, 'Ada')
    // The name field also tells its change once the focus leaves it for the password field.
    assert.deepEqual((await heardOf(page)).filter((entry) => entry.startsWith('input@')), ['input@name', 'input@pass'])
    return
  }
  const cancelled = failureOf(text)
  assert.deepEqual([cancelled.class, cancelled.message, cancelled.details], [
    'not_actionable',
    `Could not fill getByTestId('name') with the text: the page received the text, but the field took none of it, and it is empty. Retest typed it once and does not type again. ${refused}`,
    { check: 'value', inputSent: true },
  ])
  assert.equal((await observe(page, 'name')).value, '')
  const hidden = failureOf(secret)
  assert.equal(hidden.message, `Could not fill getByTestId('pass') with {{password}}: the page received the text, but the field took none of it, and it is empty. Retest typed it once and does not type again. ${refused}`)
  assert.ok(!JSON.stringify(hidden).includes('pin-7f3a'), 'the failure never holds the secret')
  assert.deepEqual(await heardOf(page), [])
})

// A code field that sends itself once it holds the code, and leaves the page, as a sign-in code field does with no new
// document: the browser told the page the field took the text, so nothing is read and the fill answers at once.
test('a field that sends itself and leaves the page once it holds the text is filled at once, as plain text and as a secret', async (t) => {
  const { page } = await pageWith(t, `<input data-testid="code" aria-label="Code"><input data-testid="pin" aria-label="Pin"><p data-testid="sent"></p><script>
    for (const field of document.querySelectorAll('input')) field.addEventListener('input', () => {
      if (field.value.length < 6) return
      document.querySelector('[data-testid="sent"]').textContent += field.dataset.testid + ' '
      field.remove()
    })
  </script>`)
  const plain = await timed(fill(page, 'code', '123456'))
  assertOk(plain.value)
  const secret = await timed(page.execute({ kind: 'fill', locator: byTestId('pin'), value: '654321', secret: 'pin' }, defaultTimeouts.action))
  assertOk(secret.value)
  t.diagnostic(`${engineUnderTest().label}: the plain fill answered in ${Math.round(plain.ms)} ms, the secret in ${Math.round(secret.ms)} ms`)
  assert.ok(plain.ms < 1000 && secret.ms < 1000, `each answered well under a second: ${Math.round(plain.ms)} and ${Math.round(secret.ms)} ms`)
  assert.equal((await observe(page, 'sent')).text, 'code pin ')
})

// The guard reads a filled field at its input event, before any listener of the page, through the browser's own getters.
// Firefox and WebKit tell of an input even into a field that can take no text, so what the field held at that event
// tells it apart from a field that took the text and then let it go (the coordinator's decision on lane E).
test('a field that can take no text fails, though the browser tells of an input: an input, a textarea, one in a shadow root and one whose value the page redefined', async (t) => {
  const { page } = await pageWith(t, `<input data-testid="zero" maxlength="0"><textarea data-testid="area" maxlength="0"></textarea><div id="host"></div><input data-testid="lying" maxlength="0"><script>
    document.querySelector('#host').attachShadow({ mode: 'open' }).innerHTML = '<input data-testid="shadow" maxlength="0">'
    Object.defineProperty(document.querySelector('[data-testid="lying"]'), 'value', { get: () => 'Ada', set: () => {} })
  </script>`)
  for (const testId of ['zero', 'area', 'shadow', 'lying']) {
    const refused = failureOf(await fill(page, testId, 'Ada'))
    assert.deepEqual([refused.class, refused.message], [
      'not_actionable',
      `Could not fill getByTestId('${testId}') with the text: the page received the text, but the field took none of it, and it is empty. Retest typed it once and does not type again. To check that the field refuses this text, type it with pressSequentially() and check its value.`,
    ], testId)
  }
})

test('a field that limits what it takes is filled with what it took, and one that lets the text go once it took it is filled too', async (t) => {
  const { page } = await pageWith(t, `<input data-testid="cut" maxlength="3"><input data-testid="tags" aria-label="Tags"><p data-testid="chips"></p><input data-testid="back" value="Old"><script>
    const tags = document.querySelector('[data-testid="tags"]')
    tags.addEventListener('input', () => { document.querySelector('[data-testid="chips"]').textContent += '[' + tags.value + ']'; tags.value = '' })
    const back = document.querySelector('[data-testid="back"]')
    back.addEventListener('input', () => { back.value = 'Old' })
  </script>`)
  assertOk(await fill(page, 'cut', 'abcdef'))
  assert.equal((await observe(page, 'cut')).value, 'abc')
  // A tag input turns the text into a chip on input and empties itself.
  assertOk(await fill(page, 'tags', 'Ada'))
  assert.equal((await observe(page, 'chips')).text, '[Ada]')
  assert.equal((await observe(page, 'tags')).value, '')
  // A field whose input listener puts its old value back held the text at its input event, as the tag input did: the
  // page's own code refused it after it arrived, which the test's own check of the value sees.
  assertOk(await fill(page, 'back', 'Ada'))
  assert.equal((await observe(page, 'back')).value, 'Old')
})

test('a field that changes the text it took, as a field that formats what it is given does, is filled', async (t) => {
  const { page } = await pageWith(t, `<input data-testid="code" aria-label="Code"><script>
    const code = document.querySelector('[data-testid="code"]')
    code.addEventListener('input', () => { code.value = code.value.toUpperCase() })
  </script>`)
  assertOk(await fill(page, 'code', 'ab-12'))
  assert.equal((await observe(page, 'code')).value, 'AB-12')
})

test('a value the field does not keep fails, naming what it holds, and never passes as done', async (t) => {
  const { page } = await pageWith(t, scripted)
  const range = failureOf(await fill(page, 'range', '150'))
  assert.equal(range.message, "Could not fill getByTestId('range'): Retest set it to '150' by script, and it holds '100'. A range field takes a value such as 40.")
  if ((await typesOf(page))[0] === 'text') {
    t.diagnostic(`${engineUnderTest().label}: a date input is a text field here, and takes any text`)
    assertOk(await fill(page, 'date', 'tomorrow'))
    return
  }
  const tomorrow = failureOf(await fill(page, 'date', 'tomorrow'))
  assert.deepEqual([tomorrow.class, tomorrow.message, tomorrow.details], [
    'not_actionable',
    "Could not fill getByTestId('date'): Retest set it to 'tomorrow' by script, and it is empty. A date field takes a value such as 2026-12-01.",
    { check: 'value', input: 'script', inputSent: true },
  ])
})

test('a date field the page disables is not set, and a secret is never set in one', async (t) => {
  const { page, origin } = await pageWith(t, `<input type="date" data-testid="date" aria-label="Date" disabled><input type="date" data-testid="birthday" aria-label="Birthday">
<p data-testid="types"></p><script>document.querySelector('[data-testid="types"]').textContent = document.querySelector('[data-testid="birthday"]').type</script>`)
  const disabled = failureOf(await fill(page, 'date', '2026-12-01', 1000))
  assert.equal(disabled.class, 'not_actionable', JSON.stringify(disabled))
  assert.equal((await observe(page, 'date')).value, '')
  const typed = await page.execute({ kind: 'fill', locator: byTestId('birthday'), value: '2026-12-01', secret: 'birthday', allowedOrigins: [origin] }, 1000)
  if ((await typesOf(page))[0] === 'text') {
    // A text field takes a secret as any text field does.
    assertOk(typed)
    return
  }
  const secret = failureOf(typed)
  t.diagnostic(`${engineUnderTest().label}: ${secret.class}: ${secret.message}`)
  assert.equal(secret.class, 'unsupported', JSON.stringify(secret))
  assert.ok(!secret.message.includes('2026-12-01'), 'the failure never holds the secret')
  assert.equal((await observe(page, 'birthday')).value, '')
  assert.deepEqual(await heardOf(page), [])
})

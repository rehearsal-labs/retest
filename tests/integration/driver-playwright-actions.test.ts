import type { TestContext } from 'node:test'
import type { BrowserCommand, OwnedPage } from '../../src/driver/contract.ts'
import type { CommandResult } from '../../src/protocol/commands.ts'
import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import type { OptionChoiceRecord } from '../../src/protocol/option-choices.ts'
import type { FinishedRun } from './cli-harness.ts'
import type { EngineName, TestEngine } from './engines.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { playwrightCapabilities } from '../../src/driver/playwright/capabilities.ts'
import { guardRecordOf } from '../../src/driver/playwright/guard.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { assertOk, byTestId, click, failureOf, fill, goto, observe, observeUntil, openPage, press, select, servePages, sharedBrowser, tap, timed } from './browser-harness.ts'
import { budgets, configSource, runCli, runProject, testNamed, writeProject } from './cli-harness.ts'
import { engineUnderTest } from './engines.ts'
import { filesHolding, reformattedForms, textHolds } from './secret-search.ts'

// Playwright driver actions: drag, fill, focus, keys, pointer options, selectOption, setChecked, touch,
// timeout actionability reasons, held-key isolation between tests, and R1 refused-fill wording.
// All direct driver tests share one Chromium browser instance.

const browser = sharedBrowser()
const touchScreen = { viewport: { width: 412, height: 915 }, deviceScaleFactor: 2, touch: true, isMobile: false }

function executeAction(page: OwnedPage, command: BrowserCommand, timeoutMs: number = defaultTimeouts.action): Promise<CommandResult> {
  return page.execute(command, timeoutMs)
}

async function textOf(page: OwnedPage, testId: string): Promise<string | null> {
  return (await observe(page, testId)).text
}

async function heardWords(page: OwnedPage): Promise<readonly string[]> {
  const text = (await observe(page, 'heard')).text ?? ''
  return text === '' ? [] : text.split(' ')
}

function engineNamed(name: EngineName): TestEngine {
  const saved = process.env['RETEST_TEST_ENGINE']
  process.env['RETEST_TEST_ENGINE'] = name
  try {
    return engineUnderTest()
  } finally {
    if (saved === undefined) delete process.env['RETEST_TEST_ENGINE']
    else process.env['RETEST_TEST_ENGINE'] = saved
  }
}

// --- Drag ---

const dragBoard = `<!doctype html><meta charset="utf-8"><body>
<div style="display: flex; gap: 40px; padding: 20px">
  <div data-testid="card" draggable="true" style="width: 80px; height: 40px; background: #cde">Card</div>
  <div data-testid="middle" style="width: 140px; height: 80px; background: #eee">Middle</div>
  <div data-testid="far" style="width: 140px; height: 80px; background: #eee">Far</div>
</div>
<p data-testid="middle-status">empty</p><p data-testid="far-status">empty</p><p data-testid="ended">not ended</p>
<button data-testid="after">After</button><p data-testid="after-status">not clicked</p>
<script>
  const by = (id) => document.querySelector('[data-testid="' + id + '"]')
  by('card').addEventListener('dragstart', (event) => event.dataTransfer.setData('text/plain', 'card'))
  by('card').addEventListener('dragend', () => { by('ended').textContent = 'ended' })
  let busy = true
  for (const zone of ['middle', 'far']) {
    by(zone).addEventListener('dragover', (event) => {
      event.preventDefault()
      if (zone !== 'middle' || !busy) return
      busy = false
      const until = Date.now() + 2500
      while (Date.now() < until) {}
    })
    by(zone).addEventListener('drop', (event) => {
      event.preventDefault()
      by(zone + '-status').textContent = 'dropped'
    })
  }
  by('after').addEventListener('click', () => { by('after-status').textContent = 'clicked' })
</script>`

async function dragBoardPage(t: TestContext): Promise<OwnedPage> {
  const site = await servePages(t, { '/': dragBoard })
  const page = await openPage(t, browser(), site.url)
  assertOk(await goto(page, '/'))
  return page
}

test('a drag whose time runs out over a zone that takes drops drops nothing there or anywhere, ends outcome_unknown, and the page takes input again', async (t) => {
  const page = await dragBoardPage(t)
  const result = await page.execute({ kind: 'dragTo', locator: byTestId('card'), target: byTestId('far') }, 1500) // the drag is meant to run out of time inside the busy dragover
  assert.deepEqual(failureOf(result), {
    class: 'outcome_unknown',
    message: "Retest began to drag getByTestId('card') to getByTestId('far'), but the time ran out before the drop. Retest let the button go and stopped its release before the page received it, so nothing was dropped. What the page made of the moves cannot be told.",
    details: { inputSent: true, dropped: 'none' },
  })
  await observeUntil(page, 'after', (seen) => seen.count === 1)
  assertOk(await click(page, 'after'))
  assert.equal(await textOf(page, 'after-status'), 'clicked', 'the page takes input again')
  assert.equal(await textOf(page, 'middle-status'), 'empty', 'the zone the drag was over when its time ran out took no drop')
  assert.equal(await textOf(page, 'far-status'), 'empty', 'nor did the target')
})

test('a drag onto a target in another document is refused by name before anything is sent, since the guard cannot judge its drop (review of phase B, finding 9)', async (t) => {
  const zone = '<!doctype html><meta charset="utf-8"><div data-testid="zone" style="width: 140px; height: 80px; background: #eee">Zone</div><p data-testid="zone-status">empty</p><script>const zone = document.querySelector("[data-testid=zone]"); zone.addEventListener("dragover", (event) => event.preventDefault()); zone.addEventListener("drop", (event) => { event.preventDefault(); document.querySelector("[data-testid=zone-status]").textContent = "dropped" }); zone.addEventListener("mouseup", () => { document.querySelector("[data-testid=zone-status]").textContent = "released" })</script>'
  const site = await servePages(t, {
    '/': `<!doctype html><meta charset="utf-8"><body><div data-testid="card" draggable="true" style="width: 80px; height: 40px; background: #cde">Card</div><iframe title="Zone" src="/zone" style="width: 300px; height: 200px"></iframe><p data-testid="presses">0</p><script>addEventListener('pointerdown', () => { const presses = document.querySelector('[data-testid="presses"]'); presses.textContent = String(Number(presses.textContent) + 1) }, true)</script></body>`,
    '/zone': zone,
  })
  const page = await openPage(t, browser(), site.url)
  assertOk(await goto(page, '/'))
  const frame = [{ by: 'css' as const, selector: 'iframe[title="Zone"]' }]
  await observeUntil(page, { by: 'testId', value: 'zone', frame }, (seen) => seen.count === 1)
  assert.deepEqual(failureOf(await page.execute({ kind: 'dragTo', locator: byTestId('card'), target: { by: 'testId', value: 'zone', frame } }, 5000)), {
    class: 'unsupported',
    message: `Could not drag getByTestId('card') to frame(locator('iframe[title="Zone"]')).getByTestId('zone'): the guard on input could not be told of frame(locator('iframe[title="Zone"]')).getByTestId('zone') in the source's document, as for a target in another document, so it could not judge the drop. Retest did not drag.`,
    details: { element: 'target', check: 'aim', inputSent: false },
  })
  assert.equal(await textOf(page, 'presses'), '0', 'nothing was pressed')
  assert.equal((await observe(page, { by: 'testId', value: 'zone-status', frame })).text, 'empty')
})

// --- Fill ---

const fillHeardScript = `<p data-testid="heard"></p><script>
  const heardList = []
  for (const type of ['input', 'change']) {
    addEventListener(type, (event) => {
      const on = event.target && event.target.dataset ? event.target.dataset.testid || event.target.localName : 'none'
      heardList.push(type + '@' + on + (event.isTrusted ? '' : ':script'))
      document.querySelector('[data-testid="heard"]').textContent = heardList.join(' ')
    }, true)
  }
</script>`

async function fillPageWith(t: TestContext, body: string): Promise<{ readonly page: OwnedPage; readonly origin: string }> {
  const site = await servePages(t, { '/': `<!doctype html><meta charset="utf-8"><body>${body}${fillHeardScript}</body>` })
  const page = await openPage(t, browser(), site.url)
  assertOk(await goto(page, '/'))
  return { page, origin: new URL(site.url).origin }
}

function fillDirect(page: OwnedPage, testId: string, value: string, timeoutMs: number = defaultTimeouts.action): Promise<CommandResult> {
  return page.execute({ kind: 'fill', locator: byTestId(testId), value }, timeoutMs)
}

const scriptedFields = `<input type="date" data-testid="date" aria-label="Date">
<input type="time" data-testid="time" aria-label="Time">
<input type="datetime-local" data-testid="moment" aria-label="Moment">
<input type="month" data-testid="month" aria-label="Month">
<input type="week" data-testid="week" aria-label="Week">
<input type="range" data-testid="range" aria-label="Range" min="0" max="100">
<input type="color" data-testid="color" aria-label="Colour">
<p data-testid="types"></p><script>
  document.querySelector('[data-testid="types"]').textContent = [...document.querySelectorAll('input')].map((input) => input.type).join(' ')
</script>`

async function fieldTypesOf(page: OwnedPage): Promise<readonly string[]> {
  return ((await observe(page, 'types')).text ?? '').split(' ')
}

const refusedFillHint = 'To check that the field refuses this text, type it with pressSequentially() and check its value.'

test("an element the page lets a person type into is filled as a field is, by the browser's own input", async (t) => {
  const { page } = await fillPageWith(t, `<div data-testid="note" contenteditable>Old</div>`)
  assertOk(await fillDirect(page, 'note', 'New words'))
  assert.equal((await observe(page, 'note')).text, 'New words')
  assert.ok((await heardWords(page)).includes('input@note'), (await heardWords(page)).join(' '))
})

test('a plain fill reaches the field as one input, with no key, so no Shift for its capitals', async (t) => {
  const { page } = await fillPageWith(t, `<input data-testid="name" aria-label="Name" value="Grace"><p data-testid="told"></p><script>
    const toldList = []
    const tell = (entry) => {
      toldList.push(entry)
      document.querySelector('[data-testid="told"]').textContent = toldList.join(' ')
    }
    for (const type of ['keydown', 'keypress', 'keyup']) addEventListener(type, (event) => tell(type + ':' + event.key + (event.shiftKey ? '+Shift' : '')), true)
    document.querySelector('[data-testid="name"]').addEventListener('input', (event) => tell('input:' + event.inputType))
  </script>`)
  assertOk(await fillDirect(page, 'name', 'Ada Lovelace'))
  assert.equal((await observe(page, 'name')).value, 'Ada Lovelace')
  const inputType = engineUnderTest().name === 'firefox' ? 'insertCompositionText' : 'insertText'
  assert.equal((await observe(page, 'told')).text, `input:${inputType}`, `${engineUnderTest().label}: the page heard a key, or more than one input`)
  assert.deepEqual(await heardWords(page), ['input@name'])
})

test('a line break goes into a textarea whole, and into a one-line field as the browser takes it', async (t) => {
  const { page } = await fillPageWith(t, `<textarea data-testid="notes" aria-label="Notes"></textarea><input data-testid="title" aria-label="Title">`)
  assertOk(await fillDirect(page, 'notes', 'one\ntwo'))
  assert.equal((await observe(page, 'notes')).value, 'one\ntwo')
  const result = await fillDirect(page, 'title', 'one\ntwo')
  assertOk(result)
  assert.equal((await observe(page, 'title')).value, 'one two')
  assert.ok(result.ok && !('input' in result && result.input === 'script'), 'typed, not set by script')
})

test('a date, time, month, week, range or colour field is set by script, as Playwright sets it, and the answer says so', async (t) => {
  const { page } = await fillPageWith(t, scriptedFields)
  const types = await fieldTypesOf(page)
  t.diagnostic(`${engineUnderTest().label}: ${types.join(' ')}`)
  const values: readonly [string, string][] = [['date', '2026-12-01'], ['time', '13:45'], ['moment', '2026-12-01T13:45'], ['month', '2026-12'], ['week', '2026-W49'], ['range', '40'], ['color', '#FF8800']]
  for (const [index, [testId, value]] of values.entries()) {
    const result = await fillDirect(page, testId, value)
    assertOk(result)
    const expected = types[index] === 'text' ? undefined : 'script'
    assert.equal(result.ok && 'input' in result ? result.input : undefined, expected, testId)
    assert.equal(result.ok && 'field' in result ? result.field : undefined, expected === undefined ? undefined : types[index], testId)
  }
  assert.deepEqual(
    await Promise.all(values.map(async ([testId]) => (await observe(page, testId)).value)),
    ['2026-12-01', '13:45', '2026-12-01T13:45', '2026-12', '2026-W49', '40', types[6] === 'text' ? '#FF8800' : '#ff8800'],
  )
  const notes = await heardWords(page)
  const fromScript = types[0] === 'text' ? ['input@date', 'input@range:script'] : ['input@date:script', 'change@date:script']
  assert.ok(fromScript.every((note) => notes.includes(note)), notes.join(' '))
})

test("an empty fill whose Delete key the page cancels keeps the field's text, and is not done", async (t) => {
  const { page } = await fillPageWith(t, `<input data-testid="name" aria-label="Name" value="Grace"><script>
    document.querySelector('[data-testid="name"]').addEventListener('keydown', (event) => { if (event.key === 'Delete') event.preventDefault() })
  </script>`)
  const kept = failureOf(await fillDirect(page, 'name', ''))
  assert.deepEqual([kept.class, kept.message, kept.details], [
    'not_actionable',
    "Could not fill getByTestId('name'): Retest pressed Delete to empty it, and the field kept its text. Retest pressed it once and does not press it again.",
    { check: 'value', inputSent: true },
  ])
  assert.equal((await observe(page, 'name')).value, 'Grace')
  assert.deepEqual(await heardWords(page), [])
})

test('a fill whose text a listener of the page cancels is not done, and a secret is named by its placeholder alone', async (t) => {
  const { page } = await fillPageWith(t, `<input data-testid="refusing" aria-label="Refusing"><input data-testid="name" aria-label="Name"><input type="password" data-testid="pass" aria-label="Password"><script>
    for (const field of document.querySelectorAll('input')) field.addEventListener('beforeinput', (event) => event.preventDefault())
  </script>`)
  assertOk(await page.execute({ kind: 'fill', locator: byTestId('refusing'), value: 'Ada', sequentially: true }, defaultTimeouts.action))
  assert.equal((await observe(page, 'refusing')).value, '')
  const text = await fillDirect(page, 'name', 'Ada')
  const secret = await page.execute({ kind: 'fill', locator: byTestId('pass'), value: 'pin-7f3a', secret: 'password' }, defaultTimeouts.action)
  if (engineUnderTest().name === 'firefox') {
    assertOk(text)
    assertOk(secret)
    assert.equal((await observe(page, 'name')).value, 'Ada')
    assert.deepEqual((await heardWords(page)).filter((entry) => entry.startsWith('input@')), ['input@name', 'input@pass'])
    return
  }
  const cancelled = failureOf(text)
  assert.deepEqual([cancelled.class, cancelled.message, cancelled.details], [
    'not_actionable',
    `Could not fill getByTestId('name') with the text: the page received the text, but the field took none of it, and it is empty. Retest typed it once and does not type again. ${refusedFillHint}`,
    { check: 'value', inputSent: true },
  ])
  assert.equal((await observe(page, 'name')).value, '')
  const hidden = failureOf(secret)
  assert.equal(hidden.message, `Could not fill getByTestId('pass') with {{password}}: the page received the text, but the field took none of it, and it is empty. Retest typed it once and does not type again. ${refusedFillHint}`)
  assert.ok(!JSON.stringify(hidden).includes('pin-7f3a'), 'the failure never holds the secret')
  assert.deepEqual(await heardWords(page), [])
})

test('a field that sends itself and leaves the page once it holds the text is filled at once, as plain text and as a secret', async (t) => {
  const { page } = await fillPageWith(t, `<input data-testid="code" aria-label="Code"><input data-testid="pin" aria-label="Pin"><p data-testid="sent"></p><script>
    for (const field of document.querySelectorAll('input')) field.addEventListener('input', () => {
      if (field.value.length < 6) return
      document.querySelector('[data-testid="sent"]').textContent += field.dataset.testid + ' '
      field.remove()
    })
  </script>`)
  const plain = await timed(fillDirect(page, 'code', '123456'))
  assertOk(plain.value)
  const secret = await timed(page.execute({ kind: 'fill', locator: byTestId('pin'), value: '654321', secret: 'pin' }, defaultTimeouts.action))
  assertOk(secret.value)
  t.diagnostic(`${engineUnderTest().label}: the plain fill answered in ${Math.round(plain.ms)} ms, the secret in ${Math.round(secret.ms)} ms`)
  assert.ok(plain.ms < 1000 && secret.ms < 1000, `each answered well under a second: ${Math.round(plain.ms)} and ${Math.round(secret.ms)} ms`)
  assert.equal((await observe(page, 'sent')).text, 'code pin ')
})

test('a field that can take no text fails, though the browser tells of an input: an input, a textarea, one in a shadow root and one whose value the page redefined', async (t) => {
  const { page } = await fillPageWith(t, `<input data-testid="zero" maxlength="0"><textarea data-testid="area" maxlength="0"></textarea><div id="host"></div><input data-testid="lying" maxlength="0"><script>
    document.querySelector('#host').attachShadow({ mode: 'open' }).innerHTML = '<input data-testid="shadow" maxlength="0">'
    Object.defineProperty(document.querySelector('[data-testid="lying"]'), 'value', { get: () => 'Ada', set: () => {} })
  </script>`)
  for (const testId of ['zero', 'area', 'shadow', 'lying']) {
    const refused = failureOf(await fillDirect(page, testId, 'Ada'))
    assert.deepEqual([refused.class, refused.message], [
      'not_actionable',
      `Could not fill getByTestId('${testId}') with the text: the page received the text, but the field took none of it, and it is empty. Retest typed it once and does not type again. To check that the field refuses this text, type it with pressSequentially() and check its value.`,
    ], testId)
  }
})

test('a field that limits what it takes is filled with what it took, and one that lets the text go once it took it is filled too', async (t) => {
  const { page } = await fillPageWith(t, `<input data-testid="cut" maxlength="3"><input data-testid="tags" aria-label="Tags"><p data-testid="chips"></p><input data-testid="back" value="Old"><script>
    const tags = document.querySelector('[data-testid="tags"]')
    tags.addEventListener('input', () => { document.querySelector('[data-testid="chips"]').textContent += '[' + tags.value + ']'; tags.value = '' })
    const back = document.querySelector('[data-testid="back"]')
    back.addEventListener('input', () => { back.value = 'Old' })
  </script>`)
  assertOk(await fillDirect(page, 'cut', 'abcdef'))
  assert.equal((await observe(page, 'cut')).value, 'abc')
  assertOk(await fillDirect(page, 'tags', 'Ada'))
  assert.equal((await observe(page, 'chips')).text, '[Ada]')
  assert.equal((await observe(page, 'tags')).value, '')
  assertOk(await fillDirect(page, 'back', 'Ada'))
  assert.equal((await observe(page, 'back')).value, 'Old')
})

test('a field that changes the text it took, as a field that formats what it is given does, is filled', async (t) => {
  const { page } = await fillPageWith(t, `<input data-testid="code" aria-label="Code"><script>
    const code = document.querySelector('[data-testid="code"]')
    code.addEventListener('input', () => { code.value = code.value.toUpperCase() })
  </script>`)
  assertOk(await fillDirect(page, 'code', 'ab-12'))
  assert.equal((await observe(page, 'code')).value, 'AB-12')
})

test('a value the field does not keep fails, naming what it holds, and never passes as done', async (t) => {
  const { page } = await fillPageWith(t, scriptedFields)
  const range = failureOf(await fillDirect(page, 'range', '150'))
  assert.equal(range.message, "Could not fill getByTestId('range'): Retest set it to '150' by script, and it holds '100'. A range field takes a value such as 40.")
  if ((await fieldTypesOf(page))[0] === 'text') {
    t.diagnostic(`${engineUnderTest().label}: a date input is a text field here, and takes any text`)
    assertOk(await fillDirect(page, 'date', 'tomorrow'))
    return
  }
  const tomorrow = failureOf(await fillDirect(page, 'date', 'tomorrow'))
  assert.deepEqual([tomorrow.class, tomorrow.message, tomorrow.details], [
    'not_actionable',
    "Could not fill getByTestId('date'): Retest set it to 'tomorrow' by script, and it is empty. A date field takes a value such as 2026-12-01.",
    { check: 'value', input: 'script', inputSent: true },
  ])
})

test('a date field the page disables is not set, and a secret is never set in one', async (t) => {
  const { page, origin } = await fillPageWith(t, `<input type="date" data-testid="date" aria-label="Date" disabled><input type="date" data-testid="birthday" aria-label="Birthday">
<p data-testid="types"></p><script>document.querySelector('[data-testid="types"]').textContent = document.querySelector('[data-testid="birthday"]').type</script>`)
  const disabled = failureOf(await fillDirect(page, 'date', '2026-12-01', 1000))
  assert.equal(disabled.class, 'not_actionable', JSON.stringify(disabled))
  assert.equal((await observe(page, 'date')).value, '')
  const typed = await page.execute({ kind: 'fill', locator: byTestId('birthday'), value: '2026-12-01', secret: 'birthday', allowedOrigins: [origin] }, 1000)
  if ((await fieldTypesOf(page))[0] === 'text') {
    assertOk(typed)
    return
  }
  const secret = failureOf(typed)
  t.diagnostic(`${engineUnderTest().label}: ${secret.class}: ${secret.message}`)
  assert.equal(secret.class, 'unsupported', JSON.stringify(secret))
  assert.ok(!secret.message.includes('2026-12-01'), 'the failure never holds the secret')
  assert.equal((await observe(page, 'birthday')).value, '')
  assert.deepEqual(await heardWords(page), [])
})

// --- Focus ---

const focusHeardScript = `<pre data-testid="heard"></pre><script>
  const heardList = []
  for (const type of ['keydown', 'beforeinput', 'input', 'keyup']) {
    addEventListener(type, (event) => {
      heardList.push(type + '@' + (event.target && event.target.dataset ? event.target.dataset.testid || event.target.localName : 'none'))
      document.querySelector('[data-testid="heard"]').textContent = heardList.join(' ')
    }, true)
  }
</script>`

async function focusPageWith(t: TestContext, body: string): Promise<OwnedPage> {
  const site = await servePages(t, { '/': `<!doctype html><meta charset="utf-8"><body>${body}${focusHeardScript}</body>` })
  const page = await openPage(t, browser(), site.url)
  assertOk(await goto(page, '/'))
  return page
}

function failedByName(result: CommandResult): { readonly class: string; readonly check: unknown } {
  const failure = failureOf(result)
  assert.ok(failure.class === 'not_actionable' || failure.class === 'outcome_unknown', JSON.stringify(failure))
  return { class: failure.class, check: failure.details?.['check'] }
}

const scriptFrame = (move: string): string => `<input data-testid="field"><iframe data-testid="editor"></iframe><script>
  const editor = document.querySelector('[data-testid="editor"]').contentDocument
  editor.open()
  editor.write('<textarea id="inner"></textarea>')
  editor.close()
  document.querySelector('[data-testid="field"]').addEventListener('focus', () => ${move}(() => editor.getElementById('inner').focus()))
</script>`

test('a field that blurs itself as it gets the focus fails its focus check, and nothing is typed', async (t) => {
  const page = await focusPageWith(t, `<input aria-label="Name" data-testid="name" onfocus="queueMicrotask(() => this.blur())">`)
  assert.deepEqual(failureOf(await fill(page, 'name', 'Ada')), {
    class: 'not_actionable',
    message: "Refused: R7 real-input\nCould not fill getByTestId('name'): the field lost the keyboard focus before Retest typed. Retest typed nothing.\nCheck what moves the keyboard focus away from the element.",
    details: { check: 'focused', focus: null, rule: 'R7' },
  })
  assert.equal((await observe(page, 'name')).value, '')
  assert.equal((await textOf(page, 'heard')) ?? '', '')
})

test('a field that blurs itself a moment after it gets the focus fails by name, never done, and holds no text', async (t) => {
  const page = await focusPageWith(t, `<input aria-label="Name" data-testid="name" onfocus="setTimeout(() => this.blur(), 0)">`)
  const failed = failedByName(await fill(page, 'name', 'Ada'))
  t.diagnostic(`${engineUnderTest().label}: ${failed.class}, ${String(failed.check)}`)
  assert.equal((await observe(page, 'name')).value, '')
  assert.equal((await textOf(page, 'heard')) ?? '', '')
})

test('a focus that moves into a frame a script built fails the fill before any text, naming the frame', async (t) => {
  const page = await focusPageWith(t, scriptFrame('queueMicrotask'))
  assert.deepEqual(failureOf(await fill(page, 'field', 'Ada')), {
    class: 'not_actionable',
    message: `Refused: R7 real-input\nCould not fill getByTestId('field'): the keyboard focus moved to another element, <iframe data-testid="editor">, before Retest typed. Retest typed nothing.\nCheck what moves the keyboard focus away from the element.`,
    details: { check: 'focused', focus: '<iframe data-testid="editor">', rule: 'R7' },
  })
  assert.equal((await observe(page, 'field')).value, '')
  assert.equal((await textOf(page, 'heard')) ?? '', '')
})

test('a focus that a timer moves into a frame a script built fails the fill by name, never done', async (t) => {
  const page = await focusPageWith(t, scriptFrame('setTimeout'))
  const failed = failedByName(await fill(page, 'field', 'Ada'))
  t.diagnostic(`${engineUnderTest().label}: ${failed.class}, ${String(failed.check)}`)
  assert.equal((await observe(page, 'field')).value, '')
})

test('a character no key types, pressed on an element that takes no text, fails by name, never done', async (t) => {
  const page = await focusPageWith(t, `<button data-testid="button">Press</button>`)
  const failure = failureOf(await press(page, 'button', 'é'))
  assert.equal(failure.class, 'outcome_unknown', JSON.stringify(failure))
  assert.match(failure.message, /^Retest typed into getByTestId\('button'\), but the text never reached the element's document, and the keyboard focus is on <button data-testid="button">\. Retest cannot tell what received the text\.$/)
  assert.equal((await textOf(page, 'heard')) ?? '', '')
})

test('a fill that sends little but reaches its field is done: the empty value, into an empty field and a full one, and the same text', async (t) => {
  const page = await focusPageWith(t, `<input data-testid="empty"><input data-testid="full" value="Old"><input data-testid="same" value="Same">`)
  assertOk(await fill(page, 'empty', ''))
  assert.equal((await observe(page, 'empty')).value, '')
  assert.match((await textOf(page, 'heard')) ?? '', /keydown@empty/)
  assertOk(await fill(page, 'full', ''))
  assert.equal((await observe(page, 'full')).value, '')
  assert.match((await textOf(page, 'heard')) ?? '', /input@full/)
  assertOk(await fill(page, 'same', 'Same'))
  assert.equal((await observe(page, 'same')).value, 'Same')
  assert.match((await textOf(page, 'heard')) ?? '', /input@same/)
})

test('a fill on a page that rewrote itself with document.open() is judged by the guard, which listened again, and its result says the page erased it', async (t) => {
  const loaded = await focusPageWith(t, `<input data-testid="field">`)
  const guarded = await fill(loaded, 'field', 'guarded')
  assertOk(guarded)
  assert.deepEqual(guardRecordOf(guarded), { stoppedEvents: 0, landedOn: undefined, inPlace: true })
  const rewritten = await focusPageWith(t, `<script>
    setTimeout(() => {
      document.open()
      document.write('<!doctype html><meta charset="utf-8"><input data-testid="field">')
      document.close()
    }, 0)
  </script>`)
  await observeUntil(rewritten, { by: 'css', selector: 'body > input' }, (seen) => seen.count === 1)
  const relistened = await fill(rewritten, 'field', 'plain words')
  assertOk(relistened)
  assert.deepEqual(guardRecordOf(relistened), { stoppedEvents: 0, landedOn: undefined, inPlace: true, erased: true }, 'the result says the page erased the guard, which judged the fill')
  assert.equal((await observe(rewritten, 'field')).value, 'plain words')
})

test("a second select's type-ahead waits a second from the first select's last key, even when the page took that key late", async (t) => {
  const page = await focusPageWith(t, `<select data-testid="country"><option>Choose</option><option>Canada</option><option>Chile</option><option>Mexico</option></select>
<script>
  document.querySelector('[data-testid="country"]').addEventListener('focus', () => setTimeout(() => { const end = performance.now() + 900; while (performance.now() < end) {} }, 0), { once: true })
</script>`)
  assertOk(await select(page, 'country', 'Canada'))
  assertOk(await select(page, 'country', 'Mexico'))
  assert.equal((await observe(page, 'country')).value, 'Mexico')
})

// --- Keys ---

const keyField = byTestId('field')

const keysHeardScript = `<p data-testid="heard"></p><script>
  const heardList = []
  let downAt = 0
  for (const type of ['keydown', 'keyup', 'input', 'click']) {
    addEventListener(type, (event) => {
      const on = event.target && event.target.dataset ? event.target.dataset.testid || event.target.localName : 'none'
      let note = type + ':' + event.key + ':' + event.code + '@' + on + (event.shiftKey ? ':shift' : '')
      if (type === 'input' || type === 'click') note = type + '@' + on + (event.shiftKey ? ':shift' : '')
      if (type === 'keydown' && !event.repeat) downAt = performance.now()
      if (type === 'keyup') note += ':held' + Math.round(performance.now() - downAt)
      heardList.push(note)
      document.querySelector('[data-testid="heard"]').textContent = heardList.join(' ')
    }, true)
  }
</script>`

async function keysPageWith(t: TestContext, body: string): Promise<OwnedPage> {
  const site = await servePages(t, { '/': `<!doctype html><meta charset="utf-8"><body>${body}${keysHeardScript}</body>` })
  const opened = await openPage(t, browser(), site.url)
  assertOk(await goto(opened, '/'))
  return opened
}

async function keyDownsOf(page: OwnedPage): Promise<readonly string[]> {
  return (await heardWords(page)).filter((note) => note.startsWith('keydown:'))
}

test('every key Playwright names reaches the field as that key, with its code, and types what it types', async (t) => {
  const page = await keysPageWith(t, `<input data-testid="field" aria-label="Field">`)
  for (const key of ['F1', 'Insert', 'KeyA', 'Digit1', 'NumpadEnter', 'Backquote']) assertOk(await executeAction(page, { kind: 'press', locator: keyField, key }))
  assert.deepEqual(await keyDownsOf(page), ['keydown:F1:F1@field', 'keydown:Insert:Insert@field', 'keydown:a:KeyA@field', 'keydown:1:Digit1@field', 'keydown:Enter:NumpadEnter@field', 'keydown:`:Backquote@field'])
  assert.equal((await observe(page, 'field')).value, 'a1`')
})

test("Shift with a key goes as Playwright's keyboard sends it, and a modifier on its own goes down and up", async (t) => {
  const page = await keysPageWith(t, `<input data-testid="field" aria-label="Field">`)
  for (const key of ['Shift+a', 'Shift+KeyA', 'Shift+Digit7']) assertOk(await executeAction(page, { kind: 'press', locator: keyField, key }))
  assert.equal((await observe(page, 'field')).value, 'aA&')
  assertOk(await executeAction(page, { kind: 'press', locator: keyField, key: 'Alt' }))
  const notes = await heardWords(page)
  t.diagnostic(`${engineUnderTest().label}: ${notes.join(' ')}`)
  assert.deepEqual(notes.filter((note) => note.startsWith('keydown:') && !note.startsWith('keydown:Shift')), ['keydown:a:KeyA@field:shift', 'keydown:A:KeyA@field:shift', 'keydown:&:Digit7@field:shift', 'keydown:Alt:AltLeft@field'])
  assert.ok(notes.some((note) => note.startsWith('keyup:Alt:AltLeft@field')), notes.join(' '))
  assert.equal((await observe(page, 'field')).value, 'aA&')
})

test('a delay holds the key down before its release, on an element and on the page', async (t) => {
  const page = await keysPageWith(t, `<input data-testid="field" aria-label="Field">`)
  assertOk(await executeAction(page, { kind: 'press', locator: keyField, key: 'KeyB', delay: 300 }))
  assertOk(await executeAction(page, { kind: 'press', key: 'ArrowLeft', delay: 300 }))
  const ups = (await heardWords(page)).filter((note) => note.startsWith('keyup:'))
  t.diagnostic(`${engineUnderTest().label}: ${ups.join(' ')}`)
  const held = ups.map((note) => Number(/:held(\d+)$/.exec(note)?.[1]))
  assert.equal(held.length, 2, ups.join(' '))
  assert.ok(held.every((each) => each >= 250), ups.join(' '))
  assert.equal((await observe(page, 'field')).value, 'b')
})

test("a key only this driver presses goes on the page's keyboard to what holds the focus", async (t) => {
  const page = await keysPageWith(t, `<input data-testid="field" aria-label="Field">`)
  assertOk(await executeAction(page, { kind: 'press', key: 'F2' }))
  assertOk(await executeAction(page, { kind: 'press', locator: keyField, key: 'End' }))
  assertOk(await executeAction(page, { kind: 'press', key: 'KeyZ' }))
  assert.deepEqual(await keyDownsOf(page), ['keydown:F2:F2@body', 'keydown:End:End@field', 'keydown:z:KeyZ@field'])
  assert.equal((await observe(page, 'field')).value, 'z')
})

test('a key held down stays down across actions until it is let up, and the page hears each by its own event', async (t) => {
  const page = await keysPageWith(t, `<input data-testid="field" aria-label="Field"><button data-testid="button">Go</button>`)
  assertOk(await executeAction(page, { kind: 'press', locator: keyField, key: 'End' }))
  assertOk(await executeAction(page, { kind: 'press', key: 'Shift', stroke: 'down' }))
  assertOk(await executeAction(page, { kind: 'press', locator: keyField, key: 'KeyA' }))
  assertOk(await executeAction(page, { kind: 'click', locator: byTestId('button') }))
  assertOk(await executeAction(page, { kind: 'press', key: 'Shift', stroke: 'up' }))
  assertOk(await executeAction(page, { kind: 'press', locator: keyField, key: 'KeyA' }))
  const notes = await heardWords(page)
  t.diagnostic(`${engineUnderTest().label}: ${notes.join(' ')}`)
  assert.equal((await observe(page, 'field')).value, 'Aa')
  assert.ok(notes.includes('click@button:shift'), 'a click while Shift is down is a Shift-click')
  assert.equal(notes.filter((note) => note.startsWith('keydown:Shift:')).length, 1, 'Shift went down once')
  assert.equal(notes.filter((note) => note.startsWith('keyup:Shift:')).length, 1, 'and came up once')
})

test("text typed on the page's keyboard goes key by key, or at once with insertText, to what holds the focus", async (t) => {
  const page = await keysPageWith(t, `<input data-testid="field" aria-label="Field">`)
  assertOk(await executeAction(page, { kind: 'press', locator: keyField, key: 'End' }))
  assertOk(await executeAction(page, { kind: 'press', key: 'Hé!', typed: 'keys', delay: 20 }))
  assertOk(await executeAction(page, { kind: 'press', key: 'ü', typed: 'text' }))
  assert.equal((await observe(page, 'field')).value, 'Hé!ü')
  const downs = (await keyDownsOf(page)).filter((note) => note !== 'keydown:End:End@field')
  t.diagnostic(`${engineUnderTest().label}: ${downs.join(' ')}`)
  assert.deepEqual(downs, ['keydown:H:KeyH@field', 'keydown:!:Digit1@field'])
})

test('a value typed key by key goes in at the caret, keeping what the field holds, and holds each key for the delay', async (t) => {
  const page = await keysPageWith(t, `<input data-testid="field" aria-label="Field">`)
  assertOk(await executeAction(page, { kind: 'fill', locator: keyField, value: 'abc', sequentially: true, delay: 30 }))
  assertOk(await executeAction(page, { kind: 'fill', locator: keyField, value: 'de', sequentially: true }))
  assert.equal((await observe(page, 'field')).value, 'abcde')
  const notes = await heardWords(page)
  assert.equal(notes.filter((note) => note.startsWith('keydown:')).length, 5, notes.join(' '))
  const held = notes.filter((note) => note.startsWith('keyup:')).slice(0, 3).map((note) => Number(/:held(\d+)$/.exec(note)?.[1]))
  assert.ok(held.every((each) => each >= 20), notes.join(' '))
})

test('a secret typed key by key goes through the checks of a fill, one character at a time, and never into an element that is no field', async (t) => {
  const site = await servePages(t, { '/': `<!doctype html><meta charset="utf-8"><body><input data-testid="field" aria-label="Field"><button data-testid="button">Go</button>${keysHeardScript}</body>` })
  const page = await openPage(t, browser(), site.url)
  assertOk(await goto(page, '/'))
  const origin = new URL(site.url).origin
  const secret = { secret: 'password', allowedOrigins: [origin], sequentially: true } as const
  assertOk(await executeAction(page, { kind: 'fill', locator: keyField, value: 'pin-7f3a', ...secret }))
  assert.equal((await observe(page, 'field')).value, 'pin-7f3a')
  const notes = await heardWords(page)
  assert.equal(notes.filter((note) => note === 'input@field').length, 8, notes.join(' '))
  assert.equal(notes.filter((note) => note.startsWith('keydown:')).length, 0, 'no key events: the text goes in with insertText alone')
  const elsewhere = failureOf(await executeAction(page, { kind: 'fill', locator: byTestId('button'), value: 'pin-7f3a', ...secret }))
  t.diagnostic(`${engineUnderTest().label}: ${elsewhere.class}: ${elsewhere.message}`)
  assert.equal(elsewhere.class, 'unsupported', JSON.stringify(elsewhere))
  assert.match(elsewhere.message, /^Could not fill getByTestId\('button'\) with \{\{password\}\}: it is <button>/)
  assert.ok(!elsewhere.message.includes('pin-7f3a'), 'the failure never holds the secret')
  const away = failureOf(await executeAction(page, { kind: 'fill', locator: keyField, value: 'pin-7f3a', secret: 'password', allowedOrigins: ['https://example.com'], sequentially: true }))
  assert.equal(away.class, 'not_actionable', JSON.stringify(away))
  assert.equal(away.details?.['origin'], origin, JSON.stringify(away))
  assert.ok(!away.message.includes('pin-7f3a'), 'the failure never holds the secret')
  assert.equal((await observe(page, 'field')).value, 'pin-7f3a')
})

test('a key whose press opens another document before its release reached its field, and the press passes', async (t) => {
  const site = await servePages(t, {
    '/': '<!doctype html><meta charset="utf-8"><form action="/next"><input data-testid="field" name="q" aria-label="Query"></form>',
    '/next?q=garden': '<!doctype html><meta charset="utf-8"><title>Next</title><p data-testid="next">Next</p>',
  })
  const page = await openPage(t, browser(), site.url)
  assertOk(await goto(page, '/'))
  assertOk(await page.execute({ kind: 'fill', locator: keyField, value: 'garden' }, defaultTimeouts.action))
  assertOk(await page.execute({ kind: 'press', locator: keyField, key: 'Enter', delay: 500 }, defaultTimeouts.action))
  await observeUntil(page, 'next', (seen) => seen.count === 1)
})

const cutAfterThree = (then: 'leave' | 'focus'): string => `<input data-testid="field" aria-label="Field"><input data-testid="other" aria-label="Other"><script>
  const typedInto = document.querySelector('[data-testid="field"]')
  typedInto.addEventListener('input', () => {
    if (typedInto.value.length !== 3) return
    ${then === 'leave' ? "location.assign('/home')" : 'document.querySelector(\'[data-testid="other"]\').focus()'}
  })
</script>`

async function typedSite(t: TestContext, then: 'leave' | 'focus'): Promise<{ readonly page: OwnedPage; readonly origin: string }> {
  const site = await servePages(t, {
    '/': `<!doctype html><meta charset="utf-8"><body>${cutAfterThree(then)}${keysHeardScript}</body>`,
    '/home': `<!doctype html><meta charset="utf-8"><body><p data-testid="home">Home</p>${keysHeardScript}</body>`,
  })
  const opened = await openPage(t, browser(), site.url)
  assertOk(await goto(opened, '/'))
  return { page: opened, origin: new URL(site.url).origin }
}

const typedKinds: readonly (readonly [string, (origin: string) => BrowserCommand])[] = [
  ['a secret typed key by key', (origin) => ({ kind: 'fill', locator: keyField, value: 'abcdefgh', secret: 'pin', allowedOrigins: [origin], sequentially: true, delay: 50 })],
  ['a value typed key by key', () => ({ kind: 'fill', locator: keyField, value: 'abcdefgh', sequentially: true, delay: 50 })],
  ["text typed on the page's keyboard", () => ({ kind: 'press', key: 'abcdefgh', typed: 'keys', delay: 50 })],
]

async function typedNow(page: OwnedPage, command: BrowserCommand): Promise<CommandResult> {
  if (command.kind === 'press') assertOk(await executeAction(page, { kind: 'click', locator: keyField }))
  return executeAction(page, command)
}

for (const [written, commandOf] of typedKinds) {
  test(`${written} stops at the key before which the page set off for another document, and says how many characters went`, async (t) => {
    const { page, origin } = await typedSite(t, 'leave')
    const result = await typedNow(page, commandOf(origin))
    const secret = written.startsWith('a secret')
    const where = secret ? 'field' : 'home'
    if (!secret) await observeUntil(page, 'home', (seen) => seen.count === 1)
    const seen = { result, field: secret ? (await observe(page, 'field')).value : undefined, heard: await heardWords(page) }
    t.diagnostic(`${engineUnderTest().label}, ${written}: ${JSON.stringify(seen)}`)
    const failure = failureOf(result)
    assert.equal(failure.class, 'outcome_unknown', JSON.stringify(failure))
    assert.equal(failure.details?.['typed'], 3, JSON.stringify(failure))
    assert.match(failure.message, /^Retest typed 3 /)
    assert.ok(!/abc|defgh/.test(failure.message), 'the failure names how many characters went, never which')
    if (secret) assert.equal(seen.field, 'abc', `the ${where} holds the three characters that went`)
    if (!secret) assert.deepEqual(seen.heard.filter((note) => note.startsWith('keydown:') || note.startsWith('input@')), [], 'the next document heard none of the rest')
  })

  test(`${written} after the page moved the focus ${written.startsWith('text') ? 'follows the focus, as a person types' : 'stops at the key, and says how many characters went'}`, async (t) => {
    const { page, origin } = await typedSite(t, 'focus')
    const result = await typedNow(page, commandOf(origin))
    const values = { field: (await observe(page, 'field')).value, other: (await observe(page, 'other')).value }
    t.diagnostic(`${engineUnderTest().label}, ${written}: ${JSON.stringify({ result, ...values })}`)
    if (written.startsWith('text')) {
      assertOk(result)
      assert.deepEqual(values, { field: 'abc', other: 'defgh' })
      return
    }
    const failure = failureOf(result)
    assert.equal(failure.class, 'outcome_unknown', JSON.stringify(failure))
    assert.equal(failure.details?.['typed'], 3, JSON.stringify(failure))
    assert.ok(!/abc|defgh/.test(failure.message), 'the failure names how many characters went, never which')
    assert.deepEqual(values, { field: 'abc', other: '' }, 'nothing went to the field the focus moved to')
  })
}

test('a value typed key by key goes on while the page takes over the navigation each key starts', async (t) => {
  const page = await keysPageWith(t, `<input data-testid="field" aria-label="Field"><script>
  const typedInto = document.querySelector('[data-testid="field"]')
  navigation.addEventListener('navigate', (event) => {
    if (event.canIntercept && !event.hashChange && event.downloadRequest === null) event.intercept({ focusReset: 'manual', handler: async () => {} })
  })
  typedInto.addEventListener('input', () => navigation.navigate('?q=' + encodeURIComponent(typedInto.value)))
</script>`)
  const result = await executeAction(page, { kind: 'fill', locator: keyField, value: 'abcdef', sequentially: true })
  t.diagnostic(`${engineUnderTest().label}: ${JSON.stringify(result)}`)
  assertOk(result)
  assert.equal((await observe(page, 'field')).value, 'abcdef')
})

// --- Pointer options ---

const pointerTarget = byTestId('target')
const driverWho = (): string => playwrightCapabilities(engineUnderTest().name).who

const pointerHeardScript = `<p data-testid="heard"></p><script>
  const heardList = []
  let pressedAt = 0
  for (const type of ['mousedown', 'mouseup', 'click', 'dblclick', 'auxclick', 'contextmenu', 'keydown', 'keyup']) {
    addEventListener(type, (event) => {
      if (type === 'contextmenu') event.preventDefault()
      const on = event.target && event.target.dataset ? event.target.dataset.testid || event.target.localName : 'none'
      let note = type + '@' + on
      if (type.startsWith('key')) note += ':' + event.key
      else note += ':b' + event.button + ':d' + event.detail
      if (type === 'mousedown') pressedAt = performance.now()
      if (type === 'mouseup') note += ':held' + Math.round(performance.now() - pressedAt)
      if (type === 'click') note += (event.shiftKey ? ':shift' : '') + (event.altKey ? ':alt' : '') + (event.ctrlKey ? ':ctrl' : '') + (event.metaKey ? ':meta' : '') + ':at' + Math.round(event.offsetX) + ',' + Math.round(event.offsetY)
      heardList.push(note)
      document.querySelector('[data-testid="heard"]').textContent = heardList.join(' ')
    }, true)
  }
</script>`

const pointerStyle = `<style>
  body { margin: 0 }
  [data-testid="target"] { position: absolute; left: 40px; top: 40px; width: 200px; height: 80px; border: 0; padding: 0; margin: 0 }
  [data-testid="inner"] { position: absolute; left: 150px; top: 50px; width: 40px; height: 20px }
  [data-testid="cover"] { position: absolute; left: 40px; top: 40px; width: 60px; height: 80px; z-index: 5; background: rgba(0, 0, 0, 0.1) }
</style>`

const pointerButton = `<button data-testid="target">Press <span data-testid="inner">me</span></button>`

async function pointerPageWith(t: TestContext, body: string, emulation?: typeof touchScreen): Promise<OwnedPage> {
  const site = await servePages(t, { '/': `<!doctype html><meta charset="utf-8">${pointerStyle}<body>${body}${pointerHeardScript}</body>` })
  const opened = await openPage(t, browser(), site.url, emulation === undefined ? {} : { emulation })
  assertOk(await goto(opened, '/'))
  return opened
}

async function pointerClicksOf(page: OwnedPage): Promise<readonly string[]> {
  return (await heardWords(page)).filter((note) => /^(click|dblclick)@/.test(note)).map((note) => note.split(':').slice(0, 3).join(':'))
}

test('a dblclick() is two presses the page hears as a double click, and so is a click of two presses', async (t) => {
  const page = await pointerPageWith(t, pointerButton)
  assertOk(await executeAction(page, { kind: 'click', locator: pointerTarget, method: 'dblclick', clickCount: 2 }))
  assert.deepEqual(await pointerClicksOf(page), ['click@target:b0:d1', 'click@target:b0:d2', 'dblclick@target:b0:d2'])
  const again = await pointerPageWith(t, pointerButton)
  assertOk(await executeAction(again, { kind: 'click', locator: pointerTarget, clickCount: 2 }))
  assert.deepEqual(await pointerClicksOf(again), ['click@target:b0:d1', 'click@target:b0:d2', 'dblclick@target:b0:d2'])
})

test('a click of three presses is heard as three clicks of rising count', async (t) => {
  const page = await pointerPageWith(t, pointerButton)
  assertOk(await executeAction(page, { kind: 'click', locator: pointerTarget, clickCount: 3 }))
  const clicks = await pointerClicksOf(page)
  t.diagnostic(`${engineUnderTest().label}: ${clicks.join(' ')}`)
  assert.deepEqual(clicks.filter((note) => note.startsWith('click@')), ['click@target:b0:d1', 'click@target:b0:d2', 'click@target:b0:d3'])
})

test('the right button opens the context menu and the middle button clicks aside, and neither is a click', async (t) => {
  const right = await pointerPageWith(t, pointerButton)
  assertOk(await executeAction(right, { kind: 'click', locator: pointerTarget, button: 'right' }))
  const heardRight = await heardWords(right)
  t.diagnostic(`${engineUnderTest().label} right: ${heardRight.join(' ')}`)
  assert.ok(heardRight.some((note) => note.startsWith('mousedown@target:b2:')), heardRight.join(' '))
  assert.ok(heardRight.some((note) => note.startsWith('contextmenu@target:b2:')), heardRight.join(' '))
  assert.equal(heardRight.filter((note) => note.startsWith('click@')).length, 0, heardRight.join(' '))
  const middle = await pointerPageWith(t, pointerButton)
  assertOk(await executeAction(middle, { kind: 'click', locator: pointerTarget, button: 'middle' }))
  const heardMiddle = await heardWords(middle)
  t.diagnostic(`${engineUnderTest().label} middle: ${heardMiddle.join(' ')}`)
  assert.ok(heardMiddle.some((note) => note.startsWith('mousedown@target:b1:')), heardMiddle.join(' '))
  assert.ok(heardMiddle.some((note) => note.startsWith('auxclick@target:b1:')), heardMiddle.join(' '))
  assert.equal(heardMiddle.filter((note) => note.startsWith('click@')).length, 0, heardMiddle.join(' '))
})

test('keys held through a click reach the page as keys, and the click says they were held', async (t) => {
  const page = await pointerPageWith(t, pointerButton)
  const result = await executeAction(page, { kind: 'click', locator: pointerTarget, modifiers: ['Shift', 'Alt'] })
  assertOk(result)
  const heardKeys = await heardWords(page)
  t.diagnostic(`${engineUnderTest().label}: ${heardKeys.join(' ')}`)
  assert.ok(heardKeys.some((note) => /^click@target:b0:d1:shift:alt:/.test(note)), heardKeys.join(' '))
  for (const key of ['Shift', 'Alt']) {
    assert.ok(heardKeys.some((note) => note.endsWith(`:${key}`) && note.startsWith('keydown@')), `${key} went down: ${heardKeys.join(' ')}`)
    assert.ok(heardKeys.some((note) => note.endsWith(`:${key}`) && note.startsWith('keyup@')), `${key} came up: ${heardKeys.join(' ')}`)
  }
  assert.equal(guardRecordOf(result)?.stoppedEvents, 0)
  const other = await pointerPageWith(t, pointerButton)
  assertOk(await executeAction(other, { kind: 'click', locator: pointerTarget, modifiers: ['ControlOrMeta'] }))
  const clicked = (await heardWords(other)).find((note) => note.startsWith('click@'))
  assert.match(clicked ?? '', process.platform === 'darwin' ? /:meta:/ : /:ctrl:/)
})

test('a click at a point presses that point of the element, and a point of an element inside it lands there', async (t) => {
  const page = await pointerPageWith(t, pointerButton)
  assertOk(await executeAction(page, { kind: 'click', locator: pointerTarget, position: { x: 150, y: 12 } }))
  const at = (await heardWords(page)).find((note) => note.startsWith('click@target'))
  const point = /:at(\d+),(\d+)$/.exec(at ?? '')
  assert.ok(point !== null, at)
  assert.ok(Math.abs(Number(point[1]) - 150) <= 1 && Math.abs(Number(point[2]) - 12) <= 1, at)
  const inside = await pointerPageWith(t, pointerButton)
  assertOk(await executeAction(inside, { kind: 'click', locator: pointerTarget, position: { x: 160, y: 55 } }))
  assert.deepEqual(await pointerClicksOf(inside), ['click@inner:b0:d1'])
})

test('a click at a point another element covers is never pressed, and fails by name; a point beside the cover is pressed', async (t) => {
  const page = await pointerPageWith(t, `${pointerButton}<div data-testid="cover"></div>`)
  const failure = failureOf(await executeAction(page, { kind: 'click', locator: pointerTarget, position: { x: 10, y: 10 } }, 1500))
  t.diagnostic(`${engineUnderTest().label}: ${failure.class}: ${failure.message}`)
  assert.equal(failure.class, 'not_actionable', JSON.stringify(failure))
  assert.equal(failure.message, `Could not click getByTestId('target') within 1500 ms: another element, <div data-testid="cover">, covers its point { x: 10, y: 10 }.`)
  assert.equal(failure.details?.['rule'], undefined)
  assert.deepEqual([failure.details?.['atX'], failure.details?.['atY']], [10, 10])
  assert.deepEqual(await pointerClicksOf(page), [])
  assertOk(await executeAction(page, { kind: 'click', locator: pointerTarget, position: { x: 150, y: 10 } }))
  assert.deepEqual(await pointerClicksOf(page), ['click@target:b0:d1'])
})

test('a delay holds each press before its release', async (t) => {
  const page = await pointerPageWith(t, pointerButton)
  assertOk(await executeAction(page, { kind: 'click', locator: pointerTarget, delay: 300 }))
  const release = (await heardWords(page)).find((note) => note.startsWith('mouseup@target'))
  const held = Number(/:held(\d+)$/.exec(release ?? '')?.[1])
  t.diagnostic(`${engineUnderTest().label}: held ${held} ms`)
  assert.ok(held >= 250, release)
})

test('a double click whose second press another element takes is not done, and the page never hears it as one', async (t) => {
  const page = await pointerPageWith(t, `${pointerButton}<div data-testid="cover" style="display: none; width: 200px"></div><script>
    document.querySelector('[data-testid="target"]').addEventListener('click', () => { document.querySelector('[data-testid="cover"]').style.display = 'block' }, { once: true })
  </script>`)
  const failure = failureOf(await executeAction(page, { kind: 'click', locator: pointerTarget, method: 'dblclick', clickCount: 2 }, 2000))
  t.diagnostic(`${engineUnderTest().label}: ${failure.class}: ${failure.message}`)
  assert.ok(failure.class === 'not_actionable' || failure.class === 'outcome_unknown', JSON.stringify(failure))
  assert.match(failure.message, /dblclick getByTestId\('target'\)|getByTestId\('target'\)\.dblclick\(\)/)
  const clicks = await pointerClicksOf(page)
  assert.equal(clicks.filter((note) => note.startsWith('dblclick@')).length, 0, clicks.join(' '))
  assert.deepEqual(clicks.filter((note) => note.startsWith('click@target')), ['click@target:b0:d1'])
})

test('a hover at a point moves the mouse there, holding keys, and a check at a point ticks the box', async (t) => {
  const page = await pointerPageWith(t, `${pointerButton}<input type="checkbox" data-testid="box" style="position: absolute; left: 40px; top: 200px; width: 30px; height: 30px; margin: 0">`)
  assertOk(await executeAction(page, { kind: 'hover', locator: pointerTarget, position: { x: 20, y: 20 }, modifiers: ['Shift'] }))
  const moved = await heardWords(page)
  assert.ok(moved.some((note) => note.startsWith('keydown@') && note.endsWith(':Shift')), moved.join(' '))
  const checked = await executeAction(page, { kind: 'check', locator: byTestId('box'), position: { x: 5, y: 5 } })
  assertOk(checked)
  assert.equal((await observe(page, 'box')).checked, true)
})

test('a check at a point of a hidden box, which Retest clicks through its label, is refused by name, and nothing is sent', async (t) => {
  const page = await pointerPageWith(t, `<label data-testid="label"><input type="checkbox" data-testid="box" style="display: none"> Remember me</label>`)
  const failure = failureOf(await executeAction(page, { kind: 'check', locator: byTestId('box'), position: { x: 1, y: 1 } }))
  assert.equal(failure.class, 'unsupported')
  assert.equal(failure.message, `Not supported: clickAt\n${driverWho()} cannot check getByTestId('box') at a point: it is a hidden control, which Retest clicks through its label.\nLeave out position, or click the label at a point of its own.`)
  assert.equal(failure.details?.['inputSent'], false)
  assert.equal((await observe(page, 'box')).checked, false)
  assert.deepEqual(await heardWords(page), [])
})

test('a tap at a point presses that point on a touch screen, as the tap the runner sends for a click there', async (t) => {
  const page = await pointerPageWith(t, pointerButton, touchScreen)
  assertOk(await executeAction(page, { kind: 'tap', locator: pointerTarget, position: { x: 150, y: 10 } }))
  const at = (await heardWords(page)).find((note) => note.startsWith('click@target'))
  t.diagnostic(`${engineUnderTest().label}: ${at ?? 'no click'}`)
  const point = /:at(\d+),(\d+)$/.exec(at ?? '')
  assert.ok(point !== null && Math.abs(Number(point[1]) - 150) <= 1 && Math.abs(Number(point[2]) - 10) <= 1, at)
})

test('a click cut while Playwright holds its keys says it may have gone and names the keys that may still be down', async (t) => {
  const page = await pointerPageWith(t, `${pointerButton}<script>addEventListener('keydown', () => { const end = performance.now() + 4000; while (performance.now() < end) {} }, { capture: true, once: true })</script>`)
  const failure = failureOf(await executeAction(page, { kind: 'click', locator: pointerTarget, modifiers: ['Shift'] }, 1500))
  t.diagnostic(`${engineUnderTest().label}: ${failure.class}: ${failure.message}`)
  assert.ok(failure.class === 'timeout' || failure.class === 'outcome_unknown', JSON.stringify(failure))
  assert.equal(failure.details?.['inputSent'], true, JSON.stringify(failure))
  assert.match(failure.message, / Shift may still be held down on the page's keyboard\.$/)
  assert.equal(failure.details?.['mayBeHeld'], 'Shift')
})

test('a Shift-click on the page reaches the frame that holds the keyboard focus with its Shift', async (t) => {
  const site = await servePages(t, {
    '/': `<!doctype html><meta charset="utf-8"><button data-testid="target">Target</button><p data-testid="clicked"></p>
<iframe data-testid="frame" src="/frame" style="width:300px;height:80px"></iframe><script>
  document.querySelector('[data-testid="target"]').addEventListener('mousedown', (event) => event.preventDefault())
  document.querySelector('[data-testid="target"]').addEventListener('click', (event) => {
    document.querySelector('[data-testid="clicked"]').textContent = 'click' + (event.shiftKey ? ':shift' : '')
  })
</script>`,
    '/frame': `<!doctype html><meta charset="utf-8"><input data-testid="search" aria-label="Search"><p data-testid="keys"></p><script>
  const keysHeard = []
  for (const type of ['keydown', 'keyup']) addEventListener(type, (event) => {
    keysHeard.push(type + ':' + event.key)
    document.querySelector('[data-testid="keys"]').textContent = keysHeard.join(' ')
  }, true)
</script>`,
  })
  const page = await openPage(t, browser(), site.url)
  assertOk(await goto(page, '/'))
  const search: LocatorRecipe = { by: 'testId', value: 'search', frame: [{ by: 'testId', value: 'frame' }] }
  assertOk(await page.execute({ kind: 'click', locator: search }, defaultTimeouts.action))
  assertOk(await page.execute({ kind: 'click', locator: pointerTarget, modifiers: ['Shift'] }, defaultTimeouts.action))
  assert.equal((await observe(page, 'clicked')).text, 'click:shift')
  const keys: LocatorRecipe = { by: 'testId', value: 'keys', frame: [{ by: 'testId', value: 'frame' }] }
  assert.equal((await observe(page, keys)).text, 'keydown:Shift keyup:Shift', 'the frame with the focus heard the Shift go down and up')
})

// --- selectOption ---

const countryLocator = byTestId('country')
const toppingsLocator = byTestId('toppings')
const quotedLocator = byTestId('quoted')

const selectHtml = `<!doctype html><meta charset="utf-8"><body>
<select data-testid="country" aria-label="Country"><option value="">Choose</option><option value="ca">Canada</option><option value="cl">Chile</option><option value="mx">Mexico</option><option value="b">Brazil</option><option value="br">b</option></select>
<select data-testid="toppings" aria-label="Toppings" multiple size="4"><option value="ch">Cheese</option><option value="ol">Olives</option><option value="pe">Peppers</option><option value="on">Onions</option></select>
<select data-testid="quoted" aria-label="Quoted"><option value="">Choose</option><option value="it's">Ada's task</option><option value='say "hi"'>Say "hi"</option><option value="run \`make\`">Run \`make\`</option><option value="a &gt;&gt; b">Pipe a &gt;&gt; b</option></select>
</body>`

async function selectPage(t: TestContext): Promise<OwnedPage> {
  const site = await servePages(t, { '/': selectHtml })
  const owned = await openPage(t, browser(), site.url)
  assertOk(await goto(owned, '/'))
  return owned
}

function selectOption(owned: OwnedPage, locator: LocatorRecipe, choices: OptionChoiceRecord[], multiple = false): Promise<CommandResult> {
  return owned.execute({ kind: 'select', locator, choices, ...(multiple ? { multiple: true as const } : {}), method: 'selectOption' }, defaultTimeouts.action)
}

function selectedValuesOf(result: CommandResult): readonly string[] | undefined {
  assertOk(result)
  return result.ok && result.kind === 'select' ? result.values : undefined
}

test('each form chooses its option with keys and answers with its value', async (t) => {
  const owned = await selectPage(t)
  assert.deepEqual(selectedValuesOf(await selectOption(owned, countryLocator, [{ label: 'Chile' }])), ['cl'])
  assert.deepEqual(selectedValuesOf(await selectOption(owned, countryLocator, [{ value: 'mx' }])), ['mx'])
  assert.deepEqual(selectedValuesOf(await selectOption(owned, countryLocator, [{ index: 1 }])), ['ca'])
  assert.deepEqual(selectedValuesOf(await selectOption(owned, countryLocator, [{ text: 'Chile' }])), ['cl'])
  assert.deepEqual(selectedValuesOf(await selectOption(owned, countryLocator, [{ text: 'mx' }])), ['mx'])
  assert.deepEqual(selectedValuesOf(await selectOption(owned, countryLocator, [{ label: 'Canada', value: 'ca', index: 1 }])), ['ca'])
  assert.equal((await observe(owned, 'country')).value, 'ca')
})

test('an option whose label or value holds a quote, a double quote, a backtick or >> is chosen by it', async (t) => {
  const owned = await selectPage(t)
  assert.deepEqual(selectedValuesOf(await selectOption(owned, quotedLocator, [{ label: "Ada's task" }])), ["it's"])
  assert.deepEqual(selectedValuesOf(await selectOption(owned, quotedLocator, [{ value: 'say "hi"' }])), ['say "hi"'])
  assert.deepEqual(selectedValuesOf(await selectOption(owned, quotedLocator, [{ label: 'Run `make`' }])), ['run `make`'])
  assert.deepEqual(selectedValuesOf(await selectOption(owned, quotedLocator, [{ text: 'Pipe a >> b' }])), ['a >> b'])
  assert.deepEqual(selectedValuesOf(await selectOption(owned, quotedLocator, [{ value: "it's" }])), ["it's"])
})

test('an option already chosen sends nothing and still answers with its value', async (t) => {
  const owned = await selectPage(t)
  assertOk(await selectOption(owned, countryLocator, [{ label: 'Mexico' }]))
  const again = await selectOption(owned, countryLocator, [{ value: 'mx' }])
  assert.deepEqual(again.ok && again.kind === 'select' ? [again.changed, again.values] : again, [false, ['mx']])
})

test('a list chooses exactly those options of a select that takes several, and answers with their values', async (t) => {
  const owned = await selectPage(t)
  assert.deepEqual(selectedValuesOf(await selectOption(owned, toppingsLocator, [{ index: 1 }, { label: 'Peppers' }, { text: 'on' }], true)), ['ol', 'pe', 'on'])
  const held = (await observe(owned, 'toppings')).items ?? []
  t.diagnostic(JSON.stringify(held))
})

test('a string that names one option by its value and another by its label fails as ambiguous, and keys that match no option fail as not found', async (t) => {
  const owned = await selectPage(t)
  const ambiguous = failureOf(await selectOption(owned, countryLocator, [{ text: 'b' }]))
  assert.equal(ambiguous.class, 'ambiguous', JSON.stringify(ambiguous))
  assert.equal(ambiguous.message, "Could not select 'b' in getByTestId('country'): 2 options match 'b', and each choice must match exactly one. Retest selected nothing.")
  const mismatched = failureOf(await owned.execute({ kind: 'select', locator: countryLocator, choices: [{ label: 'Canada', value: 'mx' }], method: 'selectOption' }, 1000))
  assert.equal(mismatched.class, 'not_found', JSON.stringify(mismatched))
  assert.match(mismatched.message, /no option matched \{ label: 'Canada', value: 'mx' \} within 1000 ms/)
  assert.equal((await observe(owned, 'country')).value, '')
})

// --- setChecked ---

const checkedBoxLocator = byTestId('box')

async function checkedPageWith(t: TestContext, body: string): Promise<OwnedPage> {
  const site = await servePages(t, { '/': `<!doctype html><meta charset="utf-8"><body>${body}<p data-testid="clicks">0</p><script>
    let clicks = 0
    addEventListener('click', () => { clicks += 1; document.querySelector('[data-testid="clicks"]').textContent = String(clicks) }, true)
  </script></body>` })
  const opened = await openPage(t, browser(), site.url)
  assertOk(await goto(opened, '/'))
  return opened
}

function setChecked(page: OwnedPage, checked: boolean, timeoutMs: number = defaultTimeouts.action): Promise<CommandResult> {
  return page.execute({ kind: checked ? 'check' : 'uncheck', locator: checkedBoxLocator, method: 'setChecked' }, timeoutMs)
}

test('setChecked ticks and unticks, and sends nothing to a box already as asked', async (t) => {
  const page = await checkedPageWith(t, `<input type="checkbox" data-testid="box" aria-label="Box">`)
  const ticked = await setChecked(page, true)
  assert.deepEqual(ticked.ok && ticked.kind === 'check' ? ticked.changed : ticked, true)
  assert.equal((await observe(page, 'box')).checked, true)
  const again = await setChecked(page, true)
  assert.deepEqual(again.ok && again.kind === 'check' ? again.changed : again, false)
  const unticked = await setChecked(page, false)
  assert.deepEqual(unticked.ok && unticked.kind === 'uncheck' ? unticked.changed : unticked, true)
  assert.equal((await observe(page, 'box')).checked, false)
  assert.equal((await observe(page, 'clicks')).text, '2')
})

test('a box that stays as it was after its click fails, clicked once and never again', async (t) => {
  const page = await checkedPageWith(t, `<input type="checkbox" data-testid="box" aria-label="Box" onclick="event.preventDefault()">`)
  const failure = failureOf(await setChecked(page, true, 1500))
  assert.equal(failure.class, 'not_actionable', JSON.stringify(failure))
  assert.deepEqual(failure.details, { check: 'state', inputSent: true })
  assert.equal((await observe(page, 'clicks')).text, '1')
})

// --- Touch ---

const touchHtml = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<button data-testid="target" style="width: 200px; height: 80px">Touch me</button><p data-testid="heard"></p><p data-testid="points"></p>
<script>
  const heard = []
  const show = () => { document.querySelector('[data-testid="heard"]').textContent = heard.join(' ') }
  for (const type of ['touchstart', 'touchend', 'pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click']) {
    addEventListener(type, (event) => {
      heard.push(type + (typeof event.pointerType === 'string' && event.pointerType !== '' ? ':' + event.pointerType : ''))
      show()
    }, true)
  }
  document.querySelector('[data-testid="points"]').textContent = String(navigator.maxTouchPoints)
</script>`

const zoomedTouchHtml = touchHtml.replace('<meta name="viewport" content="width=device-width">', '')
const phoneScreen = { ...touchScreen, isMobile: true }

async function touchPage(t: TestContext, emulation: typeof touchScreen | undefined): Promise<OwnedPage> {
  const site = await servePages(t, { '/': touchHtml })
  const opened = await openPage(t, browser(), site.url, emulation === undefined ? {} : { emulation })
  assertOk(await goto(opened, '/'))
  return opened
}

function touched(heard: string): boolean {
  return /\btouchstart\b/.test(heard) || /\bpointerdown:touch\b/.test(heard)
}

test('a tap on a touch screen goes on this engine, and the page hears a touch, whatever it reports of its touch points', async (t) => {
  const opened = await touchPage(t, touchScreen)
  const result = await tap(opened, 'target')
  assert.ok(result.ok && result.kind === 'tap', JSON.stringify(result))
  const heard = (await textOf(opened, 'heard')) ?? ''
  t.diagnostic(`${engineUnderTest().label}: the page reports ${(await observe(opened, 'points')).text ?? '?'} touch points; a tap made it hear ${heard}`)
  assert.ok(touched(heard), heard)
  assert.match(heard, /\bclick\b/, 'the tap ends in a click')
})

test('a click on a touch screen goes as a tap on this engine, and the page hears a touch', async (t) => {
  const opened = await touchPage(t, touchScreen)
  const result = await click(opened, 'target')
  assert.ok(result.ok && result.kind === 'tap', JSON.stringify(result))
  const heard = (await textOf(opened, 'heard')) ?? ''
  t.diagnostic(`${engineUnderTest().label}: a click on a touch screen made the page hear ${heard}`)
  assert.ok(touched(heard), heard)
})

test('a click without a touch screen is a mouse click, and a tap there is refused by name', async (t) => {
  const opened = await touchPage(t, undefined)
  const clicked = await click(opened, 'target')
  assert.ok(clicked.ok && clicked.kind === 'click', JSON.stringify(clicked))
  assert.ok(!touched((await textOf(opened, 'heard')) ?? ''), 'no touch')
  const tapped = await tap(opened, 'target', 2000)
  assert.ok(!tapped.ok && tapped.failure.class === 'unsupported', JSON.stringify(tapped))
})

test("on a phone's page zoomed out to fit, a tap reaches its element", async (t) => {
  const engine = engineUnderTest().name
  if (engine === 'firefox') {
    t.skip("Playwright's Firefox lays no page out as a phone (docs/compatibility/firefox.md item 2)")
    return
  }
  const site = await servePages(t, { '/': zoomedTouchHtml })
  const opened = await openPage(t, browser(), site.url, { emulation: phoneScreen })
  assertOk(await goto(opened, '/'))
  const result = await tap(opened, 'target')
  assert.ok(result.ok && result.kind === 'tap', JSON.stringify(result))
  assert.ok(touched((await textOf(opened, 'heard')) ?? ''), 'the page heard a touch')
})

// --- Timeout actionability reasons ---

async function timePageOf(t: TestContext, body: string): Promise<OwnedPage> {
  const site = await servePages(t, { '/': `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">${body}` })
  const page = await openPage(t, browser(), site.url)
  assertOk(await goto(page, '/'))
  return page
}

const shortTimes = [20, 40, 80, 160, 500] as const // short on purpose: each is to run out

test('a check on a covered checkbox whose time runs out names the cover at every time, never a bare timeout', async (t) => {
  const page = await timePageOf(t, `<div style="position: relative">
<input type="checkbox" data-testid="covered" aria-label="Covered" style="width: 40px; height: 40px; margin: 0">
<span data-testid="cover" style="position: absolute; left: 0; top: 0; width: 60px; height: 60px; background: rgb(200, 200, 200)"></span></div>
<p data-testid="changes">0</p>
<script>document.querySelector('[data-testid=covered]').addEventListener('change', () => { const changes = document.querySelector('[data-testid=changes]'); changes.textContent = String(Number(changes.textContent) + 1) })</script>`)
  for (const timeoutMs of shortTimes) {
    const failure = failureOf(await page.execute({ kind: 'check', locator: byTestId('covered') }, timeoutMs))
    assert.deepEqual([failure.class, failure.details?.['check']], ['not_actionable', 'hit-target'], `within ${timeoutMs} ms: ${JSON.stringify(failure)}`)
    assert.equal(failure.details?.['covering'], '<span data-testid="cover">', `within ${timeoutMs} ms`)
  }
  const changes = await page.execute({ kind: 'observe', locator: byTestId('changes') }, 5000)
  assert.ok(changes.ok && changes.kind === 'observe' && changes.observation.text === '0', 'the checkbox never changed')
})

test('a click on an element in a frame the page hides whose time runs out says it is hidden at every time', async (t) => {
  const page = await timePageOf(t, `<div style="visibility: hidden"><iframe data-testid="frame" srcdoc="<button data-testid=inside>Inside</button>"></iframe></div>`)
  const inside: LocatorRecipe = { by: 'testId', value: 'inside', frame: [{ by: 'testId', value: 'frame' }] }
  for (const timeoutMs of shortTimes) {
    const failure = failureOf(await page.execute({ kind: 'click', locator: inside }, timeoutMs))
    assert.deepEqual([failure.class, failure.details?.['check']], ['not_actionable', 'visible'], `within ${timeoutMs} ms: ${JSON.stringify(failure)}`)
  }
})

// --- Held key isolation between tests ---

const heldKeyHtml = `<!doctype html><meta charset="utf-8"><input aria-label="Name"><p data-testid="heard"></p><script>
  const heardList = []
  for (const type of ['keydown', 'keyup']) {
    addEventListener(type, (event) => {
      heardList.push(type + ':' + event.key + (event.shiftKey ? ':shift' : ''))
      document.querySelector('[data-testid="heard"]').textContent = heardList.join(' ')
    }, true)
  }
</script>`

const heldKeyTests = `import { expect, test } from '@rehearsal-labs/retest'

test('holds Shift down and ends', async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Name').click()
  await page.keyboard.down('Shift')
  await expect(page.getByTestId('heard')).toHaveText('keydown:Shift:shift')
})

test('types after it in the same file', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('heard')).toHaveText('')
  await page.getByLabel('Name').pressSequentially('ab')
  await expect(page.getByLabel('Name')).toHaveValue('ab')
  await expect(page.getByTestId('heard')).toHaveText('keydown:a keyup:a keydown:b keyup:b')
})
`

test('chromium: a key one test leaves down is down in no later test of the file, whose page hears only its own keys', { timeout: 120_000 }, async (t) => {
  const site = await servePages(t, { '/': heldKeyHtml })
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: chrome({ baseUrl: ${JSON.stringify(site.url)} }) } }`),
    'tests/keys.retest.ts': heldKeyTests,
  })
  const run = await runProject(t, root, { timeouts: budgets() })
  for (const name of ['holds Shift down and ends', 'types after it in the same file']) {
    const result = testNamed(run, name)
    assert.equal(result.status, 'passed', `${name}: ${JSON.stringify(result.failure)}`)
  }
})

// --- R1 refused-fill wording (Chromium beforeinput + Firefox compositionstart) ---

const fillWordEngines: readonly TestEngine[] = (['chromium', 'firefox'] as const).map(engineNamed)
const fillWordMarkers = { name: 'marker-name-qv7tz', password: 'marker-pass-h3wk9', code: 'marker-code-p4xr8' } as const

const refusingFillHtml = `<!doctype html><meta charset="utf-8"><title>Refusing</title>
<label>Name <input id="name"></label>
<label>Password <input id="password" type="password"></label>
<label>Note <input id="note" value="Keep me"></label>
<label>Code <input id="code" maxlength="0"></label>
<script>
  for (const field of [document.querySelector('#name'), document.querySelector('#password')]) {
    field.addEventListener('beforeinput', (event) => event.preventDefault())
    field.addEventListener('compositionstart', () => { field.readOnly = true })
  }
  document.querySelector('#note').addEventListener('keydown', (event) => { if (event.key === 'Delete') event.preventDefault() })
</script>`

const fillWordNames = {
  name: 'a name the field refuses',
  password: 'a password typed as plain text that the field refuses',
  clear: 'a clear the field refuses',
  code: 'a code into a field that can take no text',
} as const

const madeMarker = (marker: string): string => `[${marker.split('-').map((part) => JSON.stringify(part)).join(', ')}].join('-')`

const fillWordSource = `import { test } from '@rehearsal-labs/retest'

test(${JSON.stringify(fillWordNames.name)}, async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Name').fill(${madeMarker(fillWordMarkers.name)})
})

test(${JSON.stringify(fillWordNames.password)}, async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Password').fill(${madeMarker(fillWordMarkers.password)})
})

test(${JSON.stringify(fillWordNames.code)}, async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Code').fill(${madeMarker(fillWordMarkers.code)})
})

test(${JSON.stringify(fillWordNames.clear)}, async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Note').clear()
})
`

async function runRefusingFill(t: TestContext, engine: TestEngine): Promise<FinishedRun> {
  const site = await servePages(t, { '/': refusingFillHtml })
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: ${engine.target(`baseUrl: ${JSON.stringify(site.url)}`)} } }`),
    'tests/refusing.retest.ts': fillWordSource,
  })
  const finished = await runProject(t, root, { env: { ...engine.environment }, reporter: 'human' })
  const reported = await runCli(t, ['report', finished.output], { env: { NO_COLOR: '1' } })
  assert.equal(reported.exit.code, 0, reported.stderr)
  return finished
}

const refusedFillTail = 'Retest typed it once and does not type again. To check that the field refuses this text, type it with pressSequentially() and check its value.'

function refusedFillExpectation(engine: TestEngine, label: string, field: string): { class: string; message: string } {
  if (engine.name === 'firefox') {
    return { class: 'outcome_unknown', message: `Retest typed into getByLabel('${label}'), but the text never reached the element's document, and the keyboard focus is on ${field}. Retest cannot tell what received the text.` }
  }
  return { class: 'not_actionable', message: `Could not fill getByLabel('${label}') with the text: the page received the text, but the field took none of it, and it is empty. ${refusedFillTail}` }
}

for (const engine of fillWordEngines) {
  test(`${engine.label}: a fill the field refuses fails without the text or what the field holds, and a refused clear reads as a clear`, async (t) => {
    const finished = await runRefusingFill(t, engine)
    assert.equal(finished.exit.code, 1, finished.stderr)
    const failure = (name: string): { class?: string; message?: string } => {
      const failed = testNamed(finished, name).failure
      return failed === undefined ? {} : { class: failed.class, message: failed.message }
    }
    assert.deepEqual(failure(fillWordNames.name), refusedFillExpectation(engine, 'Name', '<input id="name">'))
    assert.deepEqual(failure(fillWordNames.password), refusedFillExpectation(engine, 'Password', '<input id="password">'))
    assert.deepEqual(failure(fillWordNames.code), { class: 'not_actionable', message: `Could not fill getByLabel('Code') with the text: the page received the text, but the field took none of it, and it is empty. ${refusedFillTail}` })
    assert.deepEqual(failure(fillWordNames.clear), { class: 'not_actionable', message: "Could not clear getByLabel('Note'): Retest pressed Delete to empty it, and the field kept its text. Retest pressed it once and does not press it again." })

    const inspected = await runCli(t, ['inspect', finished.output], { env: { NO_COLOR: '1' } })
    const searched = { events: JSON.stringify(finished.events), report: `${finished.stdout}\n${finished.stderr}`, inspect: `${inspected.stdout}\n${inspected.stderr}` }
    const found: string[] = []
    for (const marker of Object.values(fillWordMarkers)) {
      for (const form of reformattedForms(marker)) {
        for (const [where, text] of Object.entries(searched)) if (textHolds(text, form)) found.push(`${where}: ${form}`)
        for (const held of filesHolding(finished.output, form, (paths) => t.diagnostic(`files a running browser held for itself, not searched: ${paths.join(', ')}`))) found.push(`file ${JSON.stringify(held)}: ${form}`)
      }
    }
    assert.deepEqual(found, [], 'no record holds a marker the test typed')
  })
}

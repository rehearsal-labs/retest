import type { TestContext } from 'node:test'
import type { OwnedPage } from '../../src/browser/contract.ts'
import type { CommandResult } from '../../src/protocol/commands.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { guardRecordOf } from '../../src/driver/playwright/guard.ts'
import { assertOk, failureOf, fill, goto, observe, observeUntil, openPage, press, select, servePages, sharedBrowser } from './browser-harness.ts'
import { drivenByPlaywright, engineUnderTest } from './engines.ts'

// Text that reaches no element is never done, on the Playwright driver, on the engine RETEST_TEST_ENGINE names (review
// of phase B, finding 1). A fill whose field gives the keyboard focus up once Retest focused it types nothing and fails
// its focus check; text sent and heard by no listener of the element's document ends `outcome_unknown`. Each page notes
// every keyboard and text event its window hears, in the capture phase, so a case shows what reached the page. A fill
// that sends little but still reaches its field is done: the empty value into an empty field, the empty value into a
// field with text, and the text the field already holds.

const skip = drivenByPlaywright() ? false : 'text that reaches no element is judged by the Playwright driver; run with RETEST_DRIVER=playwright'
const browser = sharedBrowser()

const heard = `<pre data-testid="heard"></pre><script>
  const heardList = []
  for (const type of ['keydown', 'beforeinput', 'input', 'keyup']) {
    addEventListener(type, (event) => {
      heardList.push(type + '@' + (event.target && event.target.dataset ? event.target.dataset.testid || event.target.localName : 'none'))
      document.querySelector('[data-testid="heard"]').textContent = heardList.join(' ')
    }, true)
  }
</script>`

async function pageWith(t: TestContext, body: string): Promise<OwnedPage> {
  const site = await servePages(t, { '/': `<!doctype html><meta charset="utf-8"><body>${body}${heard}</body>` })
  const page = await openPage(t, browser(), site.url)
  assertOk(await goto(page, '/'))
  return page
}

async function heardOf(page: OwnedPage): Promise<string> {
  return (await observe(page, 'heard')).text ?? ''
}

// A failure by name, never done: the class and the check, or `outcome_unknown`, with what the step said.
function failedByName(result: CommandResult): { readonly class: string; readonly check: unknown } {
  const failure = failureOf(result)
  assert.ok(failure.class === 'not_actionable' || failure.class === 'outcome_unknown', JSON.stringify(failure))
  return { class: failure.class, check: failure.details?.['check'] }
}

test('a field that blurs itself as it gets the focus fails its focus check, and nothing is typed', { skip }, async (t) => {
  const page = await pageWith(t, `<input aria-label="Name" data-testid="name" onfocus="queueMicrotask(() => this.blur())">`)
  assert.deepEqual(failureOf(await fill(page, 'name', 'Ada')), {
    class: 'not_actionable',
    message: "Refused: R7 real-input\nCould not fill getByTestId('name'): the field lost the keyboard focus before Retest typed. Retest typed nothing.\nCheck what moves the keyboard focus away from the element.",
    details: { check: 'focused', focus: null, rule: 'R7' },
  })
  assert.equal((await observe(page, 'name')).value, '')
  assert.equal(await heardOf(page), '')
})

test('a field that blurs itself a moment after it gets the focus fails by name, never done, and holds no text', { skip }, async (t) => {
  // The reviewer's page: the blur comes from a timer, after the read that focused the field. The fill finds the field
  // without the focus before the text goes, or, if the text goes first, nothing hears it; either fails by name.
  const page = await pageWith(t, `<input aria-label="Name" data-testid="name" onfocus="setTimeout(() => this.blur(), 0)">`)
  const failed = failedByName(await fill(page, 'name', 'Ada'))
  t.diagnostic(`${engineUnderTest().label}: ${failed.class}, ${String(failed.check)}`)
  assert.equal((await observe(page, 'name')).value, '')
  assert.equal(await heardOf(page), '')
})

// A frame a script built and wrote into, with no address of its own, which holds a textarea of its own.
const scriptFrame = (move: string): string => `<input data-testid="field"><iframe data-testid="editor"></iframe><script>
  const editor = document.querySelector('[data-testid="editor"]').contentDocument
  editor.open()
  editor.write('<textarea id="inner"></textarea>')
  editor.close()
  document.querySelector('[data-testid="field"]').addEventListener('focus', () => ${move}(() => editor.getElementById('inner').focus()))
</script>`

test('a focus that moves into a frame a script built fails the fill before any text, naming the frame', { skip }, async (t) => {
  const page = await pageWith(t, scriptFrame('queueMicrotask'))
  assert.deepEqual(failureOf(await fill(page, 'field', 'Ada')), {
    class: 'not_actionable',
    message: `Refused: R7 real-input\nCould not fill getByTestId('field'): the keyboard focus moved to another element, <iframe data-testid="editor">, before Retest typed. Retest typed nothing.\nCheck what moves the keyboard focus away from the element.`,
    details: { check: 'focused', focus: '<iframe data-testid="editor">', rule: 'R7' },
  })
  assert.equal((await observe(page, 'field')).value, '')
  assert.equal(await heardOf(page), '')
})

test('a focus that a timer moves into a frame a script built fails the fill by name, never done', { skip }, async (t) => {
  const page = await pageWith(t, scriptFrame('setTimeout'))
  const failed = failedByName(await fill(page, 'field', 'Ada'))
  t.diagnostic(`${engineUnderTest().label}: ${failed.class}, ${String(failed.check)}`)
  assert.equal((await observe(page, 'field')).value, '')
})

test('a character no key types, pressed on an element that takes no text, fails by name, never done', { skip }, async (t) => {
  const page = await pageWith(t, `<button data-testid="button">Press</button>`)
  const failure = failureOf(await press(page, 'button', 'é'))
  assert.equal(failure.class, 'outcome_unknown', JSON.stringify(failure))
  assert.match(failure.message, /^Retest typed into getByTestId\('button'\), but the text never reached the element's document, and the keyboard focus is on <button data-testid="button">\. Retest cannot tell what received the text\.$/)
  assert.equal(await heardOf(page), '')
})

test('a fill that sends little but reaches its field is done: the empty value, into an empty field and a full one, and the same text', { skip }, async (t) => {
  const page = await pageWith(t, `<input data-testid="empty"><input data-testid="full" value="Old"><input data-testid="same" value="Same">`)
  // The empty value deletes what the field holds, which is nothing here: the page hears the Delete key.
  assertOk(await fill(page, 'empty', ''))
  assert.equal((await observe(page, 'empty')).value, '')
  assert.match(await heardOf(page), /keydown@empty/)
  assertOk(await fill(page, 'full', ''))
  assert.equal((await observe(page, 'full')).value, '')
  assert.match(await heardOf(page), /input@full/)
  // The same text replaces the field's selected text with itself, and the page hears it come in.
  assertOk(await fill(page, 'same', 'Same'))
  assert.equal((await observe(page, 'same')).value, 'Same')
  assert.match(await heardOf(page), /input@same/)
})

test('a fill on a page that rewrote itself with document.open() goes with the guard not in place, and its result says so', { skip }, async (t) => {
  // Review of phase B, finding 3 (D28): input never goes unguarded in silence. The driver hands what the guard did out
  // with the command's result; the step's record takes it from there once it has a field for it (lane C2).
  const loaded = await pageWith(t, `<input data-testid="field">`)
  const guarded = await fill(loaded, 'field', 'guarded')
  assertOk(guarded)
  assert.deepEqual(guardRecordOf(guarded), { stoppedEvents: 0, landedOn: undefined, inPlace: true })
  const rewritten = await pageWith(t, `<script>
    setTimeout(() => {
      document.open()
      document.write('<!doctype html><meta charset="utf-8"><input data-testid="field">')
      document.close()
    }, 0)
  </script>`)
  await observeUntil(rewritten, { by: 'css', selector: 'body > input' }, (seen) => seen.count === 1)
  const unguarded = await fill(rewritten, 'field', 'plain words')
  assertOk(unguarded)
  assert.equal(guardRecordOf(unguarded)?.inPlace, false, 'the result says the guard was not in place')
  assert.equal((await observe(rewritten, 'field')).value, 'plain words')
})

test("a second select's type-ahead waits a second from the first select's last key, even when the page took that key late", { skip }, async (t) => {
  // Lane C2 saw Firefox's "select chooses an option by its label or its value with the keyboard" type M into a select
  // that kept Canada under load. The quiet second a select needs before a new type-ahead was counted from the focus,
  // not from the last key. This page keeps itself busy for 900 ms just after the select first takes the focus, so the
  // first select's key lands late, and the second select comes at once.
  const page = await pageWith(t, `<select data-testid="country"><option>Choose</option><option>Canada</option><option>Chile</option><option>Mexico</option></select>
<script>
  document.querySelector('[data-testid="country"]').addEventListener('focus', () => setTimeout(() => { const end = performance.now() + 900; while (performance.now() < end) {} }, 0), { once: true })
</script>`)
  assertOk(await select(page, 'country', 'Canada'))
  assertOk(await select(page, 'country', 'Mexico'))
  assert.equal((await observe(page, 'country')).value, 'Mexico')
})

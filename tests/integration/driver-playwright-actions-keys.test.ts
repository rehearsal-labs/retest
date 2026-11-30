import type { TestContext } from 'node:test'
import type { BrowserCommand, OwnedPage } from '../../src/browser/contract.ts'
import type { CommandResult } from '../../src/protocol/commands.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { assertOk, byTestId, goto, observe, openPage, servePages, sharedBrowser } from './browser-harness.ts'
import { drivenByPlaywright, engineUnderTest } from './engines.ts'

// Keys on the Playwright driver (lane D3: C-022), on the engine RETEST_TEST_ENGINE names: every key Playwright names,
// as F1, Insert, KeyA or NumpadEnter, a modifier on its own, Shift with a character, and a delay before the release.
// Each goes through the guard on input, as every key does. The page notes, in the capture phase, each key event its
// window hears, with the key, the code and the element, so a case shows what reached the page.

const skip = drivenByPlaywright() ? false : 'every key Playwright names is the Playwright driver one; run with RETEST_DRIVER=playwright'
const browser = sharedBrowser()
const field = byTestId('field')

const heard = `<p data-testid="heard"></p><script>
  const heardList = []
  let downAt = 0
  for (const type of ['keydown', 'keyup']) {
    addEventListener(type, (event) => {
      const on = event.target && event.target.dataset ? event.target.dataset.testid || event.target.localName : 'none'
      let note = type + ':' + event.key + ':' + event.code + '@' + on + (event.shiftKey ? ':shift' : '')
      if (type === 'keydown' && !event.repeat) downAt = performance.now()
      if (type === 'keyup') note += ':held' + Math.round(performance.now() - downAt)
      heardList.push(note)
      document.querySelector('[data-testid="heard"]').textContent = heardList.join(' ')
    }, true)
  }
</script>`

async function pageWith(t: TestContext, body: string): Promise<OwnedPage> {
  const site = await servePages(t, { '/': `<!doctype html><meta charset="utf-8"><body>${body}${heard}</body>` })
  const opened = await openPage(t, browser(), site.url)
  assertOk(await goto(opened, '/'))
  return opened
}

function run(page: OwnedPage, command: BrowserCommand): Promise<CommandResult> {
  return page.execute(command, defaultTimeouts.action)
}

async function heardOf(page: OwnedPage): Promise<readonly string[]> {
  const text = (await observe(page, 'heard')).text ?? ''
  return text === '' ? [] : text.split(' ')
}

// The key downs the page heard, without how long each was held.
async function downsOf(page: OwnedPage): Promise<readonly string[]> {
  return (await heardOf(page)).filter((note) => note.startsWith('keydown:'))
}

test('every key Playwright names reaches the field as that key, with its code, and types what it types', { skip }, async (t) => {
  const page = await pageWith(t, `<input data-testid="field" aria-label="Field">`)
  for (const key of ['F1', 'Insert', 'KeyA', 'Digit1', 'NumpadEnter', 'Backquote']) assertOk(await run(page, { kind: 'press', locator: field, key }))
  assert.deepEqual(await downsOf(page), ['keydown:F1:F1@field', 'keydown:Insert:Insert@field', 'keydown:a:KeyA@field', 'keydown:1:Digit1@field', 'keydown:Enter:NumpadEnter@field', 'keydown:`:Backquote@field'])
  assert.equal((await observe(page, 'field')).value, 'a1`')
})

test("Shift with a key goes as Playwright's keyboard sends it, and a modifier on its own goes down and up", { skip }, async (t) => {
  // Playwright shifts a key named by its code, as KeyA, and sends a character as written, with Shift held.
  const page = await pageWith(t, `<input data-testid="field" aria-label="Field">`)
  for (const key of ['Shift+a', 'Shift+KeyA', 'Shift+Digit7']) assertOk(await run(page, { kind: 'press', locator: field, key }))
  assert.equal((await observe(page, 'field')).value, 'aA&')
  assertOk(await run(page, { kind: 'press', locator: field, key: 'Alt' }))
  const notes = await heardOf(page)
  t.diagnostic(`${engineUnderTest().label}: ${notes.join(' ')}`)
  assert.deepEqual(notes.filter((note) => note.startsWith('keydown:') && !note.startsWith('keydown:Shift')), ['keydown:a:KeyA@field:shift', 'keydown:A:KeyA@field:shift', 'keydown:&:Digit7@field:shift', 'keydown:Alt:AltLeft@field'])
  assert.ok(notes.some((note) => note.startsWith('keyup:Alt:AltLeft@field')), notes.join(' '))
  assert.equal((await observe(page, 'field')).value, 'aA&')
})

test('a delay holds the key down before its release, on an element and on the page', { skip }, async (t) => {
  const page = await pageWith(t, `<input data-testid="field" aria-label="Field">`)
  assertOk(await run(page, { kind: 'press', locator: field, key: 'KeyB', delay: 300 }))
  assertOk(await run(page, { kind: 'press', key: 'ArrowLeft', delay: 300 }))
  const ups = (await heardOf(page)).filter((note) => note.startsWith('keyup:'))
  t.diagnostic(`${engineUnderTest().label}: ${ups.join(' ')}`)
  const held = ups.map((note) => Number(/:held(\d+)$/.exec(note)?.[1]))
  assert.equal(held.length, 2, ups.join(' '))
  assert.ok(held.every((each) => each >= 250), ups.join(' '))
  assert.equal((await observe(page, 'field')).value, 'b')
})

test("a key only this driver presses goes on the page's keyboard to what holds the focus", { skip }, async (t) => {
  const page = await pageWith(t, `<input data-testid="field" aria-label="Field">`)
  assertOk(await run(page, { kind: 'press', key: 'F2' }))
  assertOk(await run(page, { kind: 'press', locator: field, key: 'End' }))
  assertOk(await run(page, { kind: 'press', key: 'KeyZ' }))
  assert.deepEqual(await downsOf(page), ['keydown:F2:F2@body', 'keydown:End:End@field', 'keydown:z:KeyZ@field'])
  assert.equal((await observe(page, 'field')).value, 'z')
})

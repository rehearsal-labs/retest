import type { TestContext } from 'node:test'
import type { BrowserCommand, OwnedPage } from '../../src/browser/contract.ts'
import type { CommandResult } from '../../src/protocol/commands.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { assertOk, byTestId, failureOf, goto, observe, observeUntil, openPage, servePages, sharedBrowser } from './browser-harness.ts'
import { drivenByPlaywright, engineUnderTest } from './engines.ts'

// Keys on the Playwright driver (lane D3: C-022, C-023), on the engine RETEST_TEST_ENGINE names: every key Playwright
// names, as F1, Insert, KeyA or NumpadEnter, a modifier on its own, Shift with a character, and a delay before the
// release; a key held down and let up, text typed key by key or put in at once on the page's keyboard, and a value typed
// key by key into an element, a secret through fill's checks. Each goes through the guard on input. The page notes, in
// the capture phase, each key and input event its window hears, with the key, the code and the element, so a case shows
// what reached the page.

const skip = drivenByPlaywright() ? false : 'every key Playwright names is the Playwright driver one; run with RETEST_DRIVER=playwright'
const browser = sharedBrowser()
const field = byTestId('field')

const heard = `<p data-testid="heard"></p><script>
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

test('a key held down stays down across actions until it is let up, and the page hears each by its own event', { skip }, async (t) => {
  const page = await pageWith(t, `<input data-testid="field" aria-label="Field"><button data-testid="button">Go</button>`)
  assertOk(await run(page, { kind: 'press', locator: field, key: 'End' }))
  assertOk(await run(page, { kind: 'press', key: 'Shift', stroke: 'down' }))
  assertOk(await run(page, { kind: 'press', locator: field, key: 'KeyA' }))
  assertOk(await run(page, { kind: 'click', locator: byTestId('button') }))
  assertOk(await run(page, { kind: 'press', key: 'Shift', stroke: 'up' }))
  assertOk(await run(page, { kind: 'press', locator: field, key: 'KeyA' }))
  const notes = await heardOf(page)
  t.diagnostic(`${engineUnderTest().label}: ${notes.join(' ')}`)
  assert.equal((await observe(page, 'field')).value, 'Aa')
  assert.ok(notes.includes('click@button:shift'), 'a click while Shift is down is a Shift-click')
  assert.equal(notes.filter((note) => note.startsWith('keydown:Shift:')).length, 1, 'Shift went down once')
  assert.equal(notes.filter((note) => note.startsWith('keyup:Shift:')).length, 1, 'and came up once')
})

test("text typed on the page's keyboard goes key by key, or at once with insertText, to what holds the focus", { skip }, async (t) => {
  const page = await pageWith(t, `<input data-testid="field" aria-label="Field">`)
  assertOk(await run(page, { kind: 'press', locator: field, key: 'End' }))
  assertOk(await run(page, { kind: 'press', key: 'Hé!', typed: 'keys', delay: 20 }))
  assertOk(await run(page, { kind: 'press', key: 'ü', typed: 'text' }))
  assert.equal((await observe(page, 'field')).value, 'Hé!ü')
  const downs = (await downsOf(page)).filter((note) => note !== 'keydown:End:End@field')
  t.diagnostic(`${engineUnderTest().label}: ${downs.join(' ')}`)
  // H and ! are keys of a US keyboard and go as keys, as Playwright types them, with no Shift; é and ü go in as text.
  assert.deepEqual(downs, ['keydown:H:KeyH@field', 'keydown:!:Digit1@field'])
})

test('a value typed key by key goes in at the caret, keeping what the field holds, and holds each key for the delay', { skip }, async (t) => {
  const page = await pageWith(t, `<input data-testid="field" aria-label="Field">`)
  assertOk(await run(page, { kind: 'fill', locator: field, value: 'abc', sequentially: true, delay: 30 }))
  assertOk(await run(page, { kind: 'fill', locator: field, value: 'de', sequentially: true }))
  assert.equal((await observe(page, 'field')).value, 'abcde')
  const notes = await heardOf(page)
  assert.equal(notes.filter((note) => note.startsWith('keydown:')).length, 5, notes.join(' '))
  const held = notes.filter((note) => note.startsWith('keyup:')).slice(0, 3).map((note) => Number(/:held(\d+)$/.exec(note)?.[1]))
  assert.ok(held.every((each) => each >= 20), notes.join(' '))
})

test('a secret typed key by key goes through the checks of a fill, one character at a time, and never into an element that is no field', { skip }, async (t) => {
  const site = await servePages(t, { '/': `<!doctype html><meta charset="utf-8"><body><input data-testid="field" aria-label="Field"><button data-testid="button">Go</button>${heard}</body>` })
  const page = await openPage(t, browser(), site.url)
  assertOk(await goto(page, '/'))
  const origin = new URL(site.url).origin
  const secret = { secret: 'password', allowedOrigins: [origin], sequentially: true } as const
  assertOk(await run(page, { kind: 'fill', locator: field, value: 'pin-7f3a', ...secret }))
  assert.equal((await observe(page, 'field')).value, 'pin-7f3a')
  const notes = await heardOf(page)
  assert.equal(notes.filter((note) => note === 'input@field').length, 8, notes.join(' '))
  assert.equal(notes.filter((note) => note.startsWith('keydown:')).length, 0, 'no key events: the text goes in with insertText alone')
  const elsewhere = failureOf(await run(page, { kind: 'fill', locator: byTestId('button'), value: 'pin-7f3a', ...secret }))
  t.diagnostic(`${engineUnderTest().label}: ${elsewhere.class}: ${elsewhere.message}`)
  // As a secret's fill into a button fails.
  assert.equal(elsewhere.class, 'unsupported', JSON.stringify(elsewhere))
  assert.match(elsewhere.message, /^Could not fill getByTestId\('button'\) with \{\{password\}\}: it is <button>/)
  assert.ok(!elsewhere.message.includes('pin-7f3a'), 'the failure never holds the secret')
  // On another origin it is never typed.
  const away = failureOf(await run(page, { kind: 'fill', locator: field, value: 'pin-7f3a', secret: 'password', allowedOrigins: ['https://example.com'], sequentially: true }))
  assert.equal(away.class, 'not_actionable', JSON.stringify(away))
  assert.equal(away.details?.['origin'], origin, JSON.stringify(away))
  assert.ok(!away.message.includes('pin-7f3a'), 'the failure never holds the secret')
  assert.equal((await observe(page, 'field')).value, 'pin-7f3a')
})

// Conformance F9.1 on WebKit: Enter in a search field submits its form, and the next document can open before the key's
// release, which then lands there, where nothing heard the key go down. The key reached its field, so the press passes;
// that release, stopped in the next document, is no key the page moved away from. The key is held so the next document
// opens before the release on every engine.
test('a key whose press opens another document before its release reached its field, and the press passes', { skip }, async (t) => {
  const site = await servePages(t, {
    '/': '<!doctype html><meta charset="utf-8"><form action="/next"><input data-testid="field" name="q" aria-label="Query"></form>',
    '/next?q=garden': '<!doctype html><meta charset="utf-8"><title>Next</title><p data-testid="next">Next</p>',
  })
  const page = await openPage(t, browser(), site.url)
  assertOk(await goto(page, '/'))
  assertOk(await page.execute({ kind: 'fill', locator: field, value: 'garden' }, defaultTimeouts.action))
  assertOk(await page.execute({ kind: 'press', locator: field, key: 'Enter', delay: 500 }, defaultTimeouts.action))
  await observeUntil(page, 'next', (seen) => seen.count === 1)
})

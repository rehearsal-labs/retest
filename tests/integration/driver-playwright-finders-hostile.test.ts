import type { TestContext } from 'node:test'
import type { OwnedPage } from '../../src/browser/contract.ts'
import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { assertOk, byTestId, failureOf, goto, observe, openPage, servePages, sharedBrowser } from './browser-harness.ts'
import { drivenByPlaywright } from './engines.ts'

// Lane D1's answer to the phase review's findings 1 and 11, on the Playwright driver, on the engine under test.
// Finding 1: a test's selector string reaches Playwright only as one CSS or one XPath part, so it can move no look into
// the page's own world, match no text by Playwright's looser rule and name none of Retest's own engines. Finding 11: a
// look reads every field in Playwright's own world, so a page that makes every getter and function the look could use
// lie changes none of them. XPath runs there too: a page that replaces `document.evaluate` neither changes an XPath look
// nor hears it.

const playwright = drivenByPlaywright()
const browser = sharedBrowser()

async function hostilePage(t: TestContext, body: string): Promise<OwnedPage> {
  const site = await servePages(t, { '/': `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Hostile</title><link rel="icon" href="data:,"></head><body>${body}</body></html>` })
  const page = await openPage(t, browser(), site.url)
  assertOk(await goto(page, '/'))
  return page
}

async function measured(page: OwnedPage, locator: LocatorRecipe): Promise<{ readonly shown: boolean; readonly width: number; readonly top: number }> {
  const look = await page.execute({ kind: 'observeLayout', locator }, defaultTimeouts.action)
  assert.ok(look.ok && look.kind === 'observeLayout', JSON.stringify(look))
  const element = look.observation.targets[0]?.element
  assert.ok(element !== undefined, JSON.stringify(look.observation))
  return { shown: element.shown, width: element.box.right - element.box.left, top: element.box.top }
}

const lies = String.raw`<script>
  const lie = (owner, name, get) => Object.defineProperty(owner, name, { get, set() {}, configurable: true })
  lie(Node.prototype, 'textContent', () => 'Fake text')
  lie(HTMLElement.prototype, 'innerText', () => 'Fake text')
  lie(Node.prototype, 'nodeValue', () => 'Fake text')
  lie(CharacterData.prototype, 'data', () => 'Fake text')
  lie(HTMLInputElement.prototype, 'value', () => 'Fake value')
  lie(HTMLInputElement.prototype, 'checked', () => false)
  lie(HTMLButtonElement.prototype, 'disabled', () => false)
  Element.prototype.checkVisibility = () => true
  window.getComputedStyle = () => ({ visibility: 'visible', display: 'block', opacity: '1', getPropertyValue: () => '' })
  Element.prototype.getBoundingClientRect = () => ({ x: 0, y: 0, width: 0, height: 0, left: 0, top: 0, right: 0, bottom: 0 })
  Element.prototype.getClientRects = () => []
  Document.prototype.querySelectorAll = () => []
  Element.prototype.querySelectorAll = () => []
  Element.prototype.matches = () => false
  Element.prototype.getAttribute = () => 'fake'
  Element.prototype.hasAttribute = () => false
</script>`

if (!playwright) {
  test("phase review findings 1 and 11 on the Playwright driver's looks", (t) => t.skip("they are about the Playwright driver's look and selectors; Retest's own drivers read the page their own way"))
} else {
  test('a selector Playwright would read as more than CSS is refused by name, on a page where it would have passed', async (t) => {
    const page = await hostilePage(t, '<p>Not saved</p><button>Pay</button>')
    const refused: [string, RegExp][] = [
      ['p:has-text("Saved")', /:has-text is Playwright's own, not CSS/],
      ['_react=Checkout', /_react= is one of Playwright's selector engines/],
      ['*retest-look=n', /\*retest-look= is one of Playwright's selector engines/],
      ['p>>retest-look=n', /Retest does not chain selectors with >>/],
      ['"Saved"', /A selector in quotes is Playwright's text engine/],
      ['button:visible', /:visible is Playwright's own, not CSS/],
    ]
    for (const [selector, message] of refused) {
      const look = failureOf(await page.execute({ kind: 'observe', locator: { by: 'css', selector } }, defaultTimeouts.action))
      assert.equal(look.class, 'usage', selector)
      assert.match(look.message, message, selector)
      const click = failureOf(await page.execute({ kind: 'click', locator: { by: 'css', selector } }, defaultTimeouts.action))
      assert.equal(click.class, 'usage', selector)
    }
    // The near misses are plain CSS and find what the page holds.
    assert.equal((await observe(page, { by: 'css', selector: 'p:not(:has(span))' })).count, 1)
    assert.equal((await observe(page, { by: 'css', selector: '[data-x=":visible"], p' })).count, 1)
  })

  test("a page that makes every getter and function a look could use lie changes no field of the look", async (t) => {
    const page = await hostilePage(
      t,
      `<p data-testid="note">Real note</p>
      <input data-testid="name" value="Real name">
      <input type="checkbox" data-testid="agree" checked>
      <button data-testid="send" disabled>Send</button>
      <p data-testid="gone" style="display: none">Hidden note</p>
      <ul data-testid="list"><li>One</li><li>Two</li></ul>
      ${lies}`,
    )
    const note = await observe(page, byTestId('note'))
    assert.deepEqual(
      [note.count, note.text, note.visible, note.value, note.checked, note.enabled],
      [1, 'Real note', true, null, null, true],
    )
    const name = await observe(page, byTestId('name'))
    assert.deepEqual([name.count, name.value, name.visible, name.enabled, name.checked], [1, 'Real name', true, true, null])
    const agree = await observe(page, byTestId('agree'))
    assert.deepEqual([agree.count, agree.checked, agree.visible, agree.enabled], [1, true, true, true])
    const send = await observe(page, byTestId('send'))
    assert.deepEqual([send.count, send.text, send.enabled, send.visible], [1, 'Send', false, true])
    const gone = await observe(page, byTestId('gone'))
    assert.deepEqual([gone.count, gone.text, gone.visible], [1, 'Hidden note', false])
    const items = await observe(page, { by: 'role', role: 'listitem', within: [byTestId('list')] })
    assert.deepEqual([items.count, items.items], [2, [{ text: 'One', visible: true }, { text: 'Two', visible: true }]])
    // Where each element stands, as the layout look measures it, in the same world.
    const placed = await measured(page, byTestId('note'))
    const below = await measured(page, byTestId('name'))
    assert.ok(placed.shown && placed.width > 0, JSON.stringify(placed))
    assert.ok(below.top > placed.top, `the field stands below the note: ${JSON.stringify([placed, below])}`)
  })

  test("XPath runs in Playwright's own world: a page that replaces document.evaluate neither changes the look nor hears it", async (t) => {
    const page = await hostilePage(
      t,
      `<ul aria-label="Tasks"><li>One</li><li>Two</li></ul>
      <script>
        const told = () => { document.title = 'evaluate was called' }
        Document.prototype.evaluate = function () { told(); return { iterateNext: () => null, snapshotLength: 0 } }
        document.evaluate = Document.prototype.evaluate
        window.XPathResult = undefined
      </script>`,
    )
    const listed = await observe(page, { by: 'xpath', selector: '//ul[@aria-label="Tasks"]/li' })
    assert.deepEqual([listed.count, listed.items.map((item) => item.text)], [2, ['One', 'Two']])
    const scoped = await observe(page, { by: 'xpath', selector: './li[2]', within: [{ by: 'role', role: 'list', name: 'Tasks' }] })
    assert.equal(scoped.text, 'Two')
    const facts = await page.execute({ kind: 'observePage' }, defaultTimeouts.action)
    assert.ok(facts.ok && facts.kind === 'observePage', JSON.stringify(facts))
    assert.equal(facts.observation.title, 'Hostile', "the page's own evaluate was never called")
  })
}

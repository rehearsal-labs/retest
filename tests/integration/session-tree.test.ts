import type { TestContext } from 'node:test'
import type { WebEngine } from '../../src/driver/contract.ts'
import type { TreeNode } from '../../src/driver/playwright/tree.ts'
import type { LookAnswer } from '../../src/session/wire.ts'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { launchPlaywright } from '../../src/driver/playwright/index.ts'
import { PlaywrightPage } from '../../src/driver/playwright/page.ts'
import { parse } from '../../src/protocol/schema.ts'
import { Redactor } from '../../src/runner/redactor.ts'
import { answerText } from '../../src/session/answer-text.ts'
import { lookAt } from '../../src/session/look.ts'
import { ScreenWatch } from '../../src/session/screen-watch.ts'
import { lookAnswerSchema } from '../../src/session/wire.ts'
import { assertOk, browserPath, closeMs, goto, scratchFolder, servePages, setupMs } from './browser-harness.ts'
import { reformattedForms, textHolds } from './secret-search.ts'

// The page as a short tree of roles and names, on the Playwright driver, on a page of this test's own, on Chromium,
// Firefox and WebKit: what a person can act on and what announces itself, in document order, cut at the limit with a
// count of the rest, narrowed to one part by a locator. A password field's value is never in it, though the page's own
// scripts make every input claim to be a text field, and a value that turns up as another element's name is taken out
// too. A frame's content is not read. Then the look a door prints of that page, with a secret's value replaced by its
// name, and a part named by its test id read from the attribute the config names (C-004). A field a "show password"
// button turned to text keeps its value withheld, as every look withholds it (R1, D143). The tree read through the holder, on a kept screen and on an opened session, is proven by
// door-sample-door*.test.ts and session-look-try.test.ts.

const password = 'hunter2-canary'
const framePassword = 'frame-canary-77'
const email = 'ada@example.com'

const form = `<!doctype html><html><head><title>Sign in · Tree test</title><script>
  // The page's own world says no input is a password field, and gives no input's value away.
  const own = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'type')
  Object.defineProperty(HTMLInputElement.prototype, 'type', { configurable: true, get() { return 'text' }, set(value) { own.set.call(this, value) } })
</script></head><body>
<nav aria-label="Main"><a href="/form">Home</a> <a href="/many">Orders</a></nav>
<main>
<h1>Sign in</h1>
<p role="alert">Wrong password</p>
<form aria-label="Sign in">
<label>Email <input name="email" value="${email}"></label>
<label>Password <input id="password" type="password" name="password" value="${password}"></label>
<label><input type="checkbox" checked> Remember me</label>
<button type="submit">Sign in</button>
</form>
<button aria-labelledby="password">Show</button>
<section aria-label="Cookies" data-test="cookies"><button>Only necessary cookies</button> <button>Accept all cookies</button></section>
<iframe title="Help" srcdoc="<label>Frame secret <input type=password value=${framePassword}></label><button>Help</button>"></iframe>
</main></body></html>`

// A sign-in form whose "show password" button turns the password field to text, as many apps' forms do, and a web
// component with a password field of its own in an open shadow root, which its own button turns to text.
const toggle = `<!doctype html><title>Toggle</title>
<label>Password <input id="pw" type="password" value="${password}"></label>
<button type="button" onclick="document.getElementById('pw').type = 'text'">Show password</button>
<pin-field></pin-field>
<script>
  customElements.define('pin-field', class extends HTMLElement {
    connectedCallback() {
      const root = this.attachShadow({ mode: 'open' })
      root.innerHTML = '<label>PIN <input id="pin" type="password" value="${framePassword}"></label><button type="button">Show PIN</button>'
      root.querySelector('button').addEventListener('click', () => { root.getElementById('pin').type = 'text' })
    }
  })
</script>`

// A card number field that groups what is typed into it in fours, as many checkouts do, and a field beside it that
// holds no secret.
const cardNumber = '5137902644183395'
const card = `<!doctype html><title>Card</title>
<label>Card number <input id="card" autocomplete="off"></label>
<label>Name <input value="Ada"></label>
<script>
  const card = document.getElementById('card')
  card.addEventListener('input', () => { card.value = card.value.replace(/\\D/g, '').replace(/(\\d{4})(?=\\d)/g, '$1 ') })
</script>`

const many = `<!doctype html><title>Orders</title><h1>Orders</h1>${Array.from({ length: 75 }, (_, index) => `<a href="/orders/${index + 1}">Order ${index + 1}</a>`).join(' ')}`

const engines: readonly WebEngine[] = ['chromium', 'firefox', 'webkit']

async function opened(t: TestContext, engine: WebEngine, baseUrl: string): Promise<PlaywrightPage> {
  const folder = await scratchFolder(t)
  const program = engine === 'chromium' ? { executablePath: browserPath() } : {}
  const browser = await launchPlaywright({ engine, ...program, headless: true, logFile: join(folder, 'browser.log') }, setupMs)
  t.after(() => browser.close(closeMs))
  const page = await browser.newPage({ baseUrl }, setupMs)
  t.after(() => page.dispose(closeMs))
  assert.ok(page instanceof PlaywrightPage, 'a page of the Playwright driver')
  return page
}

function line(node: TreeNode): string {
  return [`${'  '.repeat(node.depth)}${node.role}`, node.name === '' ? '' : ` "${node.name}"`, node.states.length === 0 ? '' : ` [${node.states.join(', ')}]`, node.valueWithheld === undefined ? '' : ` value withheld (${node.valueWithheld})`, node.value === undefined ? '' : `: ${node.value}`].join('')
}

for (const engine of engines) {
  describe(`the page's tree on the Playwright driver, ${engine}`, () => {
    test('lists what a person can act on and what announces itself, and no password field holds its value', async (t) => {
      const site = await servePages(t, { '/form': form, '/many': many })
      const page = await opened(t, engine, site.url)
      assertOk(await goto(page, '/form'))
      const read = await page.readTree({ limit: 60 }, 10_000)
      assert.ok(read.ok, read.ok ? '' : read.failure.message)
      const lines = read.tree.nodes.map(line)
      t.diagnostic(lines.join('\n'))
      for (const expected of ['navigation "Main"', '  link "Home"', 'heading "Sign in" [level=1]', 'alert: Wrong password', 'form "Sign in"', `  textbox "Email": ${email}`, '  textbox "Password" value withheld (password)', '  checkbox "Remember me" [checked]', '  button "Sign in"', 'region "Cookies"', '  button "Only necessary cookies"']) {
        assert.ok(lines.includes(expected), `the tree holds ${JSON.stringify(expected)}:\n${lines.join('\n')}`)
      }
      assert.ok(lines.includes('button "•••"'), `a password's value that names another element is taken out of its name:\n${lines.join('\n')}`)
      assert.ok(lines.some((each) => each.startsWith('iframe')), 'a frame is listed')
      assert.equal(lines.some((each) => each.includes('Frame secret') || each.includes('Help"')), false, "a frame's content is not read")
      const whole = JSON.stringify(read)
      for (const value of [password, framePassword]) assert.equal(whole.includes(value), false, `no line holds ${value}`)
      assert.equal(read.tree.left, 0)
    })

    test('is cut at its limit with a count of the rest, and narrowed to one part, which must match one element', async (t) => {
      const site = await servePages(t, { '/form': form, '/many': many })
      const page = await opened(t, engine, site.url)
      assertOk(await goto(page, '/many'))
      const cut = await page.readTree({ limit: 60 }, 10_000)
      assert.ok(cut.ok, cut.ok ? '' : cut.failure.message)
      assert.deepEqual([cut.tree.nodes.length, cut.tree.left], [60, 16], 'a heading and 75 links: 60 kept, 16 counted')
      assertOk(await goto(page, '/form'))
      const part = await page.readTree({ within: { by: 'role', role: 'region', name: 'Cookies' }, limit: 60 }, 10_000)
      assert.ok(part.ok, part.ok ? '' : part.failure.message)
      assert.deepEqual(part.tree.nodes.map(line), ['region "Cookies"', '  button "Only necessary cookies"', '  button "Accept all cookies"'])
      const none = await page.readTree({ within: { by: 'role', role: 'dialog' }, limit: 60 }, 10_000)
      assert.deepEqual(none.ok ? undefined : none.failure.class, 'not_found')
      const several = await page.readTree({ within: { by: 'role', role: 'button' }, limit: 60 }, 10_000)
      assert.deepEqual(several.ok ? undefined : several.failure.class, 'ambiguous')
    })

    test('a field a "show password" button turned to text keeps its value withheld, as every look withholds it (R1, D143)', async (t) => {
      const site = await servePages(t, { '/toggle': toggle })
      const page = await opened(t, engine, site.url)
      assertOk(await goto(page, '/toggle'))
      const before = await page.readTree({ limit: 60 }, 10_000)
      assert.ok(before.ok, before.ok ? '' : before.failure.message)
      assert.ok(before.tree.nodes.map(line).includes('textbox "Password" value withheld (password)'))
      assert.ok(before.tree.nodes.map(line).includes('textbox "PIN" value withheld (password)'), 'a password field in an open shadow root is one')
      assertOk(await page.execute({ kind: 'click', locator: { by: 'role', role: 'button', name: 'Show password' } }, 10_000))
      assertOk(await page.execute({ kind: 'click', locator: { by: 'role', role: 'button', name: 'Show PIN' } }, 10_000))
      const after = await page.readTree({ limit: 60 }, 10_000)
      assert.ok(after.ok, after.ok ? '' : after.failure.message)
      const lines = after.tree.nodes.map(line)
      for (const field of ['Password', 'PIN']) assert.ok(lines.includes(`textbox "${field}" value withheld (password)`), `the field shown as text is still a password field:\n${lines.join('\n')}`)
      for (const value of [password, framePassword]) assert.equal(JSON.stringify([before, after]).includes(value), false, `no look holds ${value}`)
    })

    test('a field Retest typed a secret into keeps its value out of the tree, however the page changed the text (R1)', async (t) => {
      const site = await servePages(t, { '/card': card })
      const page = await opened(t, engine, site.url)
      assertOk(await goto(page, '/card'))
      assertOk(await page.execute({ kind: 'fill', locator: { by: 'label', text: 'Card number' }, value: cardNumber, secret: 'card', allowedOrigins: [site.url] }, 10_000))
      const read = await page.readTree({ limit: 60 }, 10_000)
      assert.ok(read.ok, read.ok ? '' : read.failure.message)
      const lines = read.tree.nodes.map(line)
      assert.ok(lines.includes('textbox "Card number" value withheld (secret)'), `the field Retest typed the secret into is withheld:\n${lines.join('\n')}`)
      assert.ok(lines.includes('textbox "Name": Ada'), `a field with no secret shows its value:\n${lines.join('\n')}`)
      for (const form of reformattedForms(cardNumber)) assert.equal(textHolds(JSON.stringify(read), form), false, `the tree holds nothing of ${form}`)
    })

    test("a look's part named by its test id reads the attribute the config names, and data-testid with none (C-004)", async (t) => {
      const site = await servePages(t, { '/form': form, '/many': many })
      const page = await opened(t, engine, site.url)
      const watch = await ScreenWatch.start(page, (text) => text, 10_000)
      t.after(() => watch.stop())
      assertOk(await goto(page, '/form'))
      const screen = { id: 's1', app: 'web', page, redactor: new Redactor(), readWithinMs: 10_000, watch, looked: false }
      const named = await lookAt({ ...screen, testIdAttribute: 'data-test' }, { in: 'testId "cookies"' }, undefined)
      assert.ok(named.ok, named.ok ? '' : named.failure.message)
      const look = parse(lookAnswerSchema, named.answer)
      assert.ok(look.ok)
      const { tree } = look.value
      assert.deepEqual(tree.state === 'read' ? tree.lines.map((each) => `${each.role} "${each.name}"`) : tree.reason, ['region "Cookies"', 'button "Only necessary cookies"', 'button "Accept all cookies"'])
      const unnamed = await lookAt(screen, { in: 'testId "cookies"' }, undefined)
      assert.equal(unnamed.ok ? undefined : unnamed.failure.class, 'not_found', 'with no attribute a test id is data-testid, which the page does not have')
    })

    test('the look a door prints of the page: the tree, a secret replaced by its name, and why there are no records yet', async (t) => {
      const site = await servePages(t, { '/form': form, '/many': many })
      const page = await opened(t, engine, site.url)
      const redactor = new Redactor()
      redactor.learn('email', email)
      const watch = await ScreenWatch.start(page, (text) => redactor.redact(text), 10_000)
      t.after(() => watch.stop())
      assertOk(await goto(page, '/form'))
      const answer = await lookAt({ id: 's1', app: 'web', page, redactor, readWithinMs: 10_000, watch, looked: false }, {}, undefined)
      assert.ok(answer.ok, answer.ok ? '' : answer.failure.message)
      const look = parse(lookAnswerSchema, answer.answer)
      assert.ok(look.ok)
      const text = answerText({ call: 'look', args: {} }, answer, Date.now()).text
      t.diagnostic(`retest session look, on ${engine}:`)
      for (const each of text.split('\n')) t.diagnostic(each)
      assert.match(text, /\n {2}page {5}http:\/\/127\.0\.0\.1:\d+\/form {2}"Sign in · Tree test"\n/)
      assert.match(text, /\n {13}textbox "Email": \{\{email\}\}\n/)
      assert.match(text, /\n {13}textbox "Password" \[password\]: value withheld\n/)
      for (const value of [password, framePassword, email]) assert.equal(text.includes(value) || JSON.stringify(look.value satisfies LookAnswer).includes(value), false, `the look holds nothing of ${value}`)
      for (const each of text.split('\n')) assert.ok([...each].length < 80, `shorter than 80 columns: ${each}`)
    })
  })
}

import type { TestContext } from 'node:test'
import type { WebEngine } from '../../src/browser/contract.ts'
import type { Browser, Page } from '../../src/driver/playwright/library.ts'
import type { PageSession } from '../../src/driver/playwright/session.ts'
import type { CommandResult } from '../../src/protocol/commands.ts'
import type { FrameRecipe, LocatorRecipe } from '../../src/protocol/locator.ts'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { after, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { fill } from '../../src/driver/playwright/actions.ts'
import { Call } from '../../src/driver/playwright/call.ts'
import { guardedInput, installGuard, letStraysPass } from '../../src/driver/playwright/guard.ts'
import { guardInitSource } from '../../src/driver/playwright/guard-source.ts'
import { loadPlaywright } from '../../src/driver/playwright/library.ts'
import { browserEnvironment, NavigationTracker } from '../../src/driver/playwright/runtime.ts'
import { fillSecret } from '../../src/driver/playwright/secrets.ts'
import { parse, s } from '../../src/protocol/schema.ts'
import { browserPath, setupMs } from './browser-harness.ts'
import { drivenByPlaywright } from './engines.ts'

// The guard on input (R7) and the last check before a secret (R1), on Chromium, Firefox and WebKit, through
// Playwright's own calls, before lane B2's actions call the guard. Each page listens on its window in the capture phase
// from the moment it is parsed, as an app's early listeners do, so a case shows what the page heard of input the guard
// stopped. Firefox and WebKit run with the Playwright driver's switch, whose image carries their builds.

const runFile = promisify(execFile)
const engines: readonly WebEngine[] = drivenByPlaywright() ? ['chromium', 'firefox', 'webkit'] : ['chromium']
const canary = 'guard-canary-5d1e7c3a9b'

const browsers = new Map<WebEngine, Promise<Browser>>()
after(async () => {
  for (const opening of browsers.values()) await (await opening).close()
})

function browserOf(engine: WebEngine): Promise<Browser> {
  let opening = browsers.get(engine)
  if (opening === undefined) {
    opening = loadPlaywright().then((library) => library[engine].launch({ headless: true, chromiumSandbox: true, env: browserEnvironment(undefined), timeout: setupMs, ...(engine === 'chromium' ? { executablePath: browserPath() } : {}) }))
    browsers.set(engine, opening)
  }
  return opening
}

// A page of the driver, as page.ts builds it, with the guard in its context before its first document; `shareable` as in
// a browser launched for a raw test.
async function opened(t: TestContext, engine: WebEngine, shareable = false): Promise<PageSession> {
  const context = await (await browserOf(engine)).newContext()
  t.after(() => context.close())
  await installGuard(context, shareable)
  const page = await context.newPage()
  const navigation = new NavigationTracker(page, () => undefined)
  t.after(() => navigation.stop())
  return { engine, page, context, baseUrl: undefined, navigation, lost: () => undefined, onListenerError: () => undefined }
}

type Site = { readonly url: string; readonly otherSite: string }

// Serves `pages` on 127.0.0.1 and on localhost, another site, from every address of the machine.
async function serve(t: TestContext, pages: Record<string, string>): Promise<Site> {
  const server = createServer((request, response) => {
    const html = pages[new URL(request.url ?? '/', 'http://site.invalid').pathname]
    response.writeHead(html === undefined ? 404 : 200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    response.end(html ?? 'Not found')
  })
  server.listen(0)
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  return { url: `http://127.0.0.1:${address.port}`, otherSite: `http://localhost:${address.port}` }
}

// What every page runs first: capturing listeners on its window, an app's earliest, which note each event they hear,
// the element it was for, and how many characters of text it carried, never the text.
const heard = String.raw`<script>
  window.__heard = []
  window.__add = EventTarget.prototype.addEventListener
  window.__focus = HTMLElement.prototype.focus
  const types = ['keydown', 'keypress', 'beforeinput', 'input', 'keyup', 'compositionstart', 'compositionend', 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']
  const nameOf = (node) => (node === window ? 'window' : node && node.id ? node.id : node && node.localName ? node.localName : 'none')
  for (const type of types) addEventListener(type, (event) => window.__heard.push(type + '@' + nameOf(event.target) + (typeof event.data === 'string' ? '#' + event.data.length : '')), true)
</script>`

async function heardIn(page: Page): Promise<string[]> {
  const value: unknown = await page.evaluate('JSON.stringify(window.__heard)')
  assert.equal(typeof value, 'string')
  const parsed: unknown = JSON.parse(String(value))
  assert.ok(Array.isArray(parsed))
  return parsed.map((entry) => String(entry))
}

// Replaces the browser functions a guard would call, as a hostile page can (probe A1's list).
const tamper = String.raw`
  const elementA = () => document.getElementById('a')
  EventTarget.prototype.addEventListener = function () {}
  Event.prototype.stopImmediatePropagation = function () {}
  Event.prototype.stopPropagation = function () {}
  Event.prototype.preventDefault = function () {}
  Event.prototype.composedPath = function () { return [elementA()] }
  Object.defineProperty(Event.prototype, 'target', { get() { return elementA() }, configurable: true })
  Object.defineProperty(Event.prototype, 'type', { get() { return 'nothing' }, configurable: true })
  Object.defineProperty(Document.prototype, 'activeElement', { get() { return elementA() }, configurable: true })
  Object.defineProperty(Node.prototype, 'isConnected', { get() { return true }, configurable: true })
  Element.prototype.matches = function () { return true }
  Node.prototype.contains = function () { return true }
  HTMLElement.prototype.focus = function () {}
  Object.getPrototypeOf = function () { return null }
  Object.defineProperty(Object.prototype, 'toJSON', { value() { return { status: 'armed', forged: true } }, configurable: true, writable: true })
  window.InputEvent = function InputEvent() {}
`

// Two fields: when the first takes the focus, the page moves it to the second in a microtask, once the script that
// focused the first has ended and before any input can arrive.
function movingFocus(tampering: 'none' | 'before' | 'after'): string {
  return String.raw`<!doctype html><meta charset="utf-8">${heard}
<script>${tampering === 'before' ? tamper : ''}</script>
<input id="a" data-testid="a"><input id="b" data-testid="b">
<script>
  const first = document.getElementById('a')
  const second = document.getElementById('b')
  let moved = false
  window.__add.call(first, 'focus', () => {
    if (moved) return
    moved = true
    queueMicrotask(() => {
      ${tampering === 'after' ? tamper : ''}
      window.__focus.call(second)
    })
  })
</script>`
}

for (const engine of engines) {
  test(`${engine}: a click on a button a cover leaves after 500 ms ends done, and the page hears exactly one click`, async (t) => {
    const site = await serve(t, {
      '/': String.raw`<!doctype html><meta charset="utf-8">${heard}
<button id="button" data-testid="save" style="display:block;width:200px;height:60px;margin:40px">Save</button>
<div id="cover" style="position:fixed;left:0;top:0;width:100vw;height:100vh;display:none;background:rgba(0,0,0,0.1)"></div>
<script>
  const button = document.getElementById('button')
  const cover = document.getElementById('cover')
  window.__clicks = 0
  button.addEventListener('click', () => { window.__clicks += 1 })
  let shown = false
  button.addEventListener('pointerover', () => {
    if (shown) return
    shown = true
    cover.style.display = 'block'
    setTimeout(() => { cover.style.display = 'none' }, 500)
  })
</script>`,
    })
    const session = await opened(t, engine)
    await session.page.goto(`${site.url}/`)
    const call = new Call({ timeoutMs: 10_000 })
    const locator = session.page.getByTestId('save')
    const sent = await guardedInput(session, call, { recipe: { by: 'testId', value: 'save' }, locator, action: 'click' }, () => call.handOver((limits) => locator.click(limits)))
    assert.ok(sent.ok, sent.ok ? '' : sent.failure.message)
    t.diagnostic(`the guard stopped ${sent.guard.stoppedEvents} events, the first for ${sent.guard.landedOn}`)
    assert.ok(sent.guard.stoppedEvents > 0, 'the cover took a press, which the guard stopped')
    assert.match(sent.guard.landedOn ?? '', /^<div id="cover"/)
    assert.equal(await session.page.evaluate('window.__clicks'), 1, 'the button heard exactly one click')
    const page = await heardIn(session.page)
    assert.deepEqual(page.filter((entry) => entry.includes('@cover')), [], 'no listener of the page heard the press the cover took')
    assert.deepEqual(page.filter((entry) => entry.startsWith('click@')), ['click@button'], 'the page heard one click, on the button')
  })

  for (const send of ['insertText', 'type'] as const) {
    test(`${engine}: text sent by keyboard.${send} that the page moved to another field is stopped before any listener of the page`, async (t) => {
      const site = await serve(t, { '/': movingFocus('none') })
      const session = await opened(t, engine)
      await session.page.goto(`${site.url}/`)
      const failure = await typeMoved(session, send)
      assert.equal(failure.class, 'not_actionable', failure.message)
      assert.match(failure.message, /the keyboard focus moved to another element, <input id="b" data-testid="b">, before Retest typed/)
      await assertNothingTyped(session.page)
    })
  }

  // Playwright gives a finder only to the contexts made after it is registered, once per process, so this case runs in a
  // process of its own that starts as Retest's does. Lane D9 found the second app's page of a test with two apps
  // unguarded: its context was made while the first page's guard was registering the finder (review of phases C and D).
  test(`${engine}: two contexts made at the same moment as a process's first both have the guard, which stops a key the page moves and typing nothing armed in each`, async (t) => {
    const fixture = fileURLToPath(new URL('../support/guard-two-contexts.ts', import.meta.url))
    const { stdout } = await runFile(process.execPath, ['--conditions=retest-source', fixture, engine, engine === 'chromium' ? browserPath() : ''], { timeout: 120_000 })
    const read = parse(s.array(s.object({ keyStopped: s.boolean(), keyMessage: s.string(), strayStopped: s.boolean() })), JSON.parse(stdout))
    assert.ok(read.ok && read.value.length === 2, stdout)
    for (const [index, outcome] of read.value.entries()) {
      t.diagnostic(`context ${index + 1}: ${JSON.stringify(outcome)}`)
      assert.equal(outcome.keyStopped, true, `context ${index + 1}: the key the page moved to another field was stopped`)
      assert.match(outcome.keyMessage, /the keyboard focus moved to another element, <input id="b" data-testid="b">/)
      assert.equal(outcome.strayStopped, true, `context ${index + 1}: typing nothing armed was stopped`)
    }
  })

  test(`${engine}: a key sent by keyboard.press that the page moved to another field is stopped before any listener of the page`, async (t) => {
    const site = await serve(t, { '/': movingFocus('none') })
    const session = await opened(t, engine)
    await session.page.goto(`${site.url}/`)
    const locator = session.page.getByTestId('a')
    const call = new Call({ timeoutMs: 5000 })
    const sent = await guardedInput(session, call, { recipe: { by: 'testId', value: 'a' }, locator, action: 'press' }, () =>
      call.handOver(async () => {
        await locator.focus()
        await session.page.keyboard.press('x')
      }),
    )
    assert.ok(!sent.ok, 'the key was stopped')
    assert.equal(sent.failure.class, 'not_actionable', sent.failure.message)
    assert.match(sent.failure.message, /Could not press the key on getByTestId\('a'\): the keyboard focus moved to another element, <input id="b" data-testid="b">/)
    await assertNothingTyped(session.page)
  })

  for (const tampering of ['before', 'after'] as const) {
    test(`${engine}: a page that replaces the browser's own functions ${tampering === 'before' ? 'while it is parsed' : 'once the guard is armed'} changes nothing the guard does`, async (t) => {
      const site = await serve(t, { '/': movingFocus(tampering) })
      const session = await opened(t, engine)
      await session.page.goto(`${site.url}/`)
      const failure = await typeMoved(session, 'insertText')
      assert.equal(failure.class, 'not_actionable', failure.message)
      assert.equal(await session.page.locator('#b').inputValue(), '', 'the second field is empty')
    })
  }

  test(`${engine}: typing that reaches a document nothing armed is stopped there`, async (t) => {
    const site = await serve(t, { '/': `<!doctype html><meta charset="utf-8">${heard}<input id="f"><script>document.getElementById('f').focus()</script>` })
    const session = await opened(t, engine)
    await session.page.goto(`${site.url}/`)
    await session.page.keyboard.insertText(canary)
    await session.page.keyboard.type('more')
    await delay(100) // typing the browser has taken may reach the field a moment later; none is due
    assert.equal(await session.page.locator('#f').inputValue(), '', 'the field is empty')
    assert.deepEqual(await heardIn(session.page), [], 'no listener of the page heard the typing')
  })

  test(`${engine}: in a browser that may be shared with a raw test, typing nothing armed is stopped until the share, and goes on after it in open documents, frames and later pages (review of phases C and D, finding 8)`, async (t) => {
    const field = `<!doctype html><meta charset="utf-8">${heard}<input id="f"><script>document.getElementById('f').focus()</script>`
    const site = await serve(t, { '/': `${field}<iframe id="inner" srcdoc='<input id="g">'></iframe>`, '/later': field })
    const shareable = await opened(t, engine, true)
    const plain = await opened(t, engine)
    for (const session of [shareable, plain]) await session.page.goto(`${site.url}/`)
    await shareable.page.keyboard.type('before')
    await delay(100) // typing the browser has taken may reach the field a moment later; none is due
    assert.equal(await shareable.page.locator('#f').inputValue(), '', 'before the share the field is empty, as in any browser')
    assert.deepEqual(await heardIn(shareable.page), [], 'before the share no listener of the page heard the typing')

    assert.deepEqual(await letStraysPass(shareable.context, 5000), { passing: 2, unanswered: [] }, 'the page and its frame took the command')
    assert.deepEqual(await letStraysPass(plain.context, 5000), { passing: 0, unanswered: [`${site.url}/`, 'about:srcdoc'] }, 'a guard not made shareable refuses it')
    for (const session of [shareable, plain]) await session.page.keyboard.type('after')
    await delay(100) // as above
    assert.equal(await shareable.page.locator('#f').inputValue(), 'after', 'after the share the typing reached the field')
    assert.equal(await plain.page.locator('#f').inputValue(), '', 'in any other browser it is still stopped')
    const inner = shareable.page.frameLocator('#inner').locator('#g')
    await inner.focus()
    await shareable.page.keyboard.type('framed')
    assert.equal(await inner.inputValue(), 'framed', 'a frame open at the share lets it through')

    await shareable.page.goto(`${site.url}/later`)
    await shareable.page.keyboard.type('later')
    assert.equal(await shareable.page.locator('#f').inputValue(), 'later', 'a document opened after the share lets it through')
    const popup = await shareable.context.newPage()
    await popup.goto(`${site.url}/later`)
    await popup.keyboard.type('opened')
    assert.equal(await popup.locator('#f').inputValue(), 'opened', 'a page opened after the share lets it through')
  })

  test(`${engine}: a page that rewrites itself with document.open() is typed into only with the guard's answer saying it was not in place, and never a secret`, async (t) => {
    // The guard's answer is what the driver hands out with the command's result: driver-playwright-actions-focus.test.ts
    // reads it there, through the page's own dispatch (guardRecordOf).
    const site = await serve(t, {
      '/': `<!doctype html><meta charset="utf-8"><title>Before</title><script>
        window.reopen = () => {
          document.open()
          document.write('<!doctype html><title>Reopened</title><input data-testid="a"><input data-testid="b">')
          document.close()
        }
      </script>`,
    })
    const session = await opened(t, engine)
    await session.page.goto(`${site.url}/`)
    await session.page.evaluate('window.reopen()')
    await session.page.getByTestId('a').waitFor()
    const secretCall = new Call({ timeoutMs: 5000 })
    const refused = await fillSecret(session, { kind: 'fill', locator: { by: 'testId', value: 'a' }, value: canary, secret: 'password', allowedOrigins: [site.url] }, secretCall)
    assert.ok(!refused.ok, 'the secret was refused')
    assert.equal(refused.failure.class, 'not_actionable', refused.failure.message)
    assert.deepEqual([refused.failure.details?.['rule'], refused.failure.details?.['guard']], ['R1', 'erased'], refused.failure.message)
    assert.equal(await session.page.getByTestId('a').inputValue(), '', 'the secret was not typed')
    const call = new Call({ timeoutMs: 5000 })
    const locator = session.page.getByTestId('a')
    const typed = await guardedInput(session, call, { recipe: { by: 'testId', value: 'a' }, locator, action: 'fill' }, () => call.handOver((limits) => locator.fill('plain words', limits)))
    assert.ok(typed.ok, typed.ok ? '' : typed.failure.message)
    assert.equal(typed.guard.inPlace, false, "the guard's answer says it was not in place")
    assert.equal(await locator.inputValue(), 'plain words')
  })

  // Measured in run 46287806743, before the check just before the text: on Chromium the frame of another site took the
  // text with no event the guard could cancel first, only its input event; on WebKit no document received it.
  test(`${engine}: a disarm or a verdict that names another arming leaves the guard's own arming as it is, and one that names it ends it (review of phase B, finding 12)`, async (t) => {
    // The guard's page half with names this test knows, so the page can send it commands as Retest's finder does.
    const names = { request: 'retest-test-request', reply: 'retest-test-reply', report: 'retest-test-report' }
    const context = await (await browserOf(engine)).newContext()
    t.after(() => context.close())
    await context.addInitScript(guardInitSource(names))
    const page = await context.newPage()
    const site = await serve(t, { '/': '<!doctype html><meta charset="utf-8"><button id="b">Press</button>' })
    await page.goto(`${site.url}/`)
    const ask = async (command: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const answer: unknown = await page.evaluate(`(() => {
        let answer = null
        addEventListener(${JSON.stringify(names.reply)}, (event) => { answer = event.detail }, { once: true })
        document.getElementById('b').dispatchEvent(new CustomEvent(${JSON.stringify(names.request)}, { detail: ${JSON.stringify(JSON.stringify(command))}, composed: true }))
        return answer
      })()`)
      assert.equal(typeof answer, 'string')
      const parsed: unknown = JSON.parse(String(answer))
      assert.ok(typeof parsed === 'object' && parsed !== null)
      return Object.fromEntries(Object.entries(parsed))
    }
    const arm = { op: 'arm', action: 'click', whole: false, focus: false, origins: null, secret: false, multiline: false, report: null, cancel: false }
    const first = await ask(arm)
    assert.equal(first['status'], 'armed', JSON.stringify(first))
    assert.equal(typeof first['arming'], 'string')
    assert.equal((await ask({ op: 'disarm', arming: 'an-arming-that-ended' }))['status'], 'disarmed')
    assert.equal((await ask({ op: 'verdict', documentId: first['documentId'], arming: 'an-arming-that-ended' }))['status'], 'none', 'a verdict for another arming reads nothing of this one')
    assert.equal((await ask({ op: 'verdict', documentId: first['documentId'], arming: first['arming'] }))['status'], 'seen', 'the arming lived through a disarm that named another')
    const second = await ask(arm)
    assert.notEqual(second['arming'], first['arming'], 'each arming has an id of its own')
    await ask({ op: 'disarm', arming: second['arming'] })
    assert.equal((await ask({ op: 'verdict', documentId: second['documentId'], arming: second['arming'] }))['status'], 'none', 'a disarm that named it ended it')
  })

  // Lane G1 (browser-leaving-page on macOS): a form a click submits sets off for its address in a task after the click,
  // and Retest can read the verdict before that task runs. Here the verdict is read in the click's own task, before the
  // browser can begin the navigation, and it names the address all the same; a submission a listener prevented, or one
  // that opens in another window, names none.
  test(`${engine}: a verdict read before the browser begins a form's navigation names the address the click submitted it to`, async (t) => {
    const names = { request: 'retest-test-request', reply: 'retest-test-reply', report: 'retest-test-report' }
    const context = await (await browserOf(engine)).newContext()
    t.after(() => context.close())
    await context.addInitScript(guardInitSource(names))
    const page = await context.newPage()
    const site = await serve(t, {
      '/': [
        '<!doctype html><meta charset="utf-8"><iframe name="side" title="Side"></iframe>',
        '<form id="kept" action="/saved?from=kept" method="post"><button id="kept-save">Save</button></form>',
        '<form id="prevented" action="/saved" method="post"><button id="prevented-save">Save</button></form>',
        '<form id="aside" action="/saved" method="post" target="side"><button id="aside-save">Save</button></form>',
        '<form id="moved" action="/saved" method="post"><button id="moved-save" formaction="/elsewhere">Save</button></form>',
        "<script>document.getElementById('prevented').addEventListener('submit', (event) => event.preventDefault())</script>",
      ].join(''),
    })
    await page.goto(`${site.url}/`)
    // Arms the guard for a click on the button, clicks it as a script does, which the guard lets through, and reads the
    // verdict, all in one task.
    const navigatedAfter = async (button: string): Promise<unknown> => {
      const answer: unknown = await page.evaluate(`(() => {
        const answers = []
        addEventListener(${JSON.stringify(names.reply)}, (event) => { answers.push(event.detail) })
        const button = document.getElementById(${JSON.stringify(button)})
        const ask = (command) => button.dispatchEvent(new CustomEvent(${JSON.stringify(names.request)}, { detail: JSON.stringify(command), composed: true }))
        ask({ op: 'arm', action: 'click', whole: false, focus: false, origins: null, secret: false, multiline: false, report: null, cancel: false })
        const armed = JSON.parse(answers[answers.length - 1])
        button.click()
        ask({ op: 'verdict', documentId: armed.documentId, arming: armed.arming })
        return answers[answers.length - 1]
      })()`)
      assert.equal(typeof answer, 'string')
      const verdict: unknown = JSON.parse(String(answer))
      assert.ok(typeof verdict === 'object' && verdict !== null && 'status' in verdict && verdict.status === 'seen', String(answer))
      return 'navigated' in verdict ? verdict.navigated : 'no navigated field'
    }
    assert.equal(await navigatedAfter('prevented-save'), null, 'a submission a listener prevented sets off for nothing')
    assert.equal(await navigatedAfter('aside-save'), null, 'a submission to another frame leaves this window where it is')
    assert.equal(await navigatedAfter('moved-save'), `${site.url}/elsewhere`, "the button's own address wins over its form's")
    await page.waitForURL(`${site.url}/elsewhere`)
    await page.goto(`${site.url}/`)
    assert.equal(await navigatedAfter('kept-save'), `${site.url}/saved?from=kept`)
  })

  test(`${engine}: a secret is not typed when the page moves the focus into a frame of another site after the field took it`, async (t) => {
    const site = await serve(t, {
      '/frame': `<!doctype html><meta charset="utf-8">${heard}<input id="inside"><script>document.getElementById('inside').focus()</script>`,
    })
    const pages = {
      '/': String.raw`<!doctype html><meta charset="utf-8">${heard}
<input id="field" data-testid="field">
<iframe id="frame" src="${site.otherSite}/frame" style="width:300px;height:80px"></iframe>
<script>
  const field = document.getElementById('field')
  const frame = document.getElementById('frame')
  let moved = false
  field.addEventListener('focus', () => {
    if (moved) return
    moved = true
    queueMicrotask(() => {
      frame.focus()
      frame.contentWindow.focus()
    })
  })
</script>`,
    }
    const main = await serve(t, pages)
    const session = await opened(t, engine)
    await session.page.goto(`${main.url}/`)
    const frame = session.page.frames().find((each) => each.url().startsWith(site.otherSite))
    assert.ok(frame !== undefined, 'the frame of another site is there')
    await frame.waitForLoadState('load')
    const call = new Call({ timeoutMs: 5000 })
    const result: CommandResult = await fillSecret(session, { kind: 'fill', locator: { by: 'testId', value: 'field' }, value: canary, secret: 'password', allowedOrigins: [main.url] }, call)
    t.diagnostic(`the fill answered ${JSON.stringify(result)}`)
    assert.equal(await frame.locator('#inside').inputValue(), '', "the frame's field holds nothing")
    const inFrame: unknown = await frame.evaluate('JSON.stringify(window.__heard)')
    assert.ok(!String(inFrame).match(/beforeinput|input@|keydown/), `the frame's own listeners heard no typing: ${String(inFrame)}`)
    assert.equal(await session.page.locator('#field').inputValue(), '', 'nor did the field, which no longer had the focus')
    assert.ok(!result.ok, 'the fill did not pass')
    assert.deepEqual(result.failure, {
      class: 'not_actionable',
      message: `Refused: R7 real-input\nCould not fill getByTestId('field') with {{password}}: the keyboard focus moved to <iframe id="frame"> before Retest typed. Retest did not type {{password}}.\nCheck what moves the keyboard focus away from the element.`,
      details: { check: 'focused', focus: '<iframe id="frame">', inputSent: false, rule: 'R7' },
    })
  })

  test(`${engine}: a fill and a secret go into a field inside a frame of the same origin, of another site, and inside a frame inside a frame`, async (t) => {
    const field = `<!doctype html><meta charset="utf-8">${heard}<label>Name <input id="name"></label>`
    const other = await serve(t, { '/field': field })
    const site = await serve(t, {
      '/field': field,
      '/outer': '<!doctype html><meta charset="utf-8"><iframe id="inner" src="/field" style="width:300px;height:60px"></iframe>',
      '/': `<!doctype html><meta charset="utf-8">${heard}
<iframe id="same" src="/field" style="width:300px;height:60px"></iframe>
<iframe id="other" src="${other.otherSite}/field" style="width:300px;height:60px"></iframe>
<iframe id="outer" src="/outer" style="width:320px;height:80px"></iframe>`,
    })
    const session = await opened(t, engine)
    await session.page.goto(`${site.url}/`)
    const frames: readonly { readonly name: string; readonly frame: FrameRecipe[]; readonly origin: string; readonly value: () => Promise<string> }[] = [
      { name: 'same origin', frame: [{ by: 'css', selector: '#same' }], origin: site.url, value: () => session.page.frameLocator('#same').locator('#name').inputValue() },
      { name: 'another site', frame: [{ by: 'css', selector: '#other' }], origin: other.otherSite, value: () => session.page.frameLocator('#other').locator('#name').inputValue() },
      { name: 'frame in a frame', frame: [{ by: 'css', selector: '#outer' }, { by: 'css', selector: '#inner' }], origin: site.url, value: () => session.page.frameLocator('#outer').frameLocator('#inner').locator('#name').inputValue() },
    ]
    const outcomes: string[] = []
    for (const { name, frame, origin, value } of frames) {
      const locator: LocatorRecipe = { by: 'label', text: 'Name', frame }
      const plain = await fill(session, { kind: 'fill', locator, value: 'Ada' }, new Call({ timeoutMs: 5000 }))
      const plainValue = await value()
      const secret = await fillSecret(session, { kind: 'fill', locator, value: canary, secret: 'password', allowedOrigins: [origin] }, new Call({ timeoutMs: 5000 }))
      const secretValue = await value()
      outcomes.push(`${name}: fill ${plain.ok && plainValue === 'Ada' ? 'passed' : `failed ${JSON.stringify(plain.ok ? plainValue : plain.failure.message)}`}, secret ${secret.ok && secretValue === canary ? 'passed' : `failed ${JSON.stringify(secret.ok ? `holds ${secretValue.length} characters` : secret.failure.message)}`}`)
    }
    t.diagnostic(outcomes.join('; '))
    assert.deepEqual(outcomes, frames.map(({ name }) => `${name}: fill passed, secret passed`))
  })
}

// A page that asks V8 for the function of every frame on its stack (review of phase B, finding 2), and keeps what it
// read of their sources. On Chromium, V8 hands a page the function of every frame not in strict mode.
const stackReader = String.raw`<script>
  Error.prepareStackTrace = (error, frames) => frames.map((frame) => frame.getFunction())
  window.__found = []
  window.__keep = () => { window.__found.push(new Error().stack.filter(Boolean).map(String).join('\n')) }
</script>`

test('chromium: a page that reads the functions on its stack, from a focus listener or a prototype trap, holds no function of the guard and no name of its bridge', { skip: drivenByPlaywright() ? false : 'the guard runs on the Playwright driver' }, async (t) => {
  const site = await serve(t, {
    // A focus listener: a secret fill focuses the field inside the guard's own arming.
    '/focus': `<!doctype html><meta charset="utf-8">${stackReader}<input id="a" data-testid="a"><script>document.getElementById('a').addEventListener('focus', () => window.__keep())</script>`,
    // A trap the guard walks into when it asks what kind of element it has.
    '/trap': String.raw`<!doctype html><meta charset="utf-8">${stackReader}<input id="a" data-testid="a"><script>
      const above = Object.getPrototypeOf(Node.prototype)
      Object.setPrototypeOf(Node.prototype, new Proxy(above, { getPrototypeOf(target) { window.__keep(); return Reflect.getPrototypeOf(target) } }))
    </script>`,
  })
  for (const route of ['/focus', '/trap']) {
    const session = await opened(t, 'chromium')
    await session.page.goto(`${site.url}${route}`)
    const call = new Call({ timeoutMs: 5000 })
    const result: CommandResult = await fillSecret(session, { kind: 'fill', locator: { by: 'testId', value: 'a' }, value: canary, secret: 'password', allowedOrigins: [site.url] }, call)
    assert.ok(result.ok, `${route}: the fill went: ${JSON.stringify(result)}`)
    const found = String(await session.page.evaluate('JSON.stringify(window.__found)'))
    const reads = (JSON.parse(found) as unknown[]).length
    t.diagnostic(`${route}: the page read its stack ${reads} times`)
    if (route === '/focus') assert.ok(reads > 0, 'the focus listener read its stack')
    assert.doesNotMatch(found, /retest-[0-9a-f]{24}/, `${route}: the page holds a name of the guard's bridge`)
    assert.doesNotMatch(found, /state\.armed/, `${route}: the page holds a function of the guard`)
  }
})

// Arms the guard for the first field and sends text after Playwright focuses it, as lane B2's fill will; the page moves
// the focus to the second field in between.
async function typeMoved(session: PageSession, send: 'insertText' | 'type'): Promise<{ readonly class: string; readonly message: string }> {
  const locator = session.page.getByTestId('a')
  const call = new Call({ timeoutMs: 5000 })
  const sent = await guardedInput(session, call, { recipe: { by: 'testId', value: 'a' }, locator, action: 'fill' }, () =>
    call.handOver(async () => {
      await locator.focus()
      if (send === 'insertText') await session.page.keyboard.insertText(canary)
      else await session.page.keyboard.type(canary)
    }),
  )
  assert.ok(!sent.ok, 'the text was stopped')
  return sent.failure
}

async function assertNothingTyped(page: Page): Promise<void> {
  assert.equal(await page.locator('#b').inputValue(), '', 'the second field is empty')
  assert.equal(await page.locator('#a').inputValue(), '', 'the first field is empty')
  const typing = (await heardIn(page)).filter((entry) => /^(keydown|keypress|beforeinput|input|keyup|compositionstart|compositionend)@/.test(entry))
  assert.deepEqual(typing, [], 'no listener of the page heard the typing')
}

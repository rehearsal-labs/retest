import type { TestContext } from 'node:test'
import type { DiagnosticSink, Observation } from '../../src/diagnostics/observations.ts'
import type { WebEngine, WebRuntime, WebSession } from '../../src/driver/contract.ts'
import type { Browser, Page } from '../../src/driver/playwright/library.ts'
import type { PageSession } from '../../src/driver/playwright/session.ts'
import type { CommandResult } from '../../src/protocol/commands.ts'
import type { FrameRecipe, LocatorRecipe } from '../../src/protocol/locator.ts'
import type { AbortReason } from '../../src/protocol/routes.ts'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { fill } from '../../src/driver/playwright/actions.ts'
import { Call } from '../../src/driver/playwright/call.ts'
import { guardedInput, installGuard, letStraysPass } from '../../src/driver/playwright/guard.ts'
import { guardInitSource } from '../../src/driver/playwright/guard-source.ts'
import { launchPlaywright } from '../../src/driver/playwright/index.ts'
import { loadPlaywright } from '../../src/driver/playwright/library.ts'
import { documentsOf } from '../../src/driver/playwright/network-documents.ts'
import { RouteTable } from '../../src/driver/playwright/network-routes.ts'
import { browserEnvironment, NavigationTracker } from '../../src/driver/playwright/runtime.ts'
import { fillSecret } from '../../src/driver/playwright/secrets.ts'
import { abortReasons } from '../../src/protocol/routes.ts'
import { parse, s } from '../../src/protocol/schema.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { sendAction } from '../../src/runner/before-action.ts'
import { assertOk, browserPath, closeMs, goto, observeUntil, servePages, setupMs, within } from './browser-harness.ts'

// Cross-engine R7 input guard, R1 secret-fill guard, and network routing / abort-reason / document-origin
// contracts across Chromium, Firefox, and WebKit. Both raw Playwright browsers (for guard unit-level tests)
// and WebRuntimes (for driver network tests) are shared per engine across the file.

const runFile = promisify(execFile)
const engines: readonly WebEngine[] = ['chromium', 'firefox', 'webkit']
const canary = 'guard-canary-5d1e7c3a9b'

const rawBrowsers = new Map<WebEngine, Promise<Browser>>()
const driverRuntimes = new Map<WebEngine, Promise<{ readonly browser: WebRuntime; readonly folder: string }>>()

after(async () => {
  for (const opening of rawBrowsers.values()) await (await opening).close()
  for (const opening of driverRuntimes.values()) {
    const runtime = await opening
    await runtime.browser.close(closeMs)
    await rm(runtime.folder, { recursive: true, force: true, maxRetries: 3 })
  }
})

function rawBrowserOf(engine: WebEngine): Promise<Browser> {
  let opening = rawBrowsers.get(engine)
  if (opening === undefined) {
    opening = loadPlaywright().then((library) =>
      library[engine].launch({ headless: true, chromiumSandbox: true, env: browserEnvironment(undefined), timeout: setupMs, ...(engine === 'chromium' ? { executablePath: browserPath() } : {}) }),
    )
    rawBrowsers.set(engine, opening)
  }
  return opening
}

function driverRuntimeOf(engine: WebEngine): Promise<WebRuntime> {
  let opening = driverRuntimes.get(engine)
  if (opening === undefined) {
    opening = (async () => {
      const folder = await mkdtemp(join(tmpdir(), `retest-network-${engine}-`))
      const browser = await launchPlaywright({ engine, ...(engine === 'chromium' ? { executablePath: browserPath() } : {}), headless: true, logFile: join(folder, 'browser.log') }, setupMs)
      return { browser, folder }
    })()
    driverRuntimes.set(engine, opening)
  }
  return opening.then((runtime) => runtime.browser)
}

// --- Part 1: R7 input guard & R1 secret-fill guard ---

async function openedGuardSession(t: TestContext, engine: WebEngine, shareable = false): Promise<PageSession> {
  const context = await (await rawBrowserOf(engine)).newContext()
  t.after(() => context.close())
  await installGuard(context, shareable)
  const page = await context.newPage()
  const navigation = new NavigationTracker(page, () => undefined)
  t.after(() => navigation.stop())
  return { engine, page, context, baseUrl: undefined, navigation, lost: () => undefined, onListenerError: () => undefined }
}

type Site = { readonly url: string; readonly otherSite: string }

async function serveGuardSite(t: TestContext, pages: Record<string, string>): Promise<Site> {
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

for (const engine of engines) {
  test(`${engine}: a click on a button a cover leaves after 500 ms ends done, and the page hears exactly one click`, async (t) => {
    const site = await serveGuardSite(t, {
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
    const session = await openedGuardSession(t, engine)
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
      const site = await serveGuardSite(t, { '/': movingFocus('none') })
      const session = await openedGuardSession(t, engine)
      await session.page.goto(`${site.url}/`)
      const failure = await typeMoved(session, send)
      assert.equal(failure.class, 'not_actionable', failure.message)
      assert.match(failure.message, /the keyboard focus moved to another element, <input id="b" data-testid="b">, before Retest typed/)
      await assertNothingTyped(session.page)
    })
  }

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
    const site = await serveGuardSite(t, { '/': movingFocus('none') })
    const session = await openedGuardSession(t, engine)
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
      const site = await serveGuardSite(t, { '/': movingFocus(tampering) })
      const session = await openedGuardSession(t, engine)
      await session.page.goto(`${site.url}/`)
      const failure = await typeMoved(session, 'insertText')
      assert.equal(failure.class, 'not_actionable', failure.message)
      assert.equal(await session.page.locator('#b').inputValue(), '', 'the second field is empty')
    })
  }

  test(`${engine}: typing that reaches a document nothing armed is stopped there`, async (t) => {
    const site = await serveGuardSite(t, { '/': `<!doctype html><meta charset="utf-8">${heard}<input id="f"><script>document.getElementById('f').focus()</script>` })
    const session = await openedGuardSession(t, engine)
    await session.page.goto(`${site.url}/`)
    await session.page.keyboard.insertText(canary)
    await session.page.keyboard.type('more')
    await delay(100)
    assert.equal(await session.page.locator('#f').inputValue(), '', 'the field is empty')
    assert.deepEqual(await heardIn(session.page), [], 'no listener of the page heard the typing')
  })

  test(`${engine}: in a browser that may be shared with a raw test, typing nothing armed is stopped until the share, and goes on after it in open documents, frames and later pages (review of phases C and D, finding 8)`, async (t) => {
    const field = `<!doctype html><meta charset="utf-8">${heard}<input id="f"><script>document.getElementById('f').focus()</script>`
    const site = await serveGuardSite(t, { '/': `${field}<iframe id="inner" srcdoc='<input id="g">'></iframe>`, '/later': field })
    const shareable = await openedGuardSession(t, engine, true)
    const plain = await openedGuardSession(t, engine)
    for (const session of [shareable, plain]) await session.page.goto(`${site.url}/`)
    await shareable.page.keyboard.type('before')
    await delay(100)
    assert.equal(await shareable.page.locator('#f').inputValue(), '', 'before the share the field is empty, as in any browser')
    assert.deepEqual(await heardIn(shareable.page), [], 'before the share no listener of the page heard the typing')

    assert.deepEqual(await letStraysPass(shareable.context, 5000), { passing: 2, unanswered: [] }, 'the page and its frame took the command')
    assert.deepEqual(await letStraysPass(plain.context, 5000), { passing: 0, unanswered: [`${site.url}/`, 'about:srcdoc'] }, 'a guard not made shareable refuses it')
    for (const session of [shareable, plain]) await session.page.keyboard.type('after')
    await delay(100)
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

  test(`${engine}: a page that rewrites itself with document.open() takes both a secret and a plain fill, with the guard saying the page erased it`, async (t) => {
    const site = await serveGuardSite(t, {
      '/': `<!doctype html><meta charset="utf-8"><title>Before</title><script>
        window.reopen = () => {
          document.open()
          document.write('<!doctype html><title>Reopened</title><input data-testid="a"><input data-testid="b">')
          document.close()
        }
      </script>`,
    })
    const session = await openedGuardSession(t, engine)
    await session.page.goto(`${site.url}/`)
    await session.page.evaluate('window.reopen()')
    await session.page.getByTestId('a').waitFor()
    const secretCall = new Call({ timeoutMs: 5000 })
    const filled = await fillSecret(session, { kind: 'fill', locator: { by: 'testId', value: 'a' }, value: canary, secret: 'password', allowedOrigins: [site.url] }, secretCall)
    assert.ok(filled.ok, filled.ok ? '' : filled.failure.message)
    assert.equal(await session.page.getByTestId('a').inputValue(), canary, 'the secret was typed into the rewritten document')
    const call = new Call({ timeoutMs: 5000 })
    const locator = session.page.getByTestId('b')
    const typed = await guardedInput(session, call, { recipe: { by: 'testId', value: 'b' }, locator, action: 'fill' }, () => call.handOver((limits) => locator.fill('plain words', limits)))
    assert.ok(typed.ok, typed.ok ? '' : typed.failure.message)
    assert.deepEqual([typed.guard.inPlace, typed.guard.erased], [true, true], 'the guard listened again and judged the fill, and its answer says the page had erased it')
    assert.equal(await locator.inputValue(), 'plain words')
  })

  test(`${engine}: a secret fill into another origin's frame whose sandbox turns scripts off is refused and leaves the field empty`, async (t) => {
    const site = await serveGuardSite(t, {
      '/': `<!doctype html><meta charset="utf-8"><title>Host</title><iframe id="frame" sandbox="allow-forms allow-same-origin" style="width:300px;height:80px"></iframe><script>
        document.getElementById('frame').src = location.origin.replace('127.0.0.1', 'localhost') + '/login'
      </script>`,
      '/login': '<!doctype html><meta charset="utf-8"><title>Login</title><input id="secret" data-testid="secret">',
    })
    const session = await openedGuardSession(t, engine)
    await session.page.goto(`${site.url}/`)
    const frameInput = session.page.frameLocator('#frame').getByTestId('secret')
    await frameInput.waitFor()
    await frameInput.focus()
    const locator: LocatorRecipe = { by: 'testId', value: 'secret', frame: [{ by: 'css', selector: '#frame' }] }
    const refused = await fillSecret(session, { kind: 'fill', locator, value: canary, secret: 'password', allowedOrigins: [site.url] }, new Call({ timeoutMs: 1000 }))
    assert.ok(!refused.ok, 'the secret was refused')
    assert.equal(refused.failure.class, 'not_actionable', refused.failure.message)
    assert.equal(refused.failure.details?.['rule'], 'R1', refused.failure.message)
    // Chromium and WebKit run no script in a sandbox without allow-scripts, so no guard answers there and the fill ends in
    // that refusal, not in a timeout. Firefox runs its guard there, and the guard refuses the other origin.
    const details = refused.failure.details ?? {}
    if (engine === 'firefox') assert.equal(details['origin'], new URL(site.otherSite).origin, refused.failure.message)
    else assert.deepEqual([details['guard'], details['inputSent']], ['unreached', false], refused.failure.message)
    assert.equal(await frameInput.inputValue(), '', 'the field in the localhost document stayed empty')
  })

  test(`${engine}: a disarm or a verdict that names another arming leaves the guard's own arming as it is, and one that names it ends it (review of phase B, finding 12)`, async (t) => {
    const names = { request: 'retest-test-request', reply: 'retest-test-reply', report: 'retest-test-report' }
    const context = await (await rawBrowserOf(engine)).newContext()
    t.after(() => context.close())
    await context.addInitScript(guardInitSource(names))
    const page = await context.newPage()
    const site = await serveGuardSite(t, { '/': '<!doctype html><meta charset="utf-8"><button id="b">Press</button>' })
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

  test(`${engine}: a verdict read before the browser begins a form's navigation names the address the click submitted it to`, async (t) => {
    const names = { request: 'retest-test-request', reply: 'retest-test-reply', report: 'retest-test-report' }
    const context = await (await rawBrowserOf(engine)).newContext()
    t.after(() => context.close())
    await context.addInitScript(guardInitSource(names))
    const page = await context.newPage()
    const site = await serveGuardSite(t, {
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
    const site = await serveGuardSite(t, {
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
    const main = await serveGuardSite(t, pages)
    const session = await openedGuardSession(t, engine)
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
    const other = await serveGuardSite(t, { '/field': field })
    const site = await serveGuardSite(t, {
      '/field': field,
      '/outer': '<!doctype html><meta charset="utf-8"><iframe id="inner" src="/field" style="width:300px;height:60px"></iframe>',
      '/': `<!doctype html><meta charset="utf-8">${heard}
<iframe id="same" src="/field" style="width:300px;height:60px"></iframe>
<iframe id="other" src="${other.otherSite}/field" style="width:300px;height:60px"></iframe>
<iframe id="outer" src="/outer" style="width:320px;height:80px"></iframe>`,
    })
    const session = await openedGuardSession(t, engine)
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

const stackReader = String.raw`<script>
  Error.prepareStackTrace = (error, frames) => frames.map((frame) => frame.getFunction())
  window.__found = []
  window.__keep = () => { window.__found.push(new Error().stack.filter(Boolean).map(String).join('\n')) }
</script>`

test('chromium: a page that reads the functions on its stack, from a focus listener or a prototype trap, holds no function of the guard and no name of its bridge', async (t) => {
  const site = await serveGuardSite(t, {
    '/focus': `<!doctype html><meta charset="utf-8">${stackReader}<input id="a" data-testid="a"><script>document.getElementById('a').addEventListener('focus', () => window.__keep())</script>`,
    '/trap': String.raw`<!doctype html><meta charset="utf-8">${stackReader}<input id="a" data-testid="a"><script>
      const above = Object.getPrototypeOf(Node.prototype)
      Object.setPrototypeOf(Node.prototype, new Proxy(above, { getPrototypeOf(target) { window.__keep(); return Reflect.getPrototypeOf(target) } }))
    </script>`,
  })
  for (const route of ['/focus', '/trap']) {
    const session = await openedGuardSession(t, 'chromium')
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

// --- Part 2: Network refusals, cross-site frame routes, redirects, console truncation, R1 made-up documents ---

async function openedDriverPage(t: TestContext, engine: WebEngine, baseUrl: string): Promise<WebSession> {
  const browser = await driverRuntimeOf(engine)
  const page = await browser.newPage({ baseUrl }, setupMs)
  t.after(() => page.dispose(closeMs))
  return page
}

type Hearing = { readonly sink: DiagnosticSink; readonly observations: readonly Observation[]; until(holds: (heard: readonly Observation[]) => boolean, what: string): Promise<void> }

function hearing(): Hearing {
  const observations: Observation[] = []
  const waiting = new Set<() => void>()
  const sink: DiagnosticSink = {
    observe: (observation) => {
      observations.push(observation)
      for (const check of [...waiting]) check()
    },
    unreadable: () => undefined,
    lost: () => undefined,
  }
  const until = (holds: (heard: readonly Observation[]) => boolean, what: string): Promise<void> => {
    const held = new Promise<void>((resolve) => {
      const check = (): void => {
        if (!holds(observations)) return
        waiting.delete(check)
        resolve()
      }
      waiting.add(check)
      check()
    })
    return within(held, defaultTimeouts.assertion, `${what}: ${JSON.stringify(observations)}`)
  }
  return { sink, observations, until }
}

const chromiumRefusals: Readonly<Record<AbortReason, string>> = {
  aborted: 'net::ERR_ABORTED',
  accessdenied: 'net::ERR_ACCESS_DENIED',
  addressunreachable: 'net::ERR_ADDRESS_UNREACHABLE',
  blockedbyclient: 'net::ERR_BLOCKED_BY_CLIENT.Inspector',
  blockedbyresponse: 'net::ERR_BLOCKED_BY_RESPONSE',
  connectionaborted: 'net::ERR_CONNECTION_ABORTED',
  connectionclosed: 'net::ERR_CONNECTION_CLOSED',
  connectionfailed: 'net::ERR_CONNECTION_FAILED',
  connectionrefused: 'net::ERR_CONNECTION_REFUSED',
  connectionreset: 'net::ERR_CONNECTION_RESET',
  failed: 'net::ERR_FAILED',
  internetdisconnected: 'net::ERR_INTERNET_DISCONNECTED',
  namenotresolved: 'net::ERR_NAME_NOT_RESOLVED',
  timedout: 'net::ERR_TIMED_OUT',
}
const firefoxRefusals: Readonly<Record<AbortReason, string>> = {
  aborted: 'NS_ERROR_ABORT',
  accessdenied: 'NS_ERROR_PORT_ACCESS_NOT_ALLOWED',
  addressunreachable: 'NS_ERROR_UNKNOWN_HOST',
  blockedbyclient: 'NS_ERROR_FAILURE',
  blockedbyresponse: 'NS_ERROR_FAILURE',
  connectionaborted: 'NS_ERROR_NET_INTERRUPT',
  connectionclosed: 'NS_ERROR_FAILURE',
  connectionfailed: 'NS_ERROR_FAILURE',
  connectionrefused: 'NS_ERROR_CONNECTION_REFUSED',
  connectionreset: 'NS_ERROR_NET_RESET',
  failed: 'NS_ERROR_FAILURE',
  internetdisconnected: 'NS_ERROR_OFFLINE',
  namenotresolved: 'NS_ERROR_UNKNOWN_HOST',
  timedout: 'NS_ERROR_NET_TIMEOUT',
}

function refusalReason(engine: WebEngine, name: AbortReason): string {
  if (engine === 'webkit') return 'Blocked by Web Inspector'
  return (engine === 'firefox' ? firefoxRefusals : chromiumRefusals)[name]
}

const refusalsPage = `<!doctype html><title>Refusals</title><ul data-testid="ended"></ul><p data-testid="status">Fetching</p><script>
  const names = ${JSON.stringify(abortReasons)}
  Promise.all(names.map((name) => fetch('/refused/' + name).then(() => name + ' answered', () => name + ' failed'))).then((ended) => {
    document.querySelector('[data-testid="ended"]').textContent = ended.join(', ')
    document.querySelector('[data-testid="status"]').textContent = 'Done'
  })
</script>`

for (const engine of engines) {
  test(`${engine}: every named refusal fails the page's request, and its record names the route and the engine's own reason`, async (t) => {
    const site = await servePages(t, { '/': refusalsPage })
    const page = await openedDriverPage(t, engine, site.url)
    const { sink, observations } = hearing()
    assert.ok(page.collectDiagnostics !== undefined && page.addRouteIn !== undefined)
    const collection = await page.collectDiagnostics(sink, setupMs)
    t.after(() => collection.stop())
    for (const name of abortReasons) assert.deepEqual(await page.addRouteIn('page', `**/refused/${name}`, { abort: name }, defaultTimeouts.action), { ok: true })
    assertOk(await goto(page, '/'))
    await observeUntil(page, 'status', (seen) => seen.text === 'Done')
    await observeUntil(page, 'ended', (seen) => seen.text === abortReasons.map((name) => `${name} failed`).join(', '))
    const reasons = abortReasons.map((name) => {
      const sent = observations.find((observation) => observation.kind === 'request' && observation.url.endsWith(`/refused/${name}`))
      assert.ok(sent?.kind === 'request', `the request for ${name} was recorded`)
      const failed = observations.find((observation) => observation.kind === 'failed' && observation.key === sent.key)
      assert.ok(failed?.kind === 'failed', `the request for ${name} failed in the records: ${JSON.stringify(observations.filter((observation) => 'key' in observation && observation.key === sent.key))}`)
      assert.equal(failed.route, `'**/refused/${name}'`)
      assert.equal(failed.canceled, undefined, 'a refusal is no cancelled request')
      return [name, failed.reason]
    })
    t.diagnostic(`${engine} refusals: ${reasons.map(([name, reason]) => `${name}: ${reason}`).join('; ')}`)
    assert.deepEqual(reasons, abortReasons.map((name) => [name, refusalReason(engine, name)]))
  })

  test(`${engine}: a frame of another site is answered by the page's routes (C-040)`, async (t) => {
    const site = await servePages(t, { '/': '<!doctype html><title>Outer</title>', '/inner': '<!doctype html><p data-testid="inner">From the server</p>' })
    const other = site.url.replace('127.0.0.1', 'localhost')
    const outer = `<!doctype html><title>Outer</title><iframe src="${other}/inner"></iframe>`
    const page = await openedDriverPage(t, engine, site.url)
    assert.ok(page.addRouteIn !== undefined)
    assert.deepEqual(await page.addRouteIn('page', '**/outer', { contentType: 'text/html', body: outer }, defaultTimeouts.action), { ok: true })
    assert.deepEqual(await page.addRouteIn('page', 'http://localhost:*/inner', { contentType: 'text/html', body: '<!doctype html><p>From the route</p>' }, defaultTimeouts.action), { ok: true })
    const { sink, observations, until } = hearing()
    assert.ok(page.collectDiagnostics !== undefined)
    const collection = await page.collectDiagnostics(sink, setupMs)
    t.after(() => collection.stop())
    assertOk(await goto(page, '/outer'))
    const inner = observations.find((observation) => observation.kind === 'request' && observation.url.startsWith(`${other}/inner`))
    assert.ok(inner?.kind === 'request', 'the frame of another site asked for its document')
    assert.equal(inner.frame, 'child')
    await until((heard) => heard.some((observation) => observation.kind === 'response' && observation.key === inner.key), 'the frame of another site got an answer')
    const answered = observations.find((observation) => observation.kind === 'response' && observation.key === inner.key)
    assert.equal(answered?.kind === 'response' ? answered.route : undefined, "'http://localhost:*/inner'")
  })

  test(engine === 'webkit' ? 'webkit: a made-up redirect is refused by name, since WebKit never follows one' : `${engine}: a made-up redirect is followed by a fetch and by a navigation, each hop recorded in one chain`, async (t) => {
    const site = await servePages(t, {
      '/': `<!doctype html><title>Jumps</title><p data-testid="jump">Not asked</p><script>
        const late = new Promise((resolve) => setTimeout(() => resolve('still waiting'), 4000))
        Promise.race([late, fetch('/jump').then((response) => response.status + ' ' + new URL(response.url).pathname, (error) => 'failed ' + error.message)])
          .then((ended) => { document.querySelector('[data-testid="jump"]').textContent = ended })
      </script>`,
      '/landing': '<!doctype html><title>Landed</title><p data-testid="landed">Landed</p>',
    })
    const page = await openedDriverPage(t, engine, site.url)
    const { sink, observations } = hearing()
    assert.ok(page.collectDiagnostics !== undefined && page.addRouteIn !== undefined)
    const collection = await page.collectDiagnostics(sink, setupMs)
    t.after(() => collection.stop())
    const added = await page.addRouteIn('page', '**/jump', { status: 302, headers: { location: '/landing' } }, defaultTimeouts.action)
    if (engine === 'webkit') {
      assert.deepEqual(added.ok ? undefined : added.failure.details, { capability: 'routes', driver: 'playwright', drives: 'webkit', inputSent: false })
      return
    }
    assert.deepEqual(added, { ok: true })
    assertOk(await goto(page, '/'))
    const fetched = (await observeUntil(page, 'jump', (seen) => seen.text !== 'Not asked', 6000)).text
    const navigated = await goto(page, '/jump')
    const chains = observations.flatMap((observation) => (observation.kind === 'request' || observation.kind === 'response' ? [`${observation.kind} ${observation.key} ${observation.kind === 'request' ? new URL(observation.url).pathname : `${observation.status} ${observation.route ?? ''}`}`] : []))
    t.diagnostic(`${engine} made-up redirect: fetch ${fetched}; goto ${JSON.stringify(navigated)}; ${chains.join(', ')}`)
    assert.equal(fetched, '200 /landing')
    assertOk(navigated)
    assert.equal(navigated.ok && navigated.kind === 'goto' ? navigated.url : undefined, `${site.url}/landing`)
  })

  test(`${engine}: a logged object the engine shortened keeps none of its text, and a value is written whole`, async (t) => {
    const long = `start-${'x7Qm2'.repeat(30)}-end`
    const site = await servePages(t, { '/': `<!doctype html><title>Logs</title><script>console.log('whole', ${JSON.stringify(long)}); console.log('object', { long: ${JSON.stringify(long)}, short: 'kept' })</script>` })
    const page = await openedDriverPage(t, engine, site.url)
    const { sink, observations, until } = hearing()
    assert.ok(page.collectDiagnostics !== undefined)
    const collection = await page.collectDiagnostics(sink, setupMs)
    t.after(() => collection.stop())
    assertOk(await goto(page, '/'))
    await until((heard) => heard.filter((observation) => observation.kind === 'console').length >= 2, 'two messages arrived')
    const texts = observations.flatMap((observation) => (observation.kind === 'console' ? [observation.text] : []))
    t.diagnostic(`${engine} texts: ${JSON.stringify(texts)}`)
    assert.equal(texts[0], `whole ${long}`)
    const object = texts[1] ?? ''
    assert.ok(object.startsWith('object '), object)
    for (let index = 0; index + 10 <= long.length; index += 1) assert.equal(object.includes(long.slice(index, index + 10)) && !object.includes(long), false, `no part of the shortened value is kept: ${object}`)
  })

  test(`${engine}: the routes name each document a made-up response served, and a frame it wrote, and no document whose script one served`, async (t) => {
    const site = await servePages(t, { '/real': '<!doctype html><title>Real</title><p>Real</p>', '/scripted': '<!doctype html><title>Scripted</title><script src="/app.js"></script>' })
    const context = await (await rawBrowserOf(engine)).newContext({ baseURL: site.url })
    t.after(() => context.close())
    const page = await context.newPage()
    const errors: unknown[] = []
    const onListenerError = (error: unknown): void => void errors.push(error)
    const documents = documentsOf(context, onListenerError)
    documents.follow(page)
    const routes = new RouteTable({ interceptor: page, scope: 'page', baseUrl: site.url, onListenerError, onAnswered: (request, mark) => (mark.status === undefined ? undefined : documents.served(request, mark.route)) })
    const bound = <T>(work: Promise<T>): Promise<T> => work
    await page.goto('/real')
    assert.deepEqual(documents.servedIn(page), [], 'a page with no route has no made-up document')
    documents.routed()
    assert.deepEqual(await routes.add('**/made-up', { contentType: 'text/html', body: '<!doctype html><title>Made up</title><iframe srcdoc="<p>Written</p>"></iframe>' }, bound), { ok: true })
    assert.deepEqual(await routes.add('**/app.js', { contentType: 'text/javascript', body: 'document.title = "Ran"' }, bound), { ok: true })
    await page.goto('/made-up')
    const madeUp = documents.servedIn(page).map(({ url, route, frame }) => ({ url, route, main: frame === page.mainFrame() }))
    assert.deepEqual(madeUp.find((document) => document.main), { url: `${site.url}/made-up`, route: "'**/made-up'", main: true })
    assert.deepEqual(madeUp.filter((document) => !document.main).map((document) => document.route), ["'**/made-up'"], 'the frame the made-up document wrote is made up too')
    await page.goto('/scripted')
    assert.equal(await page.title(), 'Ran', 'the made-up script ran')
    assert.deepEqual(documents.servedIn(page), [], 'a document from the server is not made up because one of its scripts was')
    assert.equal((await routes.remove('**/made-up', bound)).ok, true)
    await page.goto('/real')
    assert.deepEqual(documents.servedIn(page), [], 'a real document after a made-up one is not made up')
    assert.deepEqual(errors, [])
  })

  test(`${engine}: a secret is refused by name in a document a route served, and typed into a document from the server whose fetch a route answered (R1)`, async (t) => {
    const secretCanary = 'CANARY-b4-6f1d'
    const real = `<!doctype html><title>Real</title><input data-testid="field"><p data-testid="data">Asking</p><script>fetch('/api/data').then((response) => response.text()).then((text) => { document.querySelector('[data-testid="data"]').textContent = text })</script>`
    const site = await servePages(t, { '/real': real })
    const page = await openedDriverPage(t, engine, site.url)
    assert.ok(page.addRouteIn !== undefined)
    assert.deepEqual(await page.addRouteIn('page', '**/made-up', { contentType: 'text/html', body: '<!doctype html><title>Made up</title><input data-testid="field">' }, defaultTimeouts.action), { ok: true })
    assert.deepEqual(await page.addRouteIn('page', '**/api/data', { body: 'made-up data' }, defaultTimeouts.action), { ok: true })
    const secretFill = { kind: 'fill' as const, locator: { by: 'testId' as const, value: 'field' }, value: secretCanary, secret: 'password', allowedOrigins: [site.url] }

    assertOk(await goto(page, '/made-up'))
    const refused = await sendAction(page, secretFill, defaultTimeouts.action)
    assert.equal(refused.ok, false, 'the secret is not typed into a made-up document')
    assert.deepEqual(refused.ok ? undefined : [refused.failure.class, refused.failure.details], ['not_actionable', { rule: 'R1', check: 'made-up-reader', reader: 'field', address: `${site.url}/made-up`, inputSent: false }])
    assert.match(refused.ok ? '' : refused.failure.message, /^Refused: R1 secret-stays-out\nCould not fill getByTestId\('field'\) with \{\{password\}\}: the field's own document at http:\/\/127\.0\.0\.1:\d+\/made-up shows a made-up response/)
    assert.doesNotMatch(refused.ok ? '' : refused.failure.message, new RegExp(secretCanary))
    assert.equal((await observeUntil(page, 'field', () => true)).value, '', 'nothing was typed')

    assertOk(await goto(page, '/real'))
    await observeUntil(page, 'data', (seen) => seen.text === 'made-up data')
    assertOk(await page.execute(secretFill, defaultTimeouts.action))
    assert.equal((await observeUntil(page, 'field', () => true)).value, secretCanary, 'the secret is typed into the document from the server')
  })
}

test("chromium: a service worker's line and request are recorded once, for the page, and not again for its popup", async (t) => {
  const pages: Record<string, { type: string; body: string }> = {
    '/': { type: 'text/html', body: `<!doctype html><title>Worker</title><p data-testid="status">waiting</p>
<button data-testid="open" onclick="window.open('/popup')">Open</button><button data-testid="ping">Ping</button>
<script>let pings = 0
document.querySelector('[data-testid=ping]').addEventListener('click', () => { pings += 1; const ping = 'ping ' + pings; navigator.serviceWorker.ready.then((registration) => registration.active.postMessage(ping)) })
navigator.serviceWorker.register('/worker.js').then(() => navigator.serviceWorker.ready).then(() => { document.querySelector('[data-testid=status]').textContent = 'ready' })</script>` },
    '/worker.js': { type: 'text/javascript', body: "self.addEventListener('message', (event) => { console.log('worker line ' + event.data); fetch('/from-worker?' + encodeURIComponent(event.data)) })" },
    '/from-worker': { type: 'text/plain', body: 'fetched' },
    '/popup': { type: 'text/html', body: '<!doctype html><title>Popup</title><p>Popup</p>' },
  }
  const server = createServer((request, response) => {
    const page = pages[(request.url ?? '/').split('?')[0] ?? '/']
    response.writeHead(page === undefined ? 404 : 200, { 'content-type': page?.type ?? 'text/plain', 'cache-control': 'no-store' })
    response.end(page?.body ?? 'Not found')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  const page = await openedDriverPage(t, 'chromium', `http://127.0.0.1:${address.port}`)
  const opener = hearing()
  await page.collectDiagnostics?.(opener.sink, defaultTimeouts.action)
  assertOk(await goto(page, '/'))
  await observeUntil(page, 'status', (seen) => seen.text === 'ready')
  assert.ok(page.armPopup !== undefined)
  const arming = await page.armPopup({ timeoutMs: defaultTimeouts.action, setupMs })
  assert.ok(arming.ok, JSON.stringify(arming))
  const clicked = page.execute({ kind: 'click', locator: { by: 'testId', value: 'open' } }, defaultTimeouts.action)
  const waited = await within(arming.opened, defaultTimeouts.action, 'no popup was handed over')
  assert.ok(waited.ok, JSON.stringify(waited))
  assertOk(await clicked)
  const popup = hearing()
  await waited.popup.page.collectDiagnostics?.(popup.sink, defaultTimeouts.action)
  assertOk(await page.execute({ kind: 'click', locator: { by: 'testId', value: 'ping' } }, defaultTimeouts.action))
  const lines = (observations: readonly Observation[]): string[] => observations.flatMap((observation) => (observation.kind === 'console' && observation.text.startsWith('worker line') ? [observation.text] : []))
  await opener.until((heard) => lines(heard).length > 0, "the page's records hold the worker's line")
  await delay(500)
  const shown = (observations: readonly Observation[]): string => JSON.stringify(observations.filter((observation) => observation.kind === 'console' && observation.text.startsWith('worker line')))
  t.diagnostic(`the page's records: ${shown(opener.observations)}; the popup's: ${shown(popup.observations)}`)
  assert.deepEqual(lines(opener.observations), [...new Set(lines(opener.observations))], "the page's records hold each of the worker's lines once")
  assert.deepEqual(lines(popup.observations), [], "the popup's records do not hold them again")
  const fetched = (observations: readonly Observation[]): number => observations.filter((observation) => observation.kind === 'request' && observation.url.includes('/from-worker')).length
  assert.equal(fetched(opener.observations), lines(opener.observations).length, "the page's records hold each of the worker's requests once")
  assert.equal(fetched(popup.observations), 0, "the popup's records do not hold them again")
  await waited.popup.page.dispose(closeMs)
})

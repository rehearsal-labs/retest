import type { TestContext } from 'node:test'
import type { TaskApp } from '../../fixtures/task-app/server.ts'
import type { OwnedBrowser, OwnedPage, ResolvedInputFiles, SessionIdentity } from '../../src/driver/contract.ts'
import type { DiagnosticRecord, DiagnosticsSummary } from '../../src/protocol/diagnostics.ts'
import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import type { FinishedRun } from './cli-harness.ts'
import type { TestEngine } from './engines.ts'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { HELD_IMAGE_MS, READS_TITLE } from '../../fixtures/task-app/reads-page.ts'
import { leftOutMembers, leftOutMessage } from '../../src/api/left-out.ts'
import { parseArtifact } from '../../src/diagnostics/artifact.ts'
import { AttemptDiagnostics } from '../../src/diagnostics/attempt.ts'
import { defaultDiagnosticsPolicy } from '../../src/diagnostics/policy.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { Redactor } from '../../src/runner/redactor.ts'
import { assertOk, byTestId, byText, click, failureOf, fill, goto, observe, observeUntil, openApp, openPage, scratchFolder, servePages, setupMs, sharedBrowser } from './browser-harness.ts'
import { budgets, configSource, eventsOf, filesHolding, runProject, runRetest, testNamed, textHolds, writeProject } from './cli-harness.ts'
import { engineUnderTest } from './engines.ts'

// Playwright driver finders, hostile isolated-world reads, surface-row contracts, navigation/page reads,
// and expect checks. Direct driver tests share one Chromium browser; runner/check suites run on Chromium
// (cross-engine parity is covered by conformance-{chrome,firefox,webkit}.test.ts).

const browser = sharedBrowser()

// --- Hostile finders & isolated world ---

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

const hostileLies = String.raw`<script>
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
    const clicked = failureOf(await page.execute({ kind: 'click', locator: { by: 'css', selector } }, defaultTimeouts.action))
    assert.equal(clicked.class, 'usage', selector)
  }
  assert.equal((await observe(page, { by: 'css', selector: 'p:not(:has(span))' })).count, 1)
  assert.equal((await observe(page, { by: 'css', selector: '[data-x=":visible"], p' })).count, 1)
})

test('a page that makes every getter and function a look could use lie changes no field of the look', async (t) => {
  const page = await hostilePage(
    t,
    `<p data-testid="note">Real note</p>
    <input data-testid="name" value="Real name">
    <input type="checkbox" data-testid="agree" checked>
    <button data-testid="send" disabled>Send</button>
    <p data-testid="gone" style="display: none">Hidden note</p>
    <ul data-testid="list"><li>One</li><li>Two</li></ul>
    ${hostileLies}`,
  )
  const note = await observe(page, byTestId('note'))
  assert.deepEqual([note.count, note.text, note.visible, note.value, note.checked, note.enabled], [1, 'Real note', true, null, null, true])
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

// --- Surface rows (bucket C) ---

async function surfacePageOf(t: TestContext, body: string, others: Readonly<Record<string, string>> = {}): Promise<OwnedPage> {
  const site = await servePages(t, { '/': `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">${body}`, ...others })
  const page = await openPage(t, browser(), site.url)
  assertOk(await goto(page, '/'))
  return page
}

test('C-005: getByText finds a submit input by its value and a button by its text, and each takes its click', async (t) => {
  const page = await surfacePageOf(
    t,
    `<form onsubmit="event.preventDefault(); document.querySelector('[data-testid=done]').textContent = 'sent'"><input type="submit" value="Send order"></form>
<button onclick="document.querySelector('[data-testid=done]').textContent = 'saved'">Save draft</button><p data-testid="done"></p>`,
  )
  assert.equal((await observe(page, byText('Send order'))).count, 1, 'the submit input is found by its value')
  assertOk(await click(page, byText('Send order')))
  assert.equal((await observe(page, 'done')).text, 'sent')
  assert.equal((await observe(page, byText('Save draft'))).count, 1, 'the button is found by its text')
  assertOk(await click(page, byText('Save draft')))
  assert.equal((await observe(page, 'done')).text, 'saved')
})

test('C-011: a click on an element marked aria-disabled is not sent, and fails as not ready once its time is up', async (t) => {
  const page = await surfacePageOf(t, `<button data-testid="pay" aria-disabled="true" onclick="document.querySelector('[data-testid=done]').textContent = 'clicked'">Pay</button><p data-testid="done"></p>`)
  const failure = failureOf(await click(page, 'pay', 1000))
  assert.equal(failure.class, 'not_actionable', JSON.stringify(failure))
  assert.equal(failure.details?.['check'], 'enabled', JSON.stringify(failure))
  assert.equal((await observe(page, 'done')).text, '', 'the page heard no click')
})

test('C-012: fill refuses a text box marked aria-readonly and types nothing, and fills the same box unmarked', async (t) => {
  const page = await surfacePageOf(
    t,
    `<div data-testid="kept" role="textbox" contenteditable="true" aria-readonly="true">kept</div>
<div data-testid="open" role="textbox" contenteditable="true"></div>`,
  )
  const failure = failureOf(await fill(page, 'kept', 'changed', 1000))
  assert.equal(failure.class, 'not_actionable', JSON.stringify(failure))
  assert.equal(failure.details?.['check'], 'editable', JSON.stringify(failure))
  assert.equal((await observe(page, 'kept')).text, 'kept', 'nothing was typed into the read-only box')
  assertOk(await fill(page, 'open', 'written'))
  assert.equal((await observe(page, 'open')).text, 'written')
})

test('C-013: fill types into a field that never stops moving and one far below, and a disabled field ends not_actionable with no rule', async (t) => {
  const page = await surfacePageOf(
    t,
    `<style>@keyframes slide { from { transform: translateX(0) } to { transform: translateX(160px) } } .moving { animation: slide 0.3s linear infinite alternate }</style>
<input data-testid="moving" class="moving"><div style="height: 4000px"></div><input data-testid="below"><input data-testid="off" disabled>`,
  )
  assertOk(await fill(page, 'moving', 'typed while it moved', 3000))
  assert.equal((await observe(page, 'moving')).value, 'typed while it moved')
  assertOk(await fill(page, 'below', 'far down'))
  assert.equal((await observe(page, 'below')).value, 'far down')
  const failure = failureOf(await fill(page, 'off', 'never', 1000))
  assert.equal(failure.class, 'not_actionable', JSON.stringify(failure))
  assert.equal(failure.details?.['rule'], undefined, `D151: a disabled field's wait is no rule's refusal: ${JSON.stringify(failure)}`)
  assert.equal((await observe(page, 'off')).value, '')
})

test('C-015: a fill arrives as one input with the whole text and no key, capitals and signs included', async (t) => {
  const page = await surfacePageOf(
    t,
    `<input data-testid="name"><p data-testid="heard"></p><script>
  const heard = []
  const field = document.querySelector('[data-testid="name"]')
  for (const type of ['keydown', 'keypress', 'keyup', 'input']) {
    field.addEventListener(type, (event) => {
      heard.push(type === 'input' ? 'input:' + field.value : type + ':' + event.key)
      document.querySelector('[data-testid="heard"]').textContent = heard.join(' | ')
    })
  }
</script>`,
  )
  assertOk(await fill(page, 'name', 'Ada Lovelace & Co. #1!'))
  assert.equal((await observe(page, 'name')).value, 'Ada Lovelace & Co. #1!')
  assert.equal((await observe(page, 'heard')).text, 'input:Ada Lovelace & Co. #1!', 'one input with the whole text, and no key event')
})

test('C-037: setInputFiles gives an input inside a frame its file, and the frame hears the change', async (t) => {
  const path = join(await scratchFolder(t), 'report.txt')
  writeFileSync(path, 'twelve bytes')
  const inner = `<!doctype html><input type="file" data-testid="upload"><p data-testid="heard"></p><script>
  document.querySelector('[data-testid="upload"]').addEventListener('change', (event) => {
    const [file] = event.target.files
    document.querySelector('[data-testid="heard"]').textContent = file.name + ' ' + file.size
  })
</script>`
  const page = await surfacePageOf(t, '<iframe data-testid="frame" src="/inner" style="width: 400px; height: 200px"></iframe>', { '/inner': inner })
  const inFrame = (value: string): LocatorRecipe => ({ by: 'testId', value, frame: [{ by: 'testId', value: 'frame' }] })
  const command: ResolvedInputFiles = { kind: 'setInputFiles', locator: inFrame('upload'), files: [{ path, folder: '/' }], paths: [path], mimeTypes: [null] }
  const result = await page.execute(command, defaultTimeouts.action)
  assert.ok(result.ok && result.kind === 'setInputFiles', JSON.stringify(result))
  assert.deepEqual(result.files, [{ name: 'report.txt', size: 12, type: 'text/plain' }])
  assert.equal((await observe(page, inFrame('heard'))).text, 'report.txt 12')
})

type Captured = { readonly records: readonly DiagnosticRecord[]; readonly summary: DiagnosticsSummary }

function surfaceSessionOf(owned: OwnedBrowser): SessionIdentity {
  return {
    sessionId: 'rows:page',
    owner: { runId: 'rows', testId: 'tests/integration/driver-playwright-finders-reads.test.ts > diagnostics', attemptId: 'rows', app: 'page' },
    runtime: { kind: 'web', engine: engineUnderTest().name, product: owned.product, version: owned.version, executablePath: owned.executablePath, processIds: [owned.pid] },
  }
}

async function capturedSurface(t: TestContext, body: string, others: Readonly<Record<string, string>>, until: (page: OwnedPage) => Promise<unknown>): Promise<Captured> {
  const site = await servePages(t, { '/': `<!doctype html><meta charset="utf-8">${body}`, ...others })
  const owned = browser()
  const page = await openPage(t, owned, site.url)
  const written: { path: string; text: string }[] = []
  const diagnostics = new AttemptDiagnostics({
    policy: defaultDiagnosticsPolicy,
    redactor: new Redactor(),
    writeArtifact: (path, bytes) => void written.push({ path, text: Buffer.from(bytes).toString('utf8') }),
    emit: () => undefined,
    testId: 'tests/integration/driver-playwright-finders-reads.test.ts > diagnostics',
    attemptId: 'rows',
    variant: undefined,
    named: false,
  })
  await diagnostics.start([{ app: 'page', page, session: surfaceSessionOf(owned) }], setupMs)
  assertOk(await goto(page, '/'))
  await until(page)
  const { summaries } = diagnostics.finish('attempt_ended')
  const [summary] = summaries
  assert.ok(summary !== undefined, 'the capture has a summary')
  const records = written.flatMap(({ path, text }) => {
    const reading = parseArtifact(text, path)
    assert.ok(reading.ok, reading.ok ? '' : reading.problem)
    return reading.lines.filter((line): line is DiagnosticRecord => line.type !== 'capture.started' && line.type !== 'capture.finished')
  })
  return { records, summary }
}

const surfaceFetching = `<p data-testid="done"></p><script>
  Promise.all([fetch('/data').then((response) => response.text()), fetch('/missing').then((response) => response.status)])
    .then(() => { document.querySelector('[data-testid="done"]').textContent = 'fetched' })
</script>`

test('C-104: a response record names no protocol and no cache, which Playwright does not give', async (t) => {
  const { records } = await capturedSurface(t, surfaceFetching, { '/data': 'data' }, (page) => observeUntil(page, 'done', (seen) => seen.text === 'fetched'))
  const responses = records.filter((record) => record.type === 'network.response')
  assert.ok(responses.length >= 3, `the page, its data and the missing path answered: ${JSON.stringify(responses)}`)
  for (const response of responses) {
    assert.equal(Object.hasOwn(response, 'protocol'), false, `no protocol: ${JSON.stringify(response)}`)
    assert.equal(Object.hasOwn(response, 'cache'), false, `no cache: ${JSON.stringify(response)}`)
  }
})

test("C-106: a finished request carries no transferred bytes rather than zero, and its duration from Playwright's timing", async (t) => {
  const { records } = await capturedSurface(t, surfaceFetching, { '/data': 'data' }, (page) => observeUntil(page, 'done', (seen) => seen.text === 'fetched'))
  const finished = records.filter((record) => record.type === 'network.finished')
  assert.ok(finished.length > 0, `requests finished: ${JSON.stringify(records)}`)
  for (const record of finished) {
    assert.equal(Object.hasOwn(record, 'transferredBytes'), false, `no transferred bytes: ${JSON.stringify(record)}`)
    const duration = Reflect.get(record, 'durationMs')
    assert.ok(duration === undefined || (typeof duration === 'number' && duration >= 0), `a duration is measured or left out: ${JSON.stringify(record)}`)
  }
  assert.ok(finished.some((record) => typeof Reflect.get(record, 'durationMs') === 'number'), 'Playwright timed at least one request')
})

test('C-105: a rejection the page handles later counts as a runtime error, and nothing is marked handled later', async (t) => {
  const page = `<p data-testid="done"></p><script>
  const later = Promise.reject(new Error('rejected first, handled later'))
  setTimeout(() => {
    later.catch(() => undefined)
    document.querySelector('[data-testid="done"]').textContent = 'handled'
  }, 300)
</script>`
  const { records, summary } = await capturedSurface(t, page, {}, (opened) => observeUntil(opened, 'done', (seen) => seen.text === 'handled'))
  const errors = records.filter((record) => record.type === 'runtime_error')
  assert.equal(errors.length, 1, JSON.stringify(errors))
  const [error] = errors
  assert.ok(error !== undefined && error.type === 'runtime_error')
  assert.equal(error.kind, engineUnderTest().name === 'webkit' ? 'unhandled_rejection' : 'uncaught')
  assert.match(error.message.text, /rejected first, handled later/)
  assert.equal(Object.hasOwn(error, 'handledLater'), false, 'no error is marked handledLater')
  const consoleCapture = summary.console
  assert.ok(consoleCapture.state === 'complete' || consoleCapture.state === 'partial', JSON.stringify(consoleCapture))
  assert.deepEqual([consoleCapture.runtimeErrors, consoleCapture.handledLater], [1, 0])
})

const ownUserAgent: Readonly<Record<'chromium' | 'firefox' | 'webkit', RegExp>> = { chromium: /Chrome\/\d+/, firefox: /\bFirefox\/\d+/, webkit: /\bAppleWebKit\/\d+/ }

test("C-083: browser.started names the product, version, build and user agent read from the browser, and the browser's process", async (t) => {
  const engine = engineUnderTest().name
  const app = await openApp(t)
  const root = await writeProject(t, { 'tests/open.retest.ts': "import { test } from '@rehearsal-labs/retest'\n\ntest('opens', async ({ page }) => {\n  await page.goto('/')\n})\n" })
  const run = await runRetest(t, { files: ['tests/open.retest.ts'], cwd: root, baseUrl: app.url, timeouts: budgets(), args: ['--no-strict'] })
  assert.equal(run.exit.code, 0, run.stderr)
  const started = eventsOf(run.events, 'browser.started')
  assert.equal(started.length, 1, JSON.stringify(started))
  const [record] = started
  assert.ok(record !== undefined)
  assert.equal(record.engine, engine)
  assert.match(record.version, /^\d+(\.\d+)+/, 'the version Playwright read')
  assert.ok(record.product.length > 0 && !record.product.includes('/'), `a product name without its version: ${record.product}`)
  assert.match(record.userAgent, ownUserAgent[engine], 'the user agent the browser gave')
  if (engine === 'chromium') assert.match(record.build ?? '', /^@?[0-9a-f]{7,}$/, "Chromium's source revision")
  else assert.equal(record.build, undefined)
  assert.ok(Number.isInteger(record.pid) && record.pid > 0, `the browser's process id: ${record.pid}`)
})

test("C-071: a run records the page an action went to, a baseline's scale, a failure picture's source and the capture's engine", async (t) => {
  const engine = engineUnderTest().name
  const site = await servePages(t, {
    '/': '<!doctype html><title>First page</title><a data-testid="go" href="/second">Go on</a>',
    '/second': '<!doctype html><title>Second page</title><h1 data-testid="heading">Second</h1>',
  })
  const root = await writeProject(t, {
    'tests/records.retest.ts': `import { expect, test } from '@rehearsal-labs/retest'

test('records', async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('go').click()
  await expect(page.getByTestId('heading')).toHaveText('Second')
  await expect(page).toHaveScreenshot('second')
  await expect(page.getByTestId('heading')).toHaveText('Third', { timeout: 500 }) // the check is meant to fail, for a failure picture
})
`,
  })
  const run = await runRetest(t, { files: ['tests/records.retest.ts'], cwd: root, baseUrl: site.url, timeouts: budgets(), args: ['--update-screenshots'] })
  assert.equal(run.exit.code, 1, run.stderr)
  const actions = eventsOf(run.events, 'action.completed')
  const clicked = actions.find((event) => event.command === 'click')
  assert.deepEqual([clicked?.pageUrl, clicked?.pageTitle], [`${site.url}/`, 'First page'], 'the page the click went to')
  const opened = eventsOf(run.events, 'navigation').map((event) => [event.url, event.title])
  assert.ok(opened.some(([url, title]) => url === `${site.url}/second` && title === 'Second page'), `the page the click opened: ${JSON.stringify(opened)}`)
  const [baseline, ...others] = eventsOf(run.events, 'baseline.written')
  assert.deepEqual([baseline?.scale, others.length], [1, 0], "the baseline's scale, a page at its own size")
  const picture = eventsOf(run.events, 'evidence.captured').find((event) => event.kind === 'screenshot' && event.reason === 'failure')
  assert.equal(picture?.source, engine, "the failure picture's source")
  assert.equal(testNamed(run, 'records').diagnostics?.[0]?.scope?.engine, engine, "the capture's engine")
})

// --- Navigation & page reads (C-065 to C-070b, Chromium) ---

const cardSecret = 'card-4242-value'
const querySecret = 'query-7Q-secret'

const readNames = {
  address: 'page.url() gives the whole address at once, and follows a new query',
  secretAddress: 'page.url() hides a secret the page put in its address',
  title: 'page.title() gives the whole title',
  commit: 'goto waits for the commit alone when the test asks',
  referer: 'goto sends the Referer the test gives',
  missing: 'a navigation to a 404 page passes, and its event records the status',
  noEntry: 'goBack with no earlier entry stays where it is and passes',
  reads: 'each read gives what the page holds',
  valueOnly: 'a test whose only check is of a read value passes with R2 warning',
  ambiguous: 'a read that waits for one element fails at once on several',
  notFound: 'a read that finds no element fails when its time runs out',
  notHtml: 'innerText() of an element that is not HTML fails',
  password: 'inputValue() of a password field is refused under R1',
  secretField: 'inputValue() of a field a secret was typed into is refused under R1, whatever the page made of it',
  secretCheck: 'a value check on a field a secret was typed into judges its value and writes neither form of the secret',
  waits: 'waitFor, waitForURL, waitForLoadState and waitForTimeout wait in the runner',
  waitHidden: 'waitFor hidden fails when the element stays visible',
  later: 'waitForURL waits for an address the page changes a while later, so a check of it right after passes',
  notWaited: 'a check of an address the page changes a while later, made right after the click, fails without the wait',
  predicate: 'waitForURL refuses a function by name',
  clearFocus: 'clear, focus, blur and scrollIntoViewIfNeeded act as a person would',
  focusHidden: 'focus on a hidden element is refused under R7',
  focusCovered: 'focus on a covered element is refused under R7',
  focusPlain: 'focus on an element that cannot take the focus fails',
  content: 'page.content() is refused by name',
  ariaSnapshot: 'locator.ariaSnapshot() is refused by name',
} as const

function readsTestSource(app: TaskApp): string {
  return `import { expect, secret, test } from '@rehearsal-labs/retest'

const base = ${JSON.stringify(app.url)}

test(${JSON.stringify(readNames.address)}, async ({ page }) => {
  await page.goto('/reads/next?page=2&token=open-token')
  expect(page.url()).toBe(base + '/reads/next?page=2&token=open-token')
  await page.getByTestId('move').click()
  await expect(page.getByTestId('moved')).toHaveText('Moved')
  expect(page.url()).toBe(base + '/reads/next?page=3#moved')
  expect(await page.url()).toBe(base + '/reads/next?page=3#moved')
})

test(${JSON.stringify(readNames.secretAddress)}, async ({ page }) => {
  await page.goto('/reads/secrets')
  await page.getByLabel('Query').fill(secret('query'))
  await page.getByRole('button', { name: 'Search' }).click()
  await expect(page.getByTestId('heading')).toHaveText('Next')
  expect(page.url()).toBe(base + '/reads/next?q={{query}}')
})

test(${JSON.stringify(readNames.title)}, async ({ page }) => {
  await page.goto('/reads')
  expect(await page.title()).toBe(${JSON.stringify(READS_TITLE)})
  await expect(page).toHaveTitle(${JSON.stringify(READS_TITLE)})
})

test(${JSON.stringify(readNames.commit)}, async ({ page }) => {
  await page.goto('/reads/slow', { waitUntil: 'commit' })
  await page.waitForLoadState('load')
  await page.goto('/reads/slow')
  await expect(page.getByTestId('slow')).toHaveText('Slow page')
})

test(${JSON.stringify(readNames.referer)}, async ({ page }) => {
  await page.goto('/reads/referer', { referer: 'https://example.com/from' })
  await expect(page.getByTestId('referer')).toHaveText('https://example.com/from')
})

test(${JSON.stringify(readNames.missing)}, async ({ page }) => {
  await page.goto('/reads/missing')
  await expect(page.getByTestId('missing')).toHaveText('Not here')
})

test(${JSON.stringify(readNames.noEntry)}, async ({ page }) => {
  await page.goBack()
  await page.goto('/reads/next')
  await expect(page.getByTestId('heading')).toHaveText('Next')
})

test(${JSON.stringify(readNames.reads)}, async ({ page }) => {
  await page.goto('/reads')
  const mixed = page.getByTestId('mixed')
  expect(await mixed.textContent()).toBe("Shown hidden/* a script's text */")
  expect(await mixed.innerText()).toBe('Shown')
  expect(await page.getByTestId('email-label').inputValue()).toBe('ada@tasks.example')
  expect(await page.getByTestId('name').inputValue()).toBe('Ada')
  expect(await page.getByTestId('docs').getAttribute('href')).toBe('/reads/next?page=2')
  expect(await page.getByTestId('docs').getAttribute('target')).toBe(null)
  expect(await page.getByRole('listitem').count()).toBe(3)
  expect(await page.getByRole('listitem').allTextContents()).toEqual(['Milk', 'Bread', 'Eggs'])
  const items = await page.getByRole('listitem').all()
  expect(items.length).toBe(3)
  await expect(items[1]!).toHaveText('Bread')
  expect(await page.getByTestId('off').isEnabled()).toBe(false)
  expect(await page.getByTestId('agree').isChecked()).toBe(true)
  expect(await page.getByTestId('status').isVisible()).toBe(true)
  expect(await page.getByTestId('nothing-here').isVisible()).toBe(false)
  expect(await page.getByTestId('box').boundingBox()).toEqual({ x: 10, y: 20, width: 100, height: 50 })
  await expect(page.getByTestId('status')).toHaveText('Saved')
})

test(${JSON.stringify(readNames.valueOnly)}, async ({ page }) => {
  await page.goto('/reads')
  expect(await page.getByTestId('status').textContent()).toBe('Saved')
})

test(${JSON.stringify(readNames.ambiguous)}, async ({ page }) => {
  await page.goto('/reads')
  await page.getByRole('listitem').textContent()
})

test(${JSON.stringify(readNames.notFound)}, async ({ page }) => {
  await page.goto('/reads')
  await page.getByTestId('nothing-here').textContent({ timeout: 500 })
})

test(${JSON.stringify(readNames.notHtml)}, async ({ page }) => {
  await page.goto('/reads')
  await page.getByTestId('drawing').innerText()
})

test(${JSON.stringify(readNames.password)}, async ({ page }) => {
  await page.goto('/reads')
  await page.getByTestId('password').inputValue()
})

test(${JSON.stringify(readNames.secretField)}, async ({ page }) => {
  await page.goto('/reads/secrets')
  await page.getByLabel('Card').fill(secret('card'))
  await page.getByLabel('Query').focus()
  await page.getByLabel('Card').inputValue()
})

test(${JSON.stringify(readNames.secretCheck)}, async ({ page }) => {
  await page.goto('/reads/secrets')
  await expect(page.getByLabel('Password')).toHaveValue('')
  await page.getByLabel('Card').fill(secret('card'))
  await expect(page.getByLabel('Card')).toHaveValue('{{card}}')
  await page.getByLabel('Query').focus()
  await expect(page.getByLabel('Card')).toHaveValue('wrong', { timeout: 500 })
})

test(${JSON.stringify(readNames.waits)}, async ({ page }) => {
  await page.goto('/reads')
  await page.getByTestId('later').waitFor()
  await page.getByTestId('spinner').waitFor({ state: 'detached' })
  await page.waitForTimeout(50)
  await page.getByTestId('docs').click()
  await page.waitForURL('**/reads/next?page=2')
  await page.getByTestId('move').click()
  await page.waitForURL(/page=3#moved$/, { waitUntil: 'domcontentloaded' })
  await page.waitForLoadState('networkidle')
  await expect(page.getByTestId('moved')).toHaveText('Moved')
})

test(${JSON.stringify(readNames.later)}, async ({ page }) => {
  await page.goto('/reads/later')
  await page.getByTestId('later').click()
  await page.waitForURL(/\\?done=1$/)
  expect(page.url()).toMatch(/\\?done=1$/)
})

test(${JSON.stringify(readNames.notWaited)}, async ({ page }) => {
  await page.goto('/reads/later')
  await page.getByTestId('later').click()
  expect(page.url()).toMatch(/\\?done=1$/)
})

test(${JSON.stringify(readNames.waitHidden)}, async ({ page }) => {
  await page.goto('/reads')
  await page.getByTestId('status').waitFor({ state: 'hidden', timeout: 500 })
})

test(${JSON.stringify(readNames.predicate)}, async ({ page }) => {
  await page.goto('/reads')
  await page.waitForURL((url) => url.pathname === '/reads')
})

test(${JSON.stringify(readNames.clearFocus)}, async ({ page }) => {
  await page.goto('/reads')
  await page.getByTestId('search').clear()
  await expect(page.getByTestId('search')).toHaveValue('')
  await page.getByTestId('title').focus()
  await page.getByTestId('title').blur()
  await expect(page.getByTestId('heard')).toHaveText('search= title-focus title-blur')
  await page.getByTestId('far').scrollIntoViewIfNeeded()
  await expect(page.getByTestId('heard')).toHaveText('search= title-focus title-blur scrolled')
})

test(${JSON.stringify(readNames.focusHidden)}, async ({ page }) => {
  await page.goto('/reads')
  await page.getByTestId('hidden-field').focus({ timeout: 500 })
})

test(${JSON.stringify(readNames.focusCovered)}, async ({ page }) => {
  await page.goto('/reads')
  await page.getByTestId('covered').focus({ timeout: 500 })
})

test(${JSON.stringify(readNames.focusPlain)}, async ({ page }) => {
  await page.goto('/reads')
  await page.getByTestId('plain').focus({ timeout: 500 })
})

test(${JSON.stringify(readNames.content)}, async ({ page }) => {
  await page.goto('/reads')
  page.content()
})

test(${JSON.stringify(readNames.ariaSnapshot)}, async ({ page }) => {
  await page.goto('/reads')
  page.getByTestId('status').ariaSnapshot()
})
`
}

type TestEnding = { status: string; durationMs: number; class?: string; message?: string; details?: Readonly<Record<string, unknown>> }

function endingOf(finished: FinishedRun, name: string): TestEnding {
  const result = testNamed(finished, name)
  const failed = result.failure
  return {
    status: result.status,
    durationMs: result.durationMs,
    ...(failed === undefined ? {} : { class: failed.class, message: failed.message, ...(failed.details === undefined ? {} : { details: failed.details }) }),
  }
}

function testIdOf(finished: FinishedRun, name: string): string {
  return testNamed(finished, name).testId
}

test('navigation and page reads on the Playwright driver', async (t) => {
  const engine: TestEngine = engineUnderTest()
  const app = await openApp(t)
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: ${engine.target(`baseUrl: ${JSON.stringify(app.url)}`)} }, secrets: { card: env('RETEST_D6_CARD'), query: env('RETEST_D6_QUERY') } }`),
    'tests/reads.retest.ts': readsTestSource(app),
  })
  const finished = await runProject(t, root, { env: { ...engine.environment, RETEST_D6_CARD: cardSecret, RETEST_D6_QUERY: querySecret } })
  assert.equal(finished.exit.code, 1, finished.stderr)

  for (const name of [readNames.address, readNames.secretAddress, readNames.title, readNames.commit, readNames.referer, readNames.missing, readNames.noEntry, readNames.reads, readNames.waits, readNames.clearFocus]) {
    const ended = endingOf(finished, name)
    assert.deepEqual({ status: ended.status, class: ended.class, message: ended.message }, { status: 'passed', class: undefined, message: undefined }, name)
    assert.equal(testNamed(finished, name).warning, undefined, `${name} checked the page`)
  }

  const gotos = eventsOf(finished.events, 'action.completed').filter((event) => event.testId === testIdOf(finished, readNames.commit) && event.command === 'goto')
  assert.deepEqual(gotos.map((event) => event.waitUntil), ['commit', undefined])
  const [committed, loaded] = gotos
  assert.ok(committed !== undefined && committed.durationMs < HELD_IMAGE_MS, `the goto that waited for the commit took ${committed?.durationMs} ms`)
  assert.ok(loaded !== undefined && loaded.durationMs >= HELD_IMAGE_MS - 100, `the goto that waited for load took ${loaded?.durationMs} ms`)
  const referred = eventsOf(finished.events, 'action.completed').find((event) => event.testId === testIdOf(finished, readNames.referer) && event.command === 'goto')
  assert.equal(referred?.referer, 'https://example.com/from')
  const missing = eventsOf(finished.events, 'navigation').filter((event) => event.testId === testIdOf(finished, readNames.missing))
  assert.deepEqual(missing.map((event) => event.status), [404])
  const back = eventsOf(finished.events, 'action.completed').find((event) => event.testId === testIdOf(finished, readNames.noEntry) && event.command === 'goBack')
  assert.equal(back?.stayed, true, 'the step records that goBack stayed where it was')

  const titled = eventsOf(finished.events, 'navigation').find((event) => event.testId === testIdOf(finished, readNames.title))
  assert.equal(titled?.title, READS_TITLE.slice(0, 300).trimEnd())

  const looks = eventsOf(finished.events, 'observation').filter((event) => event.testId === testIdOf(finished, readNames.reads))
  assert.ok(looks.some((look) => look.observed.read?.textContent?.text === "Shown hidden/* a script's text */"), 'the textContent read is recorded')
  assert.ok(looks.some((look) => look.observed.read?.box?.width === 100), 'the boundingBox read is recorded')

  assert.equal(endingOf(finished, readNames.later).status, 'passed', JSON.stringify(endingOf(finished, readNames.later)))
  const notWaited = endingOf(finished, readNames.notWaited)
  assert.deepEqual([notWaited.status, notWaited.class], ['failed', 'check_failed'], JSON.stringify(notWaited))
  assert.ok(notWaited.message?.includes('/reads/later') === true && !notWaited.message.includes('done=1"'), notWaited.message)

  const valueOnly = testNamed(finished, readNames.valueOnly)
  assert.equal(valueOnly.status, 'passed')
  assert.equal(valueOnly.warning?.message.includes('Nothing in this test checked the page.'), true, JSON.stringify(valueOnly.warning))

  const ambiguous = endingOf(finished, readNames.ambiguous)
  assert.equal(ambiguous.class, 'ambiguous', JSON.stringify(ambiguous))
  assert.match(ambiguous.message ?? '', /^getByRole\('listitem'\)\.textContent\(\) needs exactly one element, and getByRole\('listitem'\) matches 3\./)
  const notFound = endingOf(finished, readNames.notFound)
  assert.equal(notFound.class, 'not_found', JSON.stringify(notFound))
  assert.match(notFound.message ?? '', /^getByTestId\('nothing-here'\)\.textContent\(\) found no element within 500 ms\./)
  assert.equal(endingOf(finished, readNames.notHtml).class, 'usage')
  assert.match(endingOf(finished, readNames.notHtml).message ?? '', /its element is not an HTML element/)

  const password = endingOf(finished, readNames.password)
  assert.deepEqual([password.class, password.details?.['rule'], password.details?.['withheld']], ['usage', 'R1', 'password'], JSON.stringify(password))
  const secretField = endingOf(finished, readNames.secretField)
  assert.deepEqual([secretField.class, secretField.details?.['rule'], secretField.details?.['withheld']], ['usage', 'R1', 'secret'], JSON.stringify(secretField))
  const secretCheck = endingOf(finished, readNames.secretCheck)
  assert.equal(secretCheck.class, 'check_failed', JSON.stringify(secretCheck))
  assert.match(
    secretCheck.message ?? '',
    /^getByLabel\('Card'\) has a value Retest does not write down, since it is the value of a field Retest typed a secret into \(R1\), expected "wrong"\./,
  )
  const checked = eventsOf(finished.events, 'assertion.passed').filter((event) => event.testId === testIdOf(finished, readNames.secretCheck))
  assert.deepEqual(checked.map((event) => [event.matcher, event.actual?.text]), [['toHaveValue', 'withheld: the value of a password field (R1)'], ['toHaveValue', '{{card}}']])
  const failedCheck = eventsOf(finished.events, 'assertion.failed').find((event) => event.testId === testIdOf(finished, readNames.secretCheck))
  assert.equal(failedCheck?.actual?.text, 'withheld: the value of a field Retest typed a secret into (R1)')
  const withheldLooks = eventsOf(finished.events, 'observation').filter((event) => event.testId === testIdOf(finished, readNames.secretCheck) && event.observed.valueWithheld !== undefined)
  for (const [why, field] of [['secret', 'the turned card'], ['password', 'the empty password field']] as const) {
    const matched = withheldLooks.filter((look) => look.observed.valueWithheld === why)
    assert.ok(matched.length > 0 && matched.every((look) => look.observed.value === null), `each look at ${field} withheld its value`)
  }
  const written = JSON.stringify(finished.events)
  for (const value of [cardSecret, [...cardSecret].reverse().join(''), querySecret]) {
    assert.equal(textHolds(written, value), false, `no event holds ${value}`)
    assert.deepEqual(filesHolding(finished.output, value), [], `no file of the run holds ${value}`)
  }

  const waitHidden = endingOf(finished, readNames.waitHidden)
  assert.equal(waitHidden.class, 'timeout', JSON.stringify(waitHidden))
  assert.match(waitHidden.message ?? '', /^getByTestId\('status'\)\.waitFor\(\{ state: 'hidden' \}\) ran out of its 500 ms: its element is still visible\./)
  const predicate = endingOf(finished, readNames.predicate)
  assert.deepEqual([predicate.class, predicate.details?.['rule']], ['unsupported', 'R6'], JSON.stringify(predicate))
  assert.match(predicate.message ?? '', /Raw Playwright access has a predicate for page\.waitForURL\(\): give the test \{ raw: true \} and call page\.raw\(\)\.$/)

  const hidden = endingOf(finished, readNames.focusHidden)
  assert.deepEqual([hidden.class, hidden.details?.['rule']], ['not_actionable', 'R7'], JSON.stringify(hidden))
  assert.match(hidden.message ?? '', /^Refused: R7 real-input\nCould not focus getByTestId\('hidden-field'\) within 500 ms: it is not visible\./)
  const covered = endingOf(finished, readNames.focusCovered)
  assert.deepEqual([covered.class, covered.details?.['rule'], covered.details?.['check']], ['not_actionable', 'R7', 'hit-target'], JSON.stringify(covered))
  const plain = endingOf(finished, readNames.focusPlain)
  assert.deepEqual([plain.class, plain.details?.['rule'], plain.details?.['check']], ['not_actionable', 'R7', 'focused'], JSON.stringify(plain))

  for (const [name, owner, member] of [[readNames.content, 'page', 'content'], [readNames.ariaSnapshot, 'locator', 'ariaSnapshot']] as const) {
    const row = leftOutMembers[owner].find((each) => each.name === member)
    assert.ok(row !== undefined, `${owner}.${member} is a row of the table`)
    const refused = endingOf(finished, name)
    assert.equal(refused.class, 'unsupported', name)
    assert.equal(refused.message, leftOutMessage(owner, row), name)
    assert.ok(refused.message?.endsWith(` Raw Playwright access has ${owner}.${member}(): give the test { raw: true } and call page.raw().`), name)
  }
})

// --- Expect checks (C-043 to C-050, Chromium) ---

const checksPage = String.raw`<!doctype html>
<html><head><title>Checks</title>
<style>
  .scroller { height: 100px; overflow: auto }
  .spacer { height: 300px }
  .tall { height: 3000px }
  .red { color: rgb(185, 28, 28) }
</style></head>
<body>
<h1 id="heading" class="title big">Checks</h1>
<p data-testid="shy">Re&shy;lease&#8203; checklist</p>
<p data-testid="spaced">Saved   3 tasks</p>
<label>Title <input data-testid="title" value="Release"></label>
<textarea data-testid="notes">x</textarea>
<input data-testid="empty-field">
<input data-testid="read-only" readonly value="fixed">
<input data-testid="disabled-field" disabled>
<div aria-disabled="true"><div data-testid="plain-inside">Plain</div><button data-testid="button-inside">Inner</button></div>
<button disabled><span data-testid="label-of-disabled">Save</span></button>
<div data-testid="editable" contenteditable="true">Edit me</div>
<div data-testid="plain">Just text</div>
<ul data-testid="empty-list"></ul>
<ul><li class="item first">Milk</li><li class="item">Bread</li><li class="item last">Eggs</li></ul>
<a data-testid="docs" href="/docs" target="_blank">Docs</a>
<input type="password" data-testid="password" value="typed-value-9f3a">
<input type="checkbox" data-testid="agree">
<p data-testid="red" class="red">Red</p>
<label data-testid="agree-label"><input type="checkbox" checked> I agree</label>
<div role="option" aria-checked="true" data-testid="picked">Picked</div>
<img data-testid="loaded-image" alt="Linen napkins" width="40" height="30" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==">
<img data-testid="broken-image" alt="Cotton towels" width="40" height="30" src="/missing.png">
<img data-testid="no-source" alt="Nothing" width="40" height="30">
<picture data-testid="picture"><img alt="Pictured" width="40" height="30" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="></picture>
<input type="image" data-testid="image-input" alt="Go" width="40" height="30" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==">
<div data-testid="hero" style="width: 40px; height: 30px; background-image: url(data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==)"></div>
<div style="display: flex; gap: 10px">
  <div><div data-testid="crooked-title">Alpha</div></div>
  <div><div data-testid="crooked-title">Beta</div></div>
  <div style="padding-top: 8px"><div data-testid="crooked-title">Gamma</div></div>
</div>
<div style="display: flex; gap: 10px">
  <div><div data-testid="straight-title">One</div></div>
  <div><div data-testid="straight-title">Two</div></div>
  <div><div data-testid="straight-title">Three</div></div>
</div>
<div style="display: flex; flex-direction: column; align-items: center">
  <span data-testid="centred" style="display: block; width: 200px">Wide</span>
  <span data-testid="centred" style="display: block; width: 100px">Narrow</span>
</div>
<div class="scroller"><div class="spacer"></div><p data-testid="scrolled-away">Inside, scrolled away</p></div>
<div class="tall"></div>
<p data-testid="far">Far below</p>
<img data-testid="lazy-image" alt="Wool blanket" loading="lazy" width="40" height="30" src="/lazy.png">
<script>
  document.querySelector('[data-testid="title"]').focus()
  Element.prototype.getAttribute = () => 'faked'
  Element.prototype.hasAttribute = () => true
  Element.prototype.getBoundingClientRect = () => ({ left: 0, top: 0, right: 10, bottom: 10, width: 10, height: 10, x: 0, y: 0 })
  window.getComputedStyle = () => ({ getPropertyValue: () => 'faked', visibility: 'visible', overflowX: 'visible', overflowY: 'visible', position: 'static' })
  Object.defineProperty(Document.prototype, 'activeElement', { get: () => document.querySelector('[data-testid="plain"]') })
  Object.defineProperty(HTMLInputElement.prototype, 'value', { get: () => '' })
  Object.defineProperty(Element.prototype, 'id', { get: () => 'faked' })
  Object.defineProperty(DOMTokenList.prototype, 'toString', { value: () => 'faked' })
  Object.defineProperty(HTMLInputElement.prototype, 'checked', { get: () => false })
  Object.defineProperty(HTMLImageElement.prototype, 'complete', { get: () => true })
  Object.defineProperty(HTMLImageElement.prototype, 'naturalWidth', { get: () => 640 })
  Object.defineProperty(HTMLImageElement.prototype, 'naturalHeight', { get: () => 480 })
  Object.defineProperty(HTMLImageElement.prototype, 'currentSrc', { get: () => 'https://example.com/picture.png' })
</script>
</body></html>`

const rectLies = '<script>Element.prototype.getBoundingClientRect = () => ({ left: 0, top: 0, right: 10, bottom: 10, width: 10, height: 10, x: 0, y: 0 })</script>'
const escapeSrcdoc = (html: string): string => html.replaceAll('&', '&amp;').replaceAll('"', '&quot;')
const buttonAt = (top: number, name: string): string => `<button style="position: absolute; left: 0; top: ${top}px; height: 40px">${name}</button>`
const innerFrameHtml = `<body style="margin: 0">${buttonAt(20, 'Inner seen')}${buttonAt(200, 'Inner cut')}${rectLies}</body>`
const outerFrameHtml = `<body style="margin: 0"><iframe title="Inner" style="position: absolute; top: 300px; left: 0; width: 300px; height: 300px; border: 0" srcdoc="${escapeSrcdoc(innerFrameHtml)}"></iframe><div style="height: 2000px"></div>${rectLies}</body>`
const checksFramesPage = `<!doctype html>
<html><head><title>Frames</title>
<style>body { margin: 0 } iframe { border: 0; display: block; width: 300px; left: 0 }</style></head>
<body>
<iframe title="Near the fold" style="position: absolute; top: calc(100vh - 100px); height: 300px" srcdoc="${escapeSrcdoc(`<body style="margin: 0">${buttonAt(10, 'Seen')}${buttonAt(90, 'Quarter')}${buttonAt(200, 'Cut')}${rectLies}</body>`)}"></iframe>
<iframe title="Below the fold" style="position: absolute; top: calc(100vh + 1500px); left: 320px; height: 100px" srcdoc="${escapeSrcdoc(`<body style="margin: 0">${buttonAt(0, 'Pay')}${rectLies}</body>`)}"></iframe>
<iframe title="Outer" style="position: absolute; top: 0; left: 640px; height: 400px" srcdoc="${escapeSrcdoc(outerFrameHtml)}"></iframe>
<div style="height: 4000px"></div>
${rectLies}
</body></html>`

const checkNames = {
  ambiguous: 'C-043: a check about one element fails ambiguous on its first look',
  hidden: 'C-044: toBeHidden with several matches fails ambiguous',
  text: 'C-045: a string drops invisible characters, and a RegExp meets the text as the page has it',
  label: 'C-046: toHaveValue follows a label to its control',
  plainInside: 'C-047: a plain element inside aria-disabled is enabled',
  roleInside: 'C-047: a button inside aria-disabled is disabled',
  insideButton: 'C-047: the text inside a disabled button is disabled',
  options: "C-048: the options Playwright's checks take",
  facts: 'C-049: matchers that read one more fact of the element',
  viewport: 'C-049: toBeInViewport reads what the viewport and a scrolled container show',
  password: 'C-049: a password field value attribute is never read',
  refusedMatcher: 'C-049: toHaveRole is refused by name',
  refusedOption: 'C-048: useInnerText is refused by name',
  predicate: 'C-048: toHaveURL with a function is refused under R6',
  values: 'C-050: value matchers and their negations',
  valueFails: 'C-050: a value matcher that does not pass fails at once',
  checkedLabel: 'toBeChecked follows a label to its box and reads aria-checked on an option',
  imagesLoaded: 'toBeLoaded passes on a loaded image and a picture, and its negation on a broken one',
  imageBroken: 'toBeLoaded fails on a broken image',
  imageBackground: 'toBeLoaded refuses a CSS background image at once',
  imageInput: 'toBeLoaded refuses an input of type image at once',
  aligned: 'toBeMisaligned finds a title out of line, and its negation passes where items line up',
  misalignedFails: 'not.toBeMisaligned fails while a title is out of line',
  alignOne: 'toBeMisaligned needs at least two elements',
  framesInView: "toBeInViewport cuts a button by every frame it is in, up to the page's viewport",
  frameBelowFold: 'toBeInViewport fails for a button in a frame below the fold',
  urlPatternCase: 'not.toHaveURL with a URLPattern does not pass on an address that matches it only in another case',
  lazyDeferred: 'not.toBeLoaded does not pass on a lazy image the browser has not reached',
  lazyScrolled: 'a lazy image is judged once the page scrolls to it',
} as const

const checksTestSource = `import { expect, test } from '@rehearsal-labs/retest'

test(${JSON.stringify(checkNames.ambiguous)}, async ({ page }) => {
  await page.goto('/checks')
  await expect(page.getByRole('listitem')).toHaveText('Milk', { timeout: 20000 })
})

test(${JSON.stringify(checkNames.hidden)}, async ({ page }) => {
  await page.goto('/checks')
  await expect(page.getByRole('listitem')).toBeHidden({ timeout: 20000 })
})

test(${JSON.stringify(checkNames.text)}, async ({ page }) => {
  await page.goto('/checks')
  await expect(page.getByTestId('shy')).toHaveText('Release checklist')
  await expect(page.getByTestId('spaced')).toHaveText(/^Saved\\s+3 tasks$/)
  await expect(page.getByTestId('spaced')).not.toHaveText(/^Saved 3 tasks$/)
  await expect(page.getByTestId('spaced')).toHaveText('Saved 3 tasks')
})

test(${JSON.stringify(checkNames.label)}, async ({ page }) => {
  await page.goto('/checks')
  await expect(page.getByText('Title')).toHaveValue('Release', { timeout: 1000 })
})

test(${JSON.stringify(checkNames.plainInside)}, async ({ page }) => {
  await page.goto('/checks')
  await expect(page.getByTestId('plain-inside')).toBeEnabled({ timeout: 1000 })
})

test(${JSON.stringify(checkNames.roleInside)}, async ({ page }) => {
  await page.goto('/checks')
  await expect(page.getByTestId('button-inside')).toBeDisabled({ timeout: 1000 })
})

test(${JSON.stringify(checkNames.insideButton)}, async ({ page }) => {
  await page.goto('/checks')
  await expect(page.getByTestId('label-of-disabled')).toBeDisabled({ timeout: 1000 })
})

test(${JSON.stringify(checkNames.options)}, async ({ page }) => {
  await page.goto('/checks')
  const items = page.getByRole('listitem')
  await expect(items.first()).toHaveText('MILK', { ignoreCase: true })
  await expect(items.first()).not.toHaveText('MILK')
  await expect(items.first()).toContainText('ILK', { ignoreCase: true })
  await expect(items.first()).toHaveText(/milk/, { ignoreCase: true })
  await expect(items.first()).not.toHaveText(/milk/i, { ignoreCase: false })
  await expect(items).toHaveText(['milk', 'bread', 'eggs'], { ignoreCase: true })
  await expect(items).toContainText(['Milk', 'Eggs'])
  await expect(items).toContainText(['il', /^Br/])
  await expect(items).not.toContainText(['Eggs', 'Milk'])
  await expect(page.getByTestId('agree')).toBeChecked({ checked: false })
  await expect(page.getByTestId('agree')).not.toBeChecked({ checked: true })
  await expect(page.getByTestId('missing')).toBeVisible({ visible: false })
  await expect(page.getByTestId('disabled-field')).toBeEnabled({ enabled: false })
  await expect(page.getByTestId('docs')).toBeAttached()
  await expect(page.getByTestId('missing')).toBeAttached({ attached: false })
  await expect(page.getByTestId('missing')).not.toBeAttached()
  await expect(page).toHaveURL('/CHECKS', { ignoreCase: true })
  await expect(page).not.toHaveURL('/CHECKS')
  await expect(page).toHaveURL(new URLPattern({ pathname: '/checks' }))
  await expect(page).not.toHaveURL(new URLPattern({ pathname: '/tasks/:id' }))
})

test(${JSON.stringify(checkNames.facts)}, async ({ page }) => {
  await page.goto('/checks')
  await expect(page.getByTestId('title')).toBeEditable()
  await expect(page.getByTestId('editable')).toBeEditable()
  await expect(page.getByTestId('read-only')).toBeEditable({ editable: false })
  await expect(page.getByTestId('disabled-field')).not.toBeEditable()
  await expect(page.getByTestId('empty-field')).toBeEmpty()
  await expect(page.getByTestId('empty-list')).toBeEmpty()
  await expect(page.getByTestId('plain')).not.toBeEmpty()
  await expect(page.getByTestId('title')).toBeFocused()
  await expect(page.getByTestId('plain')).not.toBeFocused()
  await expect(page.getByTestId('docs')).toHaveAttribute('href', '/docs')
  await expect(page.getByTestId('docs')).toHaveAttribute('target')
  await expect(page.getByTestId('docs')).not.toHaveAttribute('rel')
  await expect(page.getByTestId('docs')).not.toHaveAttribute('rel', 'noopener')
  await expect(page.getByTestId('docs')).toHaveAttribute('HREF', /^\\/DOCS$/, { ignoreCase: true })
  await expect(page.getByRole('heading')).toHaveClass('title big')
  await expect(page.getByRole('heading')).toHaveClass(/big/)
  await expect(page.getByRole('listitem')).toHaveClass(['item first', 'item', /last/])
  await expect(page.getByTestId('red')).toHaveCSS('color', 'rgb(185, 28, 28)')
  await expect(page.getByRole('heading')).toHaveId('heading')
  await expect(page.getByTestId('plain')).not.toHaveId(/./)
})

test(${JSON.stringify(checkNames.viewport)}, async ({ page }) => {
  await page.goto('/checks')
  await expect(page.getByRole('heading')).toBeInViewport()
  await expect(page.getByRole('heading')).toBeInViewport({ ratio: 1 })
  await expect(page.getByTestId('far')).not.toBeInViewport()
  await expect(page.getByTestId('scrolled-away')).not.toBeInViewport()
  await expect(page.getByTestId('missing')).not.toBeInViewport()
})

test(${JSON.stringify(checkNames.password)}, async ({ page }) => {
  await page.goto('/checks')
  await expect(page.getByTestId('password')).not.toHaveAttribute('value', 'nothing', { timeout: 1000 })
})

test(${JSON.stringify(checkNames.refusedMatcher)}, async ({ page }) => {
  await page.goto('/checks')
  await Reflect.get(expect(page.getByRole('heading')), 'toHaveRole').call(expect(page.getByRole('heading')), 'heading')
})

test(${JSON.stringify(checkNames.refusedOption)}, async ({ page }) => {
  await page.goto('/checks')
  await expect(page.getByRole('heading')).toHaveText('Checks', Object.fromEntries([['useInnerText', true]]))
})

test(${JSON.stringify(checkNames.predicate)}, async ({ page }) => {
  await page.goto('/checks')
  await Reflect.apply(Reflect.get(expect(page), 'toHaveURL'), expect(page), [(url: URL) => url.pathname === '/checks'])
})

test(${JSON.stringify(checkNames.values)}, async () => {
  const task = { title: 'Release', done: false, owner: { name: 'Ada' } }
  expect(task).toStrictEqual({ title: 'Release', done: false, owner: { name: 'Ada' } })
  expect(task).not.toStrictEqual({ title: 'Release', done: false, owner: { name: 'Ada' }, due: undefined })
  expect(task).toMatchObject({ owner: { name: 'Ada' } })
  expect(task).toHaveProperty('owner.name', 'Ada')
  expect(task).not.toHaveProperty('owner.email')
  expect([task]).toContainEqual({ title: 'Release', done: false, owner: { name: 'Ada' } })
  expect('Release').toHaveLength(7)
  expect('Release').toMatch('lease')
  expect(1).toBeTruthy()
  expect('').toBeFalsy()
  expect(null).toBeNull()
  expect(undefined).toBeUndefined()
  expect(0).toBeDefined()
  expect(Number.NaN).toBeNaN()
  expect(3).toBeGreaterThan(2)
  expect(3).toBeGreaterThanOrEqual(3)
  expect(2n).toBeLessThan(3n)
  expect(3).toBeLessThanOrEqual(3)
  expect(0.1 + 0.2).toBeCloseTo(0.3)
  expect(new Date(0)).toBeInstanceOf(Date)
  expect(() => JSON.parse('{')).toThrow(SyntaxError)
  expect(() => JSON.parse('{}')).not.toThrow()
  expect(3).not.toBe(4)
  expect([1, 2]).not.toContain(3)
})

test(${JSON.stringify(checkNames.valueFails)}, async () => {
  expect(3).toBeGreaterThan(5)
})

test(${JSON.stringify(checkNames.checkedLabel)}, async ({ page }) => {
  await page.goto('/checks')
  await expect(page.getByTestId('agree-label')).toBeChecked({ timeout: 1000 })
  await expect(page.getByTestId('picked')).toBeChecked()
})

test(${JSON.stringify(checkNames.imagesLoaded)}, async ({ page }) => {
  await page.goto('/checks')
  await expect(page.getByTestId('loaded-image')).toBeLoaded()
  await expect(page.getByTestId('picture')).toBeLoaded()
  await expect(page.getByTestId('broken-image')).not.toBeLoaded()
  await expect(page.getByTestId('no-source')).not.toBeLoaded()
})

test(${JSON.stringify(checkNames.imageBroken)}, async ({ page }) => {
  await page.goto('/checks')
  await expect(page.getByTestId('broken-image')).toBeLoaded({ timeout: 1000 })
})

test(${JSON.stringify(checkNames.imageBackground)}, async ({ page }) => {
  await page.goto('/checks')
  await expect(page.getByTestId('hero')).toBeLoaded()
})

test(${JSON.stringify(checkNames.imageInput)}, async ({ page }) => {
  await page.goto('/checks')
  await expect(page.getByTestId('image-input')).toBeLoaded()
})

test(${JSON.stringify(checkNames.aligned)}, async ({ page }) => {
  await page.goto('/checks')
  await expect(page.getByTestId('crooked-title')).toBeMisaligned('top')
  await expect(page.getByTestId('straight-title')).not.toBeMisaligned('top')
  await expect(page.getByText('Alpha')).toBeMisaligned('top', { with: page.getByText('Gamma') })
  await expect(page.getByText('Alpha')).not.toBeMisaligned('top', { with: [page.getByText('Beta')] })
  await expect(page.getByTestId('centred')).not.toBeMisaligned('center')
  await expect(page.getByTestId('centred')).toBeMisaligned('left')
})

test(${JSON.stringify(checkNames.misalignedFails)}, async ({ page }) => {
  await page.goto('/checks')
  await expect(page.getByTestId('crooked-title')).not.toBeMisaligned('top', { timeout: 1000 })
})

test(${JSON.stringify(checkNames.alignOne)}, async ({ page }) => {
  await page.goto('/checks')
  await expect(page.getByTestId('red')).toBeMisaligned('top', { timeout: 1000 })
})

test(${JSON.stringify(checkNames.framesInView)}, async ({ page }) => {
  await page.goto('/frames')
  const near = page.frame(page.locator('iframe[title="Near the fold"]'))
  await expect(near.getByRole('button', { name: 'Seen' })).toBeInViewport()
  await expect(near.getByRole('button', { name: 'Cut' })).not.toBeInViewport()
  await expect(near.getByRole('button', { name: 'Quarter' })).toBeInViewport({ ratio: 0.2 })
  await expect(near.getByRole('button', { name: 'Quarter' })).not.toBeInViewport({ ratio: 0.5 })
  await expect(page.frame(page.locator('iframe[title="Below the fold"]')).getByRole('button', { name: 'Pay' })).not.toBeInViewport()
  const outer = page.frame(page.locator('iframe[title="Outer"]'))
  const inner = outer.frame(outer.locator('iframe[title="Inner"]'))
  await expect(inner.getByRole('button', { name: 'Inner seen' })).toBeInViewport({ ratio: 1 })
  await expect(inner.getByRole('button', { name: 'Inner cut' })).not.toBeInViewport()
})

test(${JSON.stringify(checkNames.urlPatternCase)}, async ({ page }) => {
  await page.goto('/checks')
  await expect(page).not.toHaveURL(new URLPattern({ pathname: '/CHECKS' }, { ignoreCase: true }), { timeout: 1000 })
})

test(${JSON.stringify(checkNames.lazyDeferred)}, async ({ page }) => {
  await page.goto('/checks')
  await expect(page.getByTestId('lazy-image')).not.toBeLoaded({ timeout: 1000 })
})

test(${JSON.stringify(checkNames.lazyScrolled)}, async ({ page }) => {
  await page.goto('/checks')
  await page.scroll({ y: 10000 })
  await expect(page.getByTestId('lazy-image')).not.toBeLoaded()
})

test(${JSON.stringify(checkNames.frameBelowFold)}, async ({ page }) => {
  await page.goto('/frames')
  const below = page.frame(page.locator('iframe[title="Below the fold"]'))
  await expect(below.getByRole('button', { name: 'Pay' })).toBeInViewport({ timeout: 1000 })
})
`

function assertCheckPassed(finished: FinishedRun, name: string): void {
  const ended = endingOf(finished, name)
  assert.equal(ended.status, 'passed', `${name}: ${JSON.stringify(ended)}`)
  assert.equal(ended.class, undefined, `${name}: ${JSON.stringify(ended)}`)
}

function assertCheckFailed(finished: FinishedRun, name: string, failureClass: string, message: RegExp): TestEnding {
  const ended = endingOf(finished, name)
  assert.equal(ended.class, failureClass, `${name}: ${JSON.stringify(ended)}`)
  assert.match(ended.message ?? '', message, name)
  return ended
}

test("Playwright's checks as Retest judges them", async (t) => {
  const engine: TestEngine = engineUnderTest()
  const served = await servePages(t, { '/checks': checksPage, '/frames': checksFramesPage })
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: ${engine.target(`baseUrl: ${JSON.stringify(served.url)}`)} } }`),
    'tests/checks.retest.ts': checksTestSource,
  })
  const finished = await runProject(t, root, { env: engine.environment, timeouts: budgets({ assertion: 20_000, test: 120_000 }) })
  assert.notEqual(finished.exit.code, 0, finished.stderr)

  const ambiguous = assertCheckFailed(finished, checkNames.ambiguous, 'ambiguous', /^getByRole\('listitem'\) matched 3 elements, and toHaveText needs exactly one\.$/)
  assert.ok(ambiguous.durationMs < 10_000, `the ambiguous check ended at once: ${ambiguous.durationMs} ms`)
  const hidden = assertCheckFailed(finished, checkNames.hidden, 'ambiguous', /^getByRole\('listitem'\) matched 3 elements, and toBeHidden needs exactly one\.$/)
  assert.ok(hidden.durationMs < 10_000, `toBeHidden ended at once: ${hidden.durationMs} ms`)

  assertCheckPassed(finished, checkNames.text)
  assertCheckPassed(finished, checkNames.options)

  const values = testNamed(finished, checkNames.values)
  assert.equal(values.status, 'passed', JSON.stringify(values))
  assert.equal(values.failure, undefined, JSON.stringify(values.failure))
  assert.deepEqual([values.warning?.rule, values.warning?.reason], ['R2', 'page_not_checked'], JSON.stringify(values.warning))
  assertCheckFailed(finished, checkNames.valueFails, 'check_failed', /^Expected a number greater than 5, received 3\.$/)

  assertCheckFailed(finished, checkNames.refusedMatcher, 'unsupported', /^toHaveRole is not in Retest\. Find the element by its role with getByRole\(\) and check it with toBeVisible\(\)\.$/)
  assertCheckFailed(finished, checkNames.refusedOption, 'unsupported', /^toHaveText\(…, \{ useInnerText \}\) is not in Retest, which reads the element's text nodes\. Leave it out, or read innerText with page\.evaluate\(\) and check it with toBe\(\), a check that does not count as a check of the page \(R2\)\. Raw Playwright access has page\.evaluate\(\): give the test \{ raw: true \} and call page\.raw\(\)\.$/)
  assertCheckFailed(finished, checkNames.predicate, 'usage', /^Refused: R6 runner-judges\ntoHaveURL\(\) takes no function\./)
  assertCheckFailed(
    finished,
    checkNames.urlPatternCase,
    'check_failed',
    /^The page is at "http:\/\/[^"]+\/checks", which matches new URLPattern\(\{ pathname: '\/CHECKS' \}\) only in another case\. Retest cannot read whether a URLPattern ignores case, so it judges this address neither way\. Pass a RegExp instead, with the i flag to ignore case\. Looked \d+ times? in 1000 ms\.$/,
  )

  assertCheckPassed(finished, checkNames.label)
  assertCheckPassed(finished, checkNames.plainInside)
  assertCheckPassed(finished, checkNames.roleInside)
  assertCheckPassed(finished, checkNames.insideButton)
  assertCheckPassed(finished, checkNames.facts)
  assertCheckPassed(finished, checkNames.viewport)
  assertCheckPassed(finished, checkNames.framesInView)
  assertCheckFailed(finished, checkNames.frameBelowFold, 'check_failed', /getByRole\('button', \{ name: 'Pay' \}\) is outside the viewport\. Looked \d+ times? in 1000 ms\.$/)
  assertCheckPassed(finished, checkNames.checkedLabel)

  assertCheckPassed(finished, checkNames.imagesLoaded)
  assertCheckFailed(finished, checkNames.imageBroken, 'check_failed', /^getByTestId\('broken-image'\) is broken: its picture's request ended with nothing to draw\. Looked \d+ times? in 1000 ms\.$/)
  const background = assertCheckFailed(finished, checkNames.imageBackground, 'unsupported', /^getByTestId\('hero'\) shows its picture as a CSS background image, which toBeLoaded does not read\. It reads an <img>, or the <img> of a <picture>\.$/)
  assert.ok(background.durationMs < 10_000, `the refusal came at once: ${background.durationMs} ms`)
  assertCheckFailed(
    finished,
    checkNames.lazyDeferred,
    'check_failed',
    /^getByTestId\('lazy-image'\) has not (started loading its picture: it loads lazily, once it is near the viewport|loaded its picture: it loads lazily, and it is off screen)\. Scroll to it first\. Looked \d+ times? in 1000 ms\.$/,
  )
  assertCheckPassed(finished, checkNames.lazyScrolled)
  assertCheckFailed(finished, checkNames.imageInput, 'unsupported', /^getByTestId\('image-input'\) is an <input type="image">, which toBeLoaded does not read\./)

  assertCheckPassed(finished, checkNames.aligned)
  assertCheckFailed(
    finished,
    checkNames.misalignedFails,
    'check_failed',
    /^The 3 matches of getByTestId\('crooked-title'\) are out of line: their tops spread over 8 pixels, and match 3 of getByTestId\('crooked-title'\) sits \d+(\.\d)? pixels below the middle of them at \d+ pixels wide\. Looked \d+ times? in 1000 ms\.$/,
  )
  assertCheckFailed(finished, checkNames.alignOne, 'check_failed', /^getByTestId\('red'\) matched 1 element, and toBeMisaligned compares at least two\./)

  assertCheckFailed(finished, checkNames.password, 'check_failed', /^Retest does not read the value attribute of a password field, since a page can keep what was typed there \(R1\)\. Looked \d+ times? in 1000 ms\.$/)
  const passwordTest = testNamed(finished, checkNames.password)
  const judged = finished.events.filter((event) => (event.type === 'assertion.passed' || event.type === 'assertion.failed') && event.attemptId === passwordTest.attemptId)
  assert.equal(judged.length, 1, JSON.stringify(judged))
  assert.ok(!JSON.stringify(judged).includes('typed-value-9f3a'), 'the check records no value of the password field')
})

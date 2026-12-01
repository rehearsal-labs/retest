import type { TestContext } from 'node:test'
import type { OwnedBrowser, OwnedPage, ResolvedInputFiles, SessionIdentity } from '../../src/browser/contract.ts'
import type { DiagnosticRecord, DiagnosticsSummary } from '../../src/protocol/diagnostics.ts'
import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { parseArtifact } from '../../src/diagnostics/artifact.ts'
import { AttemptDiagnostics } from '../../src/diagnostics/attempt.ts'
import { defaultDiagnosticsPolicy } from '../../src/diagnostics/policy.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { Redactor } from '../../src/runner/redactor.ts'
import { assertOk, byText, click, failureOf, fill, goto, observe, observeUntil, openApp, openPage, scratchFolder, servePages, setupMs, sharedBrowser } from './browser-harness.ts'
import { budgets, eventsOf, runRetest, testNamed, writeProject } from './cli-harness.ts'
import { drivenByPlaywright, engineUnderTest } from './engines.ts'

// Rows of bucket C (SURFACE.md part 3) that no case proved on the Playwright driver: one case each, named after its row,
// on the engine RETEST_TEST_ENGINE names; the firefox- and webkit- twins of this file run it on those engines (the step's
// fifth gate, lane G5).

const skip = drivenByPlaywright() ? false : "these rows are the Playwright driver's; run with RETEST_DRIVER=playwright"
// With the switch off every case here skips, so no browser starts for them.
const browser = skip === false ? sharedBrowser() : () => assert.fail('these cases run on the Playwright driver')

async function pageOf(t: TestContext, body: string, others: Readonly<Record<string, string>> = {}): Promise<OwnedPage> {
  const site = await servePages(t, { '/': `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">${body}`, ...others })
  const page = await openPage(t, browser(), site.url)
  assertOk(await goto(page, '/'))
  return page
}

// C-005: getByText finds a button by its text and a submit input by its value, as Playwright's text finder does.
test('C-005: getByText finds a submit input by its value and a button by its text, and each takes its click', { skip }, async (t) => {
  const page = await pageOf(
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

// C-011: a click waits for an element marked aria-disabled="true" to be enabled, as Playwright's click does, and sends
// nothing while it is marked.
test('C-011: a click on an element marked aria-disabled is not sent, and fails as not ready once its time is up', { skip }, async (t) => {
  const page = await pageOf(t, `<button data-testid="pay" aria-disabled="true" onclick="document.querySelector('[data-testid=done]').textContent = 'clicked'">Pay</button><p data-testid="done"></p>`)
  const failure = failureOf(await click(page, 'pay', 1000))
  assert.equal(failure.class, 'not_actionable', JSON.stringify(failure))
  assert.equal(failure.details?.['check'], 'enabled', JSON.stringify(failure))
  assert.equal((await observe(page, 'done')).text, '', 'the page heard no click')
})

// C-012: fill reads aria-readonly where Playwright's fill does, on an element of a role that takes it, and types nothing
// there; the same element without the mark takes the text.
test('C-012: fill refuses a text box marked aria-readonly and types nothing, and fills the same box unmarked', { skip }, async (t) => {
  const page = await pageOf(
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

// C-013: fill no longer waits for its field to stand still or to be in view, as Playwright's fill does not. What still
// holds it is Playwright's own wait, and a disabled field's wait ends not_actionable with no rule (D151).
test('C-013: fill types into a field that never stops moving and one far below, and a disabled field ends not_actionable with no rule', { skip }, async (t) => {
  const page = await pageOf(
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

// C-015: a fill reaches the field as one input holding the whole text, with no key events, so no Shift for capitals, on
// every engine, Firefox's included.
test('C-015: a fill arrives as one input with the whole text and no key, capitals and signs included', { skip }, async (t) => {
  const page = await pageOf(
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

// C-037: setInputFiles reaches an input inside a frame, and the frame's page hears its change with the file. (An
// element's picture inside a frame is still refused by name: the lane's report names that half.)
test('C-037: setInputFiles gives an input inside a frame its file, and the frame hears the change', { skip }, async (t) => {
  const path = join(await scratchFolder(t), 'report.txt')
  writeFileSync(path, 'twelve bytes')
  const inner = `<!doctype html><input type="file" data-testid="upload"><p data-testid="heard"></p><script>
  document.querySelector('[data-testid="upload"]').addEventListener('change', (event) => {
    const [file] = event.target.files
    document.querySelector('[data-testid="heard"]').textContent = file.name + ' ' + file.size
  })
</script>`
  const page = await pageOf(t, '<iframe data-testid="frame" src="/inner" style="width: 400px; height: 200px"></iframe>', { '/inner': inner })
  const inFrame = (value: string): LocatorRecipe => ({ by: 'testId', value, frame: [{ by: 'testId', value: 'frame' }] })
  const command: ResolvedInputFiles = { kind: 'setInputFiles', locator: inFrame('upload'), files: [{ path, folder: '/' }], paths: [path], mimeTypes: [null] }
  const result = await page.execute(command, defaultTimeouts.action)
  assert.ok(result.ok && result.kind === 'setInputFiles', JSON.stringify(result))
  assert.deepEqual(result.files, [{ name: 'report.txt', size: 12, type: 'text/plain' }])
  assert.equal((await observe(page, inFrame('heard'))).text, 'report.txt 12')
})

// What Retest's own console and network collector wrote of one page, and its summary.
type Captured = { readonly records: readonly DiagnosticRecord[]; readonly summary: DiagnosticsSummary }

// Opens `body` with the collector on the page from before its first document, runs `until`, and ends the capture.
async function captured(t: TestContext, body: string, others: Readonly<Record<string, string>>, until: (page: OwnedPage) => Promise<unknown>): Promise<Captured> {
  const site = await servePages(t, { '/': `<!doctype html><meta charset="utf-8">${body}`, ...others })
  const owned = browser()
  const page = await openPage(t, owned, site.url)
  const written: { path: string; text: string }[] = []
  const diagnostics = new AttemptDiagnostics({
    policy: defaultDiagnosticsPolicy,
    redactor: new Redactor(),
    writeArtifact: (path, bytes) => void written.push({ path, text: Buffer.from(bytes).toString('utf8') }),
    emit: () => undefined,
    testId: 'tests/integration/driver-playwright-surface-rows.test.ts > diagnostics',
    attemptId: 'rows',
    variant: undefined,
    named: false,
  })
  await diagnostics.start([{ app: 'page', page, session: sessionOf(owned) }], setupMs)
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

function sessionOf(owned: OwnedBrowser): SessionIdentity {
  return {
    sessionId: 'rows:page',
    owner: { runId: 'rows', testId: 'tests/integration/driver-playwright-surface-rows.test.ts > diagnostics', attemptId: 'rows', app: 'page' },
    runtime: { kind: 'web', engine: engineUnderTest().name, product: owned.product, version: owned.version, executablePath: owned.executablePath, processIds: [owned.pid] },
  }
}

// A page that asks for data, and for a path the server does not have, and says when both have answered.
const fetching = `<p data-testid="done"></p><script>
  Promise.all([fetch('/data').then((response) => response.text()), fetch('/missing').then((response) => response.status)])
    .then(() => { document.querySelector('[data-testid="done"]').textContent = 'fetched' })
</script>`

// C-104: a field Playwright does not give stays out of the record, on every engine: a response names no protocol and no
// cache, and a finished request no transferred bytes, rather than a value Retest made up.
test('C-104: a response record names no protocol and no cache, which Playwright does not give, on every engine', { skip }, async (t) => {
  const { records } = await captured(t, fetching, { '/data': 'data' }, (page) => observeUntil(page, 'done', (seen) => seen.text === 'fetched'))
  const responses = records.filter((record) => record.type === 'network.response')
  assert.ok(responses.length >= 3, `the page, its data and the missing path answered: ${JSON.stringify(responses)}`)
  for (const response of responses) {
    assert.equal(Object.hasOwn(response, 'protocol'), false, `no protocol: ${JSON.stringify(response)}`)
    assert.equal(Object.hasOwn(response, 'cache'), false, `no cache: ${JSON.stringify(response)}`)
  }
})

// C-106: a size Playwright does not give is left out, never zero, and a duration comes from Playwright's own timing.
test('C-106: a finished request carries no transferred bytes rather than zero, and its duration from Playwright\'s timing', { skip }, async (t) => {
  const { records } = await captured(t, fetching, { '/data': 'data' }, (page) => observeUntil(page, 'done', (seen) => seen.text === 'fetched'))
  const finished = records.filter((record) => record.type === 'network.finished')
  assert.ok(finished.length > 0, `requests finished: ${JSON.stringify(records)}`)
  for (const record of finished) {
    assert.equal(Object.hasOwn(record, 'transferredBytes'), false, `no transferred bytes: ${JSON.stringify(record)}`)
    const duration = Reflect.get(record, 'durationMs')
    assert.ok(duration === undefined || (typeof duration === 'number' && duration >= 0), `a duration is measured or left out: ${JSON.stringify(record)}`)
  }
  assert.ok(finished.some((record) => typeof Reflect.get(record, 'durationMs') === 'number'), 'Playwright timed at least one request')
})

// C-105: a rejection the page handles later counts as a runtime error, never marked handledLater any more.
test('C-105: a rejection the page handles later counts as a runtime error, and nothing is marked handled later', { skip }, async (t) => {
  const page = `<p data-testid="done"></p><script>
  const later = Promise.reject(new Error('rejected first, handled later'))
  setTimeout(() => {
    later.catch(() => undefined)
    document.querySelector('[data-testid="done"]').textContent = 'handled'
  }, 300)
</script>`
  const { records, summary } = await captured(t, page, {}, (opened) => observeUntil(opened, 'done', (seen) => seen.text === 'handled'))
  const errors = records.filter((record) => record.type === 'runtime_error')
  assert.equal(errors.length, 1, JSON.stringify(errors))
  const [error] = errors
  assert.ok(error !== undefined && error.type === 'runtime_error')
  // Playwright says a rejection is one only on WebKit; on Chromium and Firefox every runtime error is uncaught.
  assert.equal(error.kind, engineUnderTest().name === 'webkit' ? 'unhandled_rejection' : 'uncaught')
  assert.match(error.message.text, /rejected first, handled later/)
  assert.equal(Object.hasOwn(error, 'handledLater'), false, 'no error is marked handledLater')
  const consoleCapture = summary.console
  assert.ok(consoleCapture.state === 'complete' || consoleCapture.state === 'partial', JSON.stringify(consoleCapture))
  assert.deepEqual([consoleCapture.runtimeErrors, consoleCapture.handledLater], [1, 0])
})

// What each engine's user agent says of itself, as the browser gave it.
const ownUserAgent: Readonly<Record<'chromium' | 'firefox' | 'webkit', RegExp>> = { chromium: /Chrome\/\d+/, firefox: /\bFirefox\/\d+/, webkit: /\bAppleWebKit\/\d+/ }

// C-083: the record of a browser's start names what Playwright read of the browser: its product and version, Chromium's
// build, the user agent the browser itself gave, its engine, and the process id of the browser Retest started.
test("C-083: browser.started names the product, version, build and user agent read from the browser, and the browser's process", { skip }, async (t) => {
  const engine = engineUnderTest().name
  const app = await openApp(t)
  const root = await writeProject(t, { 'tests/open.retest.ts': "import { test } from '@rehearsal-labs/retest'\n\ntest('opens', async ({ page }) => {\n  await page.goto('/')\n})\n" })
  const run = await runRetest(t, { files: ['tests/open.retest.ts'], cwd: root, baseUrl: app.url, timeouts: budgets() })
  assert.equal(run.exit.code, 0, run.stderr)
  const started = eventsOf(run.events, 'browser.started')
  assert.equal(started.length, 1, JSON.stringify(started))
  const [record] = started
  assert.ok(record !== undefined)
  assert.equal(record.engine, engine)
  assert.match(record.version, /^\d+(\.\d+)+/, 'the version Playwright read')
  assert.ok(record.product.length > 0 && !record.product.includes('/'), `a product name without its version: ${record.product}`)
  assert.match(record.userAgent, ownUserAgent[engine], 'the user agent the browser gave')
  // Chromium answers its source revision; Firefox and WebKit give Playwright none.
  if (engine === 'chromium') assert.match(record.build ?? '', /^@?[0-9a-f]{7,}$/, 'Chromium\'s source revision')
  else assert.equal(record.build, undefined)
  assert.ok(Number.isInteger(record.pid) && record.pid > 0, `the browser's process id: ${record.pid}`)
})

// C-071: what a run records of a step and its pictures comes from Playwright: the page an action went to, its address
// and its title; a baseline's scale; a failure picture's source; and the engine a console and network capture names.
test("C-071: a run records the page an action went to, a baseline's scale, a failure picture's source and the capture's engine", { skip }, async (t) => {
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

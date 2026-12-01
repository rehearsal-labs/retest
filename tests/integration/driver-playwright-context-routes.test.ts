import type { TestContext } from 'node:test'
import type { EngineName, TestEngine } from './engines.ts'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { openApp } from './browser-harness.ts'
import { configSource, eventsOf, filesHolding, runProject, testNamed, writeProject, type FinishedRun } from './cli-harness.ts'
import { drivenByPlaywright, engineUnderTest } from './engines.ts'

// Lane D4, C-041 and C-042: routes of a page's browser context, `unrouteAll`, and Playwright's own patterns, through
// whole runs of `retest run`, on Chromium, Firefox and WebKit on the Playwright driver. A route of the context answers a
// popup's first document, which a route of the page never does, and a page's own route answers before its context's. A
// secret is never typed into a popup's document a route of the context served (R1), and its value reaches no file of the
// run. A relative glob is read against the app's base URL, a glob takes braces, and a URLPattern is taken. Each change is
// a `route` event, a context's marked as such. With the switch off, Retest's own Chromium driver refuses what it never
// built by name, and checks a relative glob in the words it always used.

const onPlaywright = drivenByPlaywright()

// engines.ts names one engine per process through RETEST_TEST_ENGINE; this file drives each in one process, so it reads
// each one's entry by name once, before any test runs, and puts the variable back as it found it.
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

const engines: readonly TestEngine[] = (onPlaywright ? (['chromium', 'firefox', 'webkit'] as const) : (['chromium'] as const)).map(engineNamed)

const password = 'context-route-secret-4d91'

const names = {
  secret: 'a secret is not typed into a popup whose document a route of the context served',
  popups: "a route of the context answers a popup's first document, which a route of the page does not",
  order: "a page's own route answers before its context's, and unrouteAll takes the context's away",
  patterns: 'a URLPattern and a glob with braces answer the popups they name',
  unknown: 'unroute of a pattern no route of the context was added with fails',
} as const

// A whole document a route of the context serves in place of the help page: a password field whose length the page
// shows, so a secret typed into it would show.
const madeUpHelp = '<!doctype html><title>Made-up help</title><label>Password <input type="password" data-testid="password"></label><p data-testid="typed">Nothing typed</p><script>document.querySelector("input").addEventListener("input", (event) => { document.querySelector("[data-testid=typed]").textContent = event.target.value.length + " typed" })</script>'

const tests = `import { expect, secret, test } from '@rehearsal-labs/retest'

test(${JSON.stringify(names.secret)}, async ({ page }) => {
  await page.context().route('/popups/help', { contentType: 'text/html', body: ${JSON.stringify(madeUpHelp)} })
  await page.goto('/popups')
  const opened = page.waitForEvent('popup')
  await page.getByRole('button', { name: 'Open help' }).click()
  const help = await opened
  await expect(help.getByTestId('typed')).toHaveText('Nothing typed')
  await help.getByLabel('Password').fill(secret('password'))
})

test(${JSON.stringify(names.popups)}, async ({ page }) => {
  await page.route('/popups/help', { contentType: 'text/html', body: '<p data-testid="help-text">From the page</p>' })
  await page.context().route('**/popups/help', { contentType: 'text/html', body: '<p data-testid="help-text">From the context</p>' })
  await page.goto('/popups')
  const help = await page.popup(() => page.getByRole('button', { name: 'Open help' }).click())
  await expect(help.getByTestId('help-text')).toHaveText('From the context')
})

test(${JSON.stringify(names.order)}, async ({ page }) => {
  await page.context().route('/popups', { contentType: 'text/html', body: '<p data-testid="status">From the context</p>' })
  await page.route('/popups', { contentType: 'text/html', body: '<p data-testid="status">From the page</p>' })
  await page.goto('/popups')
  await expect(page.getByTestId('status')).toHaveText('From the page')
  await page.unrouteAll()
  await page.reload()
  await expect(page.getByTestId('status')).toHaveText('From the context')
  await page.context().unrouteAll({ behavior: 'ignoreErrors' })
  await page.reload()
  await expect(page.getByTestId('status')).toHaveText('Ready')
})

test(${JSON.stringify(names.patterns)}, async ({ page }) => {
  await page.context().route(new URLPattern({ pathname: '/popups/terms' }), { contentType: 'text/html', body: '<p data-testid="saved">From a URL pattern</p>' })
  await page.context().route('**/popups/{help,size}', { contentType: 'text/html', body: '<p data-testid="help-text">From braces</p>' })
  await page.goto('/popups')
  const terms = await page.popup(() => page.getByRole('link', { name: 'Terms' }).click())
  await expect(terms.getByTestId('saved')).toHaveText('From a URL pattern')
  const help = await page.popup(() => page.getByRole('button', { name: 'Open help' }).click())
  await expect(help.getByTestId('help-text')).toHaveText('From braces')
})

test(${JSON.stringify(names.unknown)}, async ({ page }) => {
  await page.context().route('/popups/help', { body: 'never asked' })
  await page.context().unroute('/popups/nothing')
})
`

async function run(t: TestContext, engine: TestEngine): Promise<FinishedRun> {
  const app = await openApp(t)
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: ${engine.target(`baseUrl: ${JSON.stringify(app.url)}`)} }, secrets: { password: env('RETEST_D4_PASSWORD') } }`),
    'tests/context-routes.retest.ts': tests,
  })
  return runProject(t, root, { env: { ...engine.environment, RETEST_D4_PASSWORD: password } })
}

for (const engine of engines) {
  test(`${engine.label}: routes of the page's browser context, unrouteAll and Playwright's patterns`, async (t) => {
    const finished = await run(t, engine)
    assert.equal(finished.exit.code, 1, finished.stderr)
    assert.deepEqual(filesHolding(finished.output, password), [], 'the secret reached no file of the run')
    if (!onPlaywright) {
      // Retest's own driver refuses by name what it never built, and checks a relative glob in the words it always used.
      const refused = (name: string): string => testNamed(finished, name).failure?.message ?? ''
      // The one error, naming routes, which Retest's own Chromium driver declares and cannot do for a context.
      const contextRefused = "Not supported: routes\nRetest's own Chromium driver cannot run context.route(), which only the Playwright driver runs.\nUse page.route() on each page instead."
      assert.equal(refused(names.secret), contextRefused)
      assert.equal(refused(names.popups), "page.route() matches the whole address, received '/popups/help'. Start it with ** or a scheme, such as '**/popups/help'.")
      assert.equal(refused(names.order), contextRefused)
      assert.equal(refused(names.patterns), contextRefused)
      return
    }

    // R1: the popup showed the made-up document, and Retest refused the secret there by name; the page heard nothing.
    const secretTest = testNamed(finished, names.secret)
    assert.equal(secretTest.failure?.class, 'not_actionable', JSON.stringify(secretTest.failure))
    assert.match(secretTest.failure?.message ?? '', /^Refused: R1 secret-stays-out\nCould not fill getByLabel\('Password'\) with \{\{password\}\}: the field's own document at http:\/\/127\.0\.0\.1:\d+\/popups\/help shows a made-up response, and Retest never types a secret where one can read it\. Retest did not type it\.\nType the secret on a page the app's own server sent, with no route or HAR answering it in this test\.$/)
    assert.equal(secretTest.failure?.details?.['rule'], 'R1')
    assert.equal(secretTest.failure?.details?.['reader'], 'field')

    for (const name of [names.popups, names.order, names.patterns]) {
      const result = testNamed(finished, name)
      assert.equal(result.status, 'passed', `${name}: ${JSON.stringify(result.failure)}`)
    }
    const unknown = testNamed(finished, names.unknown)
    assert.deepEqual([unknown.failure?.class, unknown.failure?.message], ['usage', "context.unroute('/popups/nothing') matches no route of this page's browser context. Pass the pattern the route was added with, as it was written."])

    // Every change is a route event at its line, a context's marked as such.
    const order = testNamed(finished, names.order)
    const changes = eventsOf(finished.events, 'route').filter((event) => event.testId === order.testId)
    assert.deepEqual(
      changes.map(({ operation, pattern, scope, removed }) => ({ operation, pattern, scope, removed })),
      [
        { operation: 'add', pattern: "'/popups'", scope: 'context', removed: undefined },
        { operation: 'add', pattern: "'/popups'", scope: undefined, removed: undefined },
        { operation: 'removeAll', pattern: '', scope: undefined, removed: 1 },
        { operation: 'removeAll', pattern: '', scope: 'context', removed: 1 },
      ],
    )
    // The records mark the page's own document each route served, a route of the context as such.
    const artifacts = (order.diagnostics ?? []).flatMap((summary) => (summary.path === undefined ? [] : [summary.path]))
    const lines = artifacts.flatMap((path) => readFileSync(join(finished.output, path), 'utf8').trim().split('\n').map((line): unknown => JSON.parse(line)))
    const marked = lines.flatMap((line) => (typeof line === 'object' && line !== null && 'type' in line && line.type === 'network.response' && 'mocked' in line ? [{ route: 'route' in line ? line.route : undefined, scope: 'routeScope' in line ? line.routeScope : undefined }] : []))
    assert.deepEqual(marked, [{ route: "'/popups'", scope: undefined }, { route: "'/popups'", scope: 'context' }], JSON.stringify(marked))

    const patterns = testNamed(finished, names.patterns)
    const written = eventsOf(finished.events, 'route').filter((event) => event.testId === patterns.testId).map((event) => event.pattern)
    assert.deepEqual(written, ["new URLPattern({ pathname: '/popups/terms' })", "'**/popups/{help,size}'"])
  })
}

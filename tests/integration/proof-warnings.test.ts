import assert from 'node:assert/strict'
import { test } from 'node:test'
import { servePages } from './browser-harness.ts'
import { configSource, runProject, testNamed, writeProject } from './cli-harness.ts'
import { engineUnderTest } from './engines.ts'

// R2 on the engine under test: a test whose checks of the page proved nothing about the app passes with a warning, and
// a strict run stops on it. A check proves nothing when it passed on a locator that matched nothing in the whole test,
// as a misspelt test id inside toBeHidden() does, or when it read a page the test made up with a route. A check of
// something that was there and went, and a route that answers only a request for data, prove what they say. The Firefox
// and WebKit files run this suite on those engines.

const engine = engineUnderTest()
const file = 'tests/proof.retest.ts'

const names = {
  misspelt: 'a misspelt test id inside toBeHidden() passes with a warning that names it',
  countNone: 'toHaveCount(0) on a misspelt test id passes with the same warning',
  withRealCheck: 'the same test with one check of something the page shows is clean',
  goneAfterClick: 'a button checked hidden after a click on it is clean',
  goneAfterInside: 'a part checked hidden after a click inside it is clean',
  goneAfterSeen: 'a banner checked hidden after a check saw it is clean',
  madeUp: 'a page the test made up passes with a warning that names the route',
  dataRoute: "a route that answers only a request for data, on the app's own page, is clean",
  both: 'a made-up page and a misspelt test id together pass with one warning that names both',
} as const

const checkout = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Checkout</title><link rel="icon" href="data:,"></head>
<body>
<h1>Checkout</h1>
<button type="button" data-testid="pay">Pay now</button>
<p data-testid="error-banner">Card declined</p>
<div data-testid="cookies"><button type="button" data-testid="accept">Accept cookies</button></div>
<p data-testid="status">Loading</p>
<script>
document.querySelector('[data-testid="accept"]').addEventListener('click', () => document.querySelector('[data-testid="cookies"]').remove())
fetch('/api/status').then((response) => response.json()).then((status) => { document.querySelector('[data-testid="status"]').textContent = status.state }, () => undefined)
</script>
</body>
</html>`

// The line each test's check of the page is on, which the warning names.
const tests = `import { expect, test } from '@rehearsal-labs/retest'

test(${JSON.stringify(names.misspelt)}, async ({ page }) => {
  await page.goto('/checkout')
  await page.getByTestId('pay').click()
  await expect(page.getByTestId('eror-banner')).toBeHidden()
})

test(${JSON.stringify(names.countNone)}, async ({ page }) => {
  await page.goto('/checkout')
  await expect(page.getByTestId('eror-banner')).toHaveCount(0)
})

test(${JSON.stringify(names.withRealCheck)}, async ({ page }) => {
  await page.goto('/checkout')
  await page.getByTestId('pay').click()
  await expect(page.getByTestId('eror-banner')).toBeHidden()
  await expect(page.getByRole('heading', { name: 'Checkout' })).toBeVisible()
})

test(${JSON.stringify(names.goneAfterClick)}, async ({ page }) => {
  await page.goto('/checkout')
  await page.getByTestId('accept').click()
  await expect(page.getByTestId('accept')).toBeHidden()
})

test(${JSON.stringify(names.goneAfterInside)}, async ({ page }) => {
  await page.goto('/checkout')
  await page.getByTestId('cookies').getByRole('button', { name: 'Accept cookies' }).click()
  await expect(page.getByTestId('cookies')).toBeHidden()
})

test(${JSON.stringify(names.goneAfterSeen)}, async ({ page }) => {
  await page.goto('/checkout')
  await expect(page.getByTestId('cookies')).toBeVisible()
  await page.getByTestId('accept').click()
  await expect(page.getByTestId('cookies')).not.toBeVisible()
})

test(${JSON.stringify(names.madeUp)}, async ({ page }) => {
  await page.route('**/checkout', { contentType: 'text/html', body: '<h1>Order placed</h1>' })
  await page.goto('/checkout')
  await expect(page.getByRole('heading', { name: 'Order placed' })).toBeVisible()
})

test(${JSON.stringify(names.dataRoute)}, async ({ page }) => {
  await page.route('**/api/status', { contentType: 'application/json', body: '{"state":"Ready"}' })
  await page.goto('/checkout')
  await expect(page.getByTestId('status')).toHaveText('Ready')
})

test(${JSON.stringify(names.both)}, async ({ page }) => {
  await page.route('**/checkout', { contentType: 'text/html', body: '<h1>Order placed</h1>' })
  await page.goto('/checkout')
  await expect(page.getByRole('heading', { name: 'Order placed' })).toBeVisible()
  await expect(page.getByTestId('eror-banner')).toBeHidden()
})
`

// The line of the test source a piece of it is on, from 1.
function lineOf(text: string): number {
  return tests.slice(0, tests.indexOf(text)).split('\n').length
}

test(`a test whose checks proved nothing about the app passes with R2's warning, on ${engine.label}`, async (t) => {
  const site = await servePages(t, { '/checkout': checkout })
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: ${engine.target(`baseUrl: ${JSON.stringify(site.url)}`)} } }`),
    [file]: tests,
  })
  const run = await runProject(t, root, { env: engine.environment })
  const strict = await runProject(t, root, { env: engine.environment, args: ['--strict'] })

  const warned = (name: string, reason: string): string => {
    const result = testNamed(run, name)
    assert.equal(result.status, 'passed', `${name}: ${result.failure?.message}`)
    assert.deepEqual([result.warning?.rule, result.warning?.reason], ['R2', reason], `${name}: ${JSON.stringify(result.warning)}`)
    return result.warning?.message ?? ''
  }
  const clean = (name: string): void => {
    const result = testNamed(run, name)
    assert.equal(result.status, 'passed', `${name}: ${result.failure?.message}`)
    assert.equal(result.warning, undefined, `${name}: ${JSON.stringify(result.warning)}`)
  }

  await t.test('checks that never matched anything', () => {
    assert.equal(warned(names.misspelt, 'never_matched'), `Warning: R2 must-check\nEvery check of the page in this test passed on a locator that matched nothing: getByTestId('eror-banner') matched nothing at any point in this test (${file}:${lineOf("page.getByTestId('eror-banner')).toBeHidden()")}). A check on a locator that matches nothing passes whatever the app does.\nCheck the spelling, or first check that it is there.`)
    assert.equal(testNamed(run, names.misspelt).warning?.details?.['neverMatched'], "getByTestId('eror-banner')")
    assert.match(warned(names.countNone, 'never_matched'), /getByTestId\('eror-banner'\) matched nothing at any point in this test/)
  })
  await t.test('checks of something that was there are clean', () => {
    clean(names.withRealCheck)
    clean(names.goneAfterClick)
    clean(names.goneAfterInside)
    clean(names.goneAfterSeen)
  })
  await t.test('a page the test made up', () => {
    assert.equal(warned(names.madeUp, 'made_up_page'), `Warning: R2 must-check\nEvery check of the page in this test read a page the test's own route answered: the test's route for '**/checkout' answered ${site.url}/checkout (${file}:${lineOf("getByRole('heading', { name: 'Order placed' })).toBeVisible()")}). A check of a page the test's own route answered passes whatever the app does.\nCheck a page the app serves, and route only the requests that page makes.`)
    assert.deepEqual([testNamed(run, names.madeUp).madeUpResponses, testNamed(run, names.madeUp).madeUpDocuments], [1, 1], 'the result counts the response the route made up, a document')
    clean(names.dataRoute)
    assert.deepEqual([testNamed(run, names.dataRoute).madeUpResponses, testNamed(run, names.dataRoute).madeUpDocuments], [1, undefined], 'a route that answered data made up a response and no document, and the result says so')
  })
  await t.test('both together', () => {
    const said = warned(names.both, 'made_up_page')
    assert.match(said, /^Warning: R2 must-check\nEvery check of the page in this test read a page the test's own route answered, or passed on a locator that matched nothing: the test's route for '\*\*\/checkout' answered http:\/\/127\.0\.0\.1:\d+\/checkout \(tests\/proof\.retest\.ts:\d+\); getByTestId\('eror-banner'\) matched nothing at any point in this test \(tests\/proof\.retest\.ts:\d+\)\. Such a check passes whatever the app does\.\n/)
    assert.match(said, /\nCheck a page the app serves, and first check that what you look for is there\.$/)
  })
  await t.test('the run passes, and a strict run stops on the warnings', () => {
    assert.equal(run.exit.code, 0, run.stderr)
    assert.equal(strict.exit.code, 2, strict.stderr)
    assert.match(strict.result?.failure?.message ?? '', /^4 tests passed with a warning, and this run is strict\./)
  })
})

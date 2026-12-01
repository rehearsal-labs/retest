import type { TestContext } from 'node:test'
import type { WebEngine } from '../../src/browser/contract.ts'
import type { FinishedRun } from './cli-harness.ts'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { servePages } from './browser-harness.ts'
import { configSource, runProject, testNamed, writeProject } from './cli-harness.ts'
import { drivenByPlaywright } from './engines.ts'

// R1 on the Playwright driver, decision D117: a secret is refused when any document that can read its field is made up,
// or one Retest cannot tell from a made-up one, and still typed into a real page that runs a made-up script beside a
// made-up frame of another site (D84). A real `retest run` per engine: each refused case fails by name, the accepted
// one passes, and the value is in nothing the run wrote or printed.

const engines: readonly WebEngine[] = ['chromium', 'firefox', 'webkit']
const skip = drivenByPlaywright() ? undefined : 'These cases are the Playwright driver\'s; set RETEST_DRIVER=playwright to run them.'
// Made up, with spaces so its encoded forms differ, and no run of ten characters that English or Retest's own words hold.
const value = 'Pw7q Ry2k-M8zt 5Lw3'

const field = '<label>Password <input type="password"></label>'
const pages: Record<string, string> = {
  '/with-widget': `<!doctype html><title>With a widget</title>${field}<iframe src="/widget"></iframe>`,
  '/framed': '<!doctype html><title>Framed</title><p>Framed</p><iframe src="/form"></iframe>',
  '/a': `<!doctype html><title>A</title><p>Server A</p>${field}`,
  '/signed': `<!doctype html><title>Sign in</title>${field}`,
  '/opener-with-widget': '<!doctype html><title>Opener</title><button onclick="window.open(\'/signed\')">Sign in</button><iframe src="/widget"></iframe>',
  '/b': '<!doctype html><title>B</title><p>Server B</p>',
  // A page with a field that opens a helper of its own site; the test makes the helper up with a route of the context.
  '/with-helper': `<!doctype html><title>With a helper</title>${field}<button onclick="window.open('/helper')">Help</button>`,
  // A page that opens two windows by name: the one with the field, and a helper the test makes up.
  '/hub': '<!doctype html><title>Hub</title><button onclick="window.open(\'/signed\', \'field\')">Sign in</button><button onclick="window.open(\'/maker\', \'maker\')">Maker</button>',
  // The frame is on the same server under another name, so it is of another site.
  '/scripted': `<!doctype html><title>Scripted</title><p data-testid="ran">Waiting</p>${field}<script>document.write('<iframe src="' + location.href.replace('127.0.0.1', 'localhost').replace('/scripted', '/cross') + '"></iframe>')</script><script src="/app.js"></script>`,
}

const tests = String.raw`import { expect, secret, test } from '@rehearsal-labs/retest'

test('a popup a made-up page wrote', async ({ page }) => {
  await page.route('**/opener', { contentType: 'text/html', body: '<!doctype html><button onclick="const w = window.open(\'about:blank\'); w.document.write(\'<label>Password <input type=password></label>\'); w.document.close()">Write</button>' })
  await page.goto('/opener')
  const popup = await page.popup(() => page.getByRole('button', { name: 'Write' }).click())
  await expect(popup.getByLabel('Password')).toBeVisible()
  await popup.getByLabel('Password').fill(secret('password'))
})

test('a page from the server that a made-up page opened', async ({ page }) => {
  await page.route('**/opener', { contentType: 'text/html', body: '<!doctype html><button onclick="window.open(\'/signed\')">Sign in</button>' })
  await page.goto('/opener')
  const popup = await page.popup(() => page.getByRole('button', { name: 'Sign in' }).click())
  await expect(popup.getByLabel('Password')).toBeVisible()
  await popup.getByLabel('Password').fill(secret('password'))
})

test('a page from the server opened by a page with a made-up frame of its own site', async ({ page }) => {
  await page.route('**/widget', { contentType: 'text/html', body: '<!doctype html><p>Widget</p>' })
  await page.goto('/opener-with-widget')
  await expect(page.frame(page.locator('iframe')).getByText('Widget')).toBeVisible()
  const popup = await page.popup(() => page.getByRole('button', { name: 'Sign in' }).click())
  await expect(popup.getByLabel('Password')).toBeVisible()
  await popup.getByLabel('Password').fill(secret('password'))
})

test("a made-up frame of the page's own site beside a real field", async ({ page }) => {
  await page.route('**/widget', { contentType: 'text/html', body: '<!doctype html><p>Widget</p>' })
  await page.goto('/with-widget')
  await expect(page.frame(page.locator('iframe')).getByText('Widget')).toBeVisible()
  await page.getByLabel('Password').fill(secret('password'))
})

test('a field inside a made-up frame', async ({ page }) => {
  await page.route('**/form', { contentType: 'text/html', body: '<!doctype html><label>Password <input type=password></label>' })
  await page.goto('/framed')
  const form = page.frame(page.locator('iframe'))
  await expect(form.getByLabel('Password')).toBeVisible()
  await form.getByLabel('Password').fill(secret('password'))
})

test('a page a route served, gone back to after the route went', async ({ page }) => {
  await page.route('**/a', { contentType: 'text/html', headers: { 'cache-control': 'max-age=600' }, body: '<!doctype html><p>Made up A</p><label>Password <input type=password></label>' })
  await page.goto('/a')
  await page.goto('/b')
  await page.unroute('**/a')
  await page.goBack()
  await expect(page.getByLabel('Password')).toBeVisible()
  await page.getByLabel('Password').fill(secret('password'))
})

test('a made-up page the field\'s page opened', async ({ page }) => {
  await page.context().route('**/helper', { contentType: 'text/html', body: '<!doctype html><title>Helper</title><p>Helper</p>' })
  await page.goto('/with-helper')
  const helper = await page.popup(() => page.getByRole('button', { name: 'Help' }).click())
  await expect(helper.getByText('Helper')).toBeVisible()
  await page.getByLabel('Password').fill(secret('password'))
})

test('a made-up page opened beside the field\'s page, which can reach it by name', async ({ page }) => {
  await page.context().route('**/maker', { contentType: 'text/html', body: '<!doctype html><title>Maker</title><p>Maker</p>' })
  await page.goto('/hub')
  const signIn = await page.popup(() => page.getByRole('button', { name: 'Sign in' }).click())
  const maker = await page.popup(() => page.getByRole('button', { name: 'Maker' }).click())
  await expect(maker.getByText('Maker')).toBeVisible()
  await expect(signIn.getByLabel('Password')).toBeVisible()
  await signIn.getByLabel('Password').fill(secret('password'))
})

test('a made-up page the field\'s page opened, gone from its window before the secret', async ({ page }) => {
  await page.context().route('**/helper', { contentType: 'text/html', body: '<!doctype html><title>Helper</title><p>Helper</p>' })
  await page.goto('/with-helper')
  const helper = await page.popup(() => page.getByRole('button', { name: 'Help' }).click())
  await expect(helper.getByText('Helper')).toBeVisible()
  await helper.goto('/b')
  await expect(helper.getByText('Server B')).toBeVisible()
  await page.getByLabel('Password').fill(secret('password'))
  await expect(page.getByLabel('Password')).toHaveValue('{{password}}')
})

test('a real page with a made-up script and a made-up frame of another site', async ({ page }) => {
  await page.route('**/app.js', { contentType: 'text/javascript', body: "document.querySelector('[data-testid=ran]').textContent = 'Ran'" })
  await page.route('**/cross', { contentType: 'text/html', body: '<!doctype html><p>Cross</p>' })
  await page.goto('/scripted')
  await expect(page.getByTestId('ran')).toHaveText('Ran')
  await expect(page.frame(page.locator('iframe')).getByText('Cross')).toBeVisible()
  await page.getByLabel('Password').fill(secret('password'))
  await expect(page.getByLabel('Password')).toHaveValue('{{password}}')
})
`

/** Each refused case: which document the refusal names (R1's facts, lane C4), its address's path, and the words it must have. */
const refused: Readonly<Record<string, { readonly reader: string; readonly path: RegExp; readonly words: RegExp }>> = {
  'a page from the server that a made-up page opened': { reader: 'opener', path: /\/opener$/, words: /a document of a page that opened this one at http:\/\/127\.0\.0\.1:\d+\/opener shows a made-up response/ },
  'a page from the server opened by a page with a made-up frame of its own site': { reader: 'opener', path: /\/widget$/, words: /a document of a page that opened this one at http:\/\/127\.0\.0\.1:\d+\/widget shows a made-up response/ },
  "a made-up frame of the page's own site beside a real field": { reader: 'frame', path: /\/widget$/, words: /a frame of the page at http:\/\/127\.0\.0\.1:\d+\/widget shows a made-up response/ },
  'a field inside a made-up frame': { reader: 'field', path: /\/[\w-]+$/, words: /the field's own document at http:\/\/127\.0\.0\.1:\d+\/[\w-]+ shows a made-up response/ },
  'a page a route served, gone back to after the route went': { reader: 'served-before', path: /\/a$/, words: /a made-up response answered http:\/\/127\.0\.0\.1:\d+\/a earlier in this test.*\nType the secret in a test that does not make up http:\/\/127\.0\.0\.1:\d+\/a\.$/ },
  "a made-up page the field's page opened": { reader: 'popup', path: /\/helper$/, words: /a page this one opened at http:\/\/127\.0\.0\.1:\d+\/helper shows a made-up response/ },
  "a made-up page opened beside the field's page, which can reach it by name": { reader: 'by-name', path: /\/maker$/, words: /another page opened from the same pages at http:\/\/127\.0\.0\.1:\d+\/maker, which can reach this one by name, shows a made-up response/ },
}

// R1's refusal of a made-up document in its form: the rule's line, the facts the driver gave, and what to do.
function assertMadeUp(failure: { readonly message: string; readonly details?: Record<string, unknown> } | undefined, reader: string, path: RegExp): void {
  const { rule, check, reader: named, address, inputSent, ...rest } = failure?.details ?? {}
  assert.deepEqual({ rule, check, reader: named, inputSent, rest }, { rule: 'R1', check: 'made-up-reader', reader, inputSent: false, rest: {} }, failure?.message)
  assert.match(String(address), /^http:\/\/127\.0\.0\.1:\d+\//, failure?.message)
  assert.match(String(address), path, failure?.message)
  assert.match(failure?.message ?? '', /^Refused: R1 secret-stays-out\nCould not fill (?:frame\(locator\('iframe'\)\)\.)?getByLabel\('Password'\) with \{\{password\}\}: /)
}

// Every form a value could be written in, and every run of ten characters of it.
const wanted: readonly Buffer[] = [
  value,
  encodeURIComponent(value),
  value.replaceAll(' ', '+'),
  JSON.stringify(value).slice(1, -1),
  Buffer.from(value).toString('base64'),
  ...Array.from({ length: value.length - 9 }, (_, index) => value.slice(index, index + 10)),
].map((form) => Buffer.from(form)).concat([Buffer.from(value, 'utf16le')])

// The files under `folder` that hold the value in any form or part, as paths relative to it.
function holding(folder: string): string[] {
  return readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter((path) => {
    const file = join(folder, path)
    return statSync(file).isFile() && wanted.some((form) => readFileSync(file).includes(form))
  })
}

function targetOf(engine: WebEngine, baseUrl: string): string {
  return engine === 'chromium' ? `chrome({ baseUrl: ${JSON.stringify(baseUrl)} })` : `{ browser: '${engine}', baseUrl: ${JSON.stringify(baseUrl)} }`
}

async function madeUpRun(t: TestContext, engine: WebEngine): Promise<FinishedRun> {
  const site = await servePages(t, pages)
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: ${targetOf(engine, site.url)} }, secrets: { password: env('RETEST_MADE_UP_PASSWORD') } }`),
    'tests/made-up.retest.ts': tests,
  })
  return runProject(t, root, { reporter: 'human', args: ['--no-agent'], env: { RETEST_MADE_UP_PASSWORD: value } })
}

for (const engine of engines) {
  test(`${engine}: a secret is refused where a made-up document can read its field, and typed into a real page a made-up script runs in`, { skip }, async (t) => {
    const run = await madeUpRun(t, engine)
    for (const [name, { reader, path, words }] of Object.entries(refused)) {
      await t.test(name, () => {
        const result = testNamed(run, name)
        assert.equal(result.status, 'failed', `${name}: ${result.failure?.message ?? 'no failure'}`)
        assertMadeUp(result.failure, reader, path)
        assert.match(result.failure?.message ?? '', words)
      })
    }
    // A popup the made-up page wrote shows about:blank on Chromium and WebKit, where the runner types a secret only on a
    // web address it may go to, so it refuses before the driver looks. Firefox gives the written popup its opener's
    // address, as document.open() does by the standard, and the driver refuses it as a document of an address a route
    // served. Either way it is refused by name and nothing is typed.
    await t.test('a popup a made-up page wrote', () => {
      const result = testNamed(run, 'a popup a made-up page wrote')
      assert.equal(result.status, 'failed', result.failure?.message)
      const message = result.failure?.message ?? ''
      if (result.failure?.details?.['check'] === 'made-up-reader') {
        assertMadeUp(result.failure, String(result.failure.details['reader']), /\/opener$/)
        assert.match(message, /the field's own document at http:\/\/127\.0\.0\.1:\d+\/opener shows a made-up response|a made-up response answered http:\/\/127\.0\.0\.1:\d+\/opener earlier in this test/)
      } else {
        assert.deepEqual(result.failure?.details, { origin: null, rule: 'R1' }, message)
        assert.match(message, /^Refused: R1 secret-stays-out\nRetest did not type the secret "password": the page has not opened a web address yet/)
      }
      t.diagnostic(`${engine}: the popup a made-up page wrote: ${message}`)
    })
    await t.test("a made-up page the field's page opened takes nothing once its window shows a real page", () => {
      const result = testNamed(run, "a made-up page the field's page opened, gone from its window before the secret")
      assert.equal(result.status, 'passed', result.failure?.message)
    })
    await t.test('a real page with a made-up script and a made-up frame of another site takes the secret', () => {
      const result = testNamed(run, 'a real page with a made-up script and a made-up frame of another site')
      assert.equal(result.status, 'passed', result.failure?.message)
    })
    await t.test('the run folder and the terminal never hold the value', () => {
      assert.deepEqual(holding(run.output), [], 'no file of the run folder holds the value in any form or part')
      assert.equal(wanted.some((form) => Buffer.from(run.stdout).includes(form)), false, 'stdout holds no form of the value')
      assert.equal(wanted.some((form) => Buffer.from(run.stderr).includes(form)), false, 'stderr holds no form of the value')
    })
  })
}

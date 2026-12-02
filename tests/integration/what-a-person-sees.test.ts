import assert from 'node:assert/strict'
import { test } from 'node:test'
import { servePages } from './browser-harness.ts'
import { configSource, runProject, testNamed, writeProject } from './cli-harness.ts'
import { engineUnderTest } from './engines.ts'

// A check passes only on what a person sees, and an action fails saying what a person would find, on the engine under
// test. The Firefox and WebKit files run this suite on those engines. Each case is a test of one run, read by its name.

const engine = engineUnderTest()

const names = {
  contentsShown: 'a wrapper with display contents whose text is on screen is visible',
  contentsNotHidden: 'toBeHidden() fails on a wrapper with display contents whose text is on screen',
  contentsChildrenHidden: 'a wrapper with display contents whose children are all hidden is hidden',
  contentsNested: 'nested wrappers with display contents around text on screen are visible',
  contentsEmpty: 'a wrapper with display contents and no children is hidden',
  contentsText: 'a wrapper with display contents around its own text is visible',
  option: 'an option of a list box on screen is visible',
  inert: 'a click on a button inside an inert part of the page fails saying it is inert, and the page hears no click',
  shadowText: 'an element whose text is in its open shadow root is not empty',
  shadowEmpty: 'toBeEmpty() fails on an element whose text is in its open shadow root',
  containsNothing: "toContainText('') is refused by name",
  containsBlank: "toContainText('  ') is refused by name",
  containsNone: 'toContainText([]) is refused by name',
} as const

const page = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Seen</title><link rel="icon" href="data:,"></head>
<body>
<div data-testid="banner" style="display: contents"><p>Card declined</p></div>
<div data-testid="gone" style="display: contents"><p style="display: none">Gone</p><span hidden>Also gone</span></div>
<div data-testid="outer" style="display: contents"><div style="display: contents"><span>Nested text</span></div></div>
<div data-testid="empty" style="display: contents"></div>
<div data-testid="loose" style="display: contents">Loose text</div>
<select multiple aria-label="Roles"><option>Admin</option><option>Viewer</option></select>
<div inert><button type="button" data-testid="inert-save">Save</button></div>
<error-list data-testid="errors"></error-list>
<script>
customElements.define('error-list', class extends HTMLElement {
  constructor() {
    super()
    this.attachShadow({ mode: 'open' }).textContent = '3 errors'
  }
})
document.querySelector('[data-testid="inert-save"]').addEventListener('click', () => fetch('/inert-click', { method: 'POST' }))
</script>
</body>
</html>`

const tests = `import { expect, test } from '@rehearsal-labs/retest'

test(${JSON.stringify(names.contentsShown)}, async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('banner')).toBeVisible()
})

test(${JSON.stringify(names.contentsNotHidden)}, async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('banner')).toBeHidden({ timeout: 500 }) // a check that must fail: no wait is wanted
})

test(${JSON.stringify(names.contentsChildrenHidden)}, async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('gone')).toBeHidden()
})

test(${JSON.stringify(names.contentsNested)}, async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('outer')).toBeVisible()
})

test(${JSON.stringify(names.contentsEmpty)}, async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('empty')).toBeHidden()
})

test(${JSON.stringify(names.contentsText)}, async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('loose')).toBeVisible()
})

test(${JSON.stringify(names.option)}, async ({ page }) => {
  await page.goto('/')
  await expect(page.getByRole('option', { name: 'Admin' })).toBeVisible()
})

test(${JSON.stringify(names.inert)}, async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('inert-save').click({ timeout: 500 }) // the part stays inert, so no wait is wanted
})

test(${JSON.stringify(names.shadowText)}, async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('errors')).not.toBeEmpty()
})

test(${JSON.stringify(names.shadowEmpty)}, async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('errors')).toBeEmpty({ timeout: 500 }) // a check that must fail: no wait is wanted
})

test(${JSON.stringify(names.containsNothing)}, async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('banner')).toContainText('')
})

test(${JSON.stringify(names.containsBlank)}, async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('banner')).toContainText('  ')
})

test(${JSON.stringify(names.containsNone)}, async ({ page }) => {
  await page.goto('/')
  await expect(page.locator('#nothing-here')).toContainText([])
})
`

test(`what a person sees decides each check and each action, on ${engine.label}`, async (t) => {
  const site = await servePages(t, { '/': page })
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: ${engine.target(`baseUrl: ${JSON.stringify(site.url)}`)} } }`),
    'tests/seen.retest.ts': tests,
  })
  const run = await runProject(t, root, { env: engine.environment })
  const passed = (name: string): void => {
    const result = testNamed(run, name)
    assert.equal(result.status, 'passed', `${name}: ${result.failure?.message}`)
  }
  const failed = (name: string, failureClass: string): string => {
    const result = testNamed(run, name)
    assert.deepEqual([result.status, result.failure?.class], ['failed', failureClass], `${name}: ${result.failure?.message}`)
    return result.failure?.message ?? ''
  }

  await t.test('display contents', () => {
    passed(names.contentsShown)
    assert.match(failed(names.contentsNotHidden, 'check_failed'), /^getByTestId\('banner'\) is visible\./)
    passed(names.contentsChildrenHidden)
    passed(names.contentsNested)
    passed(names.contentsEmpty)
    passed(names.contentsText)
  })
  await t.test(names.option, () => passed(names.option))
  await t.test(names.inert, () => {
    const said = failed(names.inert, 'not_actionable')
    assert.match(said, /^Could not click getByTestId\('inert-save'\) within \d+ ms: it is inert\. The page has switched it off, as pages do behind an open dialog\.\nClose the dialog or panel the page opened in front of it, or check why the page keeps it inert\.$/)
    assert.equal(site.posts('/inert-click'), 0, 'the page heard no click')
  })
  await t.test('text in an open shadow root', () => {
    passed(names.shadowText)
    failed(names.shadowEmpty, 'check_failed')
  })
  await t.test('an expected text that every element contains', () => {
    for (const name of [names.containsNothing, names.containsBlank]) {
      assert.match(failed(name, 'usage'), /^toContainText\(\) got an empty text, which every element contains, so the check proves nothing\.\nName the text you expect the element to contain\.$/)
    }
    assert.match(failed(names.containsNone, 'usage'), /^toContainText\(\) got an empty list, which any elements match, none included, so the check proves nothing\.\nName the texts you expect, or check how many elements match with toHaveCount\(\)\.$/)
  })
})

import type { TestContext } from 'node:test'
import type { EngineName, TestEngine } from './engines.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { servePages } from './browser-harness.ts'
import { budgets, configSource, runProject, testNamed, writeProject, type FinishedRun } from './cli-harness.ts'
import { drivenByPlaywright, engineUnderTest } from './engines.ts'

// Lane D2, C-043 to C-050: Playwright's checks as Retest judges them, through whole runs of `retest run`, on Chromium,
// Firefox and WebKit on the Playwright driver. A check about one element fails ambiguous on the first look that finds
// several; text is compared as Playwright's checks compare it; a value is read through a label; aria-disabled counts
// only on roles that take it; the options Playwright's checks take; the matchers that read one more fact of the element,
// each read where the page's scripts cannot reach; the value matchers; and what is refused by name. With the switch off,
// Retest's own Chromium driver judges the same checks that need no new fact alike, and refuses the others by name.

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

// The page every check reads. Its own script replaces the browser's functions a look could ask, so a look that read
// through the page's world would see a focused, empty, editable element with every attribute and class it asked for.
const page = String.raw`<!doctype html>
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

// Review finding 5: what a person could see of a button inside frames. Every document's own script makes each box read as
// the top left corner of its viewport, so a look that asked the page's world would find every button in view.
const lies = '<script>Element.prototype.getBoundingClientRect = () => ({ left: 0, top: 0, right: 10, bottom: 10, width: 10, height: 10, x: 0, y: 0 })</script>'
const srcdoc = (html: string): string => html.replaceAll('&', '&amp;').replaceAll('"', '&quot;')
const at = (top: number, name: string): string => `<button style="position: absolute; left: 0; top: ${top}px; height: 40px">${name}</button>`
const inner = `<body style="margin: 0">${at(20, 'Inner seen')}${at(200, 'Inner cut')}${lies}</body>`
const outer = `<body style="margin: 0"><iframe title="Inner" style="position: absolute; top: 300px; left: 0; width: 300px; height: 300px; border: 0" srcdoc="${srcdoc(inner)}"></iframe><div style="height: 2000px"></div>${lies}</body>`
const framesPage = `<!doctype html>
<html><head><title>Frames</title>
<style>body { margin: 0 } iframe { border: 0; display: block; width: 300px; left: 0 }</style></head>
<body>
<iframe title="Near the fold" style="position: absolute; top: calc(100vh - 100px); height: 300px" srcdoc="${srcdoc(`<body style="margin: 0">${at(10, 'Seen')}${at(90, 'Quarter')}${at(200, 'Cut')}${lies}</body>`)}"></iframe>
<iframe title="Below the fold" style="position: absolute; top: calc(100vh + 1500px); left: 320px; height: 100px" srcdoc="${srcdoc(`<body style="margin: 0">${at(0, 'Pay')}${lies}</body>`)}"></iframe>
<iframe title="Outer" style="position: absolute; top: 0; left: 640px; height: 400px" srcdoc="${srcdoc(outer)}"></iframe>
<div style="height: 4000px"></div>
${lies}
</body></html>`

const names = {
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

const tests = `import { expect, test } from '@rehearsal-labs/retest'

test(${JSON.stringify(names.ambiguous)}, async ({ page }) => {
  await page.goto('/checks')
  await expect(page.getByRole('listitem')).toHaveText('Milk', { timeout: 20000 })
})

test(${JSON.stringify(names.hidden)}, async ({ page }) => {
  await page.goto('/checks')
  await expect(page.getByRole('listitem')).toBeHidden({ timeout: 20000 })
})

test(${JSON.stringify(names.text)}, async ({ page }) => {
  await page.goto('/checks')
  await expect(page.getByTestId('shy')).toHaveText('Release checklist')
  await expect(page.getByTestId('spaced')).toHaveText(/^Saved\\s+3 tasks$/)
  await expect(page.getByTestId('spaced')).not.toHaveText(/^Saved 3 tasks$/)
  await expect(page.getByTestId('spaced')).toHaveText('Saved 3 tasks')
})

test(${JSON.stringify(names.label)}, async ({ page }) => {
  await page.goto('/checks')
  await expect(page.getByText('Title')).toHaveValue('Release', { timeout: 1000 }) // on Retest's own driver it fails on purpose, so a short time keeps the run short
})

test(${JSON.stringify(names.plainInside)}, async ({ page }) => {
  await page.goto('/checks')
  await expect(page.getByTestId('plain-inside')).toBeEnabled({ timeout: 1000 }) // on Retest's own driver it fails on purpose, so a short time keeps the run short
})

test(${JSON.stringify(names.roleInside)}, async ({ page }) => {
  await page.goto('/checks')
  await expect(page.getByTestId('button-inside')).toBeDisabled({ timeout: 1000 }) // on Retest's own driver it fails on purpose, so a short time keeps the run short
})

test(${JSON.stringify(names.insideButton)}, async ({ page }) => {
  await page.goto('/checks')
  await expect(page.getByTestId('label-of-disabled')).toBeDisabled({ timeout: 1000 }) // on Retest's own driver it fails on purpose, so a short time keeps the run short
})

test(${JSON.stringify(names.options)}, async ({ page }) => {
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

test(${JSON.stringify(names.facts)}, async ({ page }) => {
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

test(${JSON.stringify(names.viewport)}, async ({ page }) => {
  await page.goto('/checks')
  await expect(page.getByRole('heading')).toBeInViewport()
  await expect(page.getByRole('heading')).toBeInViewport({ ratio: 1 })
  await expect(page.getByTestId('far')).not.toBeInViewport()
  await expect(page.getByTestId('scrolled-away')).not.toBeInViewport()
  await expect(page.getByTestId('missing')).not.toBeInViewport()
})

test(${JSON.stringify(names.password)}, async ({ page }) => {
  await page.goto('/checks')
  await expect(page.getByTestId('password')).not.toHaveAttribute('value', 'nothing', { timeout: 1000 }) // it passes neither way on purpose, so a short time keeps the run short
})

test(${JSON.stringify(names.refusedMatcher)}, async ({ page }) => {
  await page.goto('/checks')
  await Reflect.get(expect(page.getByRole('heading')), 'toHaveRole').call(expect(page.getByRole('heading')), 'heading')
})

test(${JSON.stringify(names.refusedOption)}, async ({ page }) => {
  await page.goto('/checks')
  await expect(page.getByRole('heading')).toHaveText('Checks', Object.fromEntries([['useInnerText', true]]))
})

test(${JSON.stringify(names.predicate)}, async ({ page }) => {
  await page.goto('/checks')
  await Reflect.apply(Reflect.get(expect(page), 'toHaveURL'), expect(page), [(url: URL) => url.pathname === '/checks'])
})

test(${JSON.stringify(names.values)}, async () => {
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

test(${JSON.stringify(names.valueFails)}, async () => {
  expect(3).toBeGreaterThan(5)
})

test(${JSON.stringify(names.checkedLabel)}, async ({ page }) => {
  await page.goto('/checks')
  await expect(page.getByTestId('agree-label')).toBeChecked({ timeout: 1000 }) // on Retest's own driver it fails on purpose, so a short time keeps the run short
  await expect(page.getByTestId('picked')).toBeChecked()
})

test(${JSON.stringify(names.imagesLoaded)}, async ({ page }) => {
  await page.goto('/checks')
  await expect(page.getByTestId('loaded-image')).toBeLoaded()
  await expect(page.getByTestId('picture')).toBeLoaded()
  await expect(page.getByTestId('broken-image')).not.toBeLoaded()
  await expect(page.getByTestId('no-source')).not.toBeLoaded()
})

test(${JSON.stringify(names.imageBroken)}, async ({ page }) => {
  await page.goto('/checks')
  await expect(page.getByTestId('broken-image')).toBeLoaded({ timeout: 1000 }) // it fails on purpose, so a short time keeps the run short
})

test(${JSON.stringify(names.imageBackground)}, async ({ page }) => {
  await page.goto('/checks')
  await expect(page.getByTestId('hero')).toBeLoaded()
})

test(${JSON.stringify(names.imageInput)}, async ({ page }) => {
  await page.goto('/checks')
  await expect(page.getByTestId('image-input')).toBeLoaded()
})

test(${JSON.stringify(names.aligned)}, async ({ page }) => {
  await page.goto('/checks')
  await expect(page.getByTestId('crooked-title')).toBeMisaligned('top')
  await expect(page.getByTestId('straight-title')).not.toBeMisaligned('top')
  await expect(page.getByText('Alpha')).toBeMisaligned('top', { with: page.getByText('Gamma') })
  await expect(page.getByText('Alpha')).not.toBeMisaligned('top', { with: [page.getByText('Beta')] })
  await expect(page.getByTestId('centred')).not.toBeMisaligned('center')
  await expect(page.getByTestId('centred')).toBeMisaligned('left')
})

test(${JSON.stringify(names.misalignedFails)}, async ({ page }) => {
  await page.goto('/checks')
  await expect(page.getByTestId('crooked-title')).not.toBeMisaligned('top', { timeout: 1000 }) // it fails on purpose, so a short time keeps the run short
})

test(${JSON.stringify(names.alignOne)}, async ({ page }) => {
  await page.goto('/checks')
  await expect(page.getByTestId('red')).toBeMisaligned('top', { timeout: 1000 }) // it passes neither way on purpose, so a short time keeps the run short
})

test(${JSON.stringify(names.framesInView)}, async ({ page }) => {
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

test(${JSON.stringify(names.urlPatternCase)}, async ({ page }) => {
  await page.goto('/checks')
  // The pattern ignores case, which does not cross to the runner, so the address /checks is judged neither way.
  await expect(page).not.toHaveURL(new URLPattern({ pathname: '/CHECKS' }, { ignoreCase: true }), { timeout: 1000 }) // it fails on purpose, so a short time keeps the run short
})

test(${JSON.stringify(names.lazyDeferred)}, async ({ page }) => {
  await page.goto('/checks')
  await expect(page.getByTestId('lazy-image')).not.toBeLoaded({ timeout: 1000 }) // it fails on purpose, so a short time keeps the run short
})

test(${JSON.stringify(names.lazyScrolled)}, async ({ page }) => {
  await page.goto('/checks')
  await page.scroll({ y: 10000 })
  // Its address answers 404, so once the browser loads it, it is broken.
  await expect(page.getByTestId('lazy-image')).not.toBeLoaded()
})

test(${JSON.stringify(names.frameBelowFold)}, async ({ page }) => {
  await page.goto('/frames')
  const below = page.frame(page.locator('iframe[title="Below the fold"]'))
  await expect(below.getByRole('button', { name: 'Pay' })).toBeInViewport({ timeout: 1000 }) // it fails on purpose, so a short time keeps the run short
})
`

async function run(t: TestContext, engine: TestEngine): Promise<FinishedRun> {
  const served = await servePages(t, { '/checks': page, '/frames': framesPage })
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: ${engine.target(`baseUrl: ${JSON.stringify(served.url)}`)} } }`),
    'tests/checks.retest.ts': tests,
  })
  // A check's budget of 20 seconds, so a check that kept looking past several matches would show in the test's time.
  return runProject(t, root, { env: engine.environment, timeouts: budgets({ assertion: 20_000, test: 120_000 }) })
}

type Ending = { status: string; class?: string; message?: string; durationMs: number }

/** What a test ended as, by its first failure, and how long it took. */
function ending(finished: FinishedRun, name: string): Ending {
  const result = testNamed(finished, name)
  return { status: result.status, durationMs: result.durationMs, ...(result.failure === undefined ? {} : { class: result.failure.class, message: result.failure.message }) }
}

function assertPassed(finished: FinishedRun, name: string): void {
  const ended = ending(finished, name)
  assert.equal(ended.status, 'passed', `${name}: ${JSON.stringify(ended)}`)
  assert.equal(ended.class, undefined, `${name}: ${JSON.stringify(ended)}`)
}

function assertFailed(finished: FinishedRun, name: string, failureClass: string, message: RegExp): Ending {
  const ended = ending(finished, name)
  assert.equal(ended.class, failureClass, `${name}: ${JSON.stringify(ended)}`)
  assert.match(ended.message ?? '', message, name)
  return ended
}

for (const engine of engines) {
  test(`${engine.label}: Playwright's checks as Retest judges them`, async (t) => {
    const finished = await run(t, engine)
    assert.notEqual(finished.exit.code, 0, finished.stderr)

    // C-043, C-044: several matches end the check on its first look, on every driver, though it had 20 seconds.
    const ambiguous = assertFailed(finished, names.ambiguous, 'ambiguous', /^getByRole\('listitem'\) matched 3 elements, and toHaveText needs exactly one\.$/)
    assert.ok(ambiguous.durationMs < 10_000, `the ambiguous check ended at once: ${ambiguous.durationMs} ms`)
    const hidden = assertFailed(finished, names.hidden, 'ambiguous', /^getByRole\('listitem'\) matched 3 elements, and toBeHidden needs exactly one\.$/)
    assert.ok(hidden.durationMs < 10_000, `toBeHidden ended at once: ${hidden.durationMs} ms`)

    // C-045 and C-048 are judged by Retest's own process on what every look reads, so every driver passes them alike.
    assertPassed(finished, names.text)
    assertPassed(finished, names.options)

    // C-050: value checks are the test's own, so the test passes with R2's warning, on every driver.
    const values = testNamed(finished, names.values)
    assert.equal(values.status, 'passed', JSON.stringify(values))
    assert.equal(values.failure, undefined, JSON.stringify(values.failure))
    assert.deepEqual([values.warning?.rule, values.warning?.reason], ['R2', 'page_not_checked'], JSON.stringify(values.warning))
    assertFailed(finished, names.valueFails, 'check_failed', /^Expected a number greater than 5, received 3\.$/)

    // What stays out is refused by name, on every driver.
    assertFailed(finished, names.refusedMatcher, 'unsupported', /^toHaveRole is not in Retest\. Find the element by its role with getByRole\(\) and check it with toBeVisible\(\)\.$/)
    assertFailed(finished, names.refusedOption, 'unsupported', /^toHaveText\(…, \{ useInnerText \}\) is not in Retest, which reads the element's text nodes\. Leave it out, or read innerText with page\.evaluate\(\) and check it with toBe\(\), a check that does not count as a check of the page \(R2\)\. Raw Playwright access has page\.evaluate\(\): give the test \{ raw: true \} and call page\.raw\(\)\.$/)
    assertFailed(finished, names.predicate, 'usage', /^Refused: R6 runner-judges\ntoHaveURL\(\) takes no function\./)
    // Review finding 12: Retest's own process judges the page's address on every driver, and a dropped ignoreCase never
    // lets a negated check pass.
    assertFailed(
      finished,
      names.urlPatternCase,
      'check_failed',
      /^The page is at "http:\/\/[^"]+\/checks", which matches new URLPattern\(\{ pathname: '\/CHECKS' \}\) only in another case\. Retest cannot read whether a URLPattern ignores case, so it judges this address neither way\. Pass a RegExp instead, with the i flag to ignore case\. Looked \d+ times? in 1000 ms\.$/,
    )

    if (!onPlaywright) {
      // Retest's own driver reads a label and aria-disabled as Retest 0.5.2 did, and refuses each check that needs a new
      // fact by name before any look.
      assertFailed(finished, names.label, 'check_failed', /^getByText\('Title'\) is not a field with a value\./)
      assertFailed(finished, names.plainInside, 'check_failed', /is disabled\./)
      assertPassed(finished, names.roleInside)
      assertFailed(finished, names.insideButton, 'check_failed', /is enabled\./)
      const refusal = /^expect\(getBy[A-Za-z]+\('[a-z-]+'\)\)\.to[A-Za-z]+\(\) runs on the Playwright driver, and this page runs on Retest's own driver\. Run the test with RETEST_DRIVER=playwright\.$/
      for (const name of [names.facts, names.viewport, names.password, names.imagesLoaded, names.imageBroken, names.imageBackground, names.imageInput, names.aligned, names.misalignedFails, names.alignOne, names.lazyDeferred, names.lazyScrolled]) {
        assertFailed(finished, name, 'unsupported', refusal)
      }
      for (const name of [names.framesInView, names.frameBelowFold]) {
        assertFailed(finished, name, 'unsupported', /\)\.toBeInViewport\(\) runs on the Playwright driver, and this page runs on Retest's own driver\. Run the test with RETEST_DRIVER=playwright\.$/)
      }
      // Retest's own driver reads the match itself for toBeChecked, as 0.5.2 did.
      assertFailed(finished, names.checkedLabel, 'check_failed', /^getByTestId\('agree-label'\) is not a checkbox, a radio button or an element with a checkable role\./)
      return
    }

    // C-046, C-047: the Playwright driver reads a value through a label and aria-disabled as Playwright's checks do.
    assertPassed(finished, names.label)
    assertPassed(finished, names.plainInside)
    assertPassed(finished, names.roleInside)
    assertPassed(finished, names.insideButton)

    // C-049: each fact is read in Playwright's own world, so the page's replaced functions change nothing.
    assertPassed(finished, names.facts)
    assertPassed(finished, names.viewport)

    // Review finding 5: a button inside frames is cut by every frame up to the page's viewport, each read in
    // Playwright's own world, though every document's script says each box sits at the top left of its viewport.
    assertPassed(finished, names.framesInView)
    assertFailed(finished, names.frameBelowFold, 'check_failed', /getByRole\('button', \{ name: 'Pay' \}\) is outside the viewport\. Looked \d+ times? in 1000 ms\.$/)

    // toBeChecked follows a label to its box, and reads aria-checked on an option, as Playwright's does.
    assertPassed(finished, names.checkedLabel)

    // toBeLoaded reads the image where the page's scripts cannot reach: they claim every image loaded at 640 by 480.
    assertPassed(finished, names.imagesLoaded)
    assertFailed(finished, names.imageBroken, 'check_failed', /^getByTestId\('broken-image'\) is broken: its picture's request ended with nothing to draw\. Looked \d+ times? in 1000 ms\.$/)
    const background = assertFailed(finished, names.imageBackground, 'unsupported', /^getByTestId\('hero'\) shows its picture as a CSS background image, which toBeLoaded does not read\. It reads an <img>, or the <img> of a <picture>\.$/)
    assert.ok(background.durationMs < 10_000, `the refusal came at once: ${background.durationMs} ms`)
    // Review finding 14: a lazy image far below the fold has not loaded, and its negation does not pass until the page
    // scrolls to it and the browser finds its address broken. Chromium and Firefox give it no address until then.
    assertFailed(
      finished,
      names.lazyDeferred,
      'check_failed',
      /^getByTestId\('lazy-image'\) has not (started loading its picture: it loads lazily, once it is near the viewport|loaded its picture: it loads lazily, and it is off screen)\. Scroll to it first\. Looked \d+ times? in 1000 ms\.$/,
    )
    assertPassed(finished, names.lazyScrolled)
    assertFailed(finished, names.imageInput, 'unsupported', /^getByTestId\('image-input'\) is an <input type="image">, which toBeLoaded does not read\./)

    // toBeMisaligned measures with the layout look, where the page's own getBoundingClientRect, which says every box is
    // the same, is not used; and its negation fails while a title is out of line, as a test of a layout bug does.
    assertPassed(finished, names.aligned)
    assertFailed(
      finished,
      names.misalignedFails,
      'check_failed',
      /^The 3 matches of getByTestId\('crooked-title'\) are out of line: their tops spread over 8 pixels, and match 3 of getByTestId\('crooked-title'\) sits \d+(\.\d)? pixels below the middle of them at \d+ pixels wide\. Looked \d+ times? in 1000 ms\.$/,
    )
    assertFailed(finished, names.alignOne, 'check_failed', /^getByTestId\('red'\) matched 1 element, and toBeMisaligned compares at least two\./)

    // R1: the value attribute of a password field is never read, so a check on it passes neither way.
    assertFailed(finished, names.password, 'check_failed', /^Retest does not read the value attribute of a password field, since a page can keep what was typed there \(R1\)\. Looked \d+ times? in 1000 ms\.$/)
    // The check's own record holds no value of the attribute it never read. (A look at a field reads its value, as every
    // look has, so the look's own observation event holds the field's value, redacted when it is a known secret.)
    const passwordTest = testNamed(finished, names.password)
    const judged = finished.events.filter((event) => (event.type === 'assertion.passed' || event.type === 'assertion.failed') && event.attemptId === passwordTest.attemptId)
    assert.equal(judged.length, 1, JSON.stringify(judged))
    assert.ok(!JSON.stringify(judged).includes('typed-value-9f3a'), 'the check records no value of the password field')
  })
}

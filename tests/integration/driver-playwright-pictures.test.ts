import type { TestContext } from 'node:test'
import type { WebEngine } from '../../src/driver/contract.ts'
import type { EventOf, FinishedRun } from './cli-harness.ts'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { launchPlaywright } from '../../src/driver/playwright/index.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { readPng } from '../../src/shared/png.ts'
import { browserPath } from '../support/test-browser.ts'
import { closeMs, scratchFolder, servePages, setupMs } from './browser-harness.ts'
import { budgets, configSource, eventsOf, resultOf, runProject, runRetest, testNamed, writeProject } from './cli-harness.ts'

// Playwright driver screenshots, frames, shadow-root animations, opening-document capture, and R1
// recorded-video pixel withholding on secret fields.
// Pure Retest screenshot/masking/animation/coordinate logic runs on Chromium; engine-specific capture
// during navigation and R1 recorded-video pixel withholding run across Chromium, Firefox, and WebKit.

const allEngines: readonly WebEngine[] = ['chromium', 'firefox', 'webkit']
const timeouts = budgets()
const platform = `${process.platform}-${process.arch}`

function passedScreenshot(run: FinishedRun, name: string): EventOf<'assertion.passed'> {
  const found = testNamed(run, name)
  assert.equal(found.status, 'passed', `${name}: ${JSON.stringify(found.failure)}`)
  const event = eventsOf(run.events, 'assertion.passed').find((each) => each.testId === found.testId && each.matcher === 'toHaveScreenshot')
  assert.ok(event !== undefined, `${name} has a passed screenshot assertion`)
  return event
}

function failedScreenshot(run: FinishedRun, name: string): EventOf<'assertion.failed'> {
  const found = testNamed(run, name)
  const event = eventsOf(run.events, 'assertion.failed').find((each) => each.testId === found.testId)
  assert.ok(event !== undefined, `${name} has a failed assertion; it ended ${found.status}: ${JSON.stringify(found.failure)}`)
  return event
}

function pixelsMatching(picture: ReturnType<typeof readPng>, wanted: (red: number, green: number, blue: number) => boolean): number {
  let count = 0
  for (let at = 0; at < picture.data.length; at += 4) if (wanted(picture.data[at] ?? 0, picture.data[at + 1] ?? 0, picture.data[at + 2] ?? 0)) count += 1
  return count
}

function pixelShare(picture: ReturnType<typeof readPng>, wanted: (red: number, green: number, blue: number) => boolean): number {
  return pixelsMatching(picture, wanted) / (picture.width * picture.height)
}

const isRedRgb = (red: number, green: number, blue: number): boolean => red > 200 && green < 60 && blue < 60
const isPureGreenRgb = (red: number, green: number, blue: number): boolean => red === 0 && green === 255 && blue === 0
const isSwatchRgb = (red: number, green: number, blue: number): boolean => red === 217 && green === 79 && blue === 48

// --- Core toHaveScreenshot options (C-059, C-060, C-061, Chromium) ---

const corePages = {
  '/low': '<!doctype html><body style="margin:0;background:#fff"><div style="height:1200px"></div><div data-testid="low" style="width:120px;height:80px;background:rgb(217,79,48)"></div></body>',
  '/big': '<!doctype html><body style="margin:0;background:#fff"><div data-testid="big" style="width:100px;height:2000px;background:rgb(43,93,138)"></div></body>',
  '/clock': `<!doctype html><body style="margin:0;background:#fff">
<p data-testid="clock" style="position:absolute;left:10px;top:10px;margin:0;font:24px monospace;background:#fff"></p>
<div style="position:absolute;left:10px;top:80px;width:100px;height:40px;background:rgb(43,93,138)"></div>
<script>document.querySelector('[data-testid="clock"]').textContent = String(Math.random()).slice(2, 12)</script></body>`,
  '/spin': `<!doctype html><style>@keyframes spin { from { transform: rotate(0deg) } to { transform: rotate(360deg) } }
#spinner { position: absolute; left: 40px; top: 40px; width: 80px; height: 80px; background: linear-gradient(90deg, rgb(255,0,0), rgb(0,0,255)); animation: spin 1s linear infinite }</style>
<body style="margin:0;background:#fff"><div id="spinner"></div></body>`,
  '/ticker': `<!doctype html><style>@keyframes slide { from { left: 10px } to { left: 300px } }
#ticker { position: absolute; top: 40px; left: 10px; width: 60px; height: 60px; background: rgb(255,0,0); animation: slide 2s linear infinite }</style>
<body style="margin:0;background:#fff"><div id="ticker" data-testid="ticker"></div></body>`,
  '/slider': `<!doctype html><style>@keyframes slide { from { left: 10px } to { left: 300px } }
#slider { position: absolute; top: 40px; left: 10px; width: 60px; height: 60px; background: rgb(255,0,0); animation: slide 2s linear infinite }</style>
<body style="margin:0;background:#fff"><div id="slider" data-testid="slider"></div></body>`,
  '/caret': `<!doctype html><body style="margin:0;background:#fff">
<input data-testid="field" style="position:absolute;left:10px;top:10px;width:300px;font:40px monospace;color:rgb(0,0,0);caret-color:rgb(255,0,0);border:0;outline:none;background:#fff">
<script>document.querySelector('[data-testid="field"]').focus()</script></body>`,
}

const coreTests = `import { expect, test } from '@rehearsal-labs/retest'

test('an element below the fold matches its baseline', { apps: ['web'] }, async ({ web }) => {
  await web.goto('/low')
  await expect(web.getByTestId('low')).toHaveScreenshot('low')
})

test('an element larger than the viewport fails by name', { apps: ['web'] }, async ({ web }) => {
  await web.goto('/big')
  await expect(web.getByTestId('big')).toHaveScreenshot('big')
})

test('a masked clock matches its baseline', { apps: ['web'] }, async ({ web }) => {
  await web.goto('/clock')
  await expect(web).toHaveScreenshot('clock', { mask: [web.getByTestId('clock')], maskColor: '#0f0' })
})

test('an unmasked clock, written as its baseline, differs on the next load', { apps: ['web'] }, async ({ web }) => {
  await web.goto('/clock')
  await expect(web).toHaveScreenshot('clock-plain')
})

test('a masked element that moves is painted over where the picture shows it, and matches its baseline', { apps: ['web'] }, async ({ web }) => {
  await web.goto('/ticker')
  await expect(web).toHaveScreenshot('ticker', { mask: [web.getByTestId('ticker')], maskColor: '#0f0' })
})

test('a moving element pictured by itself is clipped where the picture shows it, and matches its baseline', { apps: ['web'] }, async ({ web }) => {
  await web.goto('/slider')
  await expect(web.getByTestId('slider')).toHaveScreenshot('slider')
})

test('an endless animation is stopped for each picture and matches its baseline', { apps: ['web'] }, async ({ web }) => {
  await web.goto('/spin')
  await expect(web).toHaveScreenshot('spin')
})

test('an endless animation the check allows never settles', { apps: ['web'] }, async ({ web }) => {
  await web.goto('/spin')
  await expect(web).toHaveScreenshot('spin', { animations: 'allow', timeout: 3000 })
})

test('a focused field matches its baseline with its caret hidden', { apps: ['web'] }, async ({ web }) => {
  await web.goto('/caret')
  await expect(web).toHaveScreenshot('caret')
})

test('a page at a device scale factor of 2 is taken at CSS scale and matches its baseline', { apps: ['sharp'] }, async ({ sharp }) => {
  await sharp.goto('/low')
  await expect(sharp).toHaveScreenshot('sharp')
})

test('a baseline at the device scale matches its baseline', { apps: ['sharp'] }, async ({ sharp }) => {
  await sharp.goto('/low')
  await expect(sharp).toHaveScreenshot('sharp-device', { scale: 'device' })
})

test('a picture at CSS scale fails against one taken at the device scale, as one of Retest 0.5.2 would', { apps: ['sharp'] }, async ({ sharp }) => {
  await sharp.goto('/low')
  await expect(sharp).toHaveScreenshot('sharp-device')
})

test('fullPage is not in Retest', { apps: ['web'] }, async ({ web }) => {
  await web.goto('/low')
  await expect(web).toHaveScreenshot('whole', { fullPage: true } as never)
})
`

test('chromium: toHaveScreenshot scrolls, masks, stops animations, hides the caret and takes CSS scale, as Playwright does', { timeout: 300_000 }, async (t) => {
  const site = await servePages(t, corePages)
  const target = (scale: number): string => `chrome({ baseUrl: ${JSON.stringify(site.url)}, emulate: { viewport: { width: 400, height: 300 }, deviceScaleFactor: ${scale}, touch: false } })`
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: ${target(1)}, sharp: ${target(2)} } }`),
    'tests/pictures.retest.ts': coreTests,
  })
  const baseline = (name: string): ReturnType<typeof readPng> => readPng(readFileSync(join(root, `tests/__screenshots__/pictures.retest.ts/${name}-chromium-${platform}.png`)))

  const written = await runProject(t, root, { timeouts, args: ['--grep', '/baseline/', '--update-screenshots'] })
  assert.equal(written.exit.code, 0, written.stderr)
  const scales = eventsOf(written.events, 'baseline.written').map((event) => [event.name, event.width, event.height, event.scale])
  assert.deepEqual(scales.toSorted(), [
    ['caret', 400, 300, 1],
    ['clock', 400, 300, 1],
    ['clock-plain', 400, 300, 1],
    ['low', 120, 80, 1],
    ['sharp', 400, 300, 1],
    ['sharp-device', 800, 600, 2],
    ['slider', 60, 60, 1],
    ['spin', 400, 300, 1],
    ['ticker', 400, 300, 1],
  ])

  const run = await runProject(t, root, { timeouts })

  await t.test('C-059: an element below the fold is scrolled into view, and its event says so', () => {
    const low = passedScreenshot(run, 'an element below the fold matches its baseline')
    assert.deepEqual([low.screenshot?.scrolled, low.screenshot?.picture], [true, { width: 120, height: 80, scale: 1 }])
    const big = failedScreenshot(run, 'an element larger than the viewport fails by name')
    assert.match(big.failure.message, /^getByTestId\('big'\) is larger than the viewport, so no picture of it fits there and Retest took none\./)
  })

  await t.test('C-061: a mask paints over the clock in its colour, and the unmasked clock differs', () => {
    passedScreenshot(run, 'a masked clock matches its baseline')
    assert.ok(pixelsMatching(baseline('clock'), isPureGreenRgb) > 400, 'the baseline holds the mask in its colour')
    const plain = failedScreenshot(run, 'an unmasked clock, written as its baseline, differs on the next load')
    assert.match(plain.failure.message, /pixels? differs? from the baseline "clock-plain"/)
  })

  await t.test('C-061, review finding 4: the mask of a moving element is read on the page the picture shows', () => {
    passedScreenshot(run, 'a masked element that moves is painted over where the picture shows it, and matches its baseline')
    const ticker = baseline('ticker')
    assert.equal(pixelsMatching(ticker, isRedRgb), 0, 'no pixel of the red box shows outside its mask')
    assert.ok(pixelsMatching(ticker, isPureGreenRgb) >= 3600, 'the mask covers the whole box')
  })

  await t.test("review finding 4: a moving element's own clip is measured on the page the picture shows", () => {
    passedScreenshot(run, 'a moving element pictured by itself is clipped where the picture shows it, and matches its baseline')
    const slider = baseline('slider')
    const red = pixelsMatching(slider, isRedRgb)
    assert.equal(red, slider.width * slider.height, `every pixel is the box: ${red} of ${slider.width * slider.height}`)
  })

  await t.test('C-060: an endless animation is stopped for the picture, and allowed it never settles', () => {
    passedScreenshot(run, 'an endless animation is stopped for each picture and matches its baseline')
    const allowed = failedScreenshot(run, 'an endless animation the check allows never settles')
    assert.match(allowed.failure.message, /never settled|had stayed the same|Only one picture/)
  })

  await t.test("C-060: a focused field's caret is hidden in its picture", () => {
    passedScreenshot(run, 'a focused field matches its baseline with its caret hidden')
    assert.equal(pixelsMatching(baseline('caret'), isRedRgb), 0, 'no pixel of the red caret')
  })

  await t.test('C-060: a page at a device scale factor of 2 is taken at CSS scale, and a baseline at the device scale fails by its scale', () => {
    assert.deepEqual(passedScreenshot(run, 'a page at a device scale factor of 2 is taken at CSS scale and matches its baseline').screenshot?.picture, { width: 400, height: 300, scale: 1 })
    assert.deepEqual(passedScreenshot(run, 'a baseline at the device scale matches its baseline').screenshot?.picture, { width: 800, height: 600, scale: 2 })
    const old = failedScreenshot(run, 'a picture at CSS scale fails against one taken at the device scale, as one of Retest 0.5.2 would')
    assert.match(old.failure.message, /^The picture is 400 by 300 pixels, and the baseline "sharp-device" is 800 by 600 pixels\. The picture was taken at a device scale factor of 1, and the baseline "sharp-device" at 2\./)
  })

  await t.test("C-061: Playwright's rarer options fail by name", () => {
    const refused = testNamed(run, 'fullPage is not in Retest')
    assert.equal(refused.failure?.class, 'unsupported')
    assert.equal(refused.failure?.message, 'toHaveScreenshot({ fullPage }) is not in Retest. Raw Playwright access has page.screenshot({ fullPage }): give the test { raw: true } and call page.raw().')
  })
})

// --- Element screenshots inside frames (C-037, Chromium) ---

const frameSecretValue = 'Fz6t Lq9v-Rw2m 8Kp4'
const frameHtml = (body: string): string => `<!doctype html><meta charset="utf-8"><body style="margin:0;background:#fff">${body}</body>`
const iframeTag = (id: string, src: string, size: string): string => `<iframe id="${id}" src="${src}" style="position:absolute;${size};border:0"></iframe>`
const swatchDiv = (where: string): string => `<div data-testid="swatch" style="position:absolute;${where};width:120px;height:80px;background:rgb(217,79,48)"></div>`

const framedPages: Record<string, string> = {
  '/framed': frameHtml(iframeTag('outer', '/inner', 'left:20px;top:20px;width:300px;height:200px')),
  '/inner': frameHtml(swatchDiv('left:30px;top:40px')),
  '/nested': frameHtml(iframeTag('outer', '/middle', 'left:10px;top:10px;width:340px;height:260px')),
  '/middle': frameHtml(iframeTag('inner', '/inner', 'left:20px;top:20px;width:300px;height:200px')),
  '/tall-frame': frameHtml(iframeTag('outer', '/tall', 'left:20px;top:20px;width:300px;height:150px')),
  '/tall': frameHtml(`<div style="height:900px"></div>${swatchDiv('left:30px;top:200px')}`),
  '/moving-frame': frameHtml(iframeTag('outer', '/moving', 'left:20px;top:20px;width:340px;height:120px')),
  '/moving': `<!doctype html><style>@keyframes slide { from { left: 10px } to { left: 260px } }
#slider { position: absolute; top: 20px; left: 10px; width: 60px; height: 60px; background: rgb(255,0,0); animation: slide 2s linear infinite }</style>
<body style="margin:0;background:#fff"><div id="slider" data-testid="slider"></div></body>`,
  '/masked-frame': frameHtml(iframeTag('outer', '/clocked', 'left:20px;top:20px;width:300px;height:200px')),
  '/clocked': frameHtml(`<div data-testid="card" style="position:absolute;left:20px;top:20px;width:200px;height:100px;background:rgb(43,93,138)"><p data-testid="clock" style="margin:10px;font:24px monospace;color:#fff"></p></div><script>document.querySelector('[data-testid=clock]').textContent = String(Math.random()).slice(2, 10)</script>`),
  '/cross-frame': frameHtml(`<script>document.write('<iframe id="outer" src="' + location.href.replace('localhost', '127.0.0.1').replace('/cross-frame', '/inner') + '" style="position:absolute;left:20px;top:20px;width:300px;height:200px;border:0"></iframe>')</script>`),
  '/secret-frames': frameHtml(`${iframeTag('field-frame', '/field', 'left:0;top:0;width:300px;height:60px')}${iframeTag('outer', '/inner', 'left:0;top:80px;width:300px;height:200px')}`),
  '/field': frameHtml('<label>Name <input></label>'),
  '/secret-page': frameHtml(`<label style="position:absolute;left:0;top:0">Name <input></label>${iframeTag('outer', '/inner', 'left:0;top:80px;width:300px;height:200px')}`),
}

const framedTests = `import { expect, secret, test } from '@rehearsal-labs/retest'

test('an element in a frame matches its baseline', async ({ page }) => {
  await page.goto('/framed')
  await expect(page.frameLocator('#outer').getByTestId('swatch')).toHaveScreenshot('framed')
})

test('an element in a frame inside a frame matches its baseline', async ({ page }) => {
  await page.goto('/nested')
  await expect(page.frameLocator('#outer').frameLocator('#inner').getByTestId('swatch')).toHaveScreenshot('nested')
})

test("an element below its frame's fold is scrolled into view and matches its baseline", async ({ page }) => {
  await page.goto('/tall-frame')
  await expect(page.frameLocator('#outer').getByTestId('swatch')).toHaveScreenshot('tall')
})

test('a moving element in a frame is pictured stopped, and matches its baseline', async ({ page }) => {
  await page.goto('/moving-frame')
  await expect(page.frameLocator('#outer').getByTestId('slider')).toHaveScreenshot('moving')
})

test('an element in a frame with a mask in the frame matches its baseline', async ({ page }) => {
  await page.goto('/masked-frame')
  const card = page.frameLocator('#outer')
  await expect(card.getByTestId('card')).toHaveScreenshot('masked', { mask: [card.getByTestId('clock')], maskColor: '#0f0' })
})

test('an element in a frame of another site matches its baseline', async ({ page }) => {
  await page.goto('/cross-frame')
  await expect(page.frameLocator('#outer').getByTestId('swatch')).toHaveScreenshot('cross')
})

test("a secret typed in one frame keeps the picture of another frame's element", async ({ page }) => {
  await page.goto('/secret-frames')
  await page.frameLocator('#field-frame').getByLabel('Name').fill(secret('password'))
  await expect(page.frameLocator('#outer').getByTestId('swatch')).toHaveScreenshot('secret')
})

test("a secret typed in the page keeps the picture of a frame's element", async ({ page }) => {
  await page.goto('/secret-page')
  await page.getByLabel('Name').fill(secret('password'))
  await expect(page.frameLocator('#outer').getByTestId('swatch')).toHaveScreenshot('secret-page')
})
`

async function serveAllInterfaces(t: TestContext, pages: Readonly<Record<string, string>>): Promise<string> {
  const server = createServer((request, response) => {
    const page = pages[(request.url ?? '/').split('?')[0] ?? '/']
    response.writeHead(page === undefined ? 404 : 200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    response.end(page ?? 'Not found')
  })
  server.listen(0)
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  return `http://localhost:${address.port}`
}

test("chromium: toHaveScreenshot of an element inside frames, measured in the top page's coordinates", { timeout: 300_000 }, async (t) => {
  const baseUrl = await serveAllInterfaces(t, framedPages)
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: chrome({ baseUrl: ${JSON.stringify(baseUrl)}, viewport: { width: 400, height: 300 } }) }, secrets: { password: env('RETEST_FRAMES_PASSWORD') } }`),
    'tests/frames.retest.ts': framedTests,
  })
  const env = { RETEST_FRAMES_PASSWORD: frameSecretValue }
  const baseline = (name: string): ReturnType<typeof readPng> => readPng(readFileSync(join(root, `tests/__screenshots__/frames.retest.ts/${name}-chromium-${platform}.png`)))
  const assertWithheld = (run: FinishedRun, name: string): void => {
    const result = testNamed(run, name)
    assert.deepEqual([result.status, result.failure?.class], ['error', 'unsupported'], JSON.stringify(result.failure))
    assert.match(result.failure?.message ?? '', /the secret "password" was typed into a field that shows its text/)
  }

  const written = await runProject(t, root, { timeouts, env, args: ['--grep', '/baseline/', '--update-screenshots'] })
  const notWritten = resultOf(written).files.flatMap((each) => each.tests).filter((each) => each.status !== 'passed')
  assert.deepEqual(notWritten.map((each) => `${each.name}: ${each.failure?.message ?? each.status}`), [], 'every baseline was written')
  const run = await runProject(t, root, { timeouts, env })

  await t.test('each baseline is its element, whole', () => {
    assert.deepEqual(eventsOf(written.events, 'baseline.written').map((event) => [event.name, event.width, event.height]).toSorted(), [
      ['cross', 120, 80], ['framed', 120, 80], ['masked', 200, 100], ['moving', 60, 60], ['nested', 120, 80], ['tall', 120, 80],
    ])
  })

  await t.test('an element in a frame, and in a frame inside a frame, is pictured whole and nothing around it', () => {
    for (const name of ['framed', 'nested']) assert.equal(pixelShare(baseline(name), isSwatchRgb), 1, `${name}: every pixel is the swatch`)
    passedScreenshot(run, 'an element in a frame matches its baseline')
    passedScreenshot(run, 'an element in a frame inside a frame matches its baseline')
  })

  await t.test("an element below its frame's fold is scrolled into view, and the event says so", () => {
    assert.equal(pixelShare(baseline('tall'), isSwatchRgb), 1)
    assert.equal(passedScreenshot(run, "an element below its frame's fold is scrolled into view and matches its baseline").screenshot?.scrolled, true)
  })

  await t.test('a moving element in a frame is clipped where the picture shows it, its frame stopped', () => {
    assert.equal(pixelShare(baseline('moving'), isRedRgb), 1, 'every pixel is the box at its start')
    passedScreenshot(run, 'a moving element in a frame is pictured stopped, and matches its baseline')
  })

  await t.test('a mask inside a frame is painted where the frame shows the masked element', () => {
    const masked = baseline('masked')
    assert.ok(pixelShare(masked, isPureGreenRgb) > 0.05, 'the mask is in the picture')
    assert.equal(pixelShare(masked, (red, green, blue) => red > 200 && green > 200 && blue > 200), 0, "no white of the clock's text shows")
    passedScreenshot(run, 'an element in a frame with a mask in the frame matches its baseline')
  })

  await t.test("an element in a frame of another site is pictured as one of the page's own", () => {
    assert.equal(pixelShare(baseline('cross'), isSwatchRgb), 1)
    passedScreenshot(run, 'an element in a frame of another site matches its baseline')
  })

  await t.test("a secret typed in one frame withholds the picture of another frame's element", () => {
    assertWithheld(run, "a secret typed in one frame keeps the picture of another frame's element")
  })

  await t.test("a secret typed in the page withholds the picture of a frame's element", () => {
    assertWithheld(run, "a secret typed in the page keeps the picture of a frame's element")
  })
})

// --- Shadow-root animation stopping (Chromium) ---

const shadowSlider = `<style>@keyframes slide { from { left: 10px } to { left: 260px } }
.t { position: absolute; top: 20px; left: 10px; width: 60px; height: 60px; background: rgb(255,0,0); animation: slide 2s linear infinite }</style><div class="t"></div>`
const customComponent = (name: string, mode: 'open' | 'closed', inner: string): string =>
  `customElements.define('${name}', class extends HTMLElement { constructor() { super(); this.attachShadow({ mode: '${mode}' }).innerHTML = ${JSON.stringify(inner)} } })`
const shadowHtml = (script: string, body: string): string => `<!doctype html><meta charset="utf-8"><body style="margin:0;background:#fff"><script>${script}</script>${body}</body>`

const shadowPages: Record<string, string> = {
  '/ticker': shadowHtml(customComponent('x-ticker', 'open', shadowSlider), '<x-ticker></x-ticker>'),
  '/nested': shadowHtml(`${customComponent('x-ticker', 'open', shadowSlider)};${customComponent('x-outer', 'open', '<x-ticker></x-ticker>')}`, '<x-outer></x-outer>'),
  '/framed': `<!doctype html><body style="margin:0;background:#fff"><iframe id="outer" src="/ticker" style="position:absolute;left:0;top:0;width:400px;height:200px;border:0"></iframe></body>`,
  '/closed': shadowHtml(customComponent('x-closed', 'closed', shadowSlider), '<x-closed></x-closed>'),
}

const shadowClosedName = 'an animation inside a closed shadow root keeps moving, so no baseline is written'
const shadowTests = `import { expect, test } from '@rehearsal-labs/retest'

test('a moving element inside a web component is masked where the picture shows it, baseline', async ({ page }) => {
  await page.goto('/ticker')
  await expect(page).toHaveScreenshot('masked', { mask: [page.locator('x-ticker .t')], maskColor: '#0f0' })
})

test('a moving element inside a web component is pictured by itself at its start, baseline', async ({ page }) => {
  await page.goto('/ticker')
  await expect(page.locator('x-ticker .t')).toHaveScreenshot('alone')
})

test('a moving element two shadow roots deep is pictured by itself at its start, baseline', async ({ page }) => {
  await page.goto('/nested')
  await expect(page.locator('x-outer x-ticker .t')).toHaveScreenshot('nested')
})

test('a moving element inside a web component in a frame is pictured by itself at its start, baseline', async ({ page }) => {
  await page.goto('/framed')
  await expect(page.frameLocator('#outer').locator('x-ticker .t')).toHaveScreenshot('framed')
})

test(${JSON.stringify(shadowClosedName)}, async ({ page }) => {
  await page.goto('/closed')
  await expect(page).toHaveScreenshot('closed')
})
`

test('chromium: animations inside shadow roots are stopped before a mask or a clip is read', { timeout: 300_000 }, async (t) => {
  const site = await servePages(t, shadowPages)
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: chrome({ baseUrl: ${JSON.stringify(site.url)}, viewport: { width: 400, height: 300 } }) } }`),
    'tests/shadow.retest.ts': shadowTests,
  })
  const baseline = (name: string): ReturnType<typeof readPng> => {
    const path = join(root, `tests/__screenshots__/shadow.retest.ts/${name}-chromium-${platform}.png`)
    assert.ok(existsSync(path), `the baseline "${name}" was written`)
    return readPng(readFileSync(path))
  }

  const written = await runProject(t, root, { timeouts, args: ['--grep', '/baseline/', '--update-screenshots'] })
  const run = await runProject(t, root, { timeouts, args: ['--grep', '/start|masked/'] })

  await t.test('every baseline of an open shadow root is written', () => {
    const notWritten = resultOf(written).files.flatMap((each) => each.tests).filter((each) => each.name !== shadowClosedName && each.status !== 'passed')
    assert.deepEqual(notWritten.map((each) => `${each.name}: ${each.failure?.message ?? each.status}`), [])
  })

  await t.test('each baseline is its element, whole', () => {
    assert.deepEqual(eventsOf(written.events, 'baseline.written').map((event) => [event.name, event.width, event.height]).toSorted(), [
      ['alone', 60, 60], ['framed', 60, 60], ['masked', 400, 300], ['nested', 60, 60],
    ])
  })

  await t.test('the mask of a moving element inside a web component covers it where the picture shows it', () => {
    const masked = baseline('masked')
    assert.equal(pixelShare(masked, isRedRgb), 0, 'no red of the moving element shows beside its mask')
    assert.equal(Math.round(pixelShare(masked, isPureGreenRgb) * 400 * 300), 60 * 60, 'the mask is the element, 60 by 60')
    passedScreenshot(run, 'a moving element inside a web component is masked where the picture shows it, baseline')
  })

  await t.test('a moving element inside a web component, two roots deep or in a frame, is pictured by itself at its start', () => {
    for (const name of ['alone', 'nested', 'framed']) assert.equal(pixelShare(baseline(name), isRedRgb), 1, `${name}: every pixel is the element's red`)
    passedScreenshot(run, 'a moving element inside a web component is pictured by itself at its start, baseline')
    passedScreenshot(run, 'a moving element two shadow roots deep is pictured by itself at its start, baseline')
    passedScreenshot(run, 'a moving element inside a web component in a frame is pictured by itself at its start, baseline')
  })

  await t.test('an animation inside a closed shadow root is not stopped, and the picture never settles', () => {
    const closed = testNamed(written, shadowClosedName)
    t.diagnostic(`chromium: closed shadow root: ${closed.status} ${JSON.stringify(closed.failure?.message ?? '')}`)
    assert.equal(closed.status, 'failed', JSON.stringify(closed.failure))
    assert.match(closed.failure?.message ?? '', /never settled/)
  })
})

// --- Screenshots while opening another document (C-062) ---

const heldDocumentMs = 20_000

async function serveSlowNavigation(t: TestContext): Promise<string> {
  const held: (() => void)[] = []
  const server = createServer((request, response) => {
    const answer = (): void => {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      response.end(request.url === '/slow' ? '<!doctype html><title>Slow</title><p>Slow</p>' : '<!doctype html><title>Start</title><body style="background:rgb(43,93,138)"><p>Start</p></body>')
    }
    if (request.url !== '/slow') return answer()
    const timer = setTimeout(answer, heldDocumentMs)
    held.push(() => clearTimeout(timer))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    for (const release of held) release()
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  return `http://127.0.0.1:${address.port}`
}

for (const engine of allEngines) {
  test(`${engine}: the driver's screenshot of a page that is opening another document answers well within the cleanup budget`, { timeout: 120_000 }, async (t) => {
    const baseUrl = await serveSlowNavigation(t)
    const folder = await scratchFolder(t)
    const browser = await launchPlaywright({ engine, ...(engine === 'chromium' ? { executablePath: browserPath() } : {}), headless: true, logFile: join(folder, 'browser.log') }, setupMs)
    t.after(() => browser.close(closeMs))
    const page = await browser.newPage({ baseUrl }, setupMs)
    t.after(() => page.dispose(closeMs))
    assert.ok((await page.execute({ kind: 'goto', url: '/' }, defaultTimeouts.navigation)).ok)
    void page.execute({ kind: 'goto', url: '/slow' }, heldDocumentMs).catch(() => undefined)
    for (let waited = 0; page.openingDocument?.() !== true && waited < 5000; waited += 20) await delay(20)
    assert.equal(page.openingDocument?.(), true, 'the page is opening another document')
    const times: number[] = []
    for (let round = 0; round < 2; round++) {
      const started = performance.now()
      const png = await page.screenshot(defaultTimeouts.cleanup)
      times.push(Math.round(performance.now() - started))
      assert.equal(Buffer.from(png).subarray(1, 4).toString(), 'PNG')
    }
    t.diagnostic(`${engine} on ${process.platform}: screenshots while a document opens took ${times.join(', ')} ms, of a cleanup budget of ${defaultTimeouts.cleanup} ms`)
    assert.ok(Math.max(...times) < defaultTimeouts.cleanup, `every screenshot answered within the cleanup budget: ${times.join(', ')} ms`)
  })
}

test('chromium: C-062: a test out of time while its page opens another document keeps its failure picture', { timeout: 120_000 }, async (t) => {
  const baseUrl = await serveSlowNavigation(t)
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: chrome({ baseUrl: ${JSON.stringify(baseUrl)} }) } }`),
    'tests/opening.retest.ts': `import { test } from '@rehearsal-labs/retest'

test('runs out of time while the page opens another document', async ({ page }) => {
  await page.goto('/')
  await page.goto('/slow')
})
`,
  })
  const started = performance.now()
  const run = await runProject(t, root, { timeouts: budgets({ test: 4000, navigation: 30_000 }) })
  const tookMs = performance.now() - started
  const result = testNamed(run, 'runs out of time while the page opens another document')
  assert.equal(result.status, 'failed', JSON.stringify(result.failure))
  const captured = eventsOf(run.events, 'evidence.captured').filter((event) => event.attemptId === result.attemptId && event.kind === 'screenshot')
  const failed = eventsOf(run.events, 'evidence.failed').filter((event) => event.attemptId === result.attemptId && event.kind === 'screenshot')
  assert.deepEqual(failed.map((event) => event.message), [], 'no failure picture was given up on')
  assert.equal(captured.length, 1, 'the failure picture was kept')
  const stoppedAt = eventsOf(run.events, 'action.failed').find((event) => event.attemptId === result.attemptId)?.elapsedMs
  assert.ok(stoppedAt !== undefined, 'the goto the test was in failed')
  const pictureMs = Math.round((captured[0]?.elapsedMs ?? Number.POSITIVE_INFINITY) - stoppedAt)
  assert.ok(pictureMs < defaultTimeouts.cleanup, `the picture came ${pictureMs} ms after the test ran out of time, within the cleanup budget`)
  t.diagnostic(`chromium: the picture came ${pictureMs} ms after the test ran out of time; the run took ${Math.round(tookMs)} ms`)
})

// --- R1 pixel withholding on secret fields across all three engines (C-063, C-064) ---

const fieldSecretValue = 'Mv4q Hx8t-Lp3w 7Rk2'

function signInFieldPage(field: string, after = ''): string {
  return `<!doctype html><meta charset="utf-8"><title>Sign in</title>
<style>body{margin:0;background:rgb(0,0,255)} form{position:absolute;left:8px;top:8px;font-size:12px}</style>
<form id="form"><label for="password">Password</label>${field}
<button type="button" id="show">Show</button><button type="button" id="hide">Hide</button><button type="button" id="sign-in">Sign in</button></form>
<p data-testid="state" style="position:absolute;left:8px;top:60px;margin:0;font-size:12px">Signed out</p>
<script>
  const field = document.getElementById('password')
  const paint = () => {
    document.body.style.background = !field.isConnected ? 'rgb(0,255,0)' : field.value === '' ? 'rgb(0,0,255)' : field.type === 'password' ? 'rgb(255,255,0)' : 'rgb(255,0,0)'
  }
  field.addEventListener('input', paint)
  document.getElementById('show').addEventListener('click', () => { field.type = 'text'; paint() })
  document.getElementById('hide').addEventListener('click', () => { field.type = 'password'; paint() })
  document.getElementById('sign-in').addEventListener('click', () => {
    document.getElementById('form').remove()
    document.querySelector('[data-testid="state"]').textContent = 'Signed in'
    paint()
  })
  ${after}
</script>`
}

const fieldPages = {
  '/password': signInFieldPage('<input id="password" type="password">'),
  '/text': signInFieldPage('<input id="password">'),
  '/styled': signInFieldPage('<input id="password" style="-webkit-text-security:disc">'),
  '/reveal': signInFieldPage('<input id="password" type="password">', "field.addEventListener('input', () => setTimeout(() => { field.type = 'text'; paint() }, 400), { once: true })"),
}

type FieldCaseKey = 'passwordReveal' | 'textFill' | 'styledFill' | 'textSeq' | 'passwordSeq' | 'autoReveal'
type FieldCaseSpec = {
  readonly name: string
  readonly code: string
  readonly expected: { readonly withheld: readonly string[]; readonly resumed: readonly string[]; readonly masked: number }
  readonly hasYellow: boolean
  readonly hasGreen: boolean
}

const fieldCases: Readonly<Record<FieldCaseKey, FieldCaseSpec>> = {
  passwordReveal: {
    name: 'a password field is recorded while it masks the secret, and withheld while it shows it',
    code: `test('a password field is recorded while it masks the secret, and withheld while it shows it', async ({ page }) => {
  await page.goto('/password')
  await pause(500)
  await page.getByLabel('Password').fill(secret('password'))
  await pause(900)
  await page.getByRole('button', { name: 'Show' }).click()
  await pause(900)
  await page.getByRole('button', { name: 'Hide' }).click()
  await pause(900)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await pause(900)
  await expect(page.getByTestId('state')).toHaveText('Signed in')
})`,
    expected: { withheld: ['text'], resumed: ['field_masked'], masked: 1 },
    hasYellow: true,
    hasGreen: true,
  },
  textFill: {
    name: 'a text field is withheld until it leaves the page, and the rest of the test is recorded',
    code: `test('a text field is withheld until it leaves the page, and the rest of the test is recorded', async ({ page }) => {
  await page.goto('/text')
  await pause(500)
  await page.getByLabel('Password').fill(secret('password'))
  await pause(700)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await pause(900)
  await expect(page.getByTestId('state')).toHaveText('Signed in')
})`,
    expected: { withheld: ['text'], resumed: ['field_gone'], masked: 0 },
    hasYellow: false,
    hasGreen: true,
  },
  styledFill: {
    name: 'a text field styled to look masked is withheld as a text field',
    code: `test('a text field styled to look masked is withheld as a text field', async ({ page }) => {
  await page.goto('/styled')
  await pause(500)
  await page.getByLabel('Password').fill(secret('password'))
  await pause(700)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await pause(900)
  await expect(page.getByTestId('state')).toHaveText('Signed in')
})`,
    expected: { withheld: ['text'], resumed: ['field_gone'], masked: 0 },
    hasYellow: false,
    hasGreen: true,
  },
  textSeq: {
    name: 'a secret typed key by key into a text field is withheld until it leaves the page',
    code: `test('a secret typed key by key into a text field is withheld until it leaves the page', async ({ page }) => {
  await page.goto('/text')
  await pause(500)
  await page.getByLabel('Password').pressSequentially(secret('password'), { delay: 40 })
  await pause(700)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await pause(900)
  await expect(page.getByTestId('state')).toHaveText('Signed in')
})`,
    expected: { withheld: ['text'], resumed: ['field_gone'], masked: 0 },
    hasYellow: false,
    hasGreen: true,
  },
  passwordSeq: {
    name: 'a secret typed key by key into a password field is recorded as dots',
    code: `test('a secret typed key by key into a password field is recorded as dots', async ({ page }) => {
  await page.goto('/password')
  await pause(500)
  await page.getByLabel('Password').pressSequentially(secret('password'), { delay: 40 })
  await pause(900)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await pause(900)
  await expect(page.getByTestId('state')).toHaveText('Signed in')
})`,
    expected: { withheld: [], resumed: [], masked: 1 },
    hasYellow: true,
    hasGreen: false,
  },
  autoReveal: {
    name: 'a password field the page itself switches to text is withheld from that moment',
    code: `test('a password field the page itself switches to text is withheld from that moment', async ({ page }) => {
  await page.goto('/reveal')
  await pause(500)
  await page.getByLabel('Password').fill(secret('password'))
  await pause(1200)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await pause(900)
  await expect(page.getByTestId('state')).toHaveText('Signed in')
})`,
    expected: { withheld: ['text'], resumed: ['field_gone'], masked: 1 },
    hasYellow: false,
    hasGreen: true,
  },
}

const fieldCasesByEngine: Readonly<Record<WebEngine, readonly FieldCaseKey[]>> = {
  chromium: ['passwordReveal', 'textFill', 'styledFill', 'textSeq', 'passwordSeq', 'autoReveal'],
  firefox: ['passwordReveal', 'textFill', 'autoReveal'],
  webkit: ['passwordReveal', 'styledFill', 'autoReveal'],
}

type Colour = readonly number[]
const isRedFrame = ([red = 0, green = 0, blue = 0]: Colour): boolean => red > green + blue + 80
const isYellowFrame = ([red = 0, green = 0, blue = 0]: Colour): boolean => red > blue + 80 && green > blue + 80
const isGreenFrame = ([red = 0, green = 0, blue = 0]: Colour): boolean => green > red + blue + 80
const machineFfmpeg = process.env['RETEST_TEST_FFMPEG'] ?? ['/usr/bin/ffmpeg', '/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg'].find((candidate) => existsSync(candidate))

function framesOf(path: string, ffmpeg: string): Colour[] {
  const rgb = execFileSync(ffmpeg, ['-v', 'error', '-xerror', '-i', path, '-vf', 'scale=1:1:flags=area', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], { timeout: 30_000, maxBuffer: 64 * 1024 * 1024 })
  return Array.from({ length: rgb.length / 3 }, (_, index) => [...rgb.subarray(index * 3, index * 3 + 3)])
}

function writtenSecretForms(secretValue: string): Buffer[] {
  const whole = [secretValue, encodeURIComponent(secretValue), secretValue.replaceAll(' ', '+'), JSON.stringify(secretValue).slice(1, -1), Buffer.from(secretValue).toString('base64')].map((form) => Buffer.from(form))
  const parts = Array.from({ length: secretValue.length - 9 }, (_, index) => Buffer.from(secretValue.slice(index, index + 10)))
  return [...whole, Buffer.from(secretValue, 'utf16le'), ...parts]
}

function filesHoldingFieldSecret(folder: string): string[] {
  const wanted = writtenSecretForms(fieldSecretValue)
  return readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter((path) => {
    const file = join(folder, path)
    if (!statSync(file).isFile()) return false
    const bytes = readFileSync(file)
    return wanted.some((form) => bytes.includes(form))
  })
}

function fieldColours(run: FinishedRun, name: string, ffmpeg: string): Colour[] {
  const result = testNamed(run, name)
  assert.equal(result.status, 'passed', JSON.stringify(result.failure))
  const [recording] = result.recordings ?? []
  assert.ok(recording?.path !== undefined, `${name}: the test was recorded: ${JSON.stringify(recording)}`)
  return framesOf(join(run.output, recording.path), ffmpeg)
}

function fieldStretchesOf(run: FinishedRun, name: string): { withheld: unknown[]; resumed: unknown[]; masked: number } {
  const { attemptId } = testNamed(run, name)
  const mine = <T extends { attemptId?: string }>(events: T[]): T[] => events.filter((event) => event.attemptId === attemptId)
  return {
    withheld: mine(eventsOf(run.events, 'capture.withheld')).map((event) => event.cause),
    resumed: mine(eventsOf(run.events, 'capture.resumed')).map((event) => event.endedBy),
    masked: mine(eventsOf(run.events, 'capture.masked_entry')).length,
  }
}

for (const engine of allEngines) {
  test(`${engine}: the frames around a secret are kept where the field hides it, and withheld while it could show it`, { timeout: 240_000 }, async (t) => {
    const selected = fieldCasesByEngine[engine].map((key) => fieldCases[key])
    const source = `import { expect, secret, test } from '@rehearsal-labs/retest'

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

${selected.map((spec) => spec.code).join('\n\n')}
`
    const site = await servePages(t, fieldPages)
    const target = engine === 'chromium' ? `chrome({ baseUrl: ${JSON.stringify(site.url)} })` : `{ browser: '${engine}', baseUrl: ${JSON.stringify(site.url)} }`
    const root = await writeProject(t, {
      'retest.config.ts': configSource(`{ apps: { web: ${target} }, secrets: { password: env('RETEST_FIELDS_PASSWORD') }, recording: { record: true, keep: 'all', fps: 10, size: { width: 320, height: 240 } } }`),
      'tests/fields.retest.ts': source,
    })
    const run = await runRetest(t, { files: [], cwd: root, browser: false, reporter: 'human', args: ['--no-agent'], env: { RETEST_FIELDS_PASSWORD: fieldSecretValue }, timeouts: 'action=5000,test=30000' })

    await t.test('the policy read each field and ended each stretch when the field stopped showing the secret', () => {
      for (const spec of selected) assert.deepEqual(fieldStretchesOf(run, spec.name), spec.expected, spec.name)
    })

    await t.test('no frame of any video shows the secret, and the frames around it are kept', { skip: machineFfmpeg === undefined ? 'unverified: no ffmpeg of the machine to decode the videos with' : false }, () => {
      assert.ok(machineFfmpeg !== undefined)
      for (const spec of selected) {
        const frames = fieldColours(run, spec.name, machineFfmpeg)
        assert.deepEqual(frames.filter(isRedFrame), [], `${spec.name}: no frame shows the field's text`)
        if (spec.hasYellow) assert.ok(frames.some(isYellowFrame), `${spec.name}: frames of the password field holding dots were kept`)
        if (spec.hasGreen) assert.ok(frames.some(isGreenFrame), `${spec.name}: frames after the sign-in were kept`)
      }
    })

    await t.test('no file of the run and nothing it printed holds the value', () => {
      assert.deepEqual(filesHoldingFieldSecret(run.output), [])
      for (const form of writtenSecretForms(fieldSecretValue)) assert.ok(!Buffer.from(run.stdout).includes(form) && !Buffer.from(run.stderr).includes(form))
    })
  })
}

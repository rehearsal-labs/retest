import type { TestContext } from 'node:test'
import type { WebEngine } from '../../src/browser/contract.ts'
import type { EventOf, FinishedRun } from './cli-harness.ts'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { readPng } from '../../src/shared/png.ts'
import { servePages } from './browser-harness.ts'
import { budgets, configSource, eventsOf, runProject, testNamed, writeProject } from './cli-harness.ts'
import { drivenByPlaywright } from './engines.ts'

// Lane D7, C-059, C-060 and C-061: `toHaveScreenshot` on the Playwright driver, through the command line, on each engine.
// A first run with --update-screenshots writes the baselines of the cases whose names say "baseline"; a second run
// compares every case. An element below the fold is scrolled into view and its event says so; one larger than the
// viewport fails by name. A clock that changes on every load is masked, in the colour the check names, and passes; the
// same clock unmasked fails. An endless animation is stopped for each picture and passes, and fails as never settled
// when the check allows it. A focused field's caret is hidden. A page at a device scale factor of 2 is taken at CSS
// scale, and a baseline taken at the device's scale, as Retest 0.5.2 took one, fails at once by its scale. Playwright's
// rarer options fail by name.

const engines: readonly WebEngine[] = ['chromium', 'firefox', 'webkit']
const skip = drivenByPlaywright() ? false : 'lane D7 tests the Playwright driver, and RETEST_DRIVER is not playwright'
const timeouts = budgets()
const file = 'tests/pictures.retest.ts'
const platform = `${process.platform}-${process.arch}`

const pages = {
  '/low': '<!doctype html><body style="margin:0;background:#fff"><div style="height:1200px"></div><div data-testid="low" style="width:120px;height:80px;background:rgb(217,79,48)"></div></body>',
  '/big': '<!doctype html><body style="margin:0;background:#fff"><div data-testid="big" style="width:100px;height:2000px;background:rgb(43,93,138)"></div></body>',
  '/clock': `<!doctype html><body style="margin:0;background:#fff">
<p data-testid="clock" style="position:absolute;left:10px;top:10px;margin:0;font:24px monospace;background:#fff"></p>
<div style="position:absolute;left:10px;top:80px;width:100px;height:40px;background:rgb(43,93,138)"></div>
<script>document.querySelector('[data-testid="clock"]').textContent = String(Math.random()).slice(2, 12)</script></body>`,
  '/spin': `<!doctype html><style>@keyframes spin { from { transform: rotate(0deg) } to { transform: rotate(360deg) } }
#spinner { position: absolute; left: 40px; top: 40px; width: 80px; height: 80px; background: linear-gradient(90deg, rgb(255,0,0), rgb(0,0,255)); animation: spin 1s linear infinite }</style>
<body style="margin:0;background:#fff"><div id="spinner"></div></body>`,
  // Review finding 4: a red box that slides endlessly, masked; stopped for the picture, it is at its start.
  '/ticker': `<!doctype html><style>@keyframes slide { from { left: 10px } to { left: 300px } }
#ticker { position: absolute; top: 40px; left: 10px; width: 60px; height: 60px; background: rgb(255,0,0); animation: slide 2s linear infinite }</style>
<body style="margin:0;background:#fff"><div id="ticker" data-testid="ticker"></div></body>`,
  // Review finding 4's remainder: a red box that slides endlessly, pictured by itself; stopped, it is at its start.
  '/slider': `<!doctype html><style>@keyframes slide { from { left: 10px } to { left: 300px } }
#slider { position: absolute; top: 40px; left: 10px; width: 60px; height: 60px; background: rgb(255,0,0); animation: slide 2s linear infinite }</style>
<body style="margin:0;background:#fff"><div id="slider" data-testid="slider"></div></body>`,
  '/caret': `<!doctype html><body style="margin:0;background:#fff">
<input data-testid="field" style="position:absolute;left:10px;top:10px;width:300px;font:40px monospace;color:rgb(0,0,0);caret-color:rgb(255,0,0);border:0;outline:none;background:#fff">
<script>document.querySelector('[data-testid="field"]').focus()</script></body>`,
}

const tests = `import { expect, test } from '@rehearsal-labs/retest'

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
  await expect(web).toHaveScreenshot('spin', { animations: 'allow', timeout: 3000 }) // the check is meant to run out of time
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

function targetOf(engine: WebEngine, baseUrl: string, scale: number): string {
  const options = `baseUrl: ${JSON.stringify(baseUrl)}, emulate: { viewport: { width: 400, height: 300 }, deviceScaleFactor: ${scale}, touch: false }`
  return engine === 'chromium' ? `chrome({ ${options} })` : `{ browser: '${engine}', ${options} }`
}

function failedAssertion(run: FinishedRun, name: string): EventOf<'assertion.failed'> {
  const found = testNamed(run, name)
  const event = eventsOf(run.events, 'assertion.failed').find((each) => each.testId === found.testId)
  assert.ok(event !== undefined, `${name} has a failed assertion; it ended ${found.status}: ${JSON.stringify(found.failure)}`)
  return event
}

function passedAssertion(run: FinishedRun, name: string): EventOf<'assertion.passed'> {
  const found = testNamed(run, name)
  assert.equal(found.status, 'passed', `${name}: ${JSON.stringify(found.failure)}`)
  const event = eventsOf(run.events, 'assertion.passed').find((each) => each.testId === found.testId && each.matcher === 'toHaveScreenshot')
  assert.ok(event !== undefined, `${name} has a passed screenshot assertion`)
  return event
}

function baselineOf(root: string, engine: WebEngine, name: string): ReturnType<typeof readPng> {
  return readPng(readFileSync(join(root, `tests/__screenshots__/pictures.retest.ts/${name}-${engine}-${platform}.png`)))
}

function pixelsOf(picture: ReturnType<typeof readPng>, wanted: (red: number, green: number, blue: number) => boolean): number {
  let count = 0
  for (let at = 0; at < picture.data.length; at += 4) if (wanted(picture.data[at] ?? 0, picture.data[at + 1] ?? 0, picture.data[at + 2] ?? 0)) count += 1
  return count
}

async function project(t: TestContext, engine: WebEngine): Promise<string> {
  const site = await servePages(t, pages)
  const config = `{ apps: { web: ${targetOf(engine, site.url, 1)}, sharp: ${targetOf(engine, site.url, 2)} } }`
  return writeProject(t, { 'retest.config.ts': configSource(config), [file]: tests })
}

for (const engine of engines) {
  test(`${engine}: toHaveScreenshot scrolls, masks, stops animations, hides the caret and takes CSS scale, as Playwright does`, { skip, timeout: 300_000 }, async (t) => {
    const root = await project(t, engine)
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
      const low = passedAssertion(run, 'an element below the fold matches its baseline')
      assert.deepEqual([low.screenshot?.scrolled, low.screenshot?.picture], [true, { width: 120, height: 80, scale: 1 }])
      const big = failedAssertion(run, 'an element larger than the viewport fails by name')
      assert.match(big.failure.message, /^getByTestId\('big'\) is larger than the viewport, so no picture of it fits there and Retest took none\./)
    })

    await t.test('C-061: a mask paints over the clock in its colour, and the unmasked clock differs', () => {
      passedAssertion(run, 'a masked clock matches its baseline')
      const clock = baselineOf(root, engine, 'clock')
      assert.ok(pixelsOf(clock, (red, green, blue) => red === 0 && green === 255 && blue === 0) > 400, 'the baseline holds the mask in its colour')
      const plain = failedAssertion(run, 'an unmasked clock, written as its baseline, differs on the next load')
      assert.match(plain.failure.message, /pixels? differs? from the baseline "clock-plain"/)
    })

    await t.test('C-061, review finding 4: the mask of a moving element is read on the page the picture shows', () => {
      passedAssertion(run, 'a masked element that moves is painted over where the picture shows it, and matches its baseline')
      const ticker = baselineOf(root, engine, 'ticker')
      assert.equal(pixelsOf(ticker, (red, green, blue) => red > 200 && green < 60 && blue < 60), 0, 'no pixel of the red box shows outside its mask')
      assert.ok(pixelsOf(ticker, (red, green, blue) => red === 0 && green === 255 && blue === 0) >= 3600, 'the mask covers the whole box')
    })

    await t.test("review finding 4: a moving element's own clip is measured on the page the picture shows", () => {
      passedAssertion(run, 'a moving element pictured by itself is clipped where the picture shows it, and matches its baseline')
      const slider = baselineOf(root, engine, 'slider')
      const red = pixelsOf(slider, (redness, green, blue) => redness > 200 && green < 60 && blue < 60)
      assert.equal(red, slider.width * slider.height, `every pixel is the box: ${red} of ${slider.width * slider.height}`)
    })

    await t.test('C-060: an endless animation is stopped for the picture, and allowed it never settles', () => {
      passedAssertion(run, 'an endless animation is stopped for each picture and matches its baseline')
      const allowed = failedAssertion(run, 'an endless animation the check allows never settles')
      assert.match(allowed.failure.message, /never settled|had stayed the same|Only one picture/)
    })

    await t.test("C-060: a focused field's caret is hidden in its picture", () => {
      passedAssertion(run, 'a focused field matches its baseline with its caret hidden')
      assert.equal(pixelsOf(baselineOf(root, engine, 'caret'), (red, green, blue) => red > 200 && green < 60 && blue < 60), 0, 'no pixel of the red caret')
    })

    await t.test('C-060: a page at a device scale factor of 2 is taken at CSS scale, and a baseline at the device scale fails by its scale', () => {
      assert.deepEqual(passedAssertion(run, 'a page at a device scale factor of 2 is taken at CSS scale and matches its baseline').screenshot?.picture, { width: 400, height: 300, scale: 1 })
      assert.deepEqual(passedAssertion(run, 'a baseline at the device scale matches its baseline').screenshot?.picture, { width: 800, height: 600, scale: 2 })
      const old = failedAssertion(run, 'a picture at CSS scale fails against one taken at the device scale, as one of Retest 0.5.2 would')
      assert.match(old.failure.message, /^The picture is 400 by 300 pixels, and the baseline "sharp-device" is 800 by 600 pixels\. The picture was taken at a device scale factor of 1, and the baseline "sharp-device" at 2\./)
    })

    await t.test("C-061: Playwright's rarer options fail by name", () => {
      const refused = testNamed(run, 'fullPage is not in Retest')
      assert.equal(refused.failure?.class, 'unsupported')
      assert.equal(refused.failure?.message, 'toHaveScreenshot({ fullPage }) is not in Retest. Raw Playwright access has page.screenshot({ fullPage }): give the test { raw: true } and call page.raw().')
    })
  })
}

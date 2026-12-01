import type { TestContext } from 'node:test'
import type { WebEngine } from '../../src/browser/contract.ts'
import type { EventOf, FinishedRun } from './cli-harness.ts'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { test } from 'node:test'
import { readPng } from '../../src/shared/png.ts'
import { budgets, configSource, eventsOf, resultOf, runProject, testNamed, writeProject } from './cli-harness.ts'
import { drivenByPlaywright } from './engines.ts'

// Lane G5, C-037, the picture half: `toHaveScreenshot` of an element inside a frame, and inside a frame inside a frame,
// on the Playwright driver. Its clip and its masks are measured in the top page's coordinates by Playwright's own reads,
// after the animations of every frame stop; an element below its frame's fold is scrolled into view; a frame of another
// site is pictured like one of the page's own; and a secret typed into a field of one frame keeps the picture of another
// frame's element. A first run writes the baselines of the cases whose names say "baseline", a second compares.

const engines: readonly WebEngine[] = ['chromium', 'firefox', 'webkit']
const skip = drivenByPlaywright() ? false : 'lane G5 tests the Playwright driver, and RETEST_DRIVER is not playwright'
const timeouts = budgets()
const file = 'tests/frames.retest.ts'
const platform = `${process.platform}-${process.arch}`
const value = 'Fz6t Lq9v-Rw2m 8Kp4'

const swatch = 'rgb(217,79,48)'
const html = (body: string): string => `<!doctype html><meta charset="utf-8"><body style="margin:0;background:#fff">${body}</body>`
const frame = (id: string, src: string, size: string): string => `<iframe id="${id}" src="${src}" style="position:absolute;${size};border:0"></iframe>`
const swatchAt = (where: string): string => `<div data-testid="swatch" style="position:absolute;${where};width:120px;height:80px;background:${swatch}"></div>`

const served: Record<string, string> = {
  '/framed': html(frame('outer', '/inner', 'left:20px;top:20px;width:300px;height:200px')),
  '/inner': html(swatchAt('left:30px;top:40px')),
  '/nested': html(frame('outer', '/middle', 'left:10px;top:10px;width:340px;height:260px')),
  '/middle': html(frame('inner', '/inner', 'left:20px;top:20px;width:300px;height:200px')),
  '/tall-frame': html(frame('outer', '/tall', 'left:20px;top:20px;width:300px;height:150px')),
  // Below the frame's fold, yet inside the top page's viewport: only the frame's own box says it is not shown.
  '/tall': html(`<div style="height:900px"></div>${swatchAt('left:30px;top:200px')}`),
  '/moving-frame': html(frame('outer', '/moving', 'left:20px;top:20px;width:340px;height:120px')),
  '/moving': `<!doctype html><style>@keyframes slide { from { left: 10px } to { left: 260px } }
#slider { position: absolute; top: 20px; left: 10px; width: 60px; height: 60px; background: rgb(255,0,0); animation: slide 2s linear infinite }</style>
<body style="margin:0;background:#fff"><div id="slider" data-testid="slider"></div></body>`,
  '/masked-frame': html(frame('outer', '/clocked', 'left:20px;top:20px;width:300px;height:200px')),
  '/clocked': html(`<div data-testid="card" style="position:absolute;left:20px;top:20px;width:200px;height:100px;background:rgb(43,93,138)"><p data-testid="clock" style="margin:10px;font:24px monospace;color:#fff"></p></div><script>document.querySelector('[data-testid=clock]').textContent = String(Math.random()).slice(2, 10)</script>`),
  // The frame is on the same server under another name, so it is of another site than the page.
  '/cross-frame': html(`<script>document.write('<iframe id="outer" src="' + location.href.replace('localhost', '127.0.0.1').replace('/cross-frame', '/inner') + '" style="position:absolute;left:20px;top:20px;width:300px;height:200px;border:0"></iframe>')</script>`),
  '/secret-frames': html(`${frame('field-frame', '/field', 'left:0;top:0;width:300px;height:60px')}${frame('outer', '/inner', 'left:0;top:80px;width:300px;height:200px')}`),
  '/field': html('<label>Name <input></label>'),
  '/secret-page': html(`<label style="position:absolute;left:0;top:0">Name <input></label>${frame('outer', '/inner', 'left:0;top:80px;width:300px;height:200px')}`),
}

const tests = `import { expect, secret, test } from '@rehearsal-labs/retest'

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

test("an element in a frame with a mask in the frame matches its baseline", async ({ page }) => {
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

async function serve(t: TestContext): Promise<string> {
  const server = createServer((request, response) => {
    const page = served[(request.url ?? '/').split('?')[0] ?? '/']
    response.writeHead(page === undefined ? 404 : 200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    response.end(page ?? 'Not found')
  })
  // Every interface, so the browser reaches it as localhost and as 127.0.0.1 alike.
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

function targetOf(engine: WebEngine, baseUrl: string): string {
  const options = `baseUrl: ${JSON.stringify(baseUrl)}, viewport: { width: 400, height: 300 }`
  return engine === 'chromium' ? `chrome({ ${options} })` : `{ browser: '${engine}', ${options} }`
}

function baselineOf(root: string, engine: WebEngine, name: string): ReturnType<typeof readPng> {
  return readPng(readFileSync(join(root, `tests/__screenshots__/frames.retest.ts/${name}-${engine}-${platform}.png`)))
}

function share(picture: ReturnType<typeof readPng>, wanted: (red: number, green: number, blue: number) => boolean): number {
  let count = 0
  for (let at = 0; at < picture.data.length; at += 4) if (wanted(picture.data[at] ?? 0, picture.data[at + 1] ?? 0, picture.data[at + 2] ?? 0)) count += 1
  return count / (picture.width * picture.height)
}

const isSwatch = (red: number, green: number, blue: number): boolean => red === 217 && green === 79 && blue === 48
const isRed = (red: number, green: number, blue: number): boolean => red > 200 && green < 60 && blue < 60

function passed(run: FinishedRun, name: string): EventOf<'assertion.passed'> {
  const found = testNamed(run, name)
  assert.equal(found.status, 'passed', `${name}: ${JSON.stringify(found.failure)}`)
  const event = eventsOf(run.events, 'assertion.passed').find((each) => each.testId === found.testId && each.matcher === 'toHaveScreenshot')
  assert.ok(event !== undefined, `${name} has a passed screenshot assertion`)
  return event
}

function withheld(run: FinishedRun, name: string): void {
  const result = testNamed(run, name)
  assert.deepEqual([result.status, result.failure?.class], ['error', 'unsupported'], JSON.stringify(result.failure))
  assert.match(result.failure?.message ?? '', /the secret "password" was typed into a field that shows its text/)
}

for (const engine of engines) {
  test(`${engine}: toHaveScreenshot of an element inside frames, measured in the top page's coordinates`, { skip, timeout: 300_000 }, async (t) => {
    const baseUrl = await serve(t)
    const root = await writeProject(t, {
      'retest.config.ts': configSource(`{ apps: { web: ${targetOf(engine, baseUrl)} }, secrets: { password: env('RETEST_FRAMES_PASSWORD') } }`),
      [file]: tests,
    })
    const env = { RETEST_FRAMES_PASSWORD: value }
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
      for (const name of ['framed', 'nested']) assert.equal(share(baselineOf(root, engine, name), isSwatch), 1, `${name}: every pixel is the swatch`)
      passed(run, 'an element in a frame matches its baseline')
      passed(run, 'an element in a frame inside a frame matches its baseline')
    })

    await t.test("an element below its frame's fold is scrolled into view, and the event says so", () => {
      assert.equal(share(baselineOf(root, engine, 'tall'), isSwatch), 1)
      assert.equal(passed(run, "an element below its frame's fold is scrolled into view and matches its baseline").screenshot?.scrolled, true)
    })

    await t.test('a moving element in a frame is clipped where the picture shows it, its frame stopped', () => {
      assert.equal(share(baselineOf(root, engine, 'moving'), isRed), 1, 'every pixel is the box at its start')
      passed(run, 'a moving element in a frame is pictured stopped, and matches its baseline')
    })

    await t.test('a mask inside a frame is painted where the frame shows the masked element', () => {
      const masked = baselineOf(root, engine, 'masked')
      assert.ok(share(masked, (red, green, blue) => red === 0 && green === 255 && blue === 0) > 0.05, 'the mask is in the picture')
      assert.equal(share(masked, (red, green, blue) => red > 200 && green > 200 && blue > 200), 0, "no white of the clock's text shows")
      passed(run, 'an element in a frame with a mask in the frame matches its baseline')
    })

    await t.test('an element in a frame of another site is pictured as one of the page\'s own', () => {
      assert.equal(share(baselineOf(root, engine, 'cross'), isSwatch), 1)
      passed(run, 'an element in a frame of another site matches its baseline')
    })

    // On Firefox the fill into a frame is refused before the picture: the guard reads the keyboard focus on <body>
    // (R7). That is the fill's, not the picture's, and the lane's report names it.
    const fillsInFrames = engine === 'firefox' ? 'Firefox refuses the fill into a frame first: the focus reads <body>' : false
    await t.test("a secret typed in one frame withholds the picture of another frame's element", { skip: fillsInFrames }, () => {
      withheld(run, "a secret typed in one frame keeps the picture of another frame's element")
    })

    await t.test("a secret typed in the page withholds the picture of a frame's element", () => {
      withheld(run, "a secret typed in the page keeps the picture of a frame's element")
    })
  })
}

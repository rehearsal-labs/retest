import type { TestContext } from 'node:test'
import type { WebEngine } from '../../src/browser/contract.ts'
import type { EventOf, FinishedRun } from './cli-harness.ts'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { test } from 'node:test'
import { readPng } from '../../src/shared/png.ts'
import { budgets, configSource, eventsOf, resultOf, runProject, testNamed, writeProject } from './cli-harness.ts'
import { drivenByPlaywright } from './engines.ts'

// Lane R3, review 3's finding 7: the animations Retest stops before it reads a mask's boxes or an element's clip are
// those of the document and of every open shadow root in it, in every frame, as Playwright's own pass for a picture stops
// them. An element sliding forever inside a web component is masked where the picture shows it, and pictured by itself
// at its start. An animation inside a closed shadow root is out of reach of Retest and of Playwright alike. A first run
// writes the baselines of the cases whose names say "baseline", a second compares.

const engines: readonly WebEngine[] = ['chromium', 'firefox', 'webkit']
const skip = drivenByPlaywright() ? false : 'lane R3 tests the Playwright driver, and RETEST_DRIVER is not playwright'
const timeouts = budgets()
const file = 'tests/shadow.retest.ts'
const platform = `${process.platform}-${process.arch}`

// A red box sliding forever along the top of the page, inside the shadow root of a custom element.
const slider = `<style>@keyframes slide { from { left: 10px } to { left: 260px } }
.t { position: absolute; top: 20px; left: 10px; width: 60px; height: 60px; background: rgb(255,0,0); animation: slide 2s linear infinite }</style><div class="t"></div>`
const component = (name: string, mode: 'open' | 'closed', inner: string): string =>
  `customElements.define('${name}', class extends HTMLElement { constructor() { super(); this.attachShadow({ mode: '${mode}' }).innerHTML = ${JSON.stringify(inner)} } })`
const html = (script: string, body: string): string => `<!doctype html><meta charset="utf-8"><body style="margin:0;background:#fff"><script>${script}</script>${body}</body>`

const served: Record<string, string> = {
  '/ticker': html(component('x-ticker', 'open', slider), '<x-ticker></x-ticker>'),
  // A component whose own shadow root holds the ticker: two roots deep.
  '/nested': html(`${component('x-ticker', 'open', slider)};${component('x-outer', 'open', '<x-ticker></x-ticker>')}`, '<x-outer></x-outer>'),
  '/framed': `<!doctype html><body style="margin:0;background:#fff"><iframe id="outer" src="/ticker" style="position:absolute;left:0;top:0;width:400px;height:200px;border:0"></iframe></body>`,
  '/closed': html(component('x-closed', 'closed', slider), '<x-closed></x-closed>'),
}

const tests = `import { expect, test } from '@rehearsal-labs/retest'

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

test('an animation inside a closed shadow root keeps moving, so no baseline is written', async ({ page }) => {
  await page.goto('/closed')
  await expect(page).toHaveScreenshot('closed')
})
`

async function serve(t: TestContext): Promise<string> {
  const server = createServer((request, response) => {
    const page = served[(request.url ?? '/').split('?')[0] ?? '/']
    response.writeHead(page === undefined ? 404 : 200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    response.end(page ?? 'Not found')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  return `http://127.0.0.1:${address.port}`
}

function targetOf(engine: WebEngine, baseUrl: string): string {
  const options = `baseUrl: ${JSON.stringify(baseUrl)}, viewport: { width: 400, height: 300 }`
  return engine === 'chromium' ? `chrome({ ${options} })` : `{ browser: '${engine}', ${options} }`
}

function baselineOf(root: string, engine: WebEngine, name: string): ReturnType<typeof readPng> {
  const path = join(root, `tests/__screenshots__/shadow.retest.ts/${name}-${engine}-${platform}.png`)
  assert.ok(existsSync(path), `the baseline "${name}" was written`)
  return readPng(readFileSync(path))
}

function share(picture: ReturnType<typeof readPng>, wanted: (red: number, green: number, blue: number) => boolean): number {
  let count = 0
  for (let at = 0; at < picture.data.length; at += 4) if (wanted(picture.data[at] ?? 0, picture.data[at + 1] ?? 0, picture.data[at + 2] ?? 0)) count += 1
  return count / (picture.width * picture.height)
}

const isRed = (red: number, green: number, blue: number): boolean => red > 200 && green < 60 && blue < 60
const isGreen = (red: number, green: number, blue: number): boolean => red === 0 && green === 255 && blue === 0

function passed(run: FinishedRun, name: string): EventOf<'assertion.passed'> {
  const found = testNamed(run, name)
  assert.equal(found.status, 'passed', `${name}: ${JSON.stringify(found.failure)}`)
  const event = eventsOf(run.events, 'assertion.passed').find((each) => each.testId === found.testId && each.matcher === 'toHaveScreenshot')
  assert.ok(event !== undefined, `${name} has a passed screenshot assertion`)
  return event
}

const closedName = 'an animation inside a closed shadow root keeps moving, so no baseline is written'

for (const engine of engines) {
  test(`${engine}: animations inside shadow roots are stopped before a mask or a clip is read`, { skip, timeout: 300_000 }, async (t) => {
    const baseUrl = await serve(t)
    const root = await writeProject(t, { 'retest.config.ts': configSource(`{ apps: { web: ${targetOf(engine, baseUrl)} } }`), [file]: tests })
    const written = await runProject(t, root, { timeouts, args: ['--grep', '/baseline/', '--update-screenshots'] })
    const run = await runProject(t, root, { timeouts, args: ['--grep', '/start|masked/'] })

    await t.test('every baseline of an open shadow root is written', () => {
      const notWritten = resultOf(written).files.flatMap((each) => each.tests).filter((each) => each.name !== closedName && each.status !== 'passed')
      assert.deepEqual(notWritten.map((each) => `${each.name}: ${each.failure?.message ?? each.status}`), [])
    })

    await t.test('each baseline is its element, whole', () => {
      assert.deepEqual(eventsOf(written.events, 'baseline.written').map((event) => [event.name, event.width, event.height]).toSorted(), [
        ['alone', 60, 60], ['framed', 60, 60], ['masked', 400, 300], ['nested', 60, 60],
      ])
    })

    await t.test('the mask of a moving element inside a web component covers it where the picture shows it', () => {
      const masked = baselineOf(root, engine, 'masked')
      assert.equal(share(masked, isRed), 0, 'no red of the moving element shows beside its mask')
      assert.equal(Math.round(share(masked, isGreen) * 400 * 300), 60 * 60, 'the mask is the element, 60 by 60')
      passed(run, 'a moving element inside a web component is masked where the picture shows it, baseline')
    })

    await t.test('a moving element inside a web component, two roots deep or in a frame, is pictured by itself at its start', () => {
      for (const name of ['alone', 'nested', 'framed']) assert.equal(share(baselineOf(root, engine, name), isRed), 1, `${name}: every pixel is the element's red`)
      passed(run, 'a moving element inside a web component is pictured by itself at its start, baseline')
      passed(run, 'a moving element two shadow roots deep is pictured by itself at its start, baseline')
      passed(run, 'a moving element inside a web component in a frame is pictured by itself at its start, baseline')
    })

    await t.test('an animation inside a closed shadow root is not stopped, and the picture never settles', () => {
      const closed = testNamed(written, closedName)
      t.diagnostic(`${engine}: closed shadow root: ${closed.status} ${JSON.stringify(closed.failure?.message ?? '')}`)
      assert.equal(closed.status, 'failed', JSON.stringify(closed.failure))
      assert.match(closed.failure?.message ?? '', /never settled/)
    })
  })
}

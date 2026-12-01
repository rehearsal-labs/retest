import type { WebEngine } from '../../src/browser/contract.ts'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { launchPlaywright } from '../../src/driver/playwright/index.ts'
import { assertOk, browserPath, closeMs, goto, scratchFolder, servePages, setupMs } from './browser-harness.ts'
import { drivenByPlaywright } from './engines.ts'

// Lane B10, finding 8 of the second review, on Chromium, Firefox and WebKit: every answer of one host check's reading
// comes from one moment of the page. The page shows both of its messages, then neither, over and over, each state for
// one task; a reading that asked its questions one after another could find one message without the other, a state
// the page never showed.

const engines: readonly WebEngine[] = ['chromium', 'firefox', 'webkit']
const skip = drivenByPlaywright() ? undefined : "These cases are the Playwright driver's; set RETEST_DRIVER=playwright to run them."

const flipping = `<!doctype html><title>Order</title><p id="placed"></p><p id="declined"></p><script>
let both = false
const flip = () => {
  both = !both
  document.getElementById('placed').textContent = both ? 'Order placed' : ''
  document.getElementById('declined').textContent = both ? 'Card declined' : ''
  setTimeout(flip, 0)
}
flip()
</script>`

for (const engine of engines) {
  test(`${engine}: every answer of a host check's reading comes from one moment of the page`, { skip, timeout: 120_000 }, async (t) => {
    const site = await servePages(t, { '/': flipping })
    const folder = await scratchFolder(t)
    const browser = await launchPlaywright({ engine, ...(engine === 'chromium' ? { executablePath: browserPath() } : {}), headless: true, logFile: join(folder, 'browser.log') }, setupMs)
    t.after(() => browser.close(closeMs))
    const page = await browser.newPage({ baseUrl: site.url }, setupMs)
    t.after(() => page.dispose(closeMs))
    assertOk(await goto(page, '/'))
    const queries = [{ text: 'Order placed', ignoreCase: false }, { text: 'Card declined', ignoreCase: false }]
    const seen = { both: 0, neither: 0, apart: 0 }
    for (let reading = 0; reading < 200; reading++) {
      const read = await page.readPage(queries, 5000)
      assert.equal(read.navigating, false)
      const [placed, declined] = read.found
      if (placed === true && declined === true) seen.both += 1
      else if (placed === false && declined === false) seen.neither += 1
      else seen.apart += 1
    }
    t.diagnostic(`${engine}: of 200 readings, ${seen.both} found both messages, ${seen.neither} neither, ${seen.apart} one without the other`)
    assert.equal(seen.apart, 0, 'no reading found one message without the other')
    assert.ok(seen.both > 0 && seen.neither > 0, 'the readings saw the page in both of its states')
  })
}

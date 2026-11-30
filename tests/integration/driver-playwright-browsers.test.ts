import type { TestContext } from 'node:test'
import type { NewPageOptions, OwnedPage, WebRuntime } from '../../src/browser/contract.ts'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { LaunchError } from '../../src/browser/contract.ts'
import { launchPlaywright } from '../../src/driver/playwright/index.ts'
import { assertOk, closeMs, goto, observe, scratchFolder, setupMs } from './browser-harness.ts'
import { serveBrowsersSite } from './browsers-site.ts'
import { drivenByPlaywright } from './engines.ts'

// Lane D5 on the Playwright driver: Chrome's and Edge's channels, which Playwright finds where each installs (C-168).
// What a page's context takes on each engine is the shared suite browser-context.test.ts. GitHub's macOS and Windows
// runners have Chrome's and Edge's stable channels; Retest's Linux image has Chrome's alone, and no runner has a beta,
// dev or canary channel, so those are proved only to say how to install them.

const skip = drivenByPlaywright() ? false : 'These cases are of the Playwright driver; set RETEST_DRIVER=playwright.'

async function onChannel(t: TestContext, channel: string): Promise<WebRuntime> {
  const folder = await scratchFolder(t)
  const browser = await launchPlaywright({ engine: 'chromium', channel, headless: true, logFile: join(folder, 'browser.log') }, setupMs)
  t.after(() => browser.close(closeMs))
  return browser
}

async function opened(t: TestContext, browser: WebRuntime, options: NewPageOptions): Promise<OwnedPage> {
  const page = await browser.newPage(options, setupMs)
  t.after(() => page.dispose(closeMs))
  return page
}

async function launchFailure(t: TestContext, channel: string): Promise<string> {
  try {
    await onChannel(t, channel)
  } catch (error) {
    assert.ok(error instanceof LaunchError, String(error))
    return error.message
  }
  return assert.fail(`${channel} started`)
}

test("Chrome's stable channel starts through Playwright's channel, where Chrome installs, and records the program it ran (C-168)", { skip }, async (t) => {
  const site = await serveBrowsersSite(t)
  const browser = await onChannel(t, 'chrome')
  assert.match(browser.product, /Chrome/)
  assert.match(browser.executablePath, /chrome(\.exe)?$|Google Chrome$/)
  const page = await opened(t, browser, { baseUrl: site.url })
  assertOk(await goto(page, '/probe'))
  assert.equal((await observe(page, 'viewport')).text, '1280x720')
})

test("Edge's stable channel starts where it is installed, and says how to install it where it is not (C-168)", { skip }, async (t) => {
  if (process.platform === 'linux') {
    assert.equal(await launchFailure(t, 'msedge'), "Chromium did not start on the Playwright driver: Chromium distribution 'msedge' is not found at /opt/microsoft/msedge/msedge. Install it with npx playwright@1.65.1 install msedge.")
    return
  }
  const browser = await onChannel(t, 'msedge')
  assert.match(browser.product, /Edg/)
})

test("Chrome's canary channel, which Playwright's installer cannot install, says where to get it (C-168)", { skip: skip || (process.platform === 'linux' ? false : 'Only the Linux image is known to have no Chrome Canary') }, async (t) => {
  assert.equal(
    await launchFailure(t, 'chrome-canary'),
    "Chromium did not start on the Playwright driver: Chromium distribution 'chrome-canary' is not found at /opt/google/chrome-canary/chrome. Install it from Google's own download page; Playwright's installer does not install chrome-canary.",
  )
})

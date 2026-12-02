import type { LoadedWebTarget } from '../../src/config/loaded.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { playwrightExecutable } from '../../src/driver/playwright/index.ts'
import { findWebTarget } from '../../src/session/targets.ts'

// The session holder finds each web target's browser as a run's pool does: Chrome and Edge by Playwright's channel,
// which Playwright finds where it installs; any other target by the program its config names, or Playwright's own
// build of its engine. Nothing here starts a browser.

describe("the browser of a session holder's web target", () => {
  test('Chrome and Edge are named by their channel, as a run starts them', async () => {
    for (const [target, channel] of [
      [{ name: 'chrome', browser: 'chrome', channel: 'stable', headless: true }, 'chrome'],
      [{ name: 'beta', browser: 'chrome', channel: 'beta', headless: true }, 'chrome-beta'],
      [{ name: 'edge', browser: 'edge', channel: 'stable', headless: false }, 'msedge'],
    ] as const satisfies readonly (readonly [LoadedWebTarget, string])[]) {
      assert.deepEqual(await findWebTarget('shop', target), { ok: true, target: { engine: 'chromium', channel, headless: target.headless } }, target.name)
    }
  })

  test('a target that names its program keeps it, and one that names none gets Playwright's own build of its engine', async () => {
    assert.deepEqual(await findWebTarget('shop', { name: 'chromium', browser: 'chromium', executablePath: '/opt/chromium/chrome', headless: true }), { ok: true, target: { engine: 'chromium', executablePath: '/opt/chromium/chrome', headless: true } })
    for (const engine of ['chromium', 'firefox', 'webkit'] as const) {
      const found = await findWebTarget('shop', { name: engine, browser: engine, headless: true })
      assert.deepEqual(found, { ok: true, target: { engine, executablePath: await playwrightExecutable(engine), headless: true } }, engine)
    }
  })
})

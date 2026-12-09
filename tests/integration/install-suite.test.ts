import assert from 'node:assert/strict'
import { readdirSync } from 'node:fs'
import { describe, test } from 'node:test'
import { configSource, runCli, scratchFolder, writeProject } from './cli-harness.ts'

// End-to-end `retest install` coverage: Playwright browser installer integration.

describe('browser installs', () => {
  test("retest install firefox runs Playwright's installer, which finds Firefox in place, and says so in Retest's words", { timeout: 120_000 }, async (t) => {
    const installed = await runCli(t, ['install', 'firefox'], { env: { NO_COLOR: '1' } })
    assert.equal(installed.exit.code, 0, `${installed.stdout}\n${installed.stderr}`)
    assert.equal(installed.stdout, "  ✓ firefox          Playwright's Firefox, from Playwright 1.65.1's installer, installed\n")
    assert.equal(installed.stderr, '')
  })

  test("a run and doctor that find no Chromium of Playwright's name retest install and the folder they looked in, and install nothing", { timeout: 120_000 }, async (t) => {
    const browsers = await scratchFolder(t)
    const env = { NO_COLOR: '1', PLAYWRIGHT_BROWSERS_PATH: browsers }
    const root = await writeProject(t, {
      'retest.config.ts': configSource("{ apps: { web: chromium({ baseUrl: 'http://127.0.0.1:9' }) } }"),
      'tests/one.retest.ts': "import { expect, test } from 'retest'\n\ntest('opens', async ({ page }) => {\n  await page.goto('/')\n  await expect(page).toHaveTitle('x')\n})\n",
    })
    const doctor = await runCli(t, ['doctor'], { cwd: root, env })
    assert.equal(doctor.exit.code, 2, doctor.stdout)
    const advice = `Install it with npx retest install chromium; Retest looked in ${browsers}, the folder PLAYWRIGHT_BROWSERS_PATH names.`
    assert.match(doctor.stdout, /chromium\(\) +✗ Chromium did not start on the Playwright driver: /)
    assert.ok(doctor.stdout.includes(`${advice}\n`), doctor.stdout)
    const run = await runCli(t, ['run', '--reporter', 'agent'], { cwd: root, env })
    assert.equal(run.exit.code, 2, `${run.stdout}\n${run.stderr}`)
    assert.ok(run.stdout.includes(advice), run.stdout)
    assert.deepEqual(readdirSync(browsers), [], 'nothing was installed')
  })
})

import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { holderPlace, thisSystem } from '../../src/session/place.ts'
import { browserPath } from '../support/test-browser.ts'
import { servePages } from './browser-harness.ts'
import { configSource, linkPackage, repositoryRoot, scratchFolder, sourceCommand, waitFor, writeFiles } from './cli-harness.ts'
import { drivenByPlaywright } from './engines.ts'

// Raw Playwright access through the door, on the Playwright driver, each command a process of its own. A red test that
// asked for raw access runs under `run --keep` as any test does, and its screen is not kept, with the reason on the
// trace's screen line: its browser was shared with the test's own process. A line tried on a session that calls
// `page.raw()` is refused by name, since a session's line never asks for raw access.

type Command = { code: number | null; stdout: string; stderr: string }

const commandWithinMs = 120_000

const rawTest = `import { expect, test } from '@rehearsal-labs/retest'

test('reads the heading through Playwright', { raw: true }, async ({ page }) => {
  await page.goto('/')
  const playwrightPage = await page.raw()
  await playwrightPage.title()
  await expect(page.getByRole('heading')).toHaveText('Not this heading')
})
`

function retest(folder: string, env: NodeJS.ProcessEnv, args: readonly string[]): Promise<Command> {
  const [executable = process.execPath, ...leading] = sourceCommand
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [...leading, ...args], { cwd: folder, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (text: string) => (stdout += text))
    child.stderr.setEncoding('utf8').on('data', (text: string) => (stderr += text))
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`retest ${args.join(' ')} did not end within ${commandWithinMs} ms. stderr:\n${stderr}`))
    }, commandWithinMs)
    child.once('error', reject)
    child.once('close', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
  })
}

function shown(t: TestContext, what: string, command: Command): void {
  t.diagnostic(`${what}, exit ${String(command.code)}:`)
  for (const line of `${command.stdout}${command.stderr}`.trimEnd().split('\n')) t.diagnostic(line)
}

const skip = drivenByPlaywright() ? false : 'Raw Playwright access runs on the Playwright driver only. Run with RETEST_DRIVER=playwright.'

test('a raw test keeps no screen and says why, and a session line that calls page.raw() is refused by name', { timeout: 600_000, skip }, async (t) => {
  const site = await servePages(t, { '/': '<!doctype html><title>Raw</title><h1>The heading</h1>' })
  const folder = await scratchFolder(t, 'retest-session-raw-')
  await writeFiles(folder, {
    'retest.config.ts': configSource(`{ apps: { web: chromium({ executablePath: ${JSON.stringify(browserPath())}, baseUrl: ${JSON.stringify(site.url)} }) } }`),
    'tests/raw.retest.ts': rawTest,
  })
  await linkPackage(folder, '@rehearsal-labs/retest', repositoryRoot)
  // A short temporary folder of the project's own: raw access shares the browser through a socket in it, and on macOS a
  // socket's path holds at most 104 bytes, which a folder inside the scratch folder passes.
  const tmp = await mkdtemp(join(tmpdir(), 'rt-'))
  t.after(() => rm(tmp, { recursive: true, force: true }))
  const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: tmp, ...(process.platform === 'win32' ? { TEMP: tmp, TMP: tmp } : {}) }

  const ran = await retest(folder, env, ['run', 'tests/raw.retest.ts:3', '--keep'])
  shown(t, 'retest run --keep of a raw test', ran)
  assert.equal(ran.code, 1, `the test is red. stderr:\n${ran.stderr}`)
  assert.match(ran.stdout, /^FAIL reads the heading through Playwright /)
  assert.match(ran.stdout.replace(/\s+/g, ' '), /screen not kept: This test asked for raw Playwright access, so its screen is not kept: a session holds only a page Retest alone drove\./)
  const listed = await retest(folder, env, ['session', 'list'])
  assert.match(listed.stdout, /\bNo session is open\./, 'nothing was kept')

  assert.equal((await retest(folder, env, ['session', 'open'])).code, 0)
  assert.equal((await retest(folder, env, ['session', 'try', "await page.goto('/')"])).code, 0)
  const raw = await retest(folder, env, ['session', 'try', 'await page.raw()'])
  shown(t, 'retest session try page.raw()', raw)
  assert.equal(raw.code, 1)
  assert.match(raw.stdout, /\nRefused: raw-access\n/)
  assert.match(raw.stdout.replace(/\s+/g, ' '), /A line of a session never gets raw Playwright access, so page\.raw\(\) is refused here\./)
  assert.equal((await retest(folder, env, ['session', 'close'])).code, 0)
  // The holder removes its browser's profile as it ends, inside the folder this test removes after it.
  const record = holderPlace(realpathSync.native(folder), { ...thisSystem(), tmpdir: tmp }).record
  await waitFor('the holder to end with its last session', () => !existsSync(record), 30_000)
})

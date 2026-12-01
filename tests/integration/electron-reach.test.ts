import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { targetBrowserLogFile } from '../../src/protocol/run-folder.ts'
import { variantKey } from '../../src/protocol/variant.ts'
import { budgets, runProject, testNamed, writeFiles, writeProject } from './cli-harness.ts'

// What a test of an Electron app reaches, and what it does not, each said by name: the first window's capture holds
// that window's console and none of the main process's or another window's, which the capture's scope names as outside
// it (C-094); a window page.popup() gives is driven but not recorded, and its recording says why (C-095); and a window
// is never compared with a baseline (C-098).

const electronBinary = process.env['RETEST_TEST_ELECTRON'] ?? join(homedir(), 'Library/Caches/retest-proofs/electron/44.5.1/dist/Electron.app/Contents/MacOS/Electron')
const unverified =
  process.platform === 'linux'
    ? 'unverified: Electron on Linux is not part of 0.6.0 (C-099), so no Electron app was run'
    : process.platform !== 'darwin' && process.env['RETEST_TEST_ELECTRON'] === undefined
      ? 'unverified: RETEST_TEST_ELECTRON is not set, and Retest has no route yet to an Electron build here'
      : false

// An app whose main process logs each window it makes, and whose first window opens a second; each window logs a line
// of its own.
const deskMain = `import { app, BrowserWindow } from 'electron'
import { fileURLToPath } from 'node:url'
app.on('browser-window-created', () => console.log('main process line: a window was made'))
app.whenReady().then(() => {
  const window = new BrowserWindow({ width: 640, height: 480 })
  void window.loadFile(fileURLToPath(new URL('./index.html', import.meta.url)))
})
app.on('window-all-closed', () => app.quit())
`
const deskPage = `<!doctype html><meta charset="utf-8"><title>Desk</title>
<p data-testid="status">Ready</p>
<button type="button">Open notes</button>
<script>
document.querySelector('button').addEventListener('click', () => {
  console.log('first window line')
  window.open('notes.html')
  document.querySelector('[data-testid=status]').textContent = 'Notes opened'
})
</script>`
const notesPage = `<!doctype html><meta charset="utf-8"><title>Notes</title>
<p data-testid="notes">Notes</p>
<script>console.log('notes window line')</script>`

const names = { opened: 'opens notes in a second window', compared: 'compares the window with a baseline' } as const

const tests = `import { expect, test } from '@rehearsal-labs/retest'

test(${JSON.stringify(names.opened)}, async ({ page }) => {
  const notes = await page.popup(() => page.getByRole('button', { name: 'Open notes' }).click())
  await expect(notes.getByTestId('notes')).toHaveText('Notes')
  await expect(page.getByTestId('status')).toHaveText('Notes opened')
})

test(${JSON.stringify(names.compared)}, async ({ page }) => {
  await expect(page).toHaveScreenshot('desk.png')
})
`

test("an Electron app's first window is captured and recorded, a second window is driven but neither, and no window is compared with a baseline, each said by name", { timeout: 240_000, skip: unverified }, async (t) => {
  const root = await writeProject(t, {
    'app/package.json': JSON.stringify({ name: 'retest-reach-desk', private: true, main: 'main.mjs' }),
    'app/main.mjs': deskMain,
    'app/index.html': deskPage,
    'app/notes.html': notesPage,
    'tests/reach.retest.ts': tests,
  })
  const config = `{ apps: { desk: electron({ executablePath: ${JSON.stringify(electronBinary)}, appPath: ${JSON.stringify(join(root, 'app'))} }) }, recording: { record: true, fps: 10, size: { width: 320, height: 240 } } }`
  await writeFiles(root, { 'retest.config.ts': `import { defineConfig, electron } from '@rehearsal-labs/retest'\n\nexport default defineConfig(${config})\n` })
  const run = await runProject(t, root, { timeouts: budgets() })

  const opened = testNamed(run, names.opened)
  assert.deepEqual([opened.status, opened.failure?.message ?? null], ['passed', null], run.stderr)

  // C-095: the run records the first window; the window page.popup() gave has a recording that never began, and says
  // why. The first window's recording is whatever this machine can make, never the second window's reason.
  const recordings = opened.recordings ?? []
  assert.deepEqual(recordings.map((recording) => recording.app), ['desk', 'desk/popup-1'])
  assert.equal(recordings[1]?.status, 'unavailable')
  assert.deepEqual(recordings[1]?.gaps, [{ code: 'no_frame_source', message: "Retest records an Electron app's first window only, so it did not record this window.", app: 'desk/popup-1', sessionId: `${opened.attemptId}:desk/popup-1` }])
  assert.ok(recordings[0]?.status === 'complete' || recordings[0]?.gaps?.every((gap) => !gap.message.startsWith('Retest records')), `the first window's own recording: ${JSON.stringify(recordings[0])}`)

  // C-094: the first window's capture holds the line that window logged, and neither the second window's nor the main
  // process's, which went to the app's log; its scope names the main process and the other windows as outside it, so it
  // is partial. The second window has no capture of its own.
  const summaries = opened.diagnostics ?? []
  const sessionOf = (sessionId: string): string => sessionId.slice(sessionId.indexOf(':') + 1)
  const [first] = summaries
  assert.ok(first !== undefined && sessionOf(first.sessionId) === 'desk', JSON.stringify(summaries))
  assert.equal(first.console.state, 'partial')
  for (const kind of [first.scope?.console, first.scope?.network]) assert.deepEqual(kind?.notCovered.slice(-2), ['main_process', 'other_windows'])
  const captured = readFileSync(join(run.output, first.path ?? ''), 'utf8')
  assert.ok(captured.includes('first window line'), "the first window's line is in its capture")
  assert.equal(captured.includes('notes window line'), false, "the second window's line is not")
  assert.equal(captured.includes('main process line'), false, "the main process's line is not")
  const log = readFileSync(join(run.output, targetBrowserLogFile(variantKey({ desk: 'electron' }))), 'utf8')
  assert.ok(log.includes('main process line: a window was made'), "the main process's line reached the app's log")
  assert.deepEqual(summaries.slice(1).map((summary) => [sessionOf(summary.sessionId), summary.console.state]), [['desk/popup-1', 'unavailable']])

  // C-098: a window is never compared with a baseline; the check is refused by name, and no picture is taken.
  const compared = testNamed(run, names.compared)
  assert.deepEqual([compared.status, compared.failure?.class, compared.failure?.message], ['error', 'unsupported', 'Retest compares pictures of browser pages, and not of an Electron window yet, so it took no picture.'])
})

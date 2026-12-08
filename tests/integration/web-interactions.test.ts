import type { TestContext } from 'node:test'
import type { EventOf, FinishedRun } from './cli-harness.ts'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { layoutPage } from '../../fixtures/layout/page.ts'
import { ELECTRON_FILES_MAIN, ELECTRON_FILES_PAGE, TASKS_CSV } from '../../fixtures/task-app/files-page.ts'
import { startTaskApp } from '../../fixtures/task-app/server.ts'
import { resultFile } from '../../src/protocol/run-folder.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { readPng } from '../../src/shared/png.ts'
import { eventArtifactReferences, inventoryArtifacts, resultArtifactReferences } from '../../src/store/artifacts.ts'
import { browserPath } from '../support/test-browser.ts'
import { openApp, servePages } from './browser-harness.ts'
import {
  budgets,
  configSource,
  eventsOf,
  filesHolding,
  inspectJson,
  onlyEvent,
  readResult,
  repositoryRoot,
  resultOf,
  runCli,
  runProject,
  scratchFolder,
  testNamed,
  writeFiles,
  writeProject,
} from './cli-harness.ts'
import { engineUnderTest } from './engines.ts'

// End-to-end web interaction suites through `retest run`: drag and drop, dialogs, files, frames, popups, routes,
// standalone viewports, layout matchers, and screenshot baselines.

const givenElectron = process.env['RETEST_TEST_ELECTRON']
const electronBinary = givenElectron ?? join(homedir(), 'Library/Caches/retest-proofs/electron/44.5.1/dist/Electron.app/Contents/MacOS/Electron')
const noElectron = process.platform !== 'darwin' && givenElectron === undefined
  ? `unverified: RETEST_TEST_ELECTRON is not set, and Retest has no route yet to an Electron build on ${process.platform}`
  : false

describe('drag and drop', () => {
  const names = {
    board: 'moves a card to done and sorts the list',
    covered: 'a covered target fails the drag',
  } as const

  const tests = `import { expect, test } from '@rehearsal-labs/retest'

test(${JSON.stringify(names.board)}, async ({ page }) => {
  await page.goto('/drag')
  await page.getByText('Write release notes').dragTo(page.getByTestId('done-column'))
  await expect(page.getByTestId('board-status')).toHaveText('saved notes in done 201')
  await page.getByTestId('handle').dragTo(page.getByTestId('slot-3'), { steps: 10 })
  await expect(page.getByTestId('order')).toHaveText('alpha in slot-3')
  await expect(page.getByTestId('pointer-moves')).toHaveText('10')
})

test(${JSON.stringify(names.covered)}, async ({ page }) => {
  await page.goto('/drag')
  await page.getByTestId('data-source').dragTo(page.getByTestId('locked-slot'), { timeout: 500 })
})
`

  test('a run drags by HTML drag and drop and by the mouse, and its events, report and inspect write each drag as the test did', async (t) => {
    const app = await openApp(t)
    const root = await writeProject(t, {
      'retest.config.ts': configSource(`{ apps: { web: chromium({ executablePath: ${JSON.stringify(browserPath())}, baseUrl: ${JSON.stringify(app.url)} }) } }`),
      'tests/drag.retest.ts': tests,
    })
    const run = await runProject(t, root, { timeouts: budgets({ assertion: 2000 }) })
    assert.equal(run.exit.code, 1, run.stderr)

    const board = testNamed(run, names.board)
    assert.equal(board.status, 'passed', JSON.stringify(board.failure))
    const drags = eventsOf(run.events, 'action.completed').filter((event) => event.testId === board.testId && event.command === 'dragTo')
    assert.deepEqual(
      drags.map(({ locator, drag, location }) => ({ locator, drag, line: location?.line })),
      [
        { locator: { by: 'text', text: 'Write release notes' }, drag: { target: { by: 'testId', value: 'done-column' }, through: 'drag-events' }, line: 5 },
        { locator: { by: 'testId', value: 'handle' }, drag: { target: { by: 'testId', value: 'slot-3' }, steps: 10, through: 'mouse' }, line: 7 },
      ],
    )

    const covered = testNamed(run, names.covered)
    assert.deepEqual([covered.status, covered.failure?.class], ['failed', 'not_actionable'])
    assert.equal(
      covered.failure?.message,
      `Could not drag getByTestId('data-source') to getByTestId('locked-slot') within 500 ms: another element, <div class="overlay" data-testid="overlay">, covers the centre of getByTestId('locked-slot').`,
    )
    const failed = eventsOf(run.events, 'action.failed').filter((event) => event.testId === covered.testId)
    assert.deepEqual(failed.map(({ command, drag }) => ({ command, drag })), [{ command: 'dragTo', drag: { target: { by: 'testId', value: 'locked-slot' } } }])

    const report = await runCli(t, ['report', run.output])
    assert.equal(report.exit.code, 0, report.stderr)
    const html = await readFile(join(run.output, 'report.html'), 'utf8')
    assert.ok(html.includes('getByText(&#39;Write release notes&#39;).dragTo(getByTestId(&#39;done-column&#39;))'), 'the report writes the HTML drag as the test wrote it')
    assert.ok(html.includes('through drag events'), 'the report says the drag went through the drag events of the browser')
    assert.ok(html.includes('getByTestId(&#39;handle&#39;).dragTo(getByTestId(&#39;slot-3&#39;), { steps: 10 })'), 'the report writes the steps the test gave')
    assert.ok(html.includes('getByTestId(&#39;data-source&#39;).dragTo(getByTestId(&#39;locked-slot&#39;))'), 'the report writes the failed drag')
    const inspected = await runCli(t, ['inspect', run.output, '--test', `tests/drag.retest.ts > ${names.board}`])
    assert.equal(inspected.exit.code, 0, inspected.stderr)
    assert.match(inspected.stdout, /getByText\('Write release notes'\)\.dragTo\(getByTestId\('done-column'\)\)/)
    assert.match(inspected.stdout, /getByTestId\('handle'\)\.dragTo\(getByTestId\('slot-3'\), \{ steps: 10 \}\)/)
  })
})

describe('dialogs', () => {
  const password = 'dialog-secret-3f9a1c'

  const testsFor = (appUrl: string): string => `import { expect, secret, test } from '@rehearsal-labs/retest'

test('accepts a confirm', async ({ page }) => {
  await page.goto('/dialogs')
  const dialog = await page.dialog(() => page.getByTestId('confirm').click())
  expect([dialog.type, dialog.message, dialog.defaultValue]).toEqual(['confirm', 'Delete this task?', ''])
  await dialog.accept()
  await expect(page.getByRole('status')).toHaveText('Deleted')
})

test('dismisses a confirm', async ({ page }) => {
  await page.goto('/dialogs')
  const dialog = await page.dialog(() => page.getByTestId('confirm').click())
  await dialog.dismiss()
  await expect(page.getByRole('status')).toHaveText('Kept')
})

test('answers a prompt', async ({ page }) => {
  await page.goto('/dialogs')
  const dialog = await page.dialog(() => page.getByRole('button', { name: 'Rename' }).click())
  expect([dialog.type, dialog.message, dialog.defaultValue]).toEqual(['prompt', 'New name?', 'Release checklist'])
  await dialog.accept('Grace')
  await expect(page.getByRole('status')).toHaveText('Renamed to Grace')
})

test('accepts an alert', async ({ page }) => {
  await page.goto('/dialogs')
  const dialog = await page.dialog(() => page.getByRole('button', { name: 'Save' }).click())
  expect([dialog.type, dialog.message]).toEqual(['alert', 'Saved the task'])
  await dialog.accept()
  await expect(page.getByRole('status')).toHaveText('Alerted')
})

test('answers two dialogs in a row', async ({ page }) => {
  await page.goto('/dialogs')
  const first = await page.dialog(() => page.getByTestId('two').click())
  const second = await page.dialog(() => first.accept())
  expect([first.message, second.type, second.message]).toEqual(['First of two', 'confirm', 'Second of two?'])
  await second.dismiss()
  await expect(page.getByRole('status')).toHaveText('Second dismissed')
})

test('leaves through a beforeunload dialog', async ({ page }) => {
  await page.goto('/dialogs')
  await page.getByTestId('guard').check()
  const dialog = await page.dialog(() => page.goto('/dialogs/next'))
  expect(dialog.type).toBe('beforeunload')
  await dialog.accept()
  await expect(page.getByTestId('arrived')).toHaveText('Arrived')
})

test('shows a secret in a dialog only as its name', async ({ page }) => {
  await page.goto('/dialogs')
  await page.getByTestId('secret').fill(secret('password'))
  const dialog = await page.dialog(() => page.getByTestId('echo').click())
  expect(dialog.message).toBe('You typed {{password}}')
  await dialog.accept()
  await expect(page.getByRole('status')).toHaveText('Ready')
})

test('a dialog nothing waited for fails its click, and the page goes on', async ({ page }) => {
  await page.goto('/dialogs')
  await page.getByTestId('confirm').click().catch(() => undefined)
  await expect(page.getByRole('status')).toHaveText('Kept')
})

test('a dialog that opens while nothing runs fails the test', async ({ page }) => {
  await page.goto('/dialogs')
  await page.getByTestId('later').click()
  await expect(page.getByRole('status')).toHaveText('Waiting for the signal')
  await signalAlert()
  await expect(page.getByRole('status')).toHaveText('After the alert')
})

test('a wait that sees no dialog fails', async ({ page }) => {
  await page.goto('/dialogs')
  await page.dialog(() => page.getByRole('heading', { name: 'Dialogs' }).click(), { timeout: 500 })
})

test('a dialog left open fails the test', async ({ page }) => {
  await page.goto('/dialogs')
  const dialog = await page.dialog(() => page.getByTestId('confirm').click())
  expect(dialog.type).toBe('confirm')
})

// Opens the alert the later button waits for, now, and returns once the page says it was answered.
async function signalAlert() {
  const alerted = async () => Number(await (await fetch(${JSON.stringify(appUrl)} + '/dialogs/alerted')).text())
  const before = await alerted()
  await fetch(${JSON.stringify(appUrl)} + '/dialogs/signal', { method: 'POST' })
  while ((await alerted()) === before) await new Promise((resolve) => setTimeout(resolve, 20))
}
`

  test('dialogs are handed to the test, answered, written down, and a dialog nothing waited for fails its test', async (t) => {
    const app = await openApp(t)
    const root = await writeProject(t, {
      'retest.config.ts': configSource(`{ apps: { web: chrome({ baseUrl: ${JSON.stringify(app.url)} }) }, secrets: { password: env('RETEST_DIALOG_PASSWORD') } }`),
      'tests/dialogs.retest.ts': testsFor(app.url),
    })
    const run = await runProject(t, root, { timeouts: budgets(), env: { RETEST_DIALOG_PASSWORD: password } })
    assert.equal(run.exit.code, 1, run.stderr)

    for (const name of ['accepts a confirm', 'dismisses a confirm', 'answers a prompt', 'accepts an alert', 'answers two dialogs in a row', 'leaves through a beforeunload dialog', 'shows a secret in a dialog only as its name']) {
      const found = testNamed(run, name)
      assert.deepEqual([found.status, found.failure?.message ?? null], ['passed', null], name)
    }
    const dialogsOf = (name: string) => eventsOf(run.events, 'dialog').filter((event) => event.testId === testNamed(run, name).testId)
    const written = (name: string) => dialogsOf(name).map(({ session, dialog, message, answer, by, typed }) => ({ session, dialog, message, answer, by, ...(typed === undefined ? {} : { typed }) }))
    assert.deepEqual(written('accepts a confirm'), [{ session: 'web', dialog: 'confirm', message: 'Delete this task?', answer: 'accepted', by: 'test' }])
    assert.deepEqual(written('dismisses a confirm'), [{ session: 'web', dialog: 'confirm', message: 'Delete this task?', answer: 'dismissed', by: 'test' }])
    assert.deepEqual(written('answers a prompt'), [{ session: 'web', dialog: 'prompt', message: 'New name?', answer: 'accepted', by: 'test', typed: 5 }])
    assert.deepEqual(written('answers two dialogs in a row'), [
      { session: 'web', dialog: 'alert', message: 'First of two', answer: 'accepted', by: 'test' },
      { session: 'web', dialog: 'confirm', message: 'Second of two?', answer: 'dismissed', by: 'test' },
    ])
    assert.deepEqual(written('leaves through a beforeunload dialog'), [{ session: 'web', dialog: 'beforeunload', message: '', answer: 'accepted', by: 'test' }])
    assert.deepEqual(written('shows a secret in a dialog only as its name'), [{ session: 'web', dialog: 'alert', message: 'You typed {{password}}', answer: 'accepted', by: 'test' }])

    const accepted = dialogsOf('accepts a confirm')[0]
    assert.equal(accepted?.location?.line, 7)
    const clicks = eventsOf(run.events, 'action.completed').filter((event) => event.testId === testNamed(run, 'accepts a confirm').testId && event.command === 'click')
    assert.equal(clicks.length, 1)
    assert.ok((clicks[0]?.sequence ?? 0) > (accepted?.sequence ?? Infinity), 'the click completes after its dialog is answered')

    const unwaited = testNamed(run, 'a dialog nothing waited for fails its click, and the page goes on')
    assert.deepEqual([unwaited.status, unwaited.failure?.class], ['failed', 'not_actionable'])
    assert.equal(unwaited.failure?.message, "Refused: R8 nothing-unasked\nThe page opened a confirm dialog that says \"Delete this task?\" while Retest tried to click getByTestId('confirm'). Retest dismissed it.\nTo answer it, wrap the action in page.dialog().")
    assert.deepEqual(unwaited.failure?.details, { dialog: 'confirm', answered: 'dismissed', inputSent: true, rule: 'R8' })
    assert.deepEqual(written(unwaited.name), [{ session: 'web', dialog: 'confirm', message: 'Delete this task?', answer: 'dismissed', by: 'retest' }])
    assert.equal(eventsOf(run.events, 'assertion.passed').filter((event) => event.testId === unwaited.testId).length, 1, 'the check after the dismissed dialog passed')

    const timer = testNamed(run, 'a dialog that opens while nothing runs fails the test')
    assert.deepEqual([timer.status, timer.failure?.class], ['failed', 'not_actionable'])
    assert.equal(timer.failure?.message, 'Refused: R8 nothing-unasked\nThe page opened an alert dialog that says "Later" while no action was running. Retest dismissed it.\nTo answer it, wrap the action that opens it in page.dialog().')
    assert.deepEqual(written(timer.name), [{ session: 'web', dialog: 'alert', message: 'Later', answer: 'dismissed', by: 'retest' }])

    const unseen = testNamed(run, 'a wait that sees no dialog fails')
    assert.deepEqual([unseen.status, unseen.failure?.class, unseen.failure?.message], ['failed', 'timeout', 'No dialog opened within 500 ms.'])
    assert.equal(unseen.failure?.location?.line, 77)

    const left = testNamed(run, 'a dialog left open fails the test')
    assert.deepEqual([left.status, left.failure?.class], ['failed', 'not_awaited'])
    assert.equal(left.failure?.message, 'The confirm dialog page.dialog() gave on line 82 was still open when the test returned. Answer it with dialog.accept() or dialog.dismiss().')
    assert.deepEqual(written(left.name), [{ session: 'web', dialog: 'confirm', message: 'Delete this task?', answer: 'dismissed', by: 'retest' }])
    assert.equal(eventsOf(run.events, 'evidence.captured').filter((event) => event.testId === left.testId).length, 1)

    assert.deepEqual(filesHolding(run.output, password), [])

    const report = await runCli(t, ['report', run.output])
    assert.equal(report.exit.code, 0, report.stderr)
    const html = await readFile(join(run.output, 'report.html'), 'utf8')
    assert.ok(html.includes('confirm &quot;Delete this task?&quot; accepted'), 'the report shows the dialog the test accepted')
    assert.ok(html.includes('confirm &quot;Delete this task?&quot; dismissed by Retest'), 'the report shows the dialog Retest dismissed')
    const inspected = await runCli(t, ['inspect', run.output, '--test', 'tests/dialogs.retest.ts > answers a prompt'])
    assert.equal(inspected.exit.code, 0, inspected.stderr)
    assert.match(inspected.stdout, /prompt "New name\?" accepted with 5 characters/)
    const { result } = await inspectJson(t, run.output)
    assert.equal(result.counts.failed, 4)
  })

  const STARTUP_MAIN = `import { app, BrowserWindow } from 'electron'
import { fileURLToPath } from 'node:url'
app.whenReady().then(() => {
  const window = new BrowserWindow({ width: 640, height: 480 })
  void window.loadFile(fileURLToPath(new URL('./index.html', import.meta.url)))
})
app.on('window-all-closed', () => app.quit())
`
  const STARTUP_PAGE = `<!doctype html><meta charset="utf-8"><title>Desk</title>
<p data-testid="status">Starting</p>
<script>alert('Welcome back'); document.querySelector('[data-testid=status]').textContent = 'After the alert'</script>`

  test("an Electron app's alert at start, answered before the test's first command, is written down and fails nothing", { skip: noElectron }, async (t) => {
    const root = await writeProject(t, {
      'app/package.json': JSON.stringify({ name: 'retest-startup-alert', private: true, main: 'main.mjs' }),
      'app/main.mjs': STARTUP_MAIN,
      'app/index.html': STARTUP_PAGE,
      'tests/start.retest.ts': `import { expect, test } from '@rehearsal-labs/retest'

test('starts past its alert', async ({ page }) => {
  await expect(page.getByTestId('status')).toHaveText('After the alert')
})
`,
    })
    await writeFiles(root, { 'retest.config.ts': `import { defineConfig, electron } from '@rehearsal-labs/retest'\n\nexport default defineConfig({ apps: { desk: electron({ executablePath: ${JSON.stringify(electronBinary)}, appPath: ${JSON.stringify(join(root, 'app'))} }) } })\n` })
    const run = await runProject(t, root, { timeouts: budgets() })
    assert.equal(run.exit.code, 0, run.stderr)
    const started = testNamed(run, 'starts past its alert')
    assert.deepEqual([started.status, started.failure ?? null], ['passed', null])
    assert.deepEqual(eventsOf(run.events, 'dialog').map((event) => [event.session, event.dialog, event.message, event.answer, event.by]), [['desk', 'alert', 'Welcome back', 'dismissed', 'retest']])
  })
})

describe('files', () => {
  const names = {
    flow: 'uploads by path, by content and through a picker, then downloads a CSV',
    failing: 'a test that downloads and then fails keeps its download in the report',
    picker: 'a picker nobody waited for fails the click that opened it',
    broken: 'a download the server breaks off fails path()',
    missing: 'a path with no file fails usage, naming the path',
    nothing: 'an action that starts no download fails page.download() when its time runs out',
  } as const

  const tests = (received: string) => `import { readFile } from 'node:fs/promises'
import { expect, test } from '@rehearsal-labs/retest'

test(${JSON.stringify(names.flow)}, async ({ page }) => {
  await page.goto('/files')
  await page.getByLabel('Attachment').setInputFiles('../fixtures/report.pdf')
  await page.getByLabel('Photos').setInputFiles(['../fixtures/a.png', '../fixtures/b.png'])
  await page.getByLabel('Notes').setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', content: 'hello' })
  const chooser = await page.fileChooser(() => page.getByRole('button', { name: 'Upload' }).click())
  expect(chooser.multiple).toBe(false)
  await chooser.setFiles('../fixtures/report.pdf')
  await page.getByRole('button', { name: 'Send' }).click()
  await expect(page.getByTestId('received-count')).toHaveText('5')
  const received = await (await fetch(${JSON.stringify(received)})).json()
  expect(received.map((file) => file.field + ' ' + file.name + ' ' + file.type + ' ' + file.size)).toEqual([
    'attachment report.pdf application/pdf 24',
    'photos a.png image/png 13',
    'photos b.png image/png 6',
    'notes notes.txt text/plain 5',
    'hidden report.pdf application/pdf 24',
  ])
  await page.goto('/files')
  const download = await page.download(() => page.getByRole('link', { name: 'Export CSV' }).click())
  expect(download.suggestedFilename).toBe('tasks.csv')
  expect(await readFile(await download.path(), 'utf8')).toBe(${JSON.stringify(TASKS_CSV)})
  await download.saveAs('../out/tasks.csv')
  expect(await readFile(new URL('../out/tasks.csv', import.meta.url), 'utf8')).toBe(${JSON.stringify(TASKS_CSV)})
})

test(${JSON.stringify(names.failing)}, async ({ page }) => {
  await page.goto('/files')
  const download = await page.download(() => page.getByTestId('export-script').click())
  expect(download.suggestedFilename).toBe('tasks report.csv')
  await download.path()
  await expect(page.getByTestId('heard')).toHaveText('a line the page never shows', { timeout: 300 })
})

test(${JSON.stringify(names.picker)}, async ({ page }) => {
  await page.goto('/files')
  await page.getByRole('button', { name: 'Upload' }).click()
})

test(${JSON.stringify(names.broken)}, async ({ page }) => {
  await page.goto('/files')
  const download = await page.download(() => page.getByTestId('export-broken').click())
  await download.path()
})

test(${JSON.stringify(names.missing)}, async ({ page }) => {
  await page.goto('/files')
  await page.getByLabel('Attachment').setInputFiles('../fixtures/missing.pdf')
})

test(${JSON.stringify(names.nothing)}, async ({ page }) => {
  await page.goto('/files')
  await page.download(() => page.getByTestId('add-photos').scroll({ y: 10 }), { timeout: 400 })
})
`

  test('a run uploads, catches a picker and keeps downloads, and its events and report say so', async (t) => {
    const app = await openApp(t)
    const root = await writeProject(t, {
      'retest.config.ts': configSource(`{ apps: { web: chromium({ executablePath: ${JSON.stringify(browserPath())}, baseUrl: ${JSON.stringify(app.url)} }) } }`),
      'tests/files.retest.ts': tests(`${app.url}/files/received`),
      'fixtures/report.pdf': '%PDF-1.4 a small report\n',
      'fixtures/a.png': 'first picture',
      'fixtures/b.png': 'second',
    })
    const run = await runProject(t, root, { timeouts: budgets({ assertion: 2000, action: defaultTimeouts.action }) })
    assert.equal(run.exit.code, 1, run.stderr)

    const flow = testNamed(run, names.flow)
    assert.equal(flow.status, 'passed', JSON.stringify(flow.failure))
    assert.equal(readFileSync(join(root, 'out', 'tasks.csv'), 'utf8'), TASKS_CSV)
    const actions = eventsOf(run.events, 'action.completed').filter((event) => event.testId === flow.testId && (event.command === 'setInputFiles' || event.command === 'setChooserFiles'))
    assert.deepEqual(actions.map((event) => [event.command, event.files]), [
      ['setInputFiles', [{ name: 'report.pdf', size: 24, type: 'application/pdf' }]],
      ['setInputFiles', [{ name: 'a.png', size: 13, type: 'image/png' }, { name: 'b.png', size: 6, type: 'image/png' }]],
      ['setInputFiles', [{ name: 'notes.txt', size: 5, type: 'text/plain' }]],
      ['setChooserFiles', [{ name: 'report.pdf', size: 24, type: 'application/pdf' }]],
    ])

    const downloads = eventsOf(run.events, 'download')
    const flowDownload = downloads.find((event) => event.testId === flow.testId)
    assert.ok(flowDownload !== undefined && flowDownload.state === 'completed', JSON.stringify(downloads))
    assert.equal(flowDownload.suggestedFilename, 'tasks.csv')
    assert.equal(flowDownload.awaited, true)
    assert.equal(flowDownload.url, `${app.url}/files/tasks.csv`)
    assert.equal(flowDownload.size, Buffer.byteLength(TASKS_CSV))
    assert.match(flowDownload.path ?? '', /^artifacts\/[a-z0-9]+\/web-[a-z0-9]+\/downloads\/tasks\.csv$/)
    assert.equal(readFileSync(join(run.output, flowDownload.path ?? ''), 'utf8'), TASKS_CSV)

    const failing = testNamed(run, names.failing)
    assert.equal(failing.status, 'failed')
    const kept = downloads.find((event) => event.testId === failing.testId)
    assert.ok(kept?.state === 'completed' && kept.path !== undefined, JSON.stringify(kept))
    assert.match(kept.path, /\/downloads\/tasks-report\.csv$/)

    const picker = testNamed(run, names.picker)
    assert.equal(picker.status, 'failed')
    assert.equal(picker.failure?.class, 'not_actionable')
    assert.equal(picker.failure?.message, "Refused: R8 nothing-unasked\nThe page opened a file picker as Retest went to click getByRole('button', { name: 'Upload' }), and nothing was waiting for one. Retest closed the picker.\nTo give a picker files, wrap the action that opens it in page.fileChooser(), or call setInputFiles() on the file input.")

    const broken = testNamed(run, names.broken)
    assert.equal(broken.status, 'failed')
    const stoppedWords = /^The browser stopped the download of broken\.csv(?:, and says neither why nor how much of it had arrived|: .+\. It does not say how much of it had arrived)\. Retest saved nothing\.$/
    assert.match(broken.failure?.message ?? '', stoppedWords)
    assert.ok(downloads.some((event) => event.testId === broken.testId && event.state === 'canceled'))

    const missing = testNamed(run, names.missing)
    assert.equal(missing.failure?.class, 'usage')
    assert.equal(missing.failure?.message, `setInputFiles() found no file at ${join(realpathSync(root), 'fixtures', 'missing.pdf')}.`)

    const nothing = testNamed(run, names.nothing)
    assert.equal(nothing.failure?.class, 'timeout')
    assert.equal(nothing.failure?.message, 'No download began within 400 ms of page.download(). Check that its action starts one, as a link to a file does.')

    const result = resultOf(run)
    const inventory = inventoryArtifacts(run.output, [...eventArtifactReferences(run.events), ...resultArtifactReferences(result)])
    const named = inventory.present.filter((file) => file.namedBy.includes('download')).map((file) => file.reference)
    assert.deepEqual(named.sort(), downloads.flatMap((event) => (event.path === undefined ? [] : [event.path])).sort())
    assert.deepEqual(inventory.unreferenced.filter((file) => file.reference.includes('/downloads/')), [])
    assert.equal(existsSync(join(run.output, 'uploads')), false, 'the files written for inputs went with their attempts')

    const reported = await runCli(t, ['report', run.output])
    assert.equal(reported.exit.code, 0, reported.stderr)
    const html = readFileSync(join(run.output, 'report.html'), 'utf8')
    assert.ok(html.includes(`<a href="${flowDownload.path}" download><code>${flowDownload.path}</code></a> · download tasks.csv, ${Buffer.byteLength(TASKS_CSV)} bytes`), 'the report links the download a passing test kept')
    assert.ok(html.includes(`<a href="${kept.path}" download><code>${kept.path}</code></a> · download tasks report.csv`), 'the report of a failing test still links what it downloaded')
    assert.match(html, /download broken\.csv stopped/)
  })

  const engineTests = `import { expect, test } from '@rehearsal-labs/retest'

for (const app of ['fox', 'kit']) {
  test(app + ' finds a field by its label beside a submit input, and a file input by its label alone', { apps: [app] }, async (pages) => {
    const page = pages[app]
    await page.goto('/files/sign-in')
    await page.getByLabel('Email').fill('ada@example.com')
    await expect(page.getByLabel('Email')).toHaveValue('ada@example.com')
    await expect(page.getByLabel('Avatar')).toHaveCount(1)
    await expect(page.getByLabel('Choose File')).toHaveCount(0)
    await expect(page.getByLabel('Browse…')).toHaveCount(0)
  })
}

`

  test('Firefox and WebKit find a field by its label beside a submit input, and a file input by its label alone', async (t) => {
    const app = await openApp(t)
    const baseUrl = JSON.stringify(app.url)
    const root = await writeProject(t, {
      'retest.config.ts': configSource(`{ apps: { fox: { browser: 'firefox', baseUrl: ${baseUrl} }, kit: { browser: 'webkit', baseUrl: ${baseUrl} } } }`),
      'tests/engines.retest.ts': engineTests,
    })
    const run = await runProject(t, root)
    for (const app of ['fox', 'kit']) {
      const labelled = testNamed(run, `${app} finds a field by its label beside a submit input, and a file input by its label alone`)
      assert.equal(labelled.status, 'passed', JSON.stringify(labelled.failure))
    }
    assert.deepEqual(eventsOf(run.events, 'download'), [])
    assert.equal(run.exit.code, 0, run.stderr)
  })

  const secretTests = `import { secret, test } from '@rehearsal-labs/retest'

test('a download that holds a secret is not kept', async ({ page }) => {
  await page.goto('/files')
  await page.getByLabel('Key').fill(secret('token'))
  const download = await page.download(() => page.getByTestId('download-key').click())
  await download.path()
})
`

  test('a download that holds the value of a secret is removed, recorded as withheld, and fails path() by name', async (t) => {
    const app = await openApp(t)
    const token = 'tok-5f8a2c91e4-files'
    const root = await writeProject(t, {
      'retest.config.ts': configSource(`{ apps: { web: chromium({ executablePath: ${JSON.stringify(browserPath())}, baseUrl: ${JSON.stringify(app.url)} }) }, secrets: { token: env('RETEST_FILES_TOKEN') } }`),
      'tests/secret.retest.ts': secretTests,
    })
    const run = await runProject(t, root, { env: { RETEST_FILES_TOKEN: token } })
    const withheld = testNamed(run, 'a download that holds a secret is not kept')
    assert.deepEqual([withheld.status, withheld.failure?.class, withheld.failure?.message], ['error', 'unsupported', 'Retest did not keep the download of key.txt: it holds the value of a secret, and a secret never reaches a file of the run. Retest removed the file.'])
    const downloads = eventsOf(run.events, 'download')
    assert.deepEqual(downloads.map((event) => [event.suggestedFilename, event.state, event.path, event.failure?.class]), [['key.txt', 'withheld', undefined, 'unsupported']])
    assert.deepEqual(filesHolding(run.output, token), [], 'the secret reached no file of the run folder')
    assert.equal(run.exit.code, 2, run.stderr)
  })

  const playwrightSpec = `import { test } from '@playwright/test'

test('a picker nobody waited for fails its click', async ({ page }) => {
  await page.goto('/files')
  await page.getByTestId('upload-button').click()
})

test('setInputFiles is refused by name', async ({ page }) => {
  await page.goto('/files')
  await page.getByLabel('Attachment').setInputFiles('report.pdf')
})
`

  test('a Playwright test file is told a picker was closed and that its uploads are not supported yet', async (t) => {
    const app = await openApp(t)
    const root = await scratchFolder(t, 'retest-playwright-')
    await writeFiles(root, { 'tests/files.spec.ts': playwrightSpec, 'tests/report.pdf': '%PDF-1.4 a small report\n' })
    const output = join(await scratchFolder(t), 'run')
    const run = await runCli(t, ['run', '--playwright', '--browser', browserPath(), '--base-url', app.url, '--no-agent', '--output', output], { cwd: root })
    assert.equal(run.exit.code, 1, `${run.stdout}\n${run.stderr}`)
    const result = readResult(readFileSync(join(output, resultFile), 'utf8'))
    const tests = result.files.flatMap((file) => file.tests)
    assert.deepEqual(tests.map((each) => [each.name, each.status, each.failure?.class, each.failure?.message]), [
      ['a picker nobody waited for fails its click', 'failed', 'not_actionable', "Refused: R8 nothing-unasked\nThe page opened a file picker as Retest went to click getByTestId('upload-button'), and nothing was waiting for one. Retest closed the picker.\nRetest's Playwright compatibility cannot give a page files yet."],
      ['setInputFiles is refused by name', 'error', 'unsupported', "locator.setInputFiles is not supported yet by Retest's Playwright compatibility. Retest reads a path against the test file's folder, and Playwright against the folder it runs in, so a Playwright test file gives no file input files yet."],
    ])
  })

  const electronTests = `import { expect, test } from '@rehearsal-labs/retest'

test('the window takes files by label and through its picker', async ({ page }) => {
  await page.getByLabel('Attachment').setInputFiles({ name: 'notes.txt', content: 'hello' })
  const chooser = await page.fileChooser(() => page.getByRole('button', { name: 'Upload' }).click())
  await chooser.setFiles({ name: 'b.txt', content: 'hi' })
  await expect(page.getByTestId('heard')).toHaveText('attachment change notes.txt 5 hidden-upload change b.txt 2')
})

test('an action that starts no download fails page.download() when its time runs out', async ({ page }) => {
  await page.download(() => page.getByRole('button', { name: 'Upload' }).hover(), { timeout: 400 })
})
`

  test('an Electron app takes files through a run, and waits for a download as a Chrome page does', { skip: noElectron }, async (t) => {
    const root = await writeProject(t, {
      'retest.config.ts': `import { defineConfig, electron } from '@rehearsal-labs/retest'\n\nexport default defineConfig({ apps: { desk: electron({ executablePath: ${JSON.stringify(electronBinary)}, appPath: './app' }) } })\n`,
      'app/package.json': JSON.stringify({ name: 'retest-files-electron', private: true, main: 'main.mjs' }),
      'app/main.mjs': ELECTRON_FILES_MAIN,
      'app/index.html': ELECTRON_FILES_PAGE,
      'tests/electron.retest.ts': electronTests,
    })
    const run = await runProject(t, root)
    const taken = testNamed(run, 'the window takes files by label and through its picker')
    assert.equal(taken.status, 'passed', JSON.stringify(taken.failure))
    const nothing = testNamed(run, 'an action that starts no download fails page.download() when its time runs out')
    assert.deepEqual([nothing.status, nothing.failure?.class, nothing.failure?.message], [
      'failed',
      'timeout',
      "No download began within 400 ms of page.download(). Check that its action starts one, as a link to a file does. A download the Electron app's main process starts with session.downloadURL() belongs to no window, and Chromium tells Retest nothing of it.",
    ])
    assert.equal(run.exit.code, 1, run.stderr)
  })
})

describe('frames', () => {
  function pixelsOf(png: Buffer, [red, green, blue]: readonly [number, number, number]): number {
    const { data } = readPng(png)
    let count = 0
    for (let index = 0; index < data.length; index += 4) {
      if (Math.abs((data[index] ?? 0) - red) <= 16 && Math.abs((data[index + 1] ?? 0) - green) <= 16 && Math.abs((data[index + 2] ?? 0) - blue) <= 16) count += 1
    }
    return count
  }

  const card = '4242 4242 4242 4242'

  function checkoutTests(payment: string): string {
    const address = JSON.stringify(`/frames?payment=${encodeURIComponent(payment)}`)
    return `import { expect, secret, test } from '@rehearsal-labs/retest'

test('pays in the payment frame', async ({ page }) => {
  await page.goto(${address})
  const payment = page.frame(page.locator('iframe[title="Secure payment"]'))
  await expect(payment.getByRole('button', { name: 'Pay' })).toBeVisible()
  await payment.getByLabel('Card number').fill(secret('card'))
  await payment.getByLabel('Plan').select('Yearly')
  await payment.getByLabel('I agree to the terms').check()
  await payment.getByRole('button', { name: 'Pay' }).click()
  await expect(payment.getByText('Thank you')).toBeVisible()
  await expect(payment.getByTestId('paid')).toHaveText('Paid with card ending 4242 on the Yearly plan, terms yes')
  await expect(page).toHaveTitle('Checkout with frames')
})

test('fills the order and the notes frame inside it', async ({ page }) => {
  await page.goto(${address})
  const order = page.frame(page.getByTestId('order-frame'))
  await order.getByLabel('Name').fill('Ada')
  await order.getByRole('button', { name: 'Save order' }).click()
  await expect(order.getByTestId('order-status')).toHaveText('Saved Small order for Ada, express false')
  const notes = order.frame(order.locator('iframe'))
  await notes.getByLabel('Note').fill('Leave at the door')
  await notes.getByRole('button', { name: 'Add note' }).click()
  await expect(notes.getByTestId('note-status')).toHaveText('Note: Leave at the door')
  await expect(order.getByTestId('clipped')).toHaveClippedText()
  await expect(order.getByTestId('order-status')).not.toHaveClippedText()
})

test('a check inside the payment frame fails', async ({ page }) => {
  await page.goto(${address})
  const payment = page.frame(page.locator('iframe[title="Secure payment"]'))
  await expect(payment.getByTestId('press-status')).toHaveText('Tab pressed')
})

test('a check inside the order frame fails', async ({ page }) => {
  await page.goto(${address})
  const order = page.frame(page.getByTestId('order-frame'))
  await expect(order.getByTestId('order-status')).toHaveText('Never saved')
})

test('a frame that is not there fails by name', async ({ page }) => {
  await page.goto(${address})
  await page.frame(page.locator('iframe#gone')).getByRole('button', { name: 'Pay' }).click({ timeout: 500 })
})

test('frame() refuses a locator made on another frame', async ({ page }) => {
  await page.goto(${address})
  const order = page.frame(page.getByTestId('order-frame'))
  page.frame(order.locator('iframe'))
})
`
  }

  test('a project finds, acts and checks inside frames, and a failure inside a frame names the frame', async (t) => {
    const app = await openApp(t)
    const other = await openApp(t)
    const payment = other.url.replace('127.0.0.1', 'localhost')
    const config = `import { chrome, defineConfig, env } from '@rehearsal-labs/retest'

export default defineConfig({
  apps: { web: chrome({ baseUrl: ${JSON.stringify(app.url)} }) },
  secrets: { card: env('RETEST_FRAMES_CARD') },
  secretOrigins: { card: [${JSON.stringify(payment)}] },
})
`
    const root = await writeProject(t, { 'retest.config.ts': config, 'tests/checkout.retest.ts': checkoutTests(payment) })
    const run = await runProject(t, root, { timeouts: budgets({ assertion: 1500, action: 3000 }), env: { RETEST_FRAMES_CARD: card } })
    assert.equal(run.exit.code, 1, run.stderr)

    const outcome = (name: string) => {
      const found = testNamed(run, name)
      return [found.status, found.failure?.class ?? null]
    }
    assert.deepEqual(outcome('pays in the payment frame'), ['passed', null])
    assert.deepEqual(outcome('fills the order and the notes frame inside it'), ['passed', null])

    const failing = testNamed(run, 'a check inside the payment frame fails')
    assert.deepEqual([failing.status, failing.failure?.class], ['failed', 'check_failed'])
    assert.match(failing.failure?.message ?? '', /^frame\(locator\('iframe\[title="Secure payment"\]'\)\)\.getByTestId\('press-status'\) has text "No key"/)
    const screenshot = eventsOf(run.events, 'evidence.captured').find((event) => event.testId === failing.testId)
    assert.ok(screenshot !== undefined, 'the failure kept a screenshot')
    const paymentPicture = readFileSync(join(run.output, screenshot.path))
    assert.ok(paymentPicture.subarray(1, 4).toString() === 'PNG', 'the screenshot is a PNG')
    assert.equal(pixelsOf(paymentPicture, [0, 255, 255]), 0, 'the payment frame is below the view the screenshot holds')

    const inOrder = testNamed(run, 'a check inside the order frame fails')
    assert.deepEqual([inOrder.status, inOrder.failure?.class], ['failed', 'check_failed'])
    const orderShot = eventsOf(run.events, 'evidence.captured').find((event) => event.testId === inOrder.testId)
    assert.ok(orderShot !== undefined, 'the failure kept a screenshot')
    const shown = pixelsOf(readFileSync(join(run.output, orderShot.path)), [255, 0, 255])
    assert.ok(shown > 50_000, `the screenshot shows the order frame's document, ${shown} magenta pixels of its 480 by 400`)

    const gone = testNamed(run, 'a frame that is not there fails by name')
    assert.deepEqual([gone.status, gone.failure?.class], ['failed', 'not_found'])
    assert.equal(gone.failure?.message, `Could not click frame(locator('iframe#gone')).getByRole('button', { name: 'Pay' }): no element matched within 500 ms. frame(locator('iframe#gone')) found no frame.`)

    const elsewhere = testNamed(run, 'frame() refuses a locator made on another frame')
    assert.deepEqual([elsewhere.status, elsewhere.failure?.class], ['failed', 'usage'])
    assert.equal(elsewhere.failure?.message, 'frame() takes a locator made on the page or frame it is called on, and this one was made on another frame.')

    const paid = testNamed(run, 'pays in the payment frame')
    const fill = eventsOf(run.events, 'action.completed').find((event) => event.testId === paid.testId && event.command === 'fill')
    assert.deepEqual(fill?.locator, { by: 'label', text: 'Card number', frame: [{ by: 'css', selector: 'iframe[title="Secure payment"]' }] })
    const navigations = eventsOf(run.events, 'navigation').filter((event) => event.testId === paid.testId)
    assert.deepEqual(navigations.map((event) => event.url), [`${app.url}/frames`], 'only the goto opened a document of the page')
    assert.deepEqual(filesHolding(run.output, card), [], 'the card number is in no file of the run')

    const reported = await runCli(t, ['report', run.output])
    assert.equal(reported.exit.code, 0, reported.stderr)
    const report = readFileSync(join(run.output, 'report.html'), 'utf8')
    assert.ok(report.includes('frame(locator(&#39;iframe[title=&quot;Secure payment&quot;]&#39;)).getByLabel(&#39;Card number&#39;)'), 'the report names the frame of the fill')
    assert.ok(report.includes('frame(getByTestId(&#39;order-frame&#39;)).frame(locator(&#39;iframe&#39;)).getByLabel(&#39;Note&#39;)'), 'the report names a frame inside a frame')
    assert.ok(!report.includes(card), 'the report holds no card number')
    assert.equal(onlyEvent(run.events, 'run.finished').type, 'run.finished')
  })

  test('an Electron window refuses a locator inside a frame by name, and sends it nothing', { skip: noElectron }, async (t) => {
    const config = `import { defineConfig, electron } from '@rehearsal-labs/retest'

export default defineConfig({ apps: { desktop: electron({ executablePath: ${JSON.stringify(electronBinary)}, appPath: ${JSON.stringify(join(repositoryRoot, 'fixtures/electron'))} }) } })
`
    const tests = `import { test } from '@rehearsal-labs/retest'

test('looks inside a frame of the window', async ({ page }) => {
  await page.frame(page.locator('iframe')).getByRole('button', { name: 'Pay' }).click()
})
`
    const root = await writeProject(t, { 'retest.config.ts': config, 'tests/frame.retest.ts': tests })
    const run = await runProject(t, root, { timeouts: budgets({ test: 20_000 }) })
    const refused = testNamed(run, 'looks inside a frame of the window')
    assert.deepEqual([run.exit.code, refused.status, refused.failure?.class], [1, 'failed', 'not_found'], JSON.stringify(refused))
    assert.match(refused.failure?.message ?? '', /^Could not click frame\(locator\('iframe'\)\)\.getByRole\('button', \{ name: 'Pay' \}\): no element matched within \d+ ms\. frame\(locator\('iframe'\)\) found no frame\.$/)
  })
})

describe('popups', () => {
  function tests(appUrl: string, partner: string): string {
    return `import { expect, test } from '@rehearsal-labs/retest'

test('drives the page a link opens', async ({ page }) => {
  await page.goto('/popups')
  const terms = await page.popup(() => page.getByRole('link', { name: 'Terms' }).click())
  await expect(terms.getByRole('heading', { name: 'Terms' })).toBeVisible()
  await expect(terms).toHaveTitle('Terms')
  await terms.getByLabel('Email').fill('alice@example.com')
  await terms.getByRole('button', { name: 'Save' }).click()
  await expect(terms.getByTestId('saved')).toHaveText('Saved alice@example.com')
  await expect(page.getByRole('status')).toHaveText('Ready')
  await page.getByRole('button', { name: 'Open help' }).click()
  await terms.close()
})

test('signs in through a partner popup', async ({ page }) => {
  await page.goto(${JSON.stringify(`/popups?partner=${encodeURIComponent(partner)}`)})
  const partner = await page.popup(() => page.getByRole('button', { name: 'Sign in with Partner' }).click())
  await partner.getByLabel('Email').fill('alice@example.com')
  await partner.getByLabel('Password').fill('correct horse')
  await partner.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByRole('status')).toHaveText('Signed in as alice@example.com')
})

test('a popup that closes itself', async ({ page }) => {
  await page.goto('/popups')
  const flash = await page.popup(() => page.getByRole('button', { name: 'Open and close' }).click())
  await expect(page.getByRole('status')).toHaveText('Popup closed')
  await flash.getByRole('heading').click()
})

test("answers a popup's beforeunload on close", async ({ page }) => {
  await page.goto('/popups')
  const draft = await page.popup(() => page.getByRole('button', { name: 'Open dialogs' }).click())
  await draft.getByTestId('guard').check()
  const dialog = await draft.dialog(() => draft.close())
  expect(dialog.type).toBe('beforeunload')
  await dialog.accept()
  await expect(page.getByRole('status')).toHaveText('Ready')
})

test('a failed check in a popup', async ({ page }) => {
  await page.goto('/popups')
  const help = await page.popup(() => page.getByRole('button', { name: 'Open help' }).click())
  await expect(help.getByTestId('help-text')).toHaveText('We never answer.')
})

test("close() on the test's own page", async ({ page }) => {
  await page.goto('/popups')
  await page.close()
})

test("closes a popup whose beforeunload Retest answers", async ({ page }) => {
  await page.goto('/popups')
  const draft = await page.popup(() => page.getByRole('button', { name: 'Open dialogs' }).click())
  await draft.getByTestId('guard').check()
  await draft.close().catch(() => undefined)
  await draft.getByTestId('status').click()
})

test('a dialog in a page opened while nothing waited fails the test', async ({ page }) => {
  await page.goto('/popups')
  await page.getByRole('button', { name: 'Open alerting' }).click()
  await signalAlerting()
  await expect(page.getByRole('status')).toHaveText('Ready')
})

// Waits until the alerting page is ready for the signal, sends it, and returns once the page says its alert was answered.
async function signalAlerting() {
  const count = async (path) => Number(await (await fetch(${JSON.stringify(appUrl)} + path)).text())
  while ((await count('/popups/alerting/ready')) < 1) await new Promise((resolve) => setTimeout(resolve, 20))
  const before = await count('/dialogs/alerted')
  await fetch(${JSON.stringify(appUrl)} + '/dialogs/signal', { method: 'POST' })
  while ((await count('/dialogs/alerted')) === before) await new Promise((resolve) => setTimeout(resolve, 20))
}
`
  }

  test('popups are handed to the test as pages of their own, written down, pictured and closed', async (t) => {
    const app = await openApp(t)
    const partner = await openApp(t)
    const root = await writeProject(t, {
      'retest.config.ts': configSource(`{ apps: { web: chrome({ baseUrl: ${JSON.stringify(app.url)} }) } }`),
      'tests/popups.retest.ts': tests(app.url, partner.url),
    })
    const run = await runProject(t, root, { timeouts: budgets({ action: 3000, assertion: 2000 }) })
    assert.equal(run.exit.code, 1, run.stderr)

    for (const name of ['drives the page a link opens', 'signs in through a partner popup', "answers a popup's beforeunload on close"]) {
      const found = testNamed(run, name)
      assert.deepEqual([found.status, found.failure?.message ?? null], ['passed', null], name)
    }
    const scoped = <T extends { testId: string }>(events: readonly T[], name: string): T[] => events.filter((event) => event.testId === testNamed(run, name).testId)

    const linked = testNamed(run, 'drives the page a link opens')
    const [opened, ...others] = scoped(eventsOf(run.events, 'popup.opened'), linked.name)
    assert.equal(others.length, 0)
    assert.deepEqual([opened?.session, opened?.popup, opened?.url, opened?.title, opened?.location?.line], ['web', 'web/popup-1', `${app.url}/popups/terms`, 'Terms', 5])
    assert.equal(opened?.popupSessionId, `${opened?.attemptId}:web/popup-1`)
    const actions = scoped(eventsOf(run.events, 'action.completed'), linked.name).map((event) => [event.session, event.command, event.sessionId?.endsWith(`:${event.session}`)])
    assert.deepEqual(actions, [
      ['web', 'goto', true],
      ['web', 'click', true],
      ['web/popup-1', 'fill', true],
      ['web/popup-1', 'click', true],
      ['web', 'click', true],
      ['web/popup-1', 'close', true],
    ])
    const popupNavigations = scoped(eventsOf(run.events, 'navigation'), linked.name).filter((event) => event.session === 'web/popup-1')
    assert.deepEqual(popupNavigations.map((event) => [event.url, event.title]), [[`${app.url}/popups/terms`, 'Terms']])
    assert.equal(scoped(eventsOf(run.events, 'popup.opened'), linked.name).length, 1)

    const signedIn = testNamed(run, 'signs in through a partner popup')
    const [partnerOpened] = scoped(eventsOf(run.events, 'popup.opened'), signedIn.name)
    assert.deepEqual([partnerOpened?.url, partnerOpened?.title], [`${partner.url}/popups/partner`, undefined])
    const partnerNavigations = scoped(eventsOf(run.events, 'navigation'), signedIn.name).filter((event) => event.session === 'web/popup-1').map((event) => event.url)
    assert.deepEqual(partnerNavigations, [`${partner.url}/popups/partner`, `${partner.url}/popups/partner/sign-in`])

    const flash = testNamed(run, 'a popup that closes itself')
    assert.deepEqual([flash.status, flash.failure?.class, flash.failure?.message], ['failed', 'not_actionable', 'This page closed itself, so Retest sent nothing to it.'])
    assert.deepEqual(scoped(eventsOf(run.events, 'popup.closed'), flash.name).map((event) => event.session), ['web/popup-1'])
    assert.deepEqual(scoped(eventsOf(run.events, 'evidence.captured'), flash.name).map((event) => event.session), ['web'])
    assert.deepEqual(scoped(eventsOf(run.events, 'evidence.failed'), flash.name), [])

    const unload = testNamed(run, "answers a popup's beforeunload on close")
    assert.deepEqual(scoped(eventsOf(run.events, 'dialog'), unload.name).map((event) => [event.session, event.dialog, event.answer, event.by]), [['web/popup-1', 'beforeunload', 'accepted', 'test']])
    assert.deepEqual(scoped(eventsOf(run.events, 'popup.closed'), unload.name), [])

    const failed = testNamed(run, 'a failed check in a popup')
    assert.deepEqual([failed.status, failed.failure?.class], ['failed', 'check_failed'])
    const pictured = scoped(eventsOf(run.events, 'evidence.captured'), failed.name)
    assert.deepEqual(pictured.map((event) => event.session).sort(), ['web', 'web/popup-1'])
    for (const picture of pictured) assert.ok(existsSync(join(run.output, picture.path)), picture.path)
    assert.deepEqual(failed.evidence?.map((item) => item.app).sort(), ['web', 'web/popup-1'])
    const failedCheck = scoped(eventsOf(run.events, 'assertion.failed'), failed.name)
    assert.deepEqual(failedCheck.map((event) => [event.session, event.sessionId?.endsWith(':web/popup-1')]), [['web/popup-1', true]])

    const popupDiagnostics = linked.diagnostics?.find((summary) => summary.sessionId.endsWith(':web/popup-1'))
    assert.deepEqual([popupDiagnostics?.console, popupDiagnostics?.network], [{ state: 'not_captured', reason: 'popups are not captured' }, { state: 'not_captured', reason: 'popups are not captured' }])
    assert.equal(linked.diagnostics?.find((summary) => summary.sessionId.endsWith(':web'))?.console.state, 'complete')

    const answered = testNamed(run, 'closes a popup whose beforeunload Retest answers')
    assert.deepEqual([answered.status, answered.failure?.class, answered.failure?.message], ['failed', 'not_actionable', 'Refused: R8 nothing-unasked\nThe page opened a beforeunload dialog while Retest tried to close the page. Retest accepted it, so the page could leave.\nTo answer it, wrap the action in page.dialog().'])
    assert.deepEqual(scoped(eventsOf(run.events, 'dialog'), answered.name).map((event) => [event.session, event.dialog, event.answer, event.by]), [['web/popup-1', 'beforeunload', 'accepted', 'retest']])
    const refusedAfter = scoped(eventsOf(run.events, 'action.failed'), answered.name).filter((event) => event.session === 'web/popup-1' && event.command === 'click')
    assert.deepEqual(refusedAfter.map((event) => [event.failure.class, event.failure.message]), [['usage', 'This page was closed by close() at tests/popups.retest.ts:57, so Retest sent nothing to it.']])
    assert.deepEqual(scoped(eventsOf(run.events, 'popup.closed'), answered.name), [])
    assert.deepEqual(scoped(eventsOf(run.events, 'evidence.captured'), answered.name).map((event) => event.session), ['web'])
    assert.deepEqual(answered.cleanupFailures ?? [], [])

    const alerting = testNamed(run, 'a dialog in a page opened while nothing waited fails the test')
    assert.deepEqual([alerting.status, alerting.failure?.class], ['failed', 'not_actionable'])
    assert.equal(alerting.failure?.message, 'Refused: R8 nothing-unasked\nA page this page opened showed an alert dialog that says "From the page it opened" while no action was running. Retest dismissed it.\nTo answer it, take that page with page.popup() and wrap its action in dialog().')
    assert.deepEqual(scoped(eventsOf(run.events, 'dialog'), alerting.name).map((event) => [event.session, event.dialog, event.message, event.answer, event.by]), [['web', 'alert', 'From the page it opened', 'dismissed', 'retest']])
    assert.equal(scoped(eventsOf(run.events, 'popup.opened'), alerting.name).length, 0, 'a page nothing waited for is no popup of the test')

    const own = testNamed(run, "close() on the test's own page")
    assert.deepEqual([own.status, own.failure?.class, own.failure?.message], ['failed', 'usage', "close() closes a page the app opened, which page.popup() gave. Retest closes the test's own pages when the test ends."])

    const report = await runCli(t, ['report', run.output])
    assert.equal(report.exit.code, 0, report.stderr)
    const html = await readFile(join(run.output, 'report.html'), 'utf8')
    assert.match(html, /popup web\/popup-1 opened &quot;Terms&quot; at http:\/\/127\.0\.0\.1:\d+\/popups\/terms/)
    assert.ok(html.includes('<td class="app">web/popup-1</td>'), 'the report names the popup as the app of its rows')
    const inspected = await runCli(t, ['inspect', run.output, '--test', 'tests/popups.retest.ts > drives the page a link opens'])
    assert.equal(inspected.exit.code, 0, inspected.stderr)
    assert.match(inspected.stdout, /web\/popup-1 {2}fill getByLabel\('Email'\)/)
  })

  const popupPassword = 'popup-secret-7c41d2'
  const partnerPassword = 'partner-secret-0b9e55'

  function capturedTests(partner: string): string {
    const partnerPath = JSON.stringify(`/popups?partner=${encodeURIComponent(partner)}`)
    return `import { expect, secret, test } from '@rehearsal-labs/retest'

test('a popup has the emulation of the page that opened it', async ({ page }) => {
  await page.goto('/popups')
  const sized = await page.popup(() => page.getByRole('button', { name: 'Open size' }).click())
  await expect(sized.getByTestId('size')).toHaveText('640x480')
})

test('a popup of a popup is named after it, and follows the capture rules of the app that opened the first', async ({ page }) => {
  await page.goto('/popups')
  const again = await page.popup(() => page.getByRole('button', { name: 'Open popups' }).click())
  const help = await again.popup(() => again.getByRole('button', { name: 'Open help' }).click())
  await expect(help.getByTestId('help-text')).toHaveText('We never answer.')
})

test('types a secret on a popup whose origin the secret allows', async ({ page }) => {
  await page.goto(${partnerPath})
  const partner = await page.popup(() => page.getByRole('button', { name: 'Sign in with Partner' }).click())
  await partner.getByLabel('Email').fill('alice@example.com')
  await partner.getByLabel('Password').fill(secret('partner'))
  await partner.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByRole('status')).toHaveText('Signed in as alice@example.com')
})

test('refuses a secret on a popup whose origin the secret does not allow', async ({ page }) => {
  await page.goto(${partnerPath})
  const partner = await page.popup(() => page.getByRole('button', { name: 'Sign in with Partner' }).click())
  await partner.getByLabel('Password').fill(secret('password'))
})
`
  }

  test("a popup has its opener's emulation and capture rules, a secret is typed on it only where allowed, and a popup's popup is named after it", async (t) => {
    const app = await openApp(t)
    const partner = await openApp(t)
    const config = `{
  apps: { web: chrome({ baseUrl: ${JSON.stringify(app.url)}, viewport: { width: 640, height: 480 } }) },
  secrets: { password: env('RETEST_POPUP_PASSWORD'), partner: env('RETEST_PARTNER_PASSWORD') },
  secretOrigins: { partner: [${JSON.stringify(partner.url)}] },
  pixels: { web: { screenshots: 'never' } },
  recording: { record: true, fps: 10, size: { width: 320, height: 240 } },
}`
    const root = await writeProject(t, { 'retest.config.ts': configSource(config), 'tests/captured.retest.ts': capturedTests(partner.url) })
    const run = await runProject(t, root, { timeouts: budgets({ action: 3000, assertion: 2000 }), env: { RETEST_POPUP_PASSWORD: popupPassword, RETEST_PARTNER_PASSWORD: partnerPassword } })
    assert.equal(run.exit.code, 1, run.stderr)
    const scoped = <T extends { testId: string }>(events: readonly T[], name: string): T[] => events.filter((event) => event.testId === testNamed(run, name).testId)

    const sized = testNamed(run, 'a popup has the emulation of the page that opened it')
    assert.deepEqual([sized.status, sized.failure?.message ?? null], ['passed', null])

    const nested = testNamed(run, 'a popup of a popup is named after it, and follows the capture rules of the app that opened the first')
    assert.deepEqual([nested.status, nested.failure?.class], ['failed', 'check_failed'])
    assert.deepEqual(scoped(eventsOf(run.events, 'popup.opened'), nested.name).map((event) => [event.session, event.popup, event.popupSessionId.endsWith(`:${event.popup}`)]), [
      ['web', 'web/popup-1', true],
      ['web/popup-1', 'web/popup-1/popup-1', true],
    ])
    assert.deepEqual(scoped(eventsOf(run.events, 'assertion.failed'), nested.name).map((event) => event.session), ['web/popup-1/popup-1'])
    assert.deepEqual(scoped(eventsOf(run.events, 'evidence.captured'), nested.name), [])
    assert.deepEqual(nested.evidence ?? [], [])

    const recordings = nested.recordings ?? []
    assert.deepEqual(recordings.map((recording) => recording.app), ['web', 'web/popup-1', 'web/popup-1/popup-1'])
    assert.deepEqual(recordings.slice(1).map((recording) => recording.status), ['unavailable', 'unavailable'])
    assert.ok(recordings[0]?.status === 'complete' || recordings[0]?.gaps?.every((gap) => !gap.message.startsWith('Popups are not captured')), `the app's own recording: ${JSON.stringify(recordings[0])}`)
    assert.deepEqual(recordings[1]?.gaps, [{ code: 'no_frame_source', message: 'Popups are not captured, so Retest did not record this page.', app: 'web/popup-1', sessionId: `${nested.attemptId}:web/popup-1` }])
    assert.equal(nested.evidenceStatus?.state, recordings[0]?.status === 'complete' ? 'partial' : 'unavailable')
    assert.deepEqual(nested.diagnostics?.map((summary) => [summary.sessionId.slice(summary.sessionId.indexOf(':') + 1), summary.console.state]), [
      ['web', 'complete'],
      ['web/popup-1', 'not_captured'],
      ['web/popup-1/popup-1', 'not_captured'],
    ])

    const allowed = testNamed(run, 'types a secret on a popup whose origin the secret allows')
    assert.deepEqual([allowed.status, allowed.failure?.message ?? null], ['passed', null])
    const refused = testNamed(run, 'refuses a secret on a popup whose origin the secret does not allow')
    assert.deepEqual([refused.status, refused.failure?.class], ['failed', 'not_actionable'])
    assert.ok(refused.failure?.message.includes(partner.url), refused.failure?.message)
    assert.deepEqual(scoped(eventsOf(run.events, 'action.completed'), refused.name).filter((event) => event.command === 'fill'), [])
    assert.deepEqual(filesHolding(run.output, popupPassword), [])
    assert.deepEqual(filesHolding(run.output, partnerPassword), [])
  })
})

describe('routes', () => {
  const password = 'route-secret-7b2e91'
  const token = 'tok.en$7/q'

  const names = {
    stubs: 'stubs the task list, refuses the slow request and answers a task by its id',
    popup: 'a popup has routes of its own, apart from those of the page that opened it',
    unknown: 'unroute of a pattern no route was added with fails',
    secret: 'a secret is not typed into a page a route served',
    written: 'a secret written into a long pattern or a regular expression stays a secret',
  } as const

  const longPattern = `**/${'a'.repeat(185)}${password}/never`
  const formPage = '<!doctype html><title>Mocked form</title><input data-testid="secret-field" type="text"><p data-testid="echo"></p><script>document.querySelector("input").addEventListener("input", (event) => { document.querySelector("[data-testid=echo]").textContent = "typed " + event.target.value })</script>'

  const popupOwnRoutes = `test(${JSON.stringify(names.popup)}, async ({ page }) => {
  await page.route('**/api/tasks', { contentType: 'application/json', body: JSON.stringify([{ title: 'Opener' }]) })
  await page.goto('/routes')
  const popup = await page.popup(() => page.getByTestId('open-popup').click())
  await expect(popup.getByTestId('tasks')).toHaveText('Real task')
  await popup.route('**/api/tasks', { contentType: 'application/json', body: JSON.stringify([{ title: 'From the popup' }]) })
  await popup.reload()
  await expect(popup.getByTestId('tasks')).toHaveText('From the popup')
  await page.reload()
  await expect(page.getByTestId('tasks')).toHaveText('Opener')
})`

  const tests = `import { expect, secret, test } from '@rehearsal-labs/retest'

test(${JSON.stringify(names.stubs)}, async ({ page }) => {
  await page.route('**/api/tasks', { status: 200, contentType: 'application/json', body: JSON.stringify([{ title: 'Stubbed' }]) })
  await page.route('**/api/slow', { abort: 'connectionrefused' })
  await page.route(/\\/api\\/tasks\\/\\d+$/, { status: 404, body: 'Not found' })
  await page.goto('/routes')
  await expect(page.getByTestId('tasks')).toHaveText('Stubbed')
  await page.getByTestId('slow').click()
  await expect(page.getByTestId('slow-status')).toHaveText('slow failed: Failed to fetch')
  await page.getByTestId('task-7').click()
  await expect(page.getByTestId('task-status')).toHaveText('404 Not found')
  await page.unroute('**/api/tasks')
  await page.reload()
  await expect(page.getByTestId('tasks')).toHaveText('Real task')
})

${popupOwnRoutes}

test(${JSON.stringify(names.unknown)}, async ({ page }) => {
  await page.route('**/api/tasks', { body: '[]' })
  await page.unroute('**/api/task')
})

test(${JSON.stringify(names.secret)}, async ({ page }) => {
  await page.route('**/routes/mocked-form', { contentType: 'text/html', body: ${JSON.stringify(formPage)} })
  await page.goto('/routes/mocked-form')
  await page.getByTestId('secret-field').fill(secret('password'))
  await expect(page.getByTestId('echo')).toHaveText('typed nothing', { timeout: 300 })
})

test(${JSON.stringify(names.written)}, async ({ page }) => {
  await page.route(${JSON.stringify(longPattern)}, { body: 'never asked' })
  await page.route(/never\\/tok\\.en\\$7\\/q$/, { body: 'never asked' })
  await page.unroute(${JSON.stringify(`${longPattern}r`)})
})
`

  test('a run answers requests with its routes, and its events, diagnostics and report name each route', async (t) => {
    const app = await openApp(t)
    const root = await writeProject(t, {
      'retest.config.ts': configSource(`{ apps: { web: chromium({ executablePath: ${JSON.stringify(browserPath())}, baseUrl: ${JSON.stringify(app.url)} }) }, secrets: { password: env('RETEST_ROUTES_PASSWORD'), token: env('RETEST_ROUTES_TOKEN') } }`),
      'tests/routes.retest.ts': tests,
    })
    const run = await runProject(t, root, { timeouts: budgets({ assertion: 2000 }), env: { RETEST_ROUTES_PASSWORD: password, RETEST_ROUTES_TOKEN: token } })
    assert.equal(run.exit.code, 1, run.stderr)

    const stubs = testNamed(run, names.stubs)
    assert.equal(stubs.status, 'passed', JSON.stringify(stubs.failure))
    const routes = eventsOf(run.events, 'route').filter((event) => event.testId === stubs.testId)
    assert.deepEqual(
      routes.map(({ operation, pattern, answer, removed, location, session }) => ({ operation, pattern, answer, removed, line: location?.line, session })),
      [
        { operation: 'add', pattern: "'**/api/tasks'", answer: { status: 200, contentType: 'application/json', bodyBytes: 21 }, removed: undefined, line: 4, session: 'web' },
        { operation: 'add', pattern: "'**/api/slow'", answer: { abort: 'connectionrefused' }, removed: undefined, line: 5, session: 'web' },
        { operation: 'add', pattern: '/\\/api\\/tasks\\/\\d+$/', answer: { status: 404, bodyBytes: 9 }, removed: undefined, line: 6, session: 'web' },
        { operation: 'remove', pattern: "'**/api/tasks'", answer: undefined, removed: 1, line: 13, session: 'web' },
      ],
    )
    const reached = (await (await fetch(`${app.url}/routes/counts`)).json()) as Record<string, number>
    assert.equal(reached['GET /routes/api/slow'], undefined, 'the refused request never reached the server')
    assert.equal(reached['GET /routes/api/tasks/7'], undefined, 'the task the expression matched never reached the server')

    const artifacts = readdirSync(join(run.output, 'diagnostics')).filter((name) => name.endsWith('.jsonl'))
    const lines = artifacts.flatMap((name) => readFileSync(join(run.output, 'diagnostics', name), 'utf8').trim().split('\n').map((line): unknown => JSON.parse(line)))
    const marked = lines.filter((line): line is { type: string; route: string; mocked: true } => typeof line === 'object' && line !== null && 'mocked' in line)
    assert.ok(marked.some((line) => line.type === 'network.response' && line.route === "'**/api/tasks'"), JSON.stringify(marked))
    assert.ok(marked.some((line) => line.type === 'network.failed' && line.route === "'**/api/slow'"), JSON.stringify(marked))
    assert.ok(marked.some((line) => line.type === 'network.response' && line.route === '/\\/api\\/tasks\\/\\d+$/'), JSON.stringify(marked))
    assert.ok(marked.every((line) => line.mocked === true))

    const popup = testNamed(run, names.popup)
    assert.equal(popup.status, 'passed', JSON.stringify(popup.failure))

    const unknown = testNamed(run, names.unknown)
    assert.deepEqual([unknown.status, unknown.failure?.class], ['failed', 'usage'])
    assert.equal(unknown.failure?.message, "page.unroute('**/api/task') matches no route of this page. Pass the pattern the route was added with, as it was written.")
    assert.equal(unknown.failure?.location?.line, 32)
    const refused = eventsOf(run.events, 'route').filter((event) => event.testId === unknown.testId && event.operation === 'remove')
    assert.deepEqual(refused.map((event) => event.failure?.class), ['usage'])

    const secretTest = testNamed(run, names.secret)
    assert.notEqual(secretTest.status, 'passed', JSON.stringify(secretTest.failure))
    assert.doesNotMatch(secretTest.failure?.message ?? '', /typed/)

    assert.deepEqual(filesHolding(run.output, password), [], 'the secret reached no file of the run')

    const written = testNamed(run, names.written)
    assert.deepEqual([written.status, written.failure?.class], ['failed', 'usage'])
    const writtenRoutes = eventsOf(run.events, 'route').filter((event) => event.testId === written.testId)
    assert.equal(writtenRoutes.length, 3)
    assert.match(writtenRoutes[0]?.pattern ?? '', /^'\*\*\/a{185}\{\{/)
    assert.equal(writtenRoutes[1]?.pattern, '/never\\/{{token}}$/')
    for (const part of [password.slice(0, 15), token, 'tok\\.en\\$7']) assert.deepEqual(filesHolding(run.output, part), [], `no file of the run holds ${part}`)

    const report = await runCli(t, ['report', run.output])
    assert.equal(report.exit.code, 0, report.stderr)
    const html = readFileSync(join(run.output, 'report.html'), 'utf8')
    assert.ok(html.includes('mocked by page.route(&#39;**/api/slow&#39;)'), 'the network section names the route that refused a request')
    assert.ok(html.includes('page.route(&#39;**/api/tasks&#39;) answers 200, application/json, 21 bytes'), 'the timeline names each route and its answer')
    assert.ok(html.includes('page.unroute(&#39;**/api/tasks&#39;) removed 1 route'), 'the timeline names each route taken away')
    assert.ok(!html.includes(password), 'the report holds no secret')
    const inspected = await runCli(t, ['inspect', run.output, '--test', `tests/routes.retest.ts > ${names.stubs}`])
    assert.equal(inspected.exit.code, 0, inspected.stderr)
    assert.match(inspected.stdout, /page\.route\('\*\*\/api\/slow'\) refuses requests as connectionrefused/)
  })
})

describe('viewport', () => {
  test('a target with a viewport opens its pages at that size, with no touch screen and a pixel ratio of 1', async (t) => {
    const app = await openApp(t)
    const root = await writeProject(t, {
      'retest.config.ts': configSource(`{
  apps: { web: chrome({ baseUrl: ${JSON.stringify(app.url)}, viewport: { width: 1280, height: 720 } }) },
}`),
      'tests/viewport.retest.ts': `import { expect, test } from '@rehearsal-labs/retest'

test('the page is 1280 by 720', async ({ page }) => {
  await page.goto('/device')
  await expect(page.getByTestId('width')).toHaveText('1280')
  await expect(page.getByTestId('height')).toHaveText('720')
  await expect(page.getByTestId('pixel-ratio')).toHaveText('1')
  await expect(page.getByTestId('touch')).toHaveText('false')
  await page.getByTestId('touch-target').click()
  await expect(page.getByTestId('touch-events')).toHaveText('click:mouse')
})

test('a wrong size fails at its check', async ({ page }) => {
  await page.goto('/device')
  await expect(page.getByTestId('width')).toHaveText('1920')
})
`,
    })
    const run = await runProject(t, root, { env: { CI: '' } })
    assert.equal(run.exit.code, 1, run.stderr)
    const [sized, wrong] = resultOf(run).files.flatMap((file) => file.tests)
    assert.deepEqual([sized?.name, sized?.status], ['the page is 1280 by 720', 'passed'])
    assert.deepEqual([wrong?.status, wrong?.failure?.class], ['failed', 'check_failed'])
    assert.match(wrong?.failure?.message ?? '', /"1280", expected "1920"/)
    const browser = eventsOf(run.events, 'browser.started')[0]
    assert.deepEqual(browser?.target?.emulation, { viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1, touch: false, isMobile: false })
    const commands = eventsOf(run.events, 'action.completed').filter((event) => event.testId === sized?.testId).map((event) => event.command)
    assert.deepEqual(commands, ['goto', 'click'], 'the click was sent as a mouse click, not a tap')
  })
})

describe('layout matchers', () => {
  const tests = `import { expect, test } from '@rehearsal-labs/retest'

test('the narrow page shows each layout problem', { apps: ['narrow'] }, async ({ narrow }) => {
  await narrow.goto('/')
  await expect(narrow.getByTestId('save')).toOverlap(narrow.getByTestId('help'))
  await expect(narrow.getByTestId('clear')).not.toOverlap(narrow.getByTestId('search'))
  await expect(narrow.getByTestId('price')).toOverflowViewport()
  await expect(narrow.getByTestId('clipped-title')).toHaveClippedText()
  await expect(narrow.getByTestId('card')).toHaveClippedText()
  await expect(narrow.getByTestId('shortened')).not.toHaveClippedText()
  await expect(narrow).toScrollHorizontally()
})

test('the wide page shows none of the problems the width causes', { apps: ['wide'] }, async ({ wide }) => {
  await wide.goto('/')
  await expect(wide.getByTestId('save')).not.toOverlap(wide.getByTestId('help'))
  await expect(wide.getByTestId('price')).not.toOverflowViewport()
  await expect(wide).not.toScrollHorizontally()
  await expect(wide.getByTestId('clipped-title')).toHaveClippedText()
})

test('their absence fails at the narrow width, naming each measurement', { apps: ['narrow'] }, async ({ narrow }) => {
  await narrow.goto('/')
  await expect.soft(narrow.getByTestId('save')).not.toOverlap(narrow.getByTestId('help'))
  await expect.soft(narrow.getByTestId('price')).not.toOverflowViewport()
  await expect.soft(narrow.getByTestId('clipped-title')).not.toHaveClippedText()
  await expect.soft(narrow).not.toScrollHorizontally()
})

test('a measurement that cannot be taken passes neither way', { apps: ['narrow'] }, async ({ narrow }) => {
  await narrow.goto('/')
  await expect.soft(narrow.getByTestId('save')).not.toOverlap(narrow.getByTestId('missing'))
  await expect.soft(narrow.getByTestId('card')).not.toOverlap(narrow.getByTestId('clipped-title'))
  await expect.soft(narrow.getByTestId('search')).not.toHaveClippedText()
})
`

  test('the layout matchers measure a real page at two emulated widths, and say what they measured', async (t) => {
    const pages = await servePages(t, { '/': layoutPage })
    const target = (width: number, height: number) => `chromium({ executablePath: ${JSON.stringify(browserPath())}, baseUrl: ${JSON.stringify(pages.url)}, viewport: { width: ${width}, height: ${height} } })`
    const root = await writeProject(t, {
      'retest.config.ts': configSource(`{ apps: { narrow: ${target(390, 844)}, wide: ${target(1280, 800)} } }`),
      'tests/layout.retest.ts': tests,
    })
    const run = await runProject(t, root, { timeouts: budgets({ assertion: 600 }) })
    assert.equal(run.exit.code, 1, run.stderr)

    assert.equal(testNamed(run, 'the narrow page shows each layout problem').status, 'passed', JSON.stringify(testNamed(run, 'the narrow page shows each layout problem').failure))
    assert.equal(testNamed(run, 'the wide page shows none of the problems the width causes').status, 'passed', JSON.stringify(testNamed(run, 'the wide page shows none of the problems the width causes').failure))

    const passed = eventsOf(run.events, 'assertion.passed')
    const measured = (matcher: string, testName: string) => passed.find((event) => event.matcher === matcher && event.testId.endsWith(testName))?.layout
    const narrow = 'the narrow page shows each layout problem'
    const wide = 'the wide page shows none of the problems the width causes'
    assert.deepEqual(measured('toOverlap', narrow), { viewport: { width: 390, height: 844 }, edge: 390, shared: { across: 32, down: 32 } })
    assert.deepEqual(measured('toOverflowViewport', narrow), { viewport: { width: 390, height: 844 }, edge: 390, pastEdge: 14 })
    assert.deepEqual(measured('toScrollHorizontally', narrow), { viewport: { width: 390, height: 844 }, edge: 390, documentWidth: 404 })
    assert.deepEqual(measured('not.toOverlap', wide)?.viewport, { width: 1280, height: 800 })
    assert.deepEqual(measured('not.toScrollHorizontally', wide), { viewport: { width: 1280, height: 800 }, edge: 1280, documentWidth: 1280 })
    const clipped = passed.filter((event) => event.matcher === 'toHaveClippedText').map((event) => event.layout?.cut)
    assert.deepEqual(clipped, [14, 14, 14], 'the title, its card, and the title again at 1280')
    assert.equal(passed.find((event) => event.matcher === 'not.toHaveClippedText')?.layout?.cut, 0, 'the ellipsis note is cut short on purpose, not cut off')

    const absent = testNamed(run, 'their absence fails at the narrow width, naming each measurement')
    assert.equal(absent.status, 'failed')
    const failed = eventsOf(run.events, 'assertion.failed').filter((event) => event.testId === absent.testId)
    assert.deepEqual(
      failed.map((event) => [event.matcher, event.failure.class, event.failure.message.replace(/ Looked \d+ times? in \d+ ms\.$/, ''), event.actual?.text]),
      [
        ['not.toOverlap', 'check_failed', "getByTestId('save') and getByTestId('help') overlap: they share 32 by 32 pixels at 390 pixels wide.", 'share 32 by 32 pixels at 390 pixels wide'],
        ['not.toOverflowViewport', 'check_failed', "getByTestId('price') ends 14 pixels past the right edge at 390 pixels wide.", 'ends 14 pixels past the right edge at 390 pixels wide'],
        ['not.toHaveClippedText', 'check_failed', "A container cuts off 14 pixels of the words in getByTestId('clipped-title') at 390 pixels wide.", 'cut 14 pixels at 390 pixels wide'],
        ['not.toScrollHorizontally', 'check_failed', 'The page is 404 pixels wide and scrolls 14 pixels sideways at 390 pixels wide.', 'document 404 pixels wide at 390 pixels wide'],
      ],
    )
    assert.deepEqual(failed.map((event) => event.soft), [true, true, true, true])
    assert.ok(failed.every((event) => event.layout?.viewport.width === 390 && /^o\d+$/.test(event.observationId ?? '')), 'each failure records the look it rested on and what it measured')

    const unmeasured = testNamed(run, 'a measurement that cannot be taken passes neither way')
    const refused = eventsOf(run.events, 'assertion.failed').filter((event) => event.testId === unmeasured.testId)
    assert.deepEqual(
      refused.map((event) => [event.failure.class, event.failure.message.replace(/ Looked \d+ times? in \d+ ms\.$/, '')]),
      [
        ['not_found', "getByTestId('missing') matched no element."],
        ['check_failed', "getByTestId('card') holds getByTestId('clipped-title'), so they cannot overlap. Compare two separate elements."],
        ['check_failed', "getByTestId('search') shows no words, so Retest cannot tell whether a container cuts them off."],
      ],
    )
  })
})

describe('screenshots', () => {
  const engine = engineUnderTest()
  const platform = `${process.platform}-${process.arch}`
  const timeouts = budgets()
  const matching = ['--grep', '/matches its baseline/']
  const update = [...matching, '--update-screenshots']
  const swatchColour = [217, 79, 48]

  const pageTests = `import { expect, test } from '@rehearsal-labs/retest'

test('the page matches its baseline', { apps: ['web'] }, async ({ web }) => {
  await web.goto('/stable')
  await expect(web).toHaveScreenshot('page')
})

test('a page with a spinner that stops matches its baseline', { apps: ['web'] }, async ({ web }) => {
  await web.goto('/stable?settle=700')
  await expect(web).toHaveScreenshot('page')
})

test('a page that loads for a moment matches its baseline', { apps: ['web'] }, async ({ web }) => {
  await web.goto('/stable?late=700')
  await expect(web).toHaveScreenshot('loaded')
})

test('a page that loads for a moment, then shows another colour, fails', { apps: ['web'] }, async ({ web }) => {
  await web.goto('/stable?late=700&colour=changed')
  await expect(web).toHaveScreenshot('loaded')
})

test('another colour differs by the swatch', { apps: ['web'] }, async ({ web }) => {
  await web.goto('/stable?colour=changed')
  await expect(web).toHaveScreenshot('page')
})

test('enough maxDiffPixels lets the other colour through', { apps: ['web'] }, async ({ web }) => {
  await web.goto('/stable?colour=changed')
  await expect(web).toHaveScreenshot('page', { maxDiffPixels: 9600 })
})

test('with both limits each must hold', { apps: ['web'] }, async ({ web }) => {
  await web.goto('/stable?colour=changed')
  await expect(web).toHaveScreenshot('page', { maxDiffPixels: 9600, maxDiffPixelRatio: 0.05 })
})

test('a page that never stops moving does not settle', { apps: ['web'] }, async ({ web }) => {
  await web.goto('/stable?motion=forever')
  await expect(web).toHaveScreenshot('page', { timeout: 1500 })
})
`

  const rawTests = `import { writeFileSync } from 'node:fs'
import { test } from '@rehearsal-labs/retest'

let ids = {}
process.on('message', (message) => { if (message && message.type === 'run') ids = { testId: message.testId, attemptId: message.attemptId } })

test('raw looks', { apps: ['web'] }, async ({ web }) => {
  await web.goto('/stable')
  const answers = new Map()
  process.on('message', (message) => { if (message && message.type === 'command-result' && message.id >= 900001) answers.set(message.id, message.result) })
  const send = (id, command) => process.send({ type: 'command', ...ids, id, app: 'web', command: { kind: 'observeScreenshot', check: true, ...command }, timeoutMs: 2000 })
  send(900001, { name: '../../../../../../tmp/elsewhere' })
  await new Promise((resolve) => setTimeout(resolve, 500))
  send(900002, { name: 'page', threshold: 5 })
  await new Promise((resolve) => setTimeout(resolve, 500))
  writeFileSync('answers.json', JSON.stringify([answers.get(900001), answers.get(900002)]))
})
`

  async function project(t: TestContext, file: string, tests: string, config: { pixels?: string } = {}): Promise<string> {
    const app = await startTaskApp()
    t.after(() => app.close())
    const base = `baseUrl: ${JSON.stringify(app.url)}`
    const web = engine.target(`${base}, viewport: { width: 400, height: 300 }`)
    const pixels = config.pixels === undefined ? '' : `, pixels: ${config.pixels}`
    return writeProject(t, { 'retest.config.ts': configSource(`{ apps: { web: ${web} }${pixels} }`), [file]: tests })
  }

  function failed(run: FinishedRun, name: string): EventOf<'assertion.failed'> {
    const found = testNamed(run, name)
    const event = eventsOf(run.events, 'assertion.failed').find((each) => each.testId === found.testId)
    assert.ok(event !== undefined, `${name} has a failed assertion; it ended ${found.status}: ${JSON.stringify(found.failure)}`)
    return event
  }

  function picture(root: string, path: string) {
    return readPng(readFileSync(join(root, path)))
  }

  function rgb(image: { width: number; data: Uint8Array }, x: number, y: number): number[] {
    const at = (y * image.width + x) * 4
    return [...image.data.subarray(at, at + 3)]
  }

  function baseline(file: string, name: string): string {
    return `tests/__screenshots__/${file.slice('tests/'.length)}/${name}-${engine.name}-${platform}.png`
  }

  function assertPassed(run: FinishedRun, names: readonly string[]): void {
    for (const name of names) assert.equal(testNamed(run, name).status, 'passed', `${name}: ${JSON.stringify(testNamed(run, name).failure)}`)
  }

  test("a page's baseline is missing, then written by --update-screenshots, then compared pixel by pixel", async (t) => {
    const file = 'tests/pages.retest.ts'
    const root = await project(t, file, pageTests)
    const page = baseline(file, 'page')
    const loaded = baseline(file, 'loaded')
    const matchingNames = ['the page matches its baseline', 'a page with a spinner that stops matches its baseline', 'a page that loads for a moment matches its baseline']

    const first = await runProject(t, root, { timeouts, args: matching })
    assert.equal(first.exit.code, 1, first.stderr)
    for (const name of matchingNames) assert.equal(testNamed(first, name).status, 'failed', name)
    const missing = failed(first, 'the page matches its baseline')
    assert.equal(missing.failure.class, 'check_failed')
    assert.match(missing.failure.message, new RegExp(`^No baseline named "page" exists at ${page.replaceAll('.', '\\.')}\\. Run with --update-screenshots to save this picture as the baseline\\. Looked 1 time in \\d+ ms\\.$`), 'no baseline is told on the first picture')
    assert.equal(missing.screenshot?.baselineState, 'missing')
    assert.deepEqual(missing.attachments?.map((attachment) => attachment.name), ['actual'])
    const candidate = missing.attachments?.[0]?.path ?? ''
    assert.match(candidate, /^artifacts\/[a-z0-9]+\/web-[a-z0-9-]+\/page-o\d+-actual\.png$/)
    assert.deepEqual([picture(first.output, candidate).width, picture(first.output, candidate).height], [400, 300])
    assert.equal(existsSync(join(root, page)), false, 'a failing run writes no baseline')

    const updated = await runProject(t, root, { timeouts, args: update, reporter: 'human' })
    assert.equal(updated.exit.code, 0, updated.stdout + updated.stderr)
    assert.equal(updated.result?.baselinesWritten, 2)
    assert.deepEqual(eventsOf(updated.events, 'baseline.written').map((event) => [event.name, event.path, event.width, event.height, event.replaced]).sort(), [['loaded', loaded, 400, 300, false], ['page', page, 400, 300, false]])
    assert.match(updated.stdout, /Baselines\s+2 written by --update-screenshots/)
    const saved = picture(root, page)
    assert.deepEqual([saved.width, saved.height], [400, 300])
    assert.deepEqual(rgb(picture(root, loaded), 80, 100), swatchColour, "the loading page's baseline is its final state, not its grey")

    const run = await runProject(t, root, { timeouts })
    assert.equal(run.exit.code, 1, run.stderr)
    assertPassed(run, [...matchingNames, 'enough maxDiffPixels lets the other colour through'])
    const passed = eventsOf(run.events, 'assertion.passed').filter((event) => event.matcher === 'toHaveScreenshot')
    assert.deepEqual(passed.map((event) => [event.screenshot?.baselineState, event.screenshot?.differentPixels]), [['compared', 0], ['compared', 0], ['compared', 0], ['compared', 9600]])
    assert.equal(eventsOf(run.events, 'baseline.written').length, 0, 'an ordinary run writes no baseline')
    assert.equal(run.result?.baselinesWritten, undefined)

    const regressed = failed(run, 'a page that loads for a moment, then shows another colour, fails')
    assert.match(regressed.failure.message, /^9600 pixels differ from the baseline "loaded", a ratio of 0\.08 of its 120000 pixels\. At most 0 may differ\. Looked/)

    const colour = failed(run, 'another colour differs by the swatch')
    assert.equal(colour.failure.class, 'check_failed')
    assert.match(colour.failure.message, /^9600 pixels differ from the baseline "page", a ratio of 0\.08 of its 120000 pixels\. At most 0 may differ\. Looked/, JSON.stringify(colour.failure.details?.['also']))
    assert.deepEqual([colour.screenshot?.differentPixels, colour.screenshot?.allowedPixels], [9600, 0])
    assert.deepEqual(colour.attachments?.map((attachment) => attachment.name), ['expected', 'actual', 'diff'])
    const [expected, actual, diff] = (colour.attachments ?? []).map((attachment) => picture(run.output, attachment.path))
    assert.ok(expected !== undefined && actual !== undefined && diff !== undefined)
    assert.ok(Buffer.from(expected.data).equals(Buffer.from(saved.data)), 'the expected picture is the baseline')
    assert.deepEqual(rgb(diff, 80, 100), [255, 0, 0], 'a pixel of the swatch is marked')
    assert.notDeepEqual(rgb(diff, 10, 10), [255, 0, 0], 'a pixel of the bar is not')

    const both = failed(run, 'with both limits each must hold')
    assert.match(both.failure.message, /^9600 pixels differ from the baseline "page", a ratio of 0\.08 of its 120000 pixels\. At most 6000 may differ\./)

    const moving = failed(run, 'a page that never stops moving does not settle')
    assert.match(moving.failure.message, /^1600 pixels differ from the baseline "page", a ratio of 0\.0133 of its 120000 pixels\. At most 0 may differ\. Looked \d+ times? in 1500 ms\.$/)
    assert.equal(moving.screenshot?.settled, true)
    assert.ok(moving.attempts > 2, 'it kept looking')
    assert.deepEqual(moving.attachments?.map((attachment) => attachment.name), ['expected', 'actual', 'diff'])

    const report = await runCli(t, ['report', run.output])
    assert.equal(report.exit.code, 0, report.stderr)
    const html = readFileSync(join(run.output, 'report.html'), 'utf8')
    const unnamed = html.indexOf('named by no record')
    for (const attachment of colour.attachments ?? []) {
      assert.ok(html.includes(`<img src="${attachment.path}"`), `the report shows ${attachment.path}`)
      assert.ok(unnamed === -1 || !html.slice(unnamed).includes(attachment.path), `the report lists ${attachment.path} as named by no record`)
    }

    const good = readFileSync(join(root, page))
    const damaged = Buffer.from(good)
    const data = damaged.indexOf(Buffer.from('IDAT')) + 8
    damaged[data] = (damaged[data] ?? 0) ^ 0x55
    writeFileSync(join(root, page), damaged)
    const broken = await runProject(t, root, { timeouts, args: ['--grep', 'the page matches its baseline'] })
    assert.equal(broken.exit.code, 2, broken.stderr)
    const unreadable = failed(broken, 'the page matches its baseline')
    assert.equal(unreadable.failure.class, 'setup_failed')
    assert.equal(unreadable.failure.message, `The baseline at ${page} is not a picture Retest reads: The PNG's IDAT chunk fails its checksum, so the file is damaged.`)
    assert.equal(unreadable.failure.details?.['also'], undefined, 'nothing else leads it')
    assert.deepEqual([unreadable.screenshot?.settled, unreadable.screenshot?.baselineState, unreadable.attempts], [false, 'unreadable', 1], 'a baseline that cannot be read is told on the first picture')
  })

  test("a config that allows no screenshots of an app refuses its comparison, with the pixel policy's sentence", async (t) => {
    const file = 'tests/never.retest.ts'
    const root = await project(t, file, pageTests.slice(0, pageTests.indexOf("test('a page with a spinner")), { pixels: "{ web: { screenshots: 'never' } }" })
    const run = await runProject(t, root, { timeouts, args: ['--update-screenshots'] })
    assert.equal(run.exit.code, 2, run.stderr)
    const refused = failed(run, 'the page matches its baseline')
    assert.equal(refused.failure.class, 'unsupported')
    assert.match(refused.failure.message, /^The config does not allow screenshots of web, so Retest took none\./)
    assert.equal(refused.attachments, undefined)
    assert.equal(eventsOf(run.events, 'baseline.written').length, 0)
    assert.equal(existsSync(join(root, baseline(file, 'page'))), false, 'no picture was taken, so no baseline was written')
  })

  test("the parent refuses a look whose name leaves the baseline's folder or whose threshold is not a distance", async (t) => {
    const root = await project(t, 'tests/raw.retest.ts', rawTests)
    const run = await runProject(t, root, { timeouts })
    assert.equal(testNamed(run, 'raw looks').status, 'failed', JSON.stringify(testNamed(run, 'raw looks').failure))
    const answers: unknown = JSON.parse(readFileSync(join(root, 'answers.json'), 'utf8'))
    assert.deepEqual(answers, [
      { ok: false, failure: { class: 'usage', message: "toHaveScreenshot() received the name '../../../../../../tmp/elsewhere'. A screenshot's name is lowercase letters, digits, dots, dashes and underscores, starting with a letter or a digit, such as 'dashboard' or 'chart-empty'." } },
      { ok: false, failure: { class: 'usage', message: 'The threshold option of toHaveScreenshot() is a colour distance from 0 to 1, received 5.' } },
    ])
    assert.equal(testNamed(run, 'raw looks').failure?.class, 'usage', 'the refusal fails the test whatever its file says')
  })
})

import type { TestContext } from 'node:test'
import type { EngineName, TestEngine } from './engines.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { TASKS_CSV } from '../../fixtures/task-app/files-page.ts'
import { openApp } from './browser-harness.ts'
import { configSource, runProject, testNamed, writeProject, type FinishedRun } from './cli-harness.ts'
import { drivenByPlaywright, engineUnderTest } from './engines.ts'

// Lane D4, C-032: `page.waitForEvent()` set up before its action, through whole runs of `retest run`, on Chromium, Firefox
// and WebKit on the Playwright driver. A dialog, a popup, a file picker and a download are each waited for before the
// click that opens them, and `Promise.all` with the click is no second command (R2). A wait for a popup is no wait for a
// dialog: a dialog nothing waited for still fails the click that opened it (R8). A wait nothing awaits fails as
// `not_awaited`, and one that sees nothing fails when its time runs out. With the switch off, Retest's own Chromium
// driver refuses each wait by name, and the wrapping forms stay its own.

const onPlaywright = drivenByPlaywright()

// engines.ts names one engine per process through RETEST_TEST_ENGINE; this file drives each in one process, so it reads
// each one's entry by name once, before any test runs, and puts the variable back as it found it.
function engineNamed(name: EngineName): TestEngine {
  const saved = process.env['RETEST_TEST_ENGINE']
  process.env['RETEST_TEST_ENGINE'] = name
  try {
    return engineUnderTest()
  } finally {
    if (saved === undefined) delete process.env['RETEST_TEST_ENGINE']
    else process.env['RETEST_TEST_ENGINE'] = saved
  }
}

// The Playwright driver runs every engine on every system; Retest's own drivers are held to Chromium here, where the
// refusal is the same on each.
const engines: readonly TestEngine[] = (onPlaywright ? (['chromium', 'firefox', 'webkit'] as const) : (['chromium'] as const)).map(engineNamed)

const names = {
  dialog: 'a dialog waited for before the click is handed over, and its answer lets the click end',
  unwaited: 'a wait for a popup is no wait for a dialog: the alert the click opened still fails the click',
  popup: 'a popup waited for before the click is a page of its own',
  together: 'a wait and its click in one Promise.all is no second command',
  two: 'two waits for a popup take their own pages, in the order the pages open',
  chooser: 'a file picker waited for before the click takes the files it is given',
  download: 'a download waited for before the click is kept and read back',
  unawaited: 'a wait nothing awaits fails as not awaited',
  nothing: 'a wait that sees nothing fails when its time runs out',
} as const

const tests = `import { readFile } from 'node:fs/promises'
import { expect, test } from '@rehearsal-labs/retest'

test(${JSON.stringify(names.dialog)}, async ({ page }) => {
  await page.goto('/dialogs')
  const shown = page.waitForEvent('dialog')
  const deleting = page.getByRole('button', { name: 'Delete' }).click()
  const dialog = await shown
  expect([dialog.type, dialog.message]).toEqual(['confirm', 'Delete this task?'])
  await dialog.accept()
  await deleting
  await expect(page.getByTestId('status')).toHaveText('Deleted')
})

test(${JSON.stringify(names.unwaited)}, async ({ page }) => {
  await page.goto('/dialogs')
  const opened = page.waitForEvent('popup')
  await page.getByRole('button', { name: 'Save' }).click()
  await opened
})

test(${JSON.stringify(names.popup)}, async ({ page }) => {
  await page.goto('/popups')
  const opened = page.waitForEvent('popup')
  await page.getByRole('button', { name: 'Open help' }).click()
  const help = await opened
  await expect(help.getByTestId('help-text')).toHaveText('Ask us anything.')
})

test(${JSON.stringify(names.together)}, async ({ page }) => {
  await page.goto('/popups')
  const [terms] = await Promise.all([page.waitForEvent('popup'), page.getByRole('link', { name: 'Terms' }).click()])
  await terms.getByLabel('Email').fill('ada@example.com')
  await terms.getByRole('button', { name: 'Save' }).click()
  await expect(terms.getByTestId('saved')).toHaveText('Saved ada@example.com')
})

test(${JSON.stringify(names.two)}, async ({ page }) => {
  await page.goto('/popups')
  const first = page.waitForEvent('popup')
  const second = page.waitForEvent('popup')
  await page.getByRole('button', { name: 'Open help' }).click()
  await page.getByRole('link', { name: 'Terms' }).click()
  const help = await first
  const terms = await second
  await expect(help.getByTestId('help-text')).toHaveText('Ask us anything.')
  await expect(terms.getByLabel('Email')).toBeVisible()
})

test(${JSON.stringify(names.chooser)}, async ({ page }) => {
  await page.goto('/files')
  const picking = page.waitForEvent('filechooser')
  await page.getByRole('button', { name: 'Upload' }).click()
  const chooser = await picking
  expect(chooser.multiple).toBe(false)
  await chooser.setFiles({ name: 'notes.txt', mimeType: 'text/plain', content: 'hello' })
  await expect(page.getByTestId('heard')).toContainText('hidden-upload change: notes.txt 5')
})

test(${JSON.stringify(names.download)}, async ({ page }) => {
  await page.goto('/files')
  const downloading = page.waitForEvent('download')
  await page.getByRole('link', { name: 'Export CSV' }).click()
  const download = await downloading
  expect(download.suggestedFilename).toBe('tasks.csv')
  expect(await readFile(await download.path(), 'utf8')).toBe(${JSON.stringify(TASKS_CSV)})
  await expect(page.getByRole('link', { name: 'Export CSV' })).toBeVisible()
})

test(${JSON.stringify(names.unawaited)}, async ({ page }) => {
  await page.goto('/dialogs')
  page.waitForEvent('dialog')
  await expect(page.getByTestId('status')).toHaveText('Ready')
})

test(${JSON.stringify(names.nothing)}, async ({ page }) => {
  await page.goto('/popups')
  await page.waitForEvent('popup', { timeout: 1000 }) // nothing opens a page here, so the wait only has to run out
})
`

async function run(t: TestContext, engine: TestEngine): Promise<FinishedRun> {
  const app = await openApp(t)
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: ${engine.target(`baseUrl: ${JSON.stringify(app.url)}`)} } }`),
    'tests/waits.retest.ts': tests,
  })
  return runProject(t, root, { env: engine.environment })
}

/** What a test ended as, by its first failure: its status, the failure's class and its message. */
function ending(finished: FinishedRun, name: string): { status: string; class?: string; message?: string } {
  const result = testNamed(finished, name)
  return { status: result.status, ...(result.failure === undefined ? {} : { class: result.failure.class, message: result.failure.message }) }
}

for (const engine of engines) {
  test(`${engine.label}: page.waitForEvent() set up before its action`, async (t) => {
    const finished = await run(t, engine)
    assert.equal(finished.exit.code, 1, finished.stderr)
    if (!onPlaywright) {
      // Retest's own driver refuses each wait set up before its action by name. The refusal is Retest's own, so a failure
      // of the test's that followed it, such as the click left running, leads the result, and the refusal is among its lines.
      for (const [name, event] of [[names.dialog, 'dialog'], [names.unwaited, 'popup'], [names.popup, 'popup'], [names.together, 'popup'], [names.two, 'popup'], [names.chooser, 'filechooser'], [names.download, 'download'], [names.nothing, 'popup']] as const) {
        const failure = testNamed(finished, name).failure
        // The one error is three lines, and may follow the test's own failure in `also`: look for it in the whole text.
        const text = `${failure?.class ?? ''}: ${failure?.message ?? ''}\n${String(failure?.details?.['also'] ?? '')}`
        const capability = { dialog: 'dialogs', popup: 'windows', filechooser: 'filePicker', download: 'downloads' }[event]
        const refusal = `unsupported: Not supported: ${capability}\nRetest's own Chromium driver cannot wait for one with page.waitForEvent('${event}'), set up before its action.\nWrap the action that opens it instead: `
        assert.ok(text.includes(refusal), `${name}: ${JSON.stringify(failure)}`)
      }
      return
    }
    for (const name of [names.dialog, names.popup, names.together, names.two, names.chooser, names.download]) assert.deepEqual(ending(finished, name), { status: 'passed' }, name)

    const unwaited = ending(finished, names.unwaited)
    assert.equal(unwaited.class, 'not_actionable', JSON.stringify(unwaited))
    assert.match(unwaited.message ?? '', /^Refused: R8 nothing-unasked\nThe page opened an alert dialog that says "Saved the task" while Retest tried to click getByRole\('button', \{ name: 'Save' \}\)\. Retest dismissed it\./)

    assert.deepEqual(ending(finished, names.unawaited).class, 'not_awaited')
    assert.match(ending(finished, names.unawaited).message ?? '', /^Refused: R2 must-check\npage\.waitForEvent\('dialog'\) on line \d+ was never awaited\.\nAdd await before it\./)

    const nothing = ending(finished, names.nothing)
    assert.equal(nothing.class, 'timeout', JSON.stringify(nothing))
    assert.match(nothing.message ?? '', /^No page opened within \d+ ms\./)
  })
}

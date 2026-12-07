import type { TestContext } from 'node:test'
import type { WindowsRecord } from '../../src/driver/electron.ts'
import type { FinishedRun } from './cli-harness.ts'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { launchElectron } from '../../src/driver/playwright/index.ts'
import { slug, targetBrowserLogFile } from '../../src/protocol/run-folder.ts'
import { parse, s } from '../../src/protocol/schema.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { variantKey } from '../../src/protocol/variant.ts'
import { assertOk, click, observeUntil } from './browser-harness.ts'
import { assertReleased, assertStdoutIsEvents, budgets, eventsOf, filesHolding, readFinishedRun, repositoryRoot, runProject, scratchFolder, startRun, testNamed, waitFor, writeProject } from './cli-harness.ts'

// Electron popups (window.open, target links, nested popups, main-process BrowserWindows) and Electron downloads
// (link downloads, main-process downloads, handler outcomes, secret withholding, partition refusal, no-folder refusal).

const electronVersion = '44.5.1'
const givenBinary = process.env['RETEST_TEST_ELECTRON']
const electronBinary = givenBinary ?? join(homedir(), 'Library/Caches/retest-proofs/electron', electronVersion, 'dist/Electron.app/Contents/MacOS/Electron')
const unverified =
  process.platform !== 'darwin' && givenBinary === undefined
    ? `unverified: RETEST_TEST_ELECTRON is not set, and Retest has no route yet to an Electron build on ${process.platform}, so no Electron app was run`
    : false
const missingBinary = `No Electron binary at ${electronBinary}. Unpack the darwin-arm64 release of Electron ${electronVersion} into its dist folder with ditto -x -k, or set RETEST_TEST_ELECTRON to an Electron binary, such as the one retest install electron prints.`

const count = s.number({ integer: true, min: 0 })
const windowsSchema = s.object({
  app: s.string(),
  target: s.string(),
  launch: count,
  pid: count,
  windows: s.array(
    s.object({
      window: count,
      reachable: s.boolean(),
      openedMs: count,
      existing: s.optional(s.literal(true)),
      opener: s.optional(count),
      page: s.optional(s.string()),
      closedMs: s.optional(count),
    }),
  ),
  notes: s.optional(s.array(s.string())),
})

function windowsRecordsFor(run: FinishedRun, app: string): WindowsRecord[] {
  const folder = join(run.output, 'electron', slug(variantKey({ [app]: 'electron' })))
  return readdirSync(folder)
    .map((launch) => join(folder, launch, 'windows.json'))
    .filter((file) => existsSync(file))
    .map((file) => {
      const parsed = parse(windowsSchema, JSON.parse(readFileSync(file, 'utf8')))
      assert.ok(parsed.ok, `${file} holds a windows record: ${parsed.ok ? '' : JSON.stringify(parsed.issues)}`)
      return parsed.value
    })
    .sort((first, second) => first.launch - second.launch)
}

function processesNaming(path: string): string {
  try {
    return execFileSync('pgrep', ['-fl', path], { encoding: 'utf8' }).trim()
  } catch {
    return ''
  }
}

// Part 1: Electron popups.

const windowsFixtureApp = join(repositoryRoot, 'fixtures/electron-windows')
const addressOf = (name: string): string => pathToFileURL(join(windowsFixtureApp, 'renderer', name)).href
const popupPassword = 'electron-popup-secret-3f9a'

const popupNames = {
  opened: 'drives a window the page opens with window.open, and its own popup',
  linked: 'drives a window a link with a target opens, and Retest closes it',
  main: 'drives a window the main process makes, with its own dialog',
  failed: 'a failed check in a window the main process made',
  unwaited: 'a window opened while nothing waited is not given to a later wait',
  early: 'a window the main process makes before the action reaches the app is not given',
  secret: 'a secret is not typed in a popup window on a file address',
  goto: 'goto in a popup window is refused by name',
} as const

const popupConfig = `import { defineConfig, electron, env } from '@rehearsal-labs/retest'

export default defineConfig({
  apps: { desktop: electron({ executablePath: ${JSON.stringify(electronBinary)}, appPath: ${JSON.stringify(windowsFixtureApp)} }) },
  secrets: { password: env('RETEST_ELECTRON_POPUP_PASSWORD') },
})
`

const popupTests = `import { setTimeout as sleep } from 'node:timers/promises'
import { expect, secret, test } from '@rehearsal-labs/retest'

test(${JSON.stringify(popupNames.opened)}, async ({ page }) => {
  const notes = await page.popup(() => page.getByRole('button', { name: 'Open notes' }).click())
  await expect(notes).toHaveTitle('Notes')
  await expect(notes).toHaveURL(${JSON.stringify(addressOf('notes.html'))})
  await notes.getByLabel('Note').fill('Ship on Friday')
  await notes.getByRole('button', { name: 'Send' }).click()
  await expect(notes.getByTestId('sent')).toHaveText('Sent: Ship on Friday')
  await expect(page.getByTestId('status')).toHaveText('Note: Ship on Friday')
  const help = await notes.popup(() => notes.getByRole('link', { name: 'Help' }).click())
  await expect(help.getByRole('heading', { name: 'Help' })).toBeVisible()
  await help.close()
  await notes.close()
  await expect(page.getByTestId('status')).toHaveText('Notes closed')
})

test(${JSON.stringify(popupNames.linked)}, async ({ page }) => {
  const help = await page.popup(() => page.getByRole('link', { name: 'Help' }).click())
  await expect(help.getByTestId('help-text')).toHaveText('Open settings to change the theme.')
  await expect(help).toHaveTitle('Help')
})

test(${JSON.stringify(popupNames.main)}, async ({ page }) => {
  const settings = await page.popup(() => page.getByRole('button', { name: 'Open settings' }).click())
  await expect(settings).toHaveTitle('Settings')
  await settings.getByLabel('Dark mode').check()
  await settings.getByRole('button', { name: 'Save' }).click()
  await expect(settings.getByTestId('saved')).toHaveText('Saved: dark')
  await expect(page.getByTestId('theme')).toHaveText('Theme: dark')
  const dialog = await settings.dialog(() => settings.getByRole('button', { name: 'Reset' }).click())
  expect([dialog.type, dialog.message]).toEqual(['confirm', 'Reset settings?'])
  await dialog.accept()
  await expect(page.getByTestId('theme')).toHaveText('Theme: light')
  await settings.close()
  await page.getByRole('button', { name: 'Open notes' }).click()
})

test(${JSON.stringify(popupNames.failed)}, async ({ page }) => {
  const settings = await page.popup(() => page.getByRole('button', { name: 'Open settings' }).click())
  await expect(settings.getByTestId('settings-title')).toHaveText('Preferences')
})

test(${JSON.stringify(popupNames.unwaited)}, async ({ page }) => {
  await page.getByRole('button', { name: 'Open settings' }).click()
  await page.getByRole('button', { name: 'Open notes' }).click()
  await sleep(1000)
  const help = await page.popup(() => page.getByRole('link', { name: 'Help' }).click())
  await expect(help).toHaveTitle('Help')
})

test(${JSON.stringify(popupNames.early)}, async ({ page }) => {
  await page.getByRole('button', { name: 'Open settings later' }).click()
  const notes = await page.popup(async () => {
    await sleep(1500)
    await page.getByRole('button', { name: 'Open notes' }).click()
  })
  await expect(notes).toHaveTitle('Notes')
})

test(${JSON.stringify(popupNames.secret)}, async ({ page }) => {
  const notes = await page.popup(() => page.getByRole('button', { name: 'Open notes' }).click())
  await notes.getByLabel('Note').fill(secret('password'))
})

test(${JSON.stringify(popupNames.goto)}, async ({ page }) => {
  const notes = await page.popup(() => page.getByRole('button', { name: 'Open notes' }).click())
  await notes.goto('https://example.test/')
})
`

test('page.popup() gives a test the windows an Electron app opens, from its document or its main process, and closes them', { timeout: 240_000, skip: unverified }, async (t) => {
  assert.ok(existsSync(electronBinary), missingBinary)
  const root = await writeProject(t, { 'retest.config.ts': popupConfig, 'tests/windows.retest.ts': popupTests })
  const started = await startRun(t, { cwd: root, browser: false, files: [], env: { RETEST_ELECTRON_POPUP_PASSWORD: popupPassword }, timeouts: budgets({ action: 5000, assertion: 3000, test: 30_000 }) })
  const run = await readFinishedRun(started)
  assertStdoutIsEvents(run)
  const outcome = (name: string): readonly [string, string | null, string | null] => [testNamed(run, name).status, testNamed(run, name).failure?.class ?? null, testNamed(run, name).failure?.message ?? null]
  const outcomes = Object.fromEntries(Object.values(popupNames).map((name) => [name, outcome(name).slice(0, 2)]))
  assert.deepEqual(
    outcomes,
    {
      [popupNames.opened]: ['passed', null],
      [popupNames.linked]: ['passed', null],
      [popupNames.main]: ['passed', null],
      [popupNames.failed]: ['failed', 'check_failed'],
      [popupNames.unwaited]: ['passed', null],
      [popupNames.early]: ['passed', null],
      [popupNames.secret]: ['failed', 'not_actionable'],
      [popupNames.goto]: ['failed', 'not_actionable'],
    },
    JSON.stringify(Object.fromEntries(Object.values(popupNames).map((name) => [name, outcome(name)])), null, 2),
  )
  assert.equal(run.exit.code, 1, run.stderr)
  const scoped = <T extends { testId: string }>(events: readonly T[], name: string): T[] => events.filter((event) => event.testId === testNamed(run, name).testId)

  const opened = testNamed(run, popupNames.opened)
  assert.deepEqual(
    scoped(eventsOf(run.events, 'popup.opened'), opened.name).map((event) => [event.session, event.popup, event.popupSessionId, event.url, event.title]),
    [
      ['desktop', 'desktop/popup-1', `${opened.attemptId}:desktop/popup-1`, addressOf('notes.html'), 'Notes'],
      ['desktop/popup-1', 'desktop/popup-1/popup-1', `${opened.attemptId}:desktop/popup-1/popup-1`, addressOf('help.html'), 'Help'],
    ],
  )
  assert.deepEqual(
    scoped(eventsOf(run.events, 'action.completed'), opened.name).map((event) => [event.session, event.command]),
    [
      ['desktop', 'click'],
      ['desktop/popup-1', 'fill'],
      ['desktop/popup-1', 'click'],
      ['desktop/popup-1', 'click'],
      ['desktop/popup-1/popup-1', 'close'],
      ['desktop/popup-1', 'close'],
    ],
  )
  assert.deepEqual(scoped(eventsOf(run.events, 'popup.closed'), opened.name), [])
  const notCaptured = { state: 'unavailable', reason: 'popups are not captured' }
  const popupDiagnostics = (opened.diagnostics ?? []).filter((summary) => !summary.sessionId.endsWith(':desktop'))
  assert.deepEqual(
    popupDiagnostics.map((summary) => [summary.sessionId.slice(summary.sessionId.indexOf(':') + 1), summary.console, summary.network]),
    [
      ['desktop/popup-1', notCaptured, notCaptured],
      ['desktop/popup-1/popup-1', notCaptured, notCaptured],
    ],
  )

  const main = testNamed(run, popupNames.main)
  const [settings] = scoped(eventsOf(run.events, 'popup.opened'), main.name)
  assert.deepEqual([settings?.session, settings?.popup, settings?.url, settings?.title], ['desktop', 'desktop/popup-1', addressOf('settings.html'), 'Settings'])
  assert.deepEqual(scoped(eventsOf(run.events, 'dialog'), main.name).map((event) => [event.session, event.dialog, event.message, event.answer, event.by]), [['desktop/popup-1', 'confirm', 'Reset settings?', 'accepted', 'test']])
  assert.equal(scoped(eventsOf(run.events, 'popup.opened'), main.name).length, 1)

  const failed = testNamed(run, popupNames.failed)
  assert.deepEqual(scoped(eventsOf(run.events, 'assertion.failed'), failed.name).map((event) => [event.session, event.matcher]), [['desktop/popup-1', 'toHaveText']])
  const pictured = scoped(eventsOf(run.events, 'evidence.captured'), failed.name)
  assert.deepEqual(pictured.map((event) => event.session).sort(), ['desktop', 'desktop/popup-1'])
  for (const picture of pictured) assert.deepEqual([...readFileSync(join(run.output, picture.path)).subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47], picture.path)

  for (const name of [popupNames.unwaited, popupNames.early]) {
    const popups = scoped(eventsOf(run.events, 'popup.opened'), name)
    assert.deepEqual(popups.map((event) => [event.popup, event.title]), [['desktop/popup-1', name === popupNames.unwaited ? 'Help' : 'Notes']], name)
  }

  assert.match(testNamed(run, popupNames.secret).failure?.message ?? '', /^Refused: R1 secret-stays-out\nRetest did not type the secret "password": the window has not opened a web address yet, and in an Electron app it may be typed only on an origin secretOrigins lists for it/)
  assert.deepEqual(filesHolding(run.output, popupPassword), [])
  assert.match(testNamed(run, popupNames.goto).failure?.message ?? '', /^Could not open https:\/\/example\.test\/: net::ERR_NAME_NOT_RESOLVED/)

  const records = windowsRecordsFor(run, 'desktop')
  assert.equal(records.length, Object.keys(popupNames).length)
  const windowsOf = (index: number) => records[index]?.windows.map(({ window, reachable, opener, page: name }) => ({ window, reachable, ...(opener === undefined ? {} : { opener }), ...(name === undefined ? {} : { page: name }) }))
  assert.deepEqual(windowsOf(0), [
    { window: 1, reachable: true },
    { window: 2, reachable: true, opener: 1, page: 'desktop/popup-1' },
    { window: 3, reachable: true, opener: 2, page: 'desktop/popup-1/popup-1' },
  ])
  assert.deepEqual(windowsOf(2), [
    { window: 1, reachable: true },
    { window: 2, reachable: true, page: 'desktop/popup-1' },
    { window: 3, reachable: false, opener: 1 },
  ])
  const unordered = (index: number) => {
    const [first, ...rest] = windowsOf(index) ?? []
    const facts = rest.map(({ reachable, opener, page: name }) => JSON.stringify({ reachable, ...(opener === undefined ? {} : { opener }), ...(name === undefined ? {} : { page: name }) }))
    return { first, numbers: rest.map(({ window }) => window).sort((left, right) => left - right), rest: facts.sort() }
  }
  assert.deepEqual(unordered(4), {
    first: { window: 1, reachable: true },
    numbers: [2, 3, 4],
    rest: [{ reachable: false }, { reachable: false, opener: 1 }, { reachable: true, opener: 1, page: 'desktop/popup-1' }].map((facts) => JSON.stringify(facts)).sort(),
  })
  assert.deepEqual(unordered(5), {
    first: { window: 1, reachable: true },
    numbers: [2, 3],
    rest: [{ reachable: false }, { reachable: true, opener: 1, page: 'desktop/popup-1' }].map((facts) => JSON.stringify(facts)).sort(),
  })
  for (const record of records) {
    for (const window of record.windows) if (window.page !== undefined) assert.notEqual(window.closedMs, undefined)
  }
  const log = readFileSync(join(run.output, targetBrowserLogFile(variantKey({ desktop: 'electron' }))), 'utf8')
  assert.match(log, /\[retest\] the app opened window 2, from window 1; a test reaches it only through page\.popup\(\)/)
  assert.match(log, /\[retest\] the app opened window 2, from its main process; a test reaches it only through page\.popup\(\)/)
  assert.match(log, /\[retest\] window 2 is the test's page desktop\/popup-1/)

  for (const { pid } of eventsOf(run.events, 'browser.started')) {
    assert.throws(() => process.kill(pid, 0), (error: unknown) => error instanceof Error && 'code' in error && error.code === 'ESRCH')
  }
  assert.equal(processesNaming(windowsFixtureApp), '')
  await assertReleased(started.retest, run.events, started.output)
})

// Part 2: Electron downloads.

const downloadsFixtureApp = join(repositoryRoot, 'fixtures/electron-downloads')
const csv = 'id,title\nt1,Release checklist\nt2,Write notes\n'
const downloadToken = 'tok-electron-download-3b9e71c4'
const downloadId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(\.crdownload)?$/

async function fileServer(t: TestContext): Promise<string> {
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
    const attachment = (name: string, type: string) => ({ 'content-type': type, 'content-disposition': `attachment; filename="${name}"` })
    if (path === '/files/tasks.csv') return void response.writeHead(200, attachment('retest-electron-tasks.csv', 'text/csv')).end(csv)
    if (path === '/files/session.csv') return void response.writeHead(200, attachment('retest-electron-session.csv', 'text/csv')).end(csv)
    if (path === '/files/key.txt') return void response.writeHead(200, attachment('retest-electron-key.txt', 'text/plain')).end(`key ${downloadToken}\n`)
    if (path === '/files/slow.csv') {
      response.writeHead(200, { ...attachment('retest-electron-slow.csv', 'text/csv'), 'content-length': '100000' })
      response.write('x'.repeat(1000))
      return
    }
    response.writeHead(404).end()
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

const downloadNames = {
  link: 'keeps a download a link in the window starts, and gives its path and a copy',
  forWindow: "keeps a download the app's main process starts for the window",
  savePath: "keeps a download in the run folder when the app's handler gives it a path of the app's own",
  saveDialog: "keeps a download when the app's handler asks for a save dialog, and shows none",
  cancel: "a download the app's handler cancels fails path() as stopped, saying the app can cancel one",
  prevent: "a download the app's handler prevents fails path() as stopped",
  pause: "a download the app's handler pauses is not saved in time, and path() says the app can pause one",
  session: 'a download the main process starts for no window is told of to nobody, and page.download() says why it may be',
  secret: 'a download that holds the value of a secret is not kept',
  partition: 'a window in a session of its own is refused page.download() by name',
} as const

const downloadConfig = (files: string, saveDir: string): string => `import { defineConfig, electron, env } from '@rehearsal-labs/retest'

export default defineConfig({
  apps: {
    desk: electron({ executablePath: ${JSON.stringify(electronBinary)}, appPath: ${JSON.stringify(downloadsFixtureApp)}, args: [${JSON.stringify(`--files=${files}`)}, ${JSON.stringify(`--save-dir=${saveDir}`)}] }),
    parted: electron({ executablePath: ${JSON.stringify(electronBinary)}, appPath: ${JSON.stringify(downloadsFixtureApp)}, args: [${JSON.stringify(`--files=${files}`)}, '--partition=retest-downloads'] }),
  },
  secrets: { token: env('RETEST_ELECTRON_DOWNLOAD_TOKEN') },
})
`

const downloadTests = `import { readFile } from 'node:fs/promises'
import { expect, test } from '@rehearsal-labs/retest'

const csv = ${JSON.stringify(csv)}

async function handled(desk, handling) {
  await desk.getByTestId('handle-' + handling).click()
  await expect(desk.getByTestId('handling')).toHaveText(handling)
}

test(${JSON.stringify(downloadNames.link)}, { apps: ['desk'] }, async ({ desk }) => {
  const download = await desk.download(() => desk.getByRole('link', { name: 'Export CSV' }).click())
  expect(download.suggestedFilename).toBe('retest-electron-tasks.csv')
  expect(await readFile(await download.path(), 'utf8')).toBe(csv)
  await download.saveAs('../out/tasks.csv')
  expect(await readFile(new URL('../out/tasks.csv', import.meta.url), 'utf8')).toBe(csv)
})

test(${JSON.stringify(downloadNames.forWindow)}, { apps: ['desk'] }, async ({ desk }) => {
  const download = await desk.download(() => desk.getByRole('button', { name: 'Download for the window' }).click())
  expect(download.suggestedFilename).toBe('retest-electron-tasks.csv')
  expect(await readFile(await download.path(), 'utf8')).toBe(csv)
})

test(${JSON.stringify(downloadNames.savePath)}, { apps: ['desk'] }, async ({ desk }) => {
  await handled(desk, 'save-path')
  const download = await desk.download(() => desk.getByTestId('export-csv').click())
  expect(await readFile(await download.path(), 'utf8')).toBe(csv)
})

test(${JSON.stringify(downloadNames.saveDialog)}, { apps: ['desk'] }, async ({ desk }) => {
  await handled(desk, 'save-dialog')
  const download = await desk.download(() => desk.getByTestId('export-csv').click())
  expect(await readFile(await download.path(), 'utf8')).toBe(csv)
})

test(${JSON.stringify(downloadNames.cancel)}, { apps: ['desk'] }, async ({ desk }) => {
  await handled(desk, 'cancel')
  const download = await desk.download(() => desk.getByTestId('export-csv').click())
  await download.path()
})

test(${JSON.stringify(downloadNames.prevent)}, { apps: ['desk'] }, async ({ desk }) => {
  await handled(desk, 'prevent')
  const download = await desk.download(() => desk.getByTestId('export-csv').click())
  await download.path()
})

test(${JSON.stringify(downloadNames.pause)}, { apps: ['desk'] }, async ({ desk }) => {
  await handled(desk, 'pause')
  const download = await desk.download(() => desk.getByTestId('export-slow').click())
  expect(download.suggestedFilename).toBe('retest-electron-slow.csv')
  await download.path({ timeout: 1500 })
})

test(${JSON.stringify(downloadNames.session)}, { apps: ['desk'] }, async ({ desk }) => {
  await desk.download(() => desk.getByRole('button', { name: 'Download for no window' }).click(), { timeout: 1500 })
})

test(${JSON.stringify(downloadNames.secret)}, { apps: ['desk'] }, async ({ desk }) => {
  const download = await desk.download(() => desk.getByTestId('export-key').click())
  await download.path()
})

test(${JSON.stringify(downloadNames.partition)}, { apps: ['parted'] }, async ({ parted }) => {
  await parted.download(() => parted.getByTestId('export-csv').hover())
})
`

test("an Electron window's downloads are kept in the run folder, and what the app's own handler did to one is reported, never guessed", { timeout: 240_000, skip: unverified }, async (t) => {
  assert.ok(existsSync(electronBinary), missingBinary)
  const files = await fileServer(t)
  const saveDir = join(await scratchFolder(t, 'retest-electron-saves-'), 'saves')
  mkdirSync(saveDir)
  const root = await writeProject(t, { 'retest.config.ts': downloadConfig(files, saveDir), 'tests/downloads.retest.ts': downloadTests })
  const run = await runProject(t, root, { env: { RETEST_ELECTRON_DOWNLOAD_TOKEN: downloadToken }, timeouts: budgets() })

  const outcome = (name: string): readonly [string, string | null] => {
    const result = testNamed(run, name)
    return [result.status, result.failure?.class ?? null]
  }
  assert.deepEqual(Object.fromEntries(Object.values(downloadNames).map((name) => [name, outcome(name)])), {
    [downloadNames.link]: ['passed', null],
    [downloadNames.forWindow]: ['passed', null],
    [downloadNames.savePath]: ['passed', null],
    [downloadNames.saveDialog]: ['passed', null],
    [downloadNames.cancel]: ['failed', 'not_actionable'],
    [downloadNames.prevent]: ['failed', 'not_actionable'],
    [downloadNames.pause]: ['failed', 'timeout'],
    [downloadNames.session]: ['failed', 'timeout'],
    [downloadNames.secret]: ['error', 'unsupported'],
    [downloadNames.partition]: ['error', 'unsupported'],
  }, `${run.stdout}\n${run.stderr}`)
  assert.equal(run.exit.code, 1, run.stderr)
  assert.equal(readFileSync(join(root, 'out', 'tasks.csv'), 'utf8'), csv)

  const downloads = eventsOf(run.events, 'download')
  const downloadOf = (name: string) => {
    const { testId } = testNamed(run, name)
    return downloads.filter((event) => event.testId === testId)
  }
  for (const name of [downloadNames.link, downloadNames.forWindow, downloadNames.savePath, downloadNames.saveDialog]) {
    const [kept, ...others] = downloadOf(name)
    assert.ok(kept !== undefined && others.length === 0, JSON.stringify(downloadOf(name)))
    assert.deepEqual([kept.state, kept.suggestedFilename, kept.url, kept.size, kept.awaited, kept.startedIn], ['completed', 'retest-electron-tasks.csv', `${files}/files/tasks.csv`, Buffer.byteLength(csv), true, undefined])
    assert.match(kept.path ?? '', /^artifacts\/[a-z0-9]+\/desk-[a-z0-9]+\/downloads\/retest-electron-tasks\.csv$/)
    assert.equal(readFileSync(join(run.output, kept.path ?? ''), 'utf8'), csv)
  }

  const log = readFileSync(join(run.output, targetBrowserLogFile(variantKey({ desk: 'electron' }))), 'utf8')
  for (const handling of ['save-path', 'save-dialog', 'cancel', 'prevent', 'pause']) assert.match(log, new RegExp(`^will-download retest-electron-(tasks|slow)\\.csv: ${handling}$`, 'm'))
  assert.ok(log.includes(`\ndone retest-electron-tasks.csv: completed, save path ${JSON.stringify(join(saveDir, 'retest-electron-tasks.csv'))}\n`), log)
  assert.deepEqual(readdirSync(saveDir), [])

  const stopped = 'The browser stopped the download of retest-electron-tasks.csv, and says neither why nor how much of it had arrived. Retest saved nothing.'
  for (const name of [downloadNames.cancel, downloadNames.prevent]) {
    assert.equal(testNamed(run, name).failure?.message, stopped)
    assert.deepEqual(downloadOf(name).map((event) => [event.state, event.receivedBytes, event.failure?.class]), [['canceled', undefined, 'not_actionable']])
  }
  assert.equal([...log.matchAll(/^done retest-electron-tasks\.csv: cancelled, save path ""$/gm)].length, 2)

  assert.match(
    testNamed(run, downloadNames.pause).failure?.message ?? '',
    /^The download of retest-electron-slow\.csv was not saved within 1500 ms, and the browser does not say how much of it had arrived\. The Electron app's main process can pause a download in its will-download handler, and Retest cannot see whether it did\.$/,
  )
  assert.deepEqual(downloadOf(downloadNames.pause).map((event) => [event.state, event.totalBytes]), [['unfinished', undefined]])

  assert.equal(
    testNamed(run, downloadNames.session).failure?.message,
    "No download began within 1500 ms of page.download(). Check that its action starts one, as a link to a file does. A download the Electron app's main process starts with session.downloadURL() belongs to no window, and Chromium tells Retest nothing of it.",
  )
  assert.deepEqual(downloadOf(downloadNames.session), [])
  assert.match(log, /^done retest-electron-session\.csv: completed, save path ""$/m)
  const unseen = windowsRecordsFor(run, 'desk').flatMap((record) => (record.notes ?? []).filter((note) => note.includes('session.downloadURL()')))
  assert.equal(unseen.length, 0)

  assert.equal(testNamed(run, downloadNames.secret).failure?.message, 'Retest did not keep the download of retest-electron-key.txt: it holds the value of a secret, and a secret never reaches a file of the run. Retest removed the file.')
  assert.deepEqual(downloadOf(downloadNames.secret).map((event) => [event.state, event.path, event.failure?.class]), [['withheld', undefined, 'unsupported']])
  assert.deepEqual(filesHolding(run.output, downloadToken), [])

  assert.equal(
    testNamed(run, downloadNames.partition).failure?.message,
    "Not supported: downloads\nThe Playwright driver on an Electron app cannot save the downloads of the first window of the Electron app parted, which is in a session of its own, as a partition makes, since Retest sets where downloads go only in the app's default session.\nRun this test on a target whose driver can save downloads.",
  )
  const [parted] = windowsRecordsFor(run, 'parted')
  assert.deepEqual(parted?.notes?.filter((note) => note.includes('session')), ["the first window is not in the app's default session, so Retest neither saves nor refuses its downloads: they go the app's own way"])

  const left = readdirSync(run.output, { recursive: true, encoding: 'utf8' }).filter((path) => path.includes('/downloads/') && downloadId.test(path.split('/').at(-1) ?? ''))
  assert.deepEqual(left, [])
})

test("a window given no downloads folder refuses every download, whatever the app's handler asks", { timeout: 60_000, skip: unverified }, async (t) => {
  assert.ok(existsSync(electronBinary), missingBinary)
  const files = await fileServer(t)
  const folder = await scratchFolder(t, 'retest-electron-refused-')
  const saveDir = join(folder, 'saves')
  mkdirSync(saveDir)
  const logFile = join(folder, 'electron.log')
  const options = { executablePath: electronBinary, appPath: downloadsFixtureApp, args: [`--files=${files}`, `--save-dir=${saveDir}`], windowsFile: join(folder, 'windows.json'), logFile, app: 'desk', target: 'electron', launch: 1 }
  const app = await launchElectron(options, defaultTimeouts.setup)
  t.after(() => app.close(defaultTimeouts.cleanup))
  const page = await app.newPage({}, defaultTimeouts.setup)
  assert.equal(page.files?.onDownload, undefined)
  assert.equal(page.files?.downloadsRefused, undefined)
  assertOk(await click(page, 'handle-save-path'))
  await observeUntil(page, 'handling', (observation) => observation.text === 'save-path')
  assertOk(await click(page, 'export-csv'))
  await waitFor('the app to hear how its download ended', () => readFileSync(logFile, 'utf8').includes('done retest-electron-tasks.csv'))
  assert.match(readFileSync(logFile, 'utf8'), /^done retest-electron-tasks\.csv: completed, save path /m)
  assert.deepEqual(readdirSync(saveDir), [])
})

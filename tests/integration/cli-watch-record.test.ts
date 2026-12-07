import type { ServerResponse } from 'node:http'
import type { RetestEvent } from '../../src/protocol/events.ts'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, statSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { test } from 'node:test'
import { retestEventSchema } from '../../src/protocol/events.ts'
import { browserPath, openApp } from './browser-harness.ts'
import {
  assertReleased,
  budgets,
  completeLines,
  configSource,
  environmentOutsideJob,
  eventsOf,
  parseLine,
  RetestProcess,
  runProgram,
  runProject,
  scratchFolder,
  sourceCommand,
  testNamed,
  waitFor,
  writeProject,
} from './cli-harness.ts'

function taskTest(name: string, expected: string): string {
  return `import { expect, test } from '@rehearsal-labs/retest'

test(${JSON.stringify(name)}, async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('task-title').fill('Release checklist')
  await page.getByTestId('save-task').click()
  await expect(page.getByTestId('saved-task')).toHaveText(${JSON.stringify(expected)})
})
`
}

async function assertNoLeftoverBrowsers(tmp: string): Promise<void> {
  if (process.platform === 'win32') return
  const check = await runProgram('pgrep', ['-f', tmp], process.cwd())
  assert.equal(check.stdout.trim(), '', `pgrep found leftover processes for ${tmp}: ${check.stdout}`)
  assert.equal(check.code, 1)
}

function parsePrintedEvents(stdout: string): RetestEvent[] {
  return completeLines(stdout).map((line, index) => parseLine(retestEventSchema, line, `stdout line ${index + 1}`))
}

async function spawnPipedWatch(
  t: { after: (fn: () => void | Promise<void>) => void },
  cwd: string,
  args: readonly string[],
) {
  const tmp = join(await scratchFolder(t as Parameters<typeof scratchFolder>[0]), 'tmp')
  await mkdir(tmp, { recursive: true })
  const [executable = process.execPath, ...leading] = sourceCommand
  const child = spawn(executable, [...leading, ...args], {
    cwd,
    env: { ...environmentOutsideJob(), TMPDIR: tmp, ...(process.platform === 'win32' ? { TEMP: tmp, TMP: tmp } : {}) },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk })
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk })
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.on('close', (code, signal) => resolve({ code, signal }))
  })
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') })
  return {
    child,
    tmp,
    exited,
    stdout: () => stdout,
    stderr: () => stderr,
  }
}

test('watch mode keeps the first chosen tests and --grep on reruns, skips config edits, and stops cleanly on Ctrl+C', { timeout: 90_000 }, async (t) => {
  const app = await openApp(t)
  const initialConfig = configSource(`{ apps: { web: chromium({ executablePath: ${JSON.stringify(browserPath())}, baseUrl: ${JSON.stringify(app.url)} }) } }`)
  const root = await writeProject(t, {
    'retest.config.ts': initialConfig,
    'tests/first.retest.ts': taskTest('first saves a task', 'Release checklist'),
    'tests/second.retest.ts': taskTest('second saves a task', 'Release checklist'),
  })

  const retest = await RetestProcess.start(t, {
    cwd: root,
    args: ['run', '--watch', '--grep', 'second saves', '--reporter', 'jsonl', '--timeouts', budgets({ assertion: 500 })],
  })

  const firstEnd = await retest.waitForEvent('run.finished')
  assert.equal(firstEnd.exitCode, 0)
  await waitFor('watch waiting prompt after first run', () => retest.stderr.includes('Watching for changes. Stop with Ctrl+C.'))
  assert.equal(retest.stderr.includes('Press q'), false)

  // Editing tests/first.retest.ts (which does not match --grep) still runs the first chosen tests with --grep.
  await writeFile(join(root, 'tests/first.retest.ts'), taskTest('first edited', 'Release checklist'))
  const secondEnd = await retest.waitForEvent('run.finished', (event) => event.runId !== firstEnd.runId)
  assert.equal(secondEnd.exitCode, 0)
  await waitFor('watch prompt after second run', () => retest.stderr.split('Watching for changes. Stop with Ctrl+C.').length >= 3)
  assert.match(retest.stderr, /Changed tests\/first\.retest\.ts\. Running the chosen tests again\./)

  // Editing retest.config.ts prints a notice and does not run.
  await writeFile(join(root, 'retest.config.ts'), `${initialConfig}\n// edited\n`)
  await waitFor('config changed notice', () => retest.stderr.includes('retest.config.ts changed. Press Ctrl+C, then run retest run --watch again to use the new config.'))
  await new Promise((r) => setTimeout(r, 250))
  assert.equal(eventsOf(parsePrintedEvents(retest.stdout), 'run.started').length, 2)

  // Editing tests/second.retest.ts triggers a third run that fails.
  await writeFile(join(root, 'tests/second.retest.ts'), taskTest('second saves a task', 'Wrong title'))
  const thirdEnd = await retest.waitForEvent('run.finished', (event) => event.runId !== firstEnd.runId && event.runId !== secondEnd.runId)
  assert.equal(thirdEnd.exitCode, 1)

  const events = parsePrintedEvents(retest.stdout)
  const started = eventsOf(events, 'run.started')
  assert.equal(started.length, 3)
  assert.deepEqual(started[0]?.files, ['tests/first.retest.ts', 'tests/second.retest.ts'])
  assert.deepEqual(started[1]?.files, ['tests/first.retest.ts', 'tests/second.retest.ts'])
  assert.deepEqual(started[2]?.files, ['tests/first.retest.ts', 'tests/second.retest.ts'])
  const secondRunTests = eventsOf(events, 'test.finished').filter((event) => event.runId === secondEnd.runId)
  assert.deepEqual(secondRunTests.map((event) => [event.testId, event.status]), [['tests/second.retest.ts > second saves a task', 'passed']])

  retest.signal('SIGINT')
  const exit = await retest.exited
  assert.deepEqual(exit, { code: 130, signal: null })
  await assertReleased(retest, events)
  await assertNoLeftoverBrowsers(retest.tmp)
})

test('watch mode ignores a file written during every run after two runs and exits with the run code on q', { timeout: 90_000 }, async (t) => {
  const heldResponses: ServerResponse[] = []
  let slowHit: (() => void) | undefined
  const slowReached = new Promise<void>((resolve) => { slowHit = resolve })
  let logFile: string | undefined

  const server = createServer((req, res) => {
    if (req.url === '/slow') {
      heldResponses.push(res)
      res.writeHead(200, { 'content-type': 'text/html' })
      res.write('<html><body>loading')
      slowHit?.()
      return
    }
    if (logFile !== undefined) appendFileSync(logFile, `${Date.now()}\n`)
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end('<html><body><div data-testid="status">broken</div></body></html>')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address !== null && typeof address !== 'string')
  const url = `http://127.0.0.1:${address.port}`
  t.after(async () => {
    for (const res of heldResponses) res.destroy()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  // Part 1: app writes app.log during every run; after two runs watch ignores app.log, and q after failed run exits 1.
  const loopRoot = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: chromium({ executablePath: ${JSON.stringify(browserPath())}, baseUrl: ${JSON.stringify(url)} }) } }`),
    'tests/fail.retest.ts': `import { expect, test } from '@rehearsal-labs/retest'

test('checks status', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('status')).toHaveText('ok')
})
`,
  })
  logFile = join(loopRoot, 'app.log')
  const failedWatch = await spawnPipedWatch(t, loopRoot, ['run', '--watch', '--reporter', 'jsonl', '--timeouts', budgets({ assertion: 400 })])

  await waitFor(
    'app.log ignored notice',
    () => failedWatch.stderr().includes('app.log changes during every run, so watch ignores it now.'),
    30_000,
  )
  await new Promise((r) => setTimeout(r, 300))
  const loopFinished = eventsOf(parsePrintedEvents(failedWatch.stdout()), 'run.finished')
  assert.equal(loopFinished.length, 2, `expected 2 runs before app.log was ignored, saw ${loopFinished.length}`)
  assert.equal(loopFinished[1]?.exitCode, 1)

  failedWatch.child.stdin.write('q')
  assert.deepEqual(await failedWatch.exited, { code: 1, signal: null })
  await assertNoLeftoverBrowsers(failedWatch.tmp)

  // Part 2: pressing q during an active run interrupts it and exits 130.
  const slowRoot = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: chromium({ executablePath: ${JSON.stringify(browserPath())}, baseUrl: ${JSON.stringify(url)} }) } }`),
    'tests/slow.retest.ts': `import { test } from '@rehearsal-labs/retest'

test('waits on slow page', async ({ page }) => {
  await page.goto('/slow')
})
`,
  })
  const slowWatch = await spawnPipedWatch(t, slowRoot, ['run', '--watch', '--reporter', 'jsonl', '--timeouts', budgets()])
  await slowReached
  slowWatch.child.stdin.write('q')
  assert.deepEqual(await slowWatch.exited, { code: 130, signal: null })
  const slowFinished = eventsOf(parsePrintedEvents(slowWatch.stdout()), 'run.finished')
  assert.equal(slowFinished.length, 1)
  assert.equal(slowFinished[0]?.exitCode, 130)
  assert.equal(slowFinished[0]?.status, 'interrupted')
  await assertNoLeftoverBrowsers(slowWatch.tmp)
})

test('--record keeps excluded apps off, refuses off when required is true, and controls retention', { timeout: 90_000 }, async (t) => {
  const app = await openApp(t)
  const suiteSource = `import { expect, test } from '@rehearsal-labs/retest'

test('passes', async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('task-title').fill('Release checklist')
  await page.getByTestId('save-task').click()
  await expect(page.getByTestId('saved-task')).toHaveText('Release checklist')
})

test('fails', async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('task-title').fill('Release checklist')
  await page.getByTestId('save-task').click()
  await expect(page.getByTestId('saved-task')).toHaveText('Wrong title')
})
`
  const target = `chromium({ executablePath: ${JSON.stringify(browserPath())}, baseUrl: ${JSON.stringify(app.url)} })`
  const shortBudgets = budgets({ assertion: 500 })

  // Config has recording turned off; --record on-failure keeps only failed test recordings.
  const offRoot = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: ${target} }, recording: { record: false, fps: 10, size: { width: 320, height: 240 } } }`),
    'tests/pair.retest.ts': suiteSource,
  })
  const onFailure = await runProject(t, offRoot, { args: ['--record', 'on-failure'], timeouts: shortBudgets })
  assert.equal(onFailure.exit.code, 1)
  const passed = testNamed(onFailure, 'passes')
  const failed = testNamed(onFailure, 'fails')
  assert.equal(passed.status, 'passed')
  assert.equal(failed.status, 'failed')
  const passedRec = passed.recordings?.[0]
  const failedRec = failed.recordings?.[0]
  assert.ok(passedRec?.path !== undefined && passedRec.removed === 'passed_attempt_recording')
  assert.equal(existsSync(join(onFailure.output, passedRec.path)), false, 'passed test leaves no recording file')
  assert.ok(failedRec?.path !== undefined && failedRec.removed === undefined)
  assert.equal(existsSync(join(onFailure.output, failedRec.path)), true, 'failed test leaves a recording file')
  assert.ok(statSync(join(onFailure.output, failedRec.path)).size > 0)

  // Config excludes admin (apps: { admin: false }); neither --record on nor --record on-failure records admin.
  const excludedRoot = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: ${target}, admin: ${target} }, defaultApp: 'web', recording: { record: true, apps: { admin: false }, fps: 10, size: { width: 320, height: 240 } } }`),
    'tests/both.retest.ts': `import { expect, test } from '@rehearsal-labs/retest'

test('uses web and admin', { apps: ['web', 'admin'] }, async ({ web, admin }) => {
  await web.goto('/')
  await admin.goto('/')
  await expect(web.getByTestId('save-task')).toBeVisible()
  await expect(admin.getByTestId('saved-task')).toHaveText('Wrong title')
})
`,
  })
  for (const mode of ['on', 'on-failure'] as const) {
    const run = await runProject(t, excludedRoot, { args: ['--record', mode], timeouts: shortBudgets })
    assert.equal(run.exit.code, 1)
    const started = eventsOf(run.events, 'recording.started')
    assert.deepEqual(started.map((event) => event.session), ['web'], `--record ${mode} must not record admin`)
    const recordings = testNamed(run, 'uses web and admin').recordings ?? []
    assert.deepEqual(recordings.map((rec) => rec.app), ['web'])
    assert.ok(recordings[0]?.path !== undefined && existsSync(join(run.output, recordings[0].path)))
  }

  // Config has recording on with required: false -> --record off records nothing.
  const onRoot = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: ${target} }, recording: { record: true, keep: 'all', fps: 10, size: { width: 320, height: 240 } } }`),
    'tests/pair.retest.ts': suiteSource,
  })
  const turnedOff = await runProject(t, onRoot, { args: ['--record', 'off'], timeouts: shortBudgets })
  assert.equal(turnedOff.exit.code, 1)
  assert.equal(turnedOff.events.some((event) => event.type.startsWith('media.') || event.type.startsWith('recording.')), false)
  assert.equal(testNamed(turnedOff, 'passes').recordings, undefined)
  assert.equal(testNamed(turnedOff, 'fails').recordings, undefined)

  // Config has required: true -> --record off is refused with exit 2.
  const requiredRoot = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: ${target} }, recording: { record: true, required: true } }`),
    'tests/pair.retest.ts': suiteSource,
  })
  const refused = await RetestProcess.start(t, { cwd: requiredRoot, args: ['run', '--record', 'off'] })
  assert.deepEqual(await refused.exited, { code: 2, signal: null })
  assert.match(refused.stderr, /--record off/)
  assert.match(refused.stderr, /recording\.required: true/)
})

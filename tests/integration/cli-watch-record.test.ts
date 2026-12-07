import type { RetestEvent } from '../../src/protocol/events.ts'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { retestEventSchema } from '../../src/protocol/events.ts'
import { browserPath, openApp } from './browser-harness.ts'
import {
  assertReleased,
  budgets,
  completeLines,
  configSource,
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

test('watch mode reruns a changed test file, reruns last chosen tests on another file change, and stops cleanly on Ctrl+C with no leftover browser', { timeout: 90_000 }, async (t) => {
  const app = await openApp(t)
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: chromium({ executablePath: ${JSON.stringify(browserPath())}, baseUrl: ${JSON.stringify(app.url)} }) } }`),
    'tests/first.retest.ts': taskTest('first saves a task', 'Release checklist'),
    'tests/second.retest.ts': taskTest('second saves a task', 'Release checklist'),
    'src/note.txt': 'initial\n',
  })

  const retest = await RetestProcess.start(t, {
    cwd: root,
    args: ['run', '--watch', '--reporter', 'jsonl', '--timeouts', budgets({ assertion: 500 })],
  })

  const firstEnd = await retest.waitForEvent('run.finished')
  assert.equal(firstEnd.exitCode, 0)
  await waitFor('watch waiting prompt after first run', () => retest.stderr.includes('Watching for changes. Press q or Ctrl+C to stop.'))

  // Change one test file so it fails, and verify the second run runs only that file and reports its failure.
  await writeFile(join(root, 'tests/first.retest.ts'), taskTest('first after edit', 'Wrong title'))
  const secondEnd = await retest.waitForEvent('run.finished', (event) => event.runId !== firstEnd.runId)
  assert.equal(secondEnd.exitCode, 1)
  await waitFor('watch waiting prompt after second run', () => retest.stderr.split('Watching for changes. Press q or Ctrl+C to stop.').length >= 3)

  // Change a non-test file under the project and verify the third run reruns the last chosen tests (tests/first.retest.ts).
  await writeFile(join(root, 'src/note.txt'), 'changed\n')
  const thirdEnd = await retest.waitForEvent('run.finished', (event) => event.runId !== firstEnd.runId && event.runId !== secondEnd.runId)
  assert.equal(thirdEnd.exitCode, 1)

  const events = parsePrintedEvents(retest.stdout)
  const started = eventsOf(events, 'run.started')
  assert.equal(started.length, 3)
  assert.deepEqual(started[0]?.files, ['tests/first.retest.ts', 'tests/second.retest.ts'])
  assert.deepEqual(started[1]?.files, ['tests/first.retest.ts'])
  assert.deepEqual(started[2]?.files, ['tests/first.retest.ts'])
  const secondRunTests = eventsOf(events, 'test.finished').filter((event) => event.runId === secondEnd.runId)
  assert.deepEqual(secondRunTests.map((event) => [event.testId, event.status]), [['tests/first.retest.ts > first after edit', 'failed']])

  retest.signal('SIGINT')
  const exit = await retest.exited
  assert.deepEqual(exit, { code: 130, signal: null })
  await assertReleased(retest, events)
  await assertNoLeftoverBrowsers(retest.tmp)
})

test('watch mode exits 0 cleanly on pressing q and leaves no leftover browser', { timeout: 60_000 }, async (t) => {
  const app = await openApp(t)
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: chromium({ executablePath: ${JSON.stringify(browserPath())}, baseUrl: ${JSON.stringify(app.url)} }) } }`),
    'tests/one.retest.ts': taskTest('saves a task', 'Release checklist'),
  })
  const tmp = join(await scratchFolder(t), 'tmp')
  await mkdir(tmp, { recursive: true })
  const [executable = process.execPath, ...leading] = sourceCommand
  const child = spawn(executable, [...leading, 'run', '--watch', '--reporter', 'jsonl', '--timeouts', budgets()], {
    cwd: root,
    env: { ...process.env, TMPDIR: tmp, ...(process.platform === 'win32' ? { TEMP: tmp, TMP: tmp } : {}) },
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

  await waitFor('watch mode ready for q', () => stderr.includes('Watching for changes. Press q or Ctrl+C to stop.'))
  child.stdin.write('q')
  const exit = await exited
  assert.deepEqual(exit, { code: 0, signal: null })
  const finished = eventsOf(parsePrintedEvents(stdout), 'run.finished')
  assert.equal(finished.length, 1)
  assert.equal(finished[0]?.exitCode, 0)
  await assertNoLeftoverBrowsers(tmp)
})

test('--record on-failure keeps a recording for a failed test and none for a passed test, and --record overrides the config', { timeout: 90_000 }, async (t) => {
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

  // Config has recording turned off; --record on-failure overrides it for this run.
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

  // --record on overrides recording: false and keeps recordings for both passed and failed tests.
  const alwaysOn = await runProject(t, offRoot, { args: ['--record', 'on'], timeouts: shortBudgets })
  assert.equal(alwaysOn.exit.code, 1)
  for (const name of ['passes', 'fails'] as const) {
    const rec = testNamed(alwaysOn, name).recordings?.[0]
    assert.ok(rec?.path !== undefined && rec.removed === undefined)
    assert.equal(existsSync(join(alwaysOn.output, rec.path)), true, `${name} keeps its recording with --record on`)
  }

  // Config has recording turned on; --record off overrides it and records nothing.
  const onRoot = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: ${target} }, recording: { record: true, keep: 'all', fps: 10, size: { width: 320, height: 240 } } }`),
    'tests/pair.retest.ts': suiteSource,
  })
  const turnedOff = await runProject(t, onRoot, { args: ['--record', 'off'], timeouts: shortBudgets })
  assert.equal(turnedOff.exit.code, 1)
  assert.equal(turnedOff.events.some((event) => event.type.startsWith('media.') || event.type.startsWith('recording.')), false)
  assert.equal(testNamed(turnedOff, 'passes').recordings, undefined)
  assert.equal(testNamed(turnedOff, 'fails').recordings, undefined)
})

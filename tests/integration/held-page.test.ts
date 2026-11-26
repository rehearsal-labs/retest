import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { browserPath, openApp } from './browser-harness.ts'
import { finishRun, startHost, writeProject } from './cli-harness.ts'

// A run of one test on real Chrome that keeps the page its failed test left, and lines of test code run on that page
// afterwards, from a host's own program that calls runFiles and runLine itself. The harness then checks that nothing the
// program started is left once it has ended: no browser process group, no profile, nothing in its temporary folder.

const tests = `import { expect, test } from '@rehearsal-labs/retest'

test('saves a task', async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('task-title').fill('Draft')
  await page.getByTestId('save-task').click()
  await expect(page.getByTestId('saved-task')).toHaveText('Release checklist', { timeout: 1000 }) // fails on purpose, well within the test's time
})
`

// The lines, in order: one that reads what the failed test left, three that act and check on that page, a check that
// fails, a line that checks the page over and over until the test's time limit stops it, and a check that the page still
// answers after that. A check that fails only ends with the test's time when its own time is cut to it, and which of
// the two clocks a check hears first is a race, so the stopped line's checks all pass. With 'release' the program
// releases the page and ends on its own; with 'exit' it exits without releasing it, since an open browser keeps a
// program running.
const host = `import { runFiles, runLine } from '@rehearsal-labs/retest/runner'

const [browserPath = '', baseUrl = '', ending = '', outputDir = ''] = process.argv.slice(2)
const say = (label: string, value: string[]) => process.stderr.write(label + ' ' + JSON.stringify(value) + '\\n')
const alive = (pid: number) => { try { process.kill(pid, 0); return 'alive' } catch { return 'gone' } }
const { result, held, notHeld } = await runFiles(
  {
    files: ['tests/held.retest.ts'],
    rootDir: process.cwd(),
    apps: { kind: 'browser', browserPath, baseUrl },
    timeouts: ${JSON.stringify({ ...defaultTimeouts, test: 6000 })},
    outputDir,
    headless: true,
    signal: new AbortController().signal,
    lastRunFile: false,
    keep: 'on-failure',
  },
  [],
)
say('result', [result.status, result.files[0]?.tests[0]?.failure?.class ?? '', String(result.complete)])
if (held === undefined) {
  say('not held', [notHeld])
  process.exit(3)
}
say('held', [held.app, alive(held.browser.pid)])
const lines = [
  "await expect(page.getByTestId('saved-task')).toHaveText('Draft')",
  "await page.getByTestId('task-title').fill('Release checklist')",
  "await page.getByTestId('save-task').click()",
  "await expect(page.getByTestId('saved-task')).toHaveText('Release checklist')",
  "await expect(page.getByTestId('saved-task')).toHaveText('Never saved', { timeout: 1000 })", // fails on purpose, well within the test's time
  "for (;;) await expect(page.getByTestId('saved-task')).toHaveText('Release checklist')",
  "await expect(page.getByTestId('saved-task')).toHaveText('Release checklist')",
]
for (const line of lines) {
  const answer = await runLine(held, line)
  const judged = answer.steps.map((step) => step.type === 'assertion.passed' ? step.judgedBy : '-')
  say('line', [answer.status, answer.failure?.class ?? '', answer.steps.map((step) => step.type).join(','), judged.join(','), answer.looks.length > 0 ? 'looked' : 'no look'])
}
say('still held', [String(held.connected), alive(held.browser.pid)])
if (ending === 'release') say('released', (await held.release()).map((failure) => failure.message))
else process.exit(0)
`

type Told = { label: string; value: string[] }

// What the program said on stderr, each a label and a list of words.
function told(stderr: string): Told[] {
  return stderr.split('\n').flatMap((text) => {
    const match = /^(result|not held|held|line|still held|released) (\[.*\])$/.exec(text)
    if (match?.[1] === undefined || match[2] === undefined) return []
    const parsed: unknown = JSON.parse(match[2])
    const words = Array.isArray(parsed) ? parsed.filter((each): each is string => typeof each === 'string') : []
    return [{ label: match[1], value: words }]
  })
}

function valuesOf(said: readonly Told[], label: string): string[][] {
  return said.filter((each) => each.label === label).map((each) => each.value)
}

async function runHeld(t: TestContext, ending: 'release' | 'exit'): Promise<Told[]> {
  const app = await openApp(t)
  const root = await writeProject(t, { 'package.json': '{ "type": "module" }\n', 'host.ts': host, 'tests/held.retest.ts': tests })
  const started = await startHost(t, { cwd: root, command: [process.execPath, '--conditions=retest-source', 'host.ts', browserPath(), app.url, ending] })
  // Checks that the program left no browser, profile or process behind once it ended.
  const run = await finishRun(started)
  assert.equal(run.exit.code, 0, run.stderr)
  return told(run.stderr)
}

const lineAnswers = [
  ['passed', '', 'assertion.passed', 'parent', 'looked'],
  ['passed', '', 'action.completed', '-', 'no look'],
  ['passed', '', 'action.completed', '-', 'no look'],
  ['passed', '', 'assertion.passed', 'parent', 'looked'],
  ['failed', 'check_failed', 'assertion.failed', '-', 'looked'],
  // The steps a stopped line made are the runner's to record, as in a test; it fails with the test's time limit.
  ['failed', 'timeout'],
  ['passed', '', 'assertion.passed', 'parent', 'looked'],
]

// Each line's answer, the stopped one by its status and failure alone.
function assertLines(answers: readonly string[][]): void {
  assert.equal(answers.length, lineAnswers.length, JSON.stringify(answers))
  for (const [index, expected] of lineAnswers.entries()) {
    const answer = answers[index] ?? []
    assert.deepEqual(answer.slice(0, expected.length), expected, `line ${index + 1}: ${JSON.stringify(answer)}`)
  }
}

test('a failed test keeps its page, lines read and act on it, and release leaves no browser behind', async (t) => {
  const said = await runHeld(t, 'release')
  assert.deepEqual(valuesOf(said, 'result'), [['failed', 'check_failed', 'true']], 'the result was final and written first')
  assert.deepEqual(valuesOf(said, 'held'), [['page', 'alive']], 'the browser was still running once the run had ended')
  assertLines(valuesOf(said, 'line'))
  assert.deepEqual(valuesOf(said, 'still held'), [['true', 'alive']])
  assert.deepEqual(valuesOf(said, 'released'), [[]], 'release closed everything with no failure')
})

test('a held page nobody releases ends with the program that holds it', async (t) => {
  const said = await runHeld(t, 'exit')
  assert.deepEqual(valuesOf(said, 'held'), [['page', 'alive']])
  assertLines(valuesOf(said, 'line'))
  assert.deepEqual(valuesOf(said, 'released'), [])
})

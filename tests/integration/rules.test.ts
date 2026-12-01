import type { FinishedRun } from './cli-harness.ts'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { OwnedProcessGroup } from '../../src/shared/process-ownership.ts'
import { launchesHeldByJob } from '../../src/shared/process-system.ts'
import { awaitPosts, servePages } from './browser-harness.ts'
import { assertStdoutIsEvents, budgets, configSource, eventsOf, finishRun, runProject, scratchFolder, startRun, testNamed, writeProject } from './cli-harness.ts'
import { engineUnderTest } from './engines.ts'
import { killBrowserFromOutside } from './outside-kill.ts'
import { filesHolding, textHolds } from './secret-search.ts'

// Lane C4, gate C: each of the nine trust rules (SURFACE part 1) holds through a whole run on the engine under test,
// one case named for each, so the gate can list them by rule and browser. The Firefox and WebKit files run this suite
// on those engines. A refusal is read in the rule's form: its first line names the rule, `details.rule` carries it, and
// its class is the one it always had. R7, R8 and R9 also have the cases of `runner-before-action.test.ts`. Each case
// reaches the part of Retest that holds its rule: R6's pass is refused by the runner, never by the test's own process,
// R4's click is with the page when its browser is killed, and R1 searches every file the run wrote for the value.

const engine = engineUnderTest()
const fakeJudge = fileURLToPath(new URL('../support/fake-evaluator.ts', import.meta.url))
// No part of ten characters of the value is a word the run could write for another reason.
const password = 'gateC-7Rq2x91vTpL4w8zN'

const names = {
  r1: 'R1: a secret is never typed on an origin it may not go to, and the refusal names the rule',
  r1Browser: "R1: the browser lives only in Retest's process, never in the test's",
  r1Written: 'R1: a secret typed on its own origin and shown on the page is in no file the run wrote, a failed check included',
  r2: "R2: a pass the test file reports from its own check, which the runner never judged, carries R2's warning",
  r3: "R3: a test whose only passed check is a model's passes with R2's warning, never as proof",
  r4: 'R4: a click whose browser is killed while the click is with the page is no pass: its outcome is unknown',
  r4After: 'R4: the test after the browser was lost does not run',
  r5: 'R5: a failed check the test caught still fails the test',
  r6: 'R6: toHaveURL() with a function is refused, since only the runner judges the page',
  r6Forged: "R6: a pass the test's process sends itself, on a look where the element was hidden, is refused by the runner",
  r6End: "R6: a click the test's process sends after it said the test had ended is refused, and the test fails",
  r7: 'R7: force is refused by name, and the page hears no click',
  r8: 'R8: an alert nobody waited for fails the click that opened it',
  r9: "R9: a name that is only part of an element's, in another case, finds nothing and clicks nothing",
} as const

const page = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Rules</title><link rel="icon" href="data:,"></head>
<body>
<button type="button" data-testid="save">Save</button>
<button type="button" data-testid="pay">Pay now</button>
<button type="button" data-testid="partial">Not saved yet</button>
<button type="button" data-testid="late">Late</button>
<label>Password <input type="password" data-testid="password"></label>
<p data-testid="status">Ready</p>
<p data-testid="echo"></p>
<p data-testid="later" hidden>Later</p>
<script>
const byTestId = (id) => document.querySelector('[data-testid="' + id + '"]')
byTestId('password').addEventListener('input', () => { byTestId('echo').textContent = byTestId('password').value })
byTestId('save').addEventListener('click', () => fetch('/clicked', { method: 'POST' }))
byTestId('partial').addEventListener('click', () => fetch('/partial', { method: 'POST' }))
byTestId('late').addEventListener('click', () => fetch('/late', { method: 'POST' }))
byTestId('pay').addEventListener('click', () => { alert('Card declined'); byTestId('status').textContent = 'Paid' })
</script>
</body>
</html>`

// The test file's process lists the processes below it and below Retest's process, by their command lines.
const processTree = `import { execFileSync } from 'node:child_process'

const browserCommand = /chrom|headless_shell|firefox|webkit|minibrowser|pw_run/i

// The command lines of the processes below a process, at any depth.
function below(root) {
  const rows = execFileSync('ps', ['-axww', '-o', 'pid=,ppid=,command='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\\n').map((line) => /^\\s*(\\d+)\\s+(\\d+)\\s+(.*)$/.exec(line)).filter((row) => row !== null)
    .map(([, pid, ppid, command]) => ({ pid: Number(pid), ppid: Number(ppid), command }))
  const found = []
  const parents = new Set([root])
  for (let grew = true; grew; ) {
    grew = false
    for (const row of rows) if (parents.has(row.ppid) && !parents.has(row.pid)) { parents.add(row.pid); found.push(row.command); grew = true }
  }
  return found
}

export const browsersBelowTest = () => below(process.pid).filter((command) => browserCommand.test(command))
export const browsersBelowRetest = () => below(process.ppid).filter((command) => browserCommand.test(command))
`

function tests(elsewhere: string): string {
  return `import { expect, secret, test } from '@rehearsal-labs/retest'
import { browsersBelowRetest, browsersBelowTest } from './process-tree.ts'

test(${JSON.stringify(names.r1)}, async ({ page }) => {
  await page.goto(${JSON.stringify(`${elsewhere}/`)})
  await page.getByLabel('Password').fill(secret('password'))
})

test(${JSON.stringify(names.r1Written)}, async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Password').fill(secret('password'))
  await expect(page.getByTestId('echo')).toHaveText('{{password}}')
  await expect(page.getByTestId('status')).toHaveText('Signed in', { timeout: 500 }) // a check that must fail, so the run writes a failure's evidence: no wait is wanted
})

test(${JSON.stringify(names.r1Browser)}, async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('status')).toHaveText('Ready')
  expect(browsersBelowTest()).toEqual([])
  expect(browsersBelowRetest().length).toBeGreaterThan(0)
})

test(${JSON.stringify(names.r2)}, async ({ page }) => {
  await page.goto('/')
  expect(1).toBe(1)
})

test(${JSON.stringify(names.r3)}, async ({ page }) => {
  await page.goto('/')
  await test.evaluate({ requirement: { pass: 'The reply is polite.' }, evidence: { text: 'Thank you for your order.' } })
})

test(${JSON.stringify(names.r5)}, async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('missing')).toBeVisible({ timeout: 300 }).catch(() => undefined) // a check that must fail: no wait is wanted
  await expect(page.getByTestId('status')).toHaveText('Ready')
})

test(${JSON.stringify(names.r6)}, async ({ page }) => {
  await page.goto('/')
  await expect(page).toHaveURL(() => true)
})

test(${JSON.stringify(names.r7)}, async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('save').click({ force: true })
})

test(${JSON.stringify(names.r8)}, async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('pay').click()
})

test(${JSON.stringify(names.r9)}, async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'not saved' }).click({ timeout: 500 }) // no element may match: no wait is wanted
})
`
}

// R6's file speaks the protocol itself, as a test file that lies would: it asks Retest for a look at an element that is
// there but hidden, then sends a pass of toBeVisible that names that look. The runner ends the file's process with the
// test, so the test has a file of its own.
const forgedTests = `import { test } from '@rehearsal-labs/retest'

let scope = {}
const answers = new Map()

process.on('message', (message) => {
  if (message === null || typeof message !== 'object') return
  if (message.type === 'run') scope = { testId: message.testId, attemptId: message.attemptId }
  if (message.type === 'command-result') answers.get(message.id)?.(message.result)
})

test(${JSON.stringify(names.r6Forged)}, async ({ page }) => {
  await page.goto('/')
  const locator = { by: 'testId', value: 'later' }
  const look = await new Promise((resolve) => {
    answers.set(9001, resolve)
    process.send({ type: 'command', ...scope, id: 9001, app: 'web', command: { kind: 'observe', locator }, timeoutMs: 5000 })
  })
  const visible = { text: 'visible', truncated: false, length: 7 }
  const claim = { type: 'assertion.passed', ...scope, session: 'web', matcher: 'toBeVisible', locator, expected: visible, actual: visible, attempts: 1, durationMs: 1 }
  process.send({ type: 'event', event: { ...claim, observationId: look.observationId, sessionId: look.sessionId, check: { matcher: 'toBeVisible' } } })
  await new Promise(() => {})
})
`

// R6's second file says the test ended itself, after a check that passed, and sends a click in the same turn, as a file
// that lies about when its test ended would. The runner ends the file's process with the test, so this test too has a
// file of its own.
const forgedEndTests = `import { expect, test } from '@rehearsal-labs/retest'

let scope = {}

process.on('message', (message) => {
  if (message !== null && typeof message === 'object' && message.type === 'run') scope = { testId: message.testId, attemptId: message.attemptId }
})

test(${JSON.stringify(names.r6End)}, async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('status')).toHaveText('Ready')
  process.send({ type: 'test-finished', ...scope, status: 'passed', assertionCount: 1, durationMs: 1 })
  process.send({ type: 'command', ...scope, id: 9002, app: 'web', command: { kind: 'click', locator: { by: 'testId', value: 'late' } }, timeoutMs: 5000 })
  await new Promise(() => {})
})
`

// R4's page tells the server of the press with a request that waits for its answer, then never returns, so the click is
// still with the page when the browser is killed.
const freezeOnPress = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Frozen</title><link rel="icon" href="data:,"></head>
<body>
<button type="button" data-testid="freeze" style="width: 200px; height: 60px">Freeze</button>
<script>
document.querySelector('[data-testid="freeze"]').addEventListener('mousedown', () => {
  const request = new XMLHttpRequest()
  request.open('POST', '/pressed', false)
  request.send()
  for (;;) {}
})
</script>
</body>
</html>`

const lostTests = `import { test } from '@rehearsal-labs/retest'

test(${JSON.stringify(names.r4)}, async ({ page }) => {
  await page.goto('/frozen')
  await page.getByTestId('freeze').click()
})

test(${JSON.stringify(names.r4After)}, async ({ page }) => {
  await page.goto('/')
})
`

// A refusal in its rule's form, as the run wrote it: the class it always had, the rule's line first, the rule in its details.
function assertRefused(run: FinishedRun, name: string, refusal: { readonly rule: string; readonly title: string; readonly class: string; readonly words: RegExp }): void {
  const result = testNamed(run, name)
  assert.equal(result.status, 'failed', `${name}: ${JSON.stringify(result.failure)}`)
  assert.equal(result.failure?.class, refusal.class, result.failure?.message)
  assert.equal(result.failure?.details?.['rule'], refusal.rule, result.failure?.message)
  assert.match(result.failure?.message ?? '', new RegExp(`^Refused: ${refusal.rule} ${refusal.title}\\n`), result.failure?.message)
  assert.match(result.failure?.message ?? '', refusal.words)
}

// A pass Retest does not accept as proof: no failure, and R2's warning, in its form.
function assertWarned(run: FinishedRun, name: string, reason: string): void {
  const result = testNamed(run, name)
  assert.equal(result.status, 'passed', `${name}: ${JSON.stringify(result.failure)}`)
  assert.equal(result.failure, undefined)
  assert.equal(result.warning?.rule, 'R2')
  assert.equal(result.warning?.reason, reason)
  assert.match(result.warning?.message ?? '', /^Warning: R2 must-check\n/)
}

test(`gate C: each trust rule holds through a whole run on ${engine.label}`, async (t) => {
  const site = await servePages(t, { '/': page })
  // The same server under another host name is another origin, to which the secret may not go.
  const elsewhere = site.url.replace('127.0.0.1', 'localhost')
  const log = join(await scratchFolder(t, 'retest-rules-judge-'), 'fake.jsonl')
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{
  apps: { web: ${engine.target(`baseUrl: ${JSON.stringify(site.url)}`)} },
  secrets: { password: env('RETEST_RULES_PASSWORD') },
  evaluation: {
    judges: { fake: { adapter: ${JSON.stringify(fakeJudge)}, credentials: { apiKey: env('RETEST_RULES_JUDGE_KEY') }, options: { log: ${JSON.stringify(log)} }, accepts: ['text', 'images'] } },
    timeoutMs: 10000,
  },
}`),
    'tests/process-tree.ts': processTree,
    'tests/rules.retest.ts': tests(elsewhere),
    'tests/forged.retest.ts': forgedTests,
    'tests/forged-end.retest.ts': forgedEndTests,
  })
  const run = await runProject(t, root, { env: { ...engine.environment, RETEST_RULES_PASSWORD: password, RETEST_RULES_JUDGE_KEY: 'sk-rules-judge-1f3a' } })
  assert.equal(run.exit.code, 1, run.stderr)

  await t.test(names.r1, () => {
    assertRefused(run, names.r1, { rule: 'R1', title: 'secret-stays-out', class: 'not_actionable', words: /\nRetest did not type the secret "password": the page is on http:\/\/localhost:\d+, and it may be typed only on http:\/\/127\.0\.0\.1:\d+\.\nAdd the origin to secretOrigins if it belongs there\.$/ })
  })
  await t.test(names.r1Written, () => {
    const result = testNamed(run, names.r1Written)
    assert.deepEqual([result.status, result.failure?.class], ['failed', 'check_failed'], result.failure?.message)
    assert.deepEqual(filesHolding(run.output, password, (paths) => t.diagnostic(`files a running browser held for itself, not searched: ${paths.join(', ')}`)), [], 'no file the run wrote holds the value in any form')
    assert.ok(!textHolds(run.stdout, password) && !textHolds(run.stderr, password), 'nor does what the run printed')
  })
  await t.test(names.r1Browser, { skip: process.platform === 'win32' ? 'the test reads its process tree with ps, which Windows does not have' : false }, () => {
    const result = testNamed(run, names.r1Browser)
    assert.equal(result.status, 'passed', JSON.stringify(result.failure))
  })
  await t.test(names.r2, () => assertWarned(run, names.r2, 'page_not_checked'))
  await t.test(names.r3, () => {
    assertWarned(run, names.r3, 'page_not_checked')
    assert.deepEqual(testNamed(run, names.r3).evaluations?.map((evaluation) => evaluation.verdict), ['pass'], "the model's check passed, and proved nothing")
  })
  await t.test(names.r5, () => {
    const caught = testNamed(run, names.r5)
    assert.equal(caught.status, 'failed', JSON.stringify(caught))
    assert.ok(['not_found', 'check_failed'].includes(caught.failure?.class ?? ''), caught.failure?.message)
  })
  await t.test(names.r6, () => {
    assertRefused(run, names.r6, { rule: 'R6', title: 'runner-judges', class: 'usage', words: /\ntoHaveURL\(\) takes no function\. Only Retest's own process judges the page, on an address it read itself\.\nPass the address as a string, a RegExp or a URLPattern\.$/ })
  })
  await t.test(names.r6Forged, () => {
    assertRefused(run, names.r6Forged, { rule: 'R6', title: 'runner-judges', class: 'test_error', words: /\nThe process for this file sent assertion\.passed for expect\(getByTestId\('later'\)\)\.toBeVisible\(\), which fails on o\d+, the look it named, where 1 element matched\.\nCheck the page with Retest's expect\(\), whose look Retest judges itself\.$/ })
    const forged = testNamed(run, names.r6Forged)
    assert.deepEqual(eventsOf(run.events, 'assertion.passed').filter((event) => event.testId === forged.testId), [], 'no pass is written for the claim')
  })
  await t.test(names.r6End, () => {
    assertRefused(run, names.r6End, { rule: 'R6', title: 'runner-judges', class: 'test_error', words: /\nThe process for this file sent getByTestId\('late'\)\.click\(\) after it said the test had ended, so Retest did not take it\.\nLet Retest's own calls end the test, which they do when its function returns\.$/ })
    assert.equal(site.posts('/late'), 0, 'the page heard no click')
  })
  await t.test(names.r7, () => {
    assertRefused(run, names.r7, { rule: 'R7', title: 'real-input', class: 'usage', words: /\nclick\(\) has no force option: Retest acts only on an element a person could reach\.\nWait for the element with expect\(\), or close what covers it first\.$/ })
    assert.equal(site.posts('/clicked'), 0, 'the page heard no click')
  })
  await t.test(names.r8, () => {
    assertRefused(run, names.r8, { rule: 'R8', title: 'nothing-unasked', class: 'not_actionable', words: /\nThe page opened an alert dialog that says "Card declined" while Retest tried to click getByTestId\('pay'\)\. Retest dismissed it\.\nTo answer it, wrap the action in page\.dialog\(\)\.$/ })
  })
  await t.test(names.r9, () => {
    const result = testNamed(run, names.r9)
    assert.deepEqual([result.status, result.failure?.class], ['failed', 'not_found'], result.failure?.message)
    assert.equal(site.posts('/partial'), 0, 'nothing was clicked')
  })
})

test(`gate C: R4, a browser killed while a click is with the page, on ${engine.label}`, async (t) => {
  const site = await servePages(t, { '/': page, '/frozen': freezeOnPress })
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: ${engine.target(`baseUrl: ${JSON.stringify(site.url)}`)} } }`),
    'tests/lost.retest.ts': lostTests,
  })
  const started = await startRun(t, { files: [], cwd: root, browser: false, timeouts: budgets({ action: 20_000, test: 30_000 }), env: engine.environment }) // the click and its test outlast the kill, which comes within seconds
  const browser = await started.retest.waitForEvent('browser.started')
  await awaitPosts(site, '/pressed', 1, 20_000)
  // The browser is killed from outside, as a crash would end it, through the record of what the run launched, each
  // process checked against its record first. On Windows that record is the job the harness holds the run in, and the
  // browser's helpers end with its main process.
  if (launchesHeldByJob) killBrowserFromOutside(started.retest.pid, browser.pid)
  else {
    const launched = new OwnedProcessGroup(started.retest.pid)
    launched.capture()
    const lostBrowser = launched.groupFor(browser.pid)
    assert.ok(lostBrowser !== undefined, 'the browser is recorded as one the run launched')
    assert.deepEqual(lostBrowser.signalReport('SIGKILL').problems, [], 'every process of the browser was killed after its identity was checked')
  }
  const run = await finishRun(started)
  assertStdoutIsEvents(run)

  await t.test(names.r4, () => {
    assert.equal(run.exit.code, 2, run.stderr)
    const lost = testNamed(run, names.r4)
    assert.deepEqual([lost.status, lost.failure?.class], ['error', 'outcome_unknown'], lost.failure?.message)
    assert.match(lost.failure?.message ?? '', /^Retest lost the page after it began to click getByTestId\('freeze'\), so it cannot tell whether that took effect/)
    assert.deepEqual(eventsOf(run.events, 'action.completed').filter((event) => event.command === 'click'), [], 'no click is written as done')
    // The run hears the browser go before the next test of the file begins, so that test is not run.
    const after = testNamed(run, names.r4After)
    assert.deepEqual([after.status, after.failure?.class], ['not_run', 'session_lost'], JSON.stringify(after.failure))
    assert.equal(site.posts('/pressed'), 1, 'the press was never sent again')
  })
})

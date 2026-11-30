import type { FinishedRun } from './cli-harness.ts'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { servePages } from './browser-harness.ts'
import { configSource, runProject, scratchFolder, testNamed, writeProject } from './cli-harness.ts'
import { engineUnderTest } from './engines.ts'

// Lane C4, gate C: each of the nine trust rules (SURFACE part 1) holds through a whole run on the engine under test,
// one case named for each, so the gate can list them by rule and browser. The Firefox and WebKit files run this suite
// on those engines. A refusal is read in the rule's form: its first line names the rule, `details.rule` carries it, and
// its class is the one it always had. R7, R8 and R9 also have the cases of `runner-before-action.test.ts`.

const engine = engineUnderTest()
const fakeJudge = fileURLToPath(new URL('../support/fake-evaluator.ts', import.meta.url))
const password = 'rules-gate-c-password-6b1e'

const names = {
  r1: 'R1: a secret is never typed on an origin it may not go to, and the refusal names the rule',
  r1Browser: "R1: the browser lives only in Retest's process, never in the test's",
  r2: "R2: a pass the test file reports from its own check, which the runner never judged, carries R2's warning",
  r3: "R3: a test whose only passed check is a model's passes with R2's warning, never as proof",
  r4: 'R4: a test cut short by its time is no pass, and the test after it in its file does not run',
  r4After: 'R4: the test after the one cut short',
  r5: 'R5: a failed check the test caught still fails the test',
  r6: 'R6: toHaveURL() with a function is refused, since only the runner judges the page',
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
<label>Password <input type="password" data-testid="password"></label>
<p data-testid="status">Ready</p>
<script>
const byTestId = (id) => document.querySelector('[data-testid="' + id + '"]')
byTestId('save').addEventListener('click', () => fetch('/clicked', { method: 'POST' }))
byTestId('partial').addEventListener('click', () => fetch('/partial', { method: 'POST' }))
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

// R4 ends the file's process with the test it cuts short, so its two tests have a file of their own.
const cutTests = `import { expect, test } from '@rehearsal-labs/retest'

test(${JSON.stringify(names.r4)}, { timeout: 1500 }, async ({ page }) => { // the test's time must cut its check short
  await page.goto('/')
  await expect(page.getByTestId('status')).toHaveText('Never', { timeout: 20000 })
})

test(${JSON.stringify(names.r4After)}, async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('status')).toHaveText('Ready')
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
    'tests/cut.retest.ts': cutTests,
  })
  const run = await runProject(t, root, { env: { ...engine.environment, RETEST_RULES_PASSWORD: password, RETEST_RULES_JUDGE_KEY: 'sk-rules-judge-1f3a' } })
  assert.equal(run.exit.code, 1, run.stderr)

  await t.test(names.r1, () => {
    assertRefused(run, names.r1, { rule: 'R1', title: 'secret-stays-out', class: 'not_actionable', words: /\nRetest did not type the secret "password": the page is on http:\/\/localhost:\d+, and it may be typed only on http:\/\/127\.0\.0\.1:\d+\.\nAdd the origin to secretOrigins if it belongs there\.$/ })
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
  await t.test(names.r4, () => {
    const cut = testNamed(run, names.r4)
    assert.notEqual(cut.status, 'passed', JSON.stringify(cut))
    assert.equal(cut.failure?.class, 'timeout', cut.failure?.message)
    assert.equal(testNamed(run, names.r4After).status, 'not_run')
  })
  await t.test(names.r5, () => {
    const caught = testNamed(run, names.r5)
    assert.equal(caught.status, 'failed', JSON.stringify(caught))
    assert.ok(['not_found', 'check_failed'].includes(caught.failure?.class ?? ''), caught.failure?.message)
  })
  await t.test(names.r6, () => {
    assertRefused(run, names.r6, { rule: 'R6', title: 'runner-judges', class: 'usage', words: /\ntoHaveURL\(\) takes no function\. Only Retest's own process judges the page, on an address it read itself\.\nPass the address as a string, a RegExp or a URLPattern\.$/ })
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

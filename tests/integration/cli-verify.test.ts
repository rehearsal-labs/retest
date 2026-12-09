import type { TestContext } from 'node:test'
import type { VerifyResult, VerifyTest } from '../../src/protocol/verify.ts'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { browserPath, openApp } from './browser-harness.ts'
import { configSource, filesHolding, readResult, runCli, scratchFolder, textHolds, writeProject, type CommandRun } from './cli-harness.ts'
import { engineUnderTest } from './engines.ts'

// `retest verify` on the task app's notes page, which shows a note the moment Add is pressed and keeps it when the save
// fails. Each hollow test passes with the app broken one way; its honest twin fails with the app broken either way.

const header = `import { randomUUID } from 'node:crypto'
import { expect, test } from 'retest'

// Each attempt writes a note of its own, so a note an earlier run saved never stands in for this one's.
const newNote = (): string => \`Milk \${randomUUID().slice(0, 8)}\`
const add = async (page, note) => {
  await page.goto('/notes')
  await page.getByLabel('Note', { exact: true }).fill(note)
  await page.getByRole('button', { name: 'Add to inbox' }).click()
}
`

const hollowTests = `${header}
test('shows the note before the server answers', async ({ page }) => {
  const note = newNote()
  await add(page, note)
  await expect(page.getByRole('listitem').filter({ hasText: note })).toBeVisible()
})

test('reads text that was there before the press', async ({ page }) => {
  await add(page, newNote())
  await expect(page.getByRole('heading', { name: 'Notes' })).toBeVisible()
})

test('saves and never checks that the save arrived', async ({ page }) => {
  await add(page, newNote())
  await expect(page.getByLabel('Note', { exact: true })).toHaveValue('')
})
`

const honestTests = `${header}
test('shows the note the server saved', async ({ page }) => {
  const note = newNote()
  await add(page, note)
  await expect(page.getByRole('status')).toHaveText(\`Saved \${note}\`)
})

test('shows the new note once the server kept it', async ({ page }) => {
  const note = newNote()
  await add(page, note)
  await expect(page.getByRole('listitem').filter({ hasText: note })).toBeVisible()
  await expect(page.getByRole('status')).toHaveText(\`Saved \${note}\`)
})

test('finds the note after a reload', async ({ page }) => {
  const note = newNote()
  await add(page, note)
  await expect(page.getByRole('status')).toHaveText(/^Saved/)
  await page.reload()
  await expect(page.getByRole('listitem').filter({ hasText: note })).toBeVisible()
})

test.describe('with a note a hook saved', () => {
  test.beforeEach(async ({ page }) => {
    await add(page, newNote())
    await expect(page.getByRole('status')).toHaveText(/^Saved/)
  })

  test('reads the heading', async ({ page }) => {
    await expect(page.getByRole('heading', { name: 'Notes' })).toBeVisible()
  })
})
`

const baselineTests = `${header}
test('expects a status the app never shows', async ({ page }) => {
  await add(page, newNote())
  await expect(page.getByRole('status')).toHaveText('Deleted', { timeout: 500 })
})

test('checks nothing on the page', async ({ page }) => {
  await add(page, newNote())
  expect(1).toBe(1)
})
`

const secretValue = 'notes-secret-4821'

const secretTests = `import { expect, secret, test } from 'retest'

test('adds a note to a secret list', async ({ page }) => {
  await page.goto('/notes')
  await page.getByLabel('List').fill(secret('token'))
  await page.getByLabel('Note', { exact: true }).fill('Tea')
  await page.getByRole('button', { name: 'Add to ${secretValue}' }).click()
  await expect(page.getByRole('heading', { name: 'Notes' })).toBeVisible()
})
`

// The last input step before the check fills a secret, and the check never reads it, so skip-action survives and the
// subject is printed.
const secretFillTests = `import { expect, secret, test } from 'retest'

test('names a secret list, then reads the heading', async ({ page }) => {
  await page.goto('/notes')
  await page.getByLabel('List').fill(secret('token'))
  await expect(page.getByRole('heading', { name: 'Notes' })).toBeVisible()
})
`

const playwrightTests = `import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'

test('clears the field after a save', async ({ page }) => {
  await page.goto('/notes')
  await page.getByLabel('Note', { exact: true }).fill(\`Eggs \${randomUUID().slice(0, 8)}\`)
  await page.getByRole('button', { name: 'Add to inbox' }).click()
  await expect(page.getByLabel('Note', { exact: true })).toHaveValue('')
})

test('shows the saved note', async ({ page }) => {
  const note = \`Eggs \${randomUUID().slice(0, 8)}\`
  await page.goto('/notes')
  await page.getByLabel('Note', { exact: true }).fill(note)
  await page.getByRole('button', { name: 'Add to inbox' }).click()
  await expect(page.getByRole('status')).toHaveText(\`Saved \${note}\`)
})
`

// Each test here once got a wrong verdict, or none where it needed one.
const verdictTests = `import { existsSync, writeFileSync } from 'node:fs'
${header}
// A later visit names the list before Add, as a banner the first run's data brings would be dismissed, so Add is not
// where it was.
test('saves a note, naming the list again on a later visit', async ({ page }) => {
  const note = newNote()
  await page.goto('/notes')
  await page.getByLabel('Note', { exact: true }).fill(note)
  if (existsSync('visited')) await page.getByLabel('List').fill('inbox')
  writeFileSync('visited', '')
  await page.getByRole('button', { name: 'Add to inbox' }).click()
  await expect(page.getByRole('status')).toHaveText(\`Saved \${note}\`)
})

test('reads the heading, then polls for a while', async ({ page }) => {
  await add(page, newNote())
  await expect(page.getByRole('heading', { name: 'Notes' })).toBeVisible()
  const started = Date.now()
  await expect.poll(() => Date.now() - started > 2500).toBe(true)
})

test('saves to a list of its own', async ({ page }) => {
  const note = newNote()
  await page.goto('/notes')
  await page.getByLabel('List').fill(randomUUID())
  await page.getByLabel('Note', { exact: true }).fill(note)
  await page.getByRole('button', { name: /^Add to / }).click()
  await expect(page.getByRole('status')).toHaveText(\`Saved \${note}\`)
})

test('saves through a route of its own', async ({ page }) => {
  const note = newNote()
  await page.route('**/notes/api/routed', { status: 201, contentType: 'application/json', body: '{"saved":true}' })
  await page.goto('/notes')
  await page.getByLabel('List').fill('routed')
  await page.getByLabel('Note', { exact: true }).fill(note)
  await page.getByRole('button', { name: 'Add to routed' }).click()
  await expect(page.getByRole('status')).toHaveText(\`Saved \${note}\`)
})

test('throws when the save did not arrive', async ({ page }) => {
  const note = newNote()
  await add(page, note)
  await expect(page.getByRole('listitem').filter({ hasText: note })).toBeVisible()
  await expect(page.getByRole('status')).not.toHaveText('Saving')
  if ((await page.getByRole('status').textContent()) !== \`Saved \${note}\`) throw new Error('The save did not arrive.')
})

test.describe('after a note a hook saved', () => {
  test.beforeEach(async ({ page }) => {
    await add(page, newNote())
    await expect(page.getByRole('status')).toHaveText(/^Saved/)
  })

  test('adds a second note and checks only the list', async ({ page }) => {
    const note = newNote()
    await page.getByLabel('Note', { exact: true }).fill(note)
    await page.getByRole('button', { name: 'Add to inbox' }).click()
    await expect(page.getByRole('listitem').filter({ hasText: note })).toBeVisible()
  })
})
`

// Each checks only the request the save sent: the first that it was sent, the second that the server kept it.
const sentTests = `${header}
test('sends the note', async ({ page }) => {
  const note = newNote()
  await add(page, note)
  await expect(page).toHaveSent({ method: 'POST', url: '/notes/api/inbox', body: { text: note } })
})

test('sends the note and the server keeps it', async ({ page }) => {
  const note = newNote()
  await add(page, note)
  await expect(page).toHaveSent({ method: 'POST', url: '/notes/api/inbox', body: { text: note }, status: 201 })
})
`

// Saves to a secret list with a cookie the browser adds, then looks for a save to the inbox that never went.
const sentSecretTests = `import { expect, secret, test } from 'retest'

test('saves to a secret list', async ({ page }) => {
  await page.goto('/notes')
  await page.context().addCookies([{ name: 'visit', value: 'n-1', domain: '127.0.0.1', path: '/' }])
  await page.getByLabel('List').fill(secret('token'))
  await page.getByLabel('Note', { exact: true }).fill('Tea')
  await page.getByRole('button', { name: /^Add to / }).click()
  await expect(page.context()).toHaveSent({ method: 'POST', url: \`/notes/api/\${secret('token')}\`, headers: { cookie: 'visit=n-1' }, status: 201, times: 1 })
  await expect(page).toHaveSent({ method: 'POST', url: '/notes/api/inbox' }, { timeout: 500 })
})
`

// Fails its first try and passes its second; and a test on a phone, which verify never runs.
const retryTests = `import { existsSync, writeFileSync } from 'node:fs'
import { expect, test } from 'retest'

test('passes on its second try', async ({ page }) => {
  await page.goto('/notes')
  const first = !existsSync('tried')
  writeFileSync('tried', '')
  await expect(page.getByRole('heading', { name: first ? 'Tasks' : 'Notes' })).toBeVisible({ timeout: 500 })
})
`

type Project = { root: string; env: Readonly<Record<string, string>> }

async function notesProject(t: TestContext): Promise<Project> {
  const app = await openApp(t)
  const engine = engineUnderTest()
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: ${engine.target(`baseUrl: ${JSON.stringify(app.url)}`)} }, secrets: { token: env('RETEST_E2E_TOKEN') } }`),
    'tests/hollow.retest.ts': hollowTests,
    'tests/honest.retest.ts': honestTests,
    'tests/baseline.retest.ts': baselineTests,
    'tests/secret.retest.ts': secretTests,
    'tests/secret-fill.retest.ts': secretFillTests,
    'tests/verdicts.retest.ts': verdictTests,
    'tests/sent.retest.ts': sentTests,
    'tests/sent-secret.retest.ts': sentSecretTests,
  })
  return { root, env: { ...engine.environment, RETEST_E2E_TOKEN: secretValue } }
}

function verify(t: TestContext, { root, env }: Project, args: readonly string[]): Promise<CommandRun> {
  return runCli(t, ['verify', ...args], { cwd: root, env })
}

function readVerify(run: CommandRun): VerifyResult {
  const result: unknown = JSON.parse(run.stdout)
  assert.ok(typeof result === 'object' && result !== null)
  // The document is the result type and nothing more.
  assert.deepEqual(Object.keys(result), ['exitCode', 'durationMs', 'tests', 'totals'])
  const typed = result as VerifyResult
  for (const each of typed.tests) {
    assert.deepEqual(Object.keys(each).filter((key) => !['testId', 'name', 'location', 'describePath', 'variant', 'baseline', 'warning', 'raw', 'mutants'].includes(key)), [])
    for (const mutant of each.mutants) assert.deepEqual(Object.keys(mutant).filter((key) => !['name', 'outcome', 'subject', 'durationMs', 'message'].includes(key)), [])
  }
  return typed
}

// Each test's outcomes by name, as `name: outcome` pairs.
function outcomes(result: VerifyResult): Record<string, string[]> {
  return Object.fromEntries(result.tests.map((each: VerifyTest) => [[...(each.describePath ?? []), each.name].join(' > '), each.mutants.map((mutant) => `${mutant.name}: ${mutant.outcome}`)]))
}

test('a hollow test survives the mutant that breaks what it never checked, its honest twin kills both, and a read-only test has none', async (t) => {
  const project = await notesProject(t)
  const output = join(await scratchFolder(t), 'run')
  const run = await verify(t, project, ['tests/hollow.retest.ts', 'tests/honest.retest.ts', '--output', output, '--json'])

  assert.equal(run.exit.code, 1, run.stderr)
  const result = readVerify(run)
  assert.equal(result.exitCode, 1)
  assert.deepEqual(outcomes(result), {
    'shows the note before the server answers': ['network-fail: survived', 'skip-action: killed'],
    'reads text that was there before the press': ['network-fail: survived', 'skip-action: survived'],
    'saves and never checks that the save arrived': ['network-fail: survived', 'skip-action: killed'],
    'shows the note the server saved': ['network-fail: killed', 'skip-action: killed'],
    'shows the new note once the server kept it': ['network-fail: killed', 'skip-action: killed'],
    'finds the note after a reload': ['network-fail: killed', 'skip-action: killed'],
    // The hook's save and its inputs are not the test's own.
    'with a note a hook saved > reads the heading': ['network-fail: not_applicable', 'skip-action: not_applicable'],
  })
  assert.deepEqual(result.totals, { tests: 7, killed: 8, survived: 4, notApplicable: 2, error: 0 })
  const [first] = result.tests
  assert.deepEqual(first?.mutants.map((mutant) => mutant.subject), ['POST /notes/api/inbox', "getByRole('button', { name: 'Add to inbox' }).click()"])
  // Each test is named as the run names it, and no mutant attempt is a result of the run: all seven passed there.
  const ran = readResult(readFileSync(join(output, 'result.json'), 'utf8')).files.flatMap((file) => file.tests)
  const identity = ({ testId, name, location, variant }: Pick<VerifyTest, 'testId' | 'name' | 'location' | 'variant'>): unknown => ({ testId, name, location, variant })
  assert.deepEqual(result.tests.map(identity), ran.map(identity))
  assert.deepEqual(ran.map((each) => each.status), Array(7).fill('passed'))
  // The mutants' kills are not failures a later `--last-failed` would take: the last run holds no failed test.
  const lastRun: unknown = JSON.parse(readFileSync(join(project.root, '.retest', 'last-run.json'), 'utf8'))
  assert.ok(typeof lastRun === 'object' && lastRun !== null && 'tests' in lastRun)
  assert.deepEqual(lastRun.tests, [])
})

test('a mutant gets a verdict only when it acted, and only from a failure a broken app can cause', async (t) => {
  const project = await notesProject(t)
  const run = await verify(t, project, ['tests/verdicts.retest.ts', '--json'])
  const erred = await verify(t, project, ['tests/verdicts.retest.ts', '--grep', 'throws when'])

  assert.equal(run.exit.code, 1, run.stderr)
  const result = readVerify(run)
  assert.deepEqual(outcomes(result), {
    // The later visit's own step takes the place of Add, which is not skipped then: no verdict.
    'saves a note, naming the list again on a later visit': ['network-fail: killed', 'skip-action: error'],
    // A slow honest poll is not killed by a wait shortened past it.
    'reads the heading, then polls for a while': ['network-fail: survived', 'skip-action: survived'],
    // A list of its own each run: the write is matched by its path with the id written :id.
    'saves to a list of its own': ['network-fail: killed', 'skip-action: killed'],
    // The test's own route answered the write, which never reached a server.
    'saves through a route of its own': ['network-fail: not_applicable', 'skip-action: killed'],
    // A thrown error is no failure a broken app causes.
    'throws when the save did not arrive': ['network-fail: error', 'skip-action: killed'],
    // The hook's save goes through: only the body's write fails.
    'after a note a hook saved > adds a second note and checks only the list': ['network-fail: survived', 'skip-action: killed'],
  })
  assert.deepEqual(result.totals, { tests: 6, killed: 6, survived: 3, notApplicable: 1, error: 2 })
  const mutant = (name: string, mutation: string): VerifyResult['tests'][number]['mutants'][number] | undefined => result.tests.find((each) => each.name === name)?.mutants.find((each) => each.name === mutation)
  assert.equal(mutant('saves to a list of its own', 'network-fail')?.subject, 'POST /notes/api/:id')
  assert.equal(mutant('saves a note, naming the list again on a later visit', 'skip-action')?.message, 'the test did not reach the step at its place')
  assert.match(mutant('throws when the save did not arrive', 'network-fail')?.message ?? '', /^the test failed in a way a broken app cannot cause: test_error, /)

  assert.equal(erred.exit.code, 2, erred.stderr)
  assert.match(
    erred.stdout,
    /^retest verify: 0 survived, 1 killed, 1 error \(1 test\) in [\d.]+(s| ms), exit 2\nerror tests\/verdicts\.retest\.ts:\d+ throws when the save did not arrive\n {2}mutant: network-fail \(POST \/notes\/api\/inbox\)\n {2}no verdict: the test failed in a way a broken app cannot cause: test_error, .+\n {2}next: npx retest inspect .+\/mutants\/network-fail, then verify again\n$/,
  )
})

test('the first run takes no retry', async (t) => {
  const app = await openApp(t)
  const engine = engineUnderTest()
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: ${engine.target(`baseUrl: ${JSON.stringify(app.url)}`)} }, retries: 1 }`),
    'tests/retry.retest.ts': retryTests,
  })
  const run = await runCli(t, ['verify'], { cwd: root, env: engine.environment })

  assert.equal(run.exit.code, 1, run.stderr)
  assert.match(
    run.stdout,
    /^retest verify: 0 survived, 0 killed \(1 test\) in [\d.]+(s| ms), exit 1\nfailed tests\/retry\.retest\.ts:4 passes on its second try\n {2}baseline: .+\n {2}next: npx retest run tests\/retry\.retest\.ts:4, then verify again\n$/,
  )
})

test('honest tests alone exit 0, and the report counts each mutant', async (t) => {
  const run = await verify(t, await notesProject(t), ['tests/honest.retest.ts'])

  assert.equal(run.exit.code, 0, run.stderr)
  assert.match(run.stdout, /^retest verify: 0 survived, 6 killed, 2 not applicable \(4 tests\) in [\d.]+(s| ms), exit 0\n$/)
})

test('a baseline that failed, or passed with a warning, is reported as it is with no mutants', async (t) => {
  const project = await notesProject(t)
  const failed = await verify(t, project, ['tests/baseline.retest.ts', '--grep', 'never shows', '--json'])
  const warned = await verify(t, project, ['tests/baseline.retest.ts', '--grep', 'checks nothing'])

  assert.equal(failed.exit.code, 1, failed.stderr)
  assert.deepEqual(readVerify(failed).tests.map(({ baseline, mutants }) => ({ baseline, mutants })), [{ baseline: 'failed', mutants: [] }])
  assert.equal(warned.exit.code, 2, warned.stderr)
  assert.match(warned.stdout, /^warned tests\/baseline\.retest\.ts:\d+ checks nothing on the page\n {2}baseline: .+\n {2}next: npx retest run tests\/baseline\.retest\.ts:\d+, then verify again$/m)
})

test('--mutations runs the mutants it names, and each survivor gets one next line', async (t) => {
  const run = await verify(t, await notesProject(t), ['tests/hollow.retest.ts', '--mutations', 'skip-action,skip-action', '--agent'])

  assert.equal(run.exit.code, 1, run.stderr)
  assert.equal(
    run.stdout.replace(/ in [\d.]+(s| ms),/, ' in TIME,'),
    `retest verify: 1 survived, 2 killed (3 tests) in TIME, exit 1
survived tests/hollow.retest.ts:18 reads text that was there before the press
  mutant: skip-action (getByRole('button', { name: 'Add to inbox' }).click())
  test still passed when getByRole('button', { name: 'Add to inbox' }).click() sent nothing (mutant_survived)
  next: check what this step changes, not what was on screen before it
`,
  )
})

test('a secret in a request path and in a step line is shown redacted, and kept nowhere', async (t) => {
  const project = await notesProject(t)
  const output = join(await scratchFolder(t), 'run')
  const run = await verify(t, project, ['tests/secret.retest.ts', '--output', output])

  assert.equal(run.exit.code, 1, run.stderr)
  assert.match(run.stdout, /mutant: network-fail \(POST \/notes\/api\/\{\{token\}\} -> 500\)/)
  assert.match(run.stdout, /mutant: skip-action \(getByRole\('button', \{ name: 'Add to \{\{token\}\}' \}\)\.click\(\)\)/)
  assert.ok(!textHolds(run.stdout + run.stderr, secretValue))
  assert.deepEqual(filesHolding(output, secretValue), [])
})

test('a skipped fill of a secret is named by the secret, never its value, in the card, the JSON and the run folder', async (t) => {
  const project = await notesProject(t)
  const output = join(await scratchFolder(t), 'run')
  const printed = await verify(t, project, ['tests/secret-fill.retest.ts', '--mutations', 'skip-action', '--output', output])
  const json = await verify(t, project, ['tests/secret-fill.retest.ts', '--mutations', 'skip-action', '--json'])
  const subject = `getByLabel('List').fill(secret("token"))`

  assert.equal(printed.exit.code, 1, printed.stderr)
  assert.ok(printed.stdout.includes(`  mutant: skip-action (${subject})\n`), printed.stdout)
  assert.equal(json.exit.code, 1, json.stderr)
  assert.deepEqual(readVerify(json).tests.map(({ mutants }) => mutants.map(({ name, outcome, subject }) => ({ name, outcome, subject }))), [[{ name: 'skip-action', outcome: 'survived', subject }]])
  assert.ok(!textHolds(printed.stdout + printed.stderr + json.stdout + json.stderr, secretValue))
  assert.deepEqual(filesHolding(output, secretValue), [])
})

test('a Playwright test file gets the same mutants, and a bad --mutations is a usage error', async (t) => {
  const app = await openApp(t)
  const root = await writeProject(t, { 'tests/notes.spec.ts': playwrightTests })
  const run = await runCli(t, ['verify', '--playwright', '--browser', browserPath(), '--base-url', app.url, 'tests/notes.spec.ts', '--json'], { cwd: root })
  const refused = await runCli(t, ['verify', '--browser', browserPath(), '--mutations', 'skip-action,network-down'], { cwd: root })
  const empty = await runCli(t, ['verify', '--browser', browserPath(), '--mutations', ' ,skip-action'], { cwd: root })

  assert.equal(run.exit.code, 1, run.stderr)
  assert.deepEqual(outcomes(readVerify(run)), {
    'clears the field after a save': ['network-fail: survived', 'skip-action: killed'],
    'shows the saved note': ['network-fail: killed', 'skip-action: killed'],
  })
  assert.equal(refused.exit.code, 2)
  assert.match(refused.stderr, /--mutations takes network-fail and skip-action, not network-down\./)
  assert.equal(empty.exit.code, 2)
  assert.match(empty.stderr, /--mutations takes network-fail and skip-action, not an empty name\./)
})

test('a test whose only check is toHaveSent is a real check, and network-fail fails it once it names the answer', async (t) => {
  const run = await verify(t, await notesProject(t), ['tests/sent.retest.ts', '--json'])

  assert.equal(run.exit.code, 1, run.stderr)
  assert.deepEqual(outcomes(readVerify(run)), {
    'sends the note': ['network-fail: survived', 'skip-action: killed'],
    'sends the note and the server keeps it': ['network-fail: killed', 'skip-action: killed'],
  })
  // The survivor's next step, as `retest verify` prints it after `next:`.
  const hints = Object.fromEntries(readVerify(run).tests.map(({ name, mutants }) => [name, mutants.flatMap(({ message }) => message ?? [])]))
  assert.deepEqual(hints, { 'sends the note': ["add status to toHaveSent(), so the check waits for the server's answer"], 'sends the note and the server keeps it': [] })
})

test('toHaveSent matches a secret by its value, and a miss lists the closest requests with the secret hidden', async (t) => {
  const project = await notesProject(t)
  const output = join(await scratchFolder(t), 'run')
  const run = await runCli(t, ['run', 'tests/sent-secret.retest.ts', '--output', output], { cwd: project.root, env: project.env })

  assert.equal(run.exit.code, 1, run.stderr)
  // The context's check found the save by the secret list's value and its cookie; the page's check missed and listed
  // what went.
  assert.match(run.stdout, /\n {2}Checks {2}1 failed · 1 passed\n/)
  assert.match(
    run.stdout,
    /\n {4}No request matched POST \/notes\/api\/inbox\. Looked \d+ times? in 500 ms\.\n {4}The page sent these, closest first:\n {6}GET \/notes\/api\/inbox, answered 200\n {6}POST \/notes\/api\/\{\{token\}\}, body "\{\\"text\\":\\"Tea\\"\}", answered 201\n {6}GET \/notes, answered 200\n/,
  )
  assert.ok(!textHolds(run.stdout + run.stderr, secretValue))
  assert.deepEqual(filesHolding(output, secretValue), [])
})

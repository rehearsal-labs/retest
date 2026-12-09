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
import { expect, test } from '@rehearsal-labs/retest'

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

const secretTests = `import { expect, secret, test } from '@rehearsal-labs/retest'

test('adds a note to a secret list', async ({ page }) => {
  await page.goto('/notes')
  await page.getByLabel('List').fill(secret('token'))
  await page.getByLabel('Note', { exact: true }).fill('Tea')
  await page.getByRole('button', { name: 'Add to ${secretValue}' }).click()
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
    for (const mutant of each.mutants) assert.deepEqual(Object.keys(mutant).filter((key) => !['name', 'outcome', 'subject', 'durationMs'].includes(key)), [])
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
  assert.deepEqual(result.totals, { tests: 7, killed: 8, survived: 4, notApplicable: 2 })
  const [first] = result.tests
  assert.deepEqual(first?.mutants.map((mutant) => mutant.subject), ['POST /notes/api/inbox', "getByRole('button', { name: 'Add to inbox' }).click()"])
  // Each test is named as the run names it, and no mutant attempt is a result of the run: all seven passed there.
  const ran = readResult(readFileSync(join(output, 'result.json'), 'utf8')).files.flatMap((file) => file.tests)
  const identity = ({ testId, name, location, variant }: Pick<VerifyTest, 'testId' | 'name' | 'location' | 'variant'>): unknown => ({ testId, name, location, variant })
  assert.deepEqual(result.tests.map(identity), ran.map(identity))
  assert.deepEqual(ran.map((each) => each.status), Array(7).fill('passed'))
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
  const run = await verify(t, await notesProject(t), ['tests/hollow.retest.ts', '--mutations', 'skip-action', '--agent'])

  assert.equal(run.exit.code, 1, run.stderr)
  assert.equal(
    run.stdout.replace(/ in [\d.]+(s| ms),/, ' in TIME,'),
    `retest verify: 1 survived, 2 killed (3 tests) in TIME, exit 1
survived tests/hollow.retest.ts:18 reads text that was there before the press
  mutant: skip-action (getByRole('button', { name: 'Add to inbox' }).click())
  test still passed when getByRole('button', { name: 'Add to inbox' }).click() sent nothing (mutant_survived)
  next: check what this step changes, not what the page showed before it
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

test('a Playwright test file gets the same mutants, and a bad --mutations is a usage error', async (t) => {
  const app = await openApp(t)
  const root = await writeProject(t, { 'tests/notes.spec.ts': playwrightTests })
  const run = await runCli(t, ['verify', '--playwright', '--browser', browserPath(), '--base-url', app.url, 'tests/notes.spec.ts', '--json'], { cwd: root })
  const refused = await runCli(t, ['verify', '--browser', browserPath(), '--mutations', 'skip-action,network-down'], { cwd: root })

  assert.equal(run.exit.code, 1, run.stderr)
  assert.deepEqual(outcomes(readVerify(run)), {
    'clears the field after a save': ['network-fail: survived', 'skip-action: killed'],
    'shows the saved note': ['network-fail: killed', 'skip-action: killed'],
  })
  assert.equal(refused.exit.code, 2)
  assert.match(refused.stderr, /--mutations takes network-fail and skip-action, not network-down\./)
})

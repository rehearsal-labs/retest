import type { TestContext } from 'node:test'
import type { TaskApp } from '../../fixtures/task-app/server.ts'
import type { EngineName, TestEngine } from './engines.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PASSWORD_CANARY } from '../../fixtures/task-app/reads-page.ts'
import { openApp } from './browser-harness.ts'
import { configSource, eventsOf, runCli, runProject, testNamed, writeProject, type FinishedRun } from './cli-harness.ts'
import { drivenByPlaywright, engineUnderTest } from './engines.ts'
import { filesHolding, textHolds } from './secret-search.ts'

// R1 (D143): the value of a password field is never written by any look, in any form, on either driver. The page puts a
// value of its own in two password fields; the tests check it, fail a check of it, read it, check and read its value
// attribute, type plain text into it, and show one field as text after a look saw it as a password field. Retest judges
// each value as it is, and no event, no file of the run, no report and nothing `retest inspect` prints holds the page's
// value in any form or part. On the Playwright driver the reads and the attribute check are refused under R1; on
// Retest's own Chromium driver they are refused by name, since that driver reads no element for a test.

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

const engines: readonly TestEngine[] = (onPlaywright ? (['chromium', 'firefox', 'webkit'] as const) : (['chromium'] as const)).map(engineNamed)

// Plain text the test types into a password field, which only the test's own source holds.
const typedText = 'typed-plain-5520'
const file = 'tests/password.retest.ts'

const names = {
  failing: "a failing value check on a password field the page filled writes none of its value",
  passing: 'a passing value check on a password field writes none of its value',
  read: "a read of a password field's value is refused",
  attributeCheck: "a check of a password field's value attribute is refused",
  attributeRead: "a read of a password field's value attribute is refused",
  typed: 'a failing value check on a password field the test typed plain text into writes none of it',
  shown: 'a field shown as text after a look saw it as a password field keeps its value out of every record',
  shownRead: 'a read of a field shown as text after a look saw it as a password field is refused',
  shadow: "a password field in an open shadow root that no look found, shown as text by its own button, keeps its value out",
} as const

// The checks give a value that never matches only their own short time, since nothing on the page changes it.
const source = `import { expect, test } from '@rehearsal-labs/retest'

test(${JSON.stringify(names.failing)}, async ({ page }) => {
  await page.goto('/reads/password')
  await expect(page.getByTestId('password')).toHaveValue('nothing like it', { timeout: 500 }) // the value never matches, so the check only has to run out
})

test(${JSON.stringify(names.passing)}, async ({ page }) => {
  await page.goto('/reads/password')
  await expect(page.getByTestId('password')).toHaveValue(/^pw-/)
  await expect(page.getByTestId('password')).not.toHaveValue('nothing like it')
})

test(${JSON.stringify(names.read)}, async ({ page }) => {
  await page.goto('/reads/password')
  await page.getByTestId('password').inputValue()
})

test(${JSON.stringify(names.attributeCheck)}, async ({ page }) => {
  await page.goto('/reads/password')
  await expect(page.getByTestId('password')).toHaveAttribute('value', 'nothing like it', { timeout: 500 }) // refused before it could match
})

test(${JSON.stringify(names.attributeRead)}, async ({ page }) => {
  await page.goto('/reads/password')
  await page.getByTestId('password').getAttribute('value')
})

test(${JSON.stringify(names.typed)}, async ({ page }) => {
  await page.goto('/reads/password')
  await page.getByTestId('password').fill(${JSON.stringify(typedText)})
  await expect(page.getByTestId('password')).toHaveValue('nothing like it', { timeout: 500 }) // the value never matches, so the check only has to run out
})

test(${JSON.stringify(names.shown)}, async ({ page }) => {
  await page.goto('/reads/password')
  await expect(page.getByTestId('shown')).toHaveValue(/^pw-/)
  await page.getByTestId('show').click()
  await expect(page.getByTestId('status')).toHaveText('Shown')
  await expect(page.getByTestId('shown')).toHaveValue('nothing like it', { timeout: 500 }) // the value never matches, so the check only has to run out
})

test(${JSON.stringify(names.shadow)}, async ({ page }) => {
  await page.goto('/reads/password')
  await expect(page.getByTestId('status')).toHaveText('Hidden')
  await page.getByTestId('reveal').click()
  await expect(page.getByTestId('status')).toHaveText('Revealed')
  await expect(page.getByTestId('inner')).toHaveValue('nothing like it', { timeout: 500 }) // the value never matches, so the check only has to run out
})

test(${JSON.stringify(names.shownRead)}, async ({ page }) => {
  await page.goto('/reads/password')
  await expect(page.getByTestId('shown')).toHaveValue(/^pw-/)
  await page.getByTestId('show').click()
  await expect(page.getByTestId('status')).toHaveText('Shown')
  await page.getByTestId('shown').inputValue()
})
`

async function run(t: TestContext, engine: TestEngine, app: TaskApp): Promise<FinishedRun> {
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: ${engine.target(`baseUrl: ${JSON.stringify(app.url)}`)} } }`),
    [file]: source,
  })
  // The human report is what the run printed; the HTML report is written into the run folder after, so both are searched.
  const finished = await runProject(t, root, { env: engine.environment, reporter: 'human' })
  const reported = await runCli(t, ['report', finished.output], { env: { NO_COLOR: '1' } })
  assert.equal(reported.exit.code, 0, reported.stderr)
  return finished
}

/** What a test ended as: its status, the failure's class, its message and its details. */
function ending(finished: FinishedRun, name: string): { status: string; class?: string; message?: string; details?: Readonly<Record<string, unknown>> } {
  const result = testNamed(finished, name)
  const failed = result.failure
  return { status: result.status, ...(failed === undefined ? {} : { class: failed.class, message: failed.message, ...(failed.details === undefined ? {} : { details: failed.details }) }) }
}

const withheldActual = 'withheld: the value of a password field (R1)'
const withheldWords = /^getByTestId\('(password|shown|inner)'\) has a value Retest does not write down, since it is the value of a password field \(R1\), expected "nothing like it"\./

for (const engine of engines) {
  test(`${engine.label}: a password field's value reaches no record, on ${onPlaywright ? 'the Playwright driver' : "Retest's own driver"}`, async (t) => {
    const app = await openApp(t)
    const finished = await run(t, engine, app)

    // Each failing value check fails on the value as it is, and says the value is withheld.
    for (const name of [names.failing, names.typed, names.shown, names.shadow]) {
      const failed = ending(finished, name)
      assert.equal(failed.class, 'check_failed', `${name}: ${JSON.stringify(failed)}`)
      assert.match(failed.message ?? '', withheldWords, name)
      const assertion = eventsOf(finished.events, 'assertion.failed').find((event) => event.testId === testNamed(finished, name).testId && event.matcher === 'toHaveValue')
      assert.equal(assertion?.actual?.text, withheldActual, name)
    }

    // The passing checks were judged on the real value, and record none of it.
    assert.deepEqual(ending(finished, names.passing), { status: 'passed' })
    const passed = eventsOf(finished.events, 'assertion.passed').filter((event) => event.testId === testNamed(finished, names.passing).testId)
    assert.deepEqual(
      passed.map((event) => [event.matcher, event.actual?.text]),
      [
        ['toHaveValue', withheldActual],
        ['not.toHaveValue', withheldActual],
      ],
    )

    // Every look at a password field records that its value is withheld, and no value.
    const looks = eventsOf(finished.events, 'observation').filter((event) => event.locator.by === 'testId' && typeof event.locator.value === 'string' && ['password', 'shown', 'inner'].includes(event.locator.value) && event.observed.count === 1)
    assert.ok(looks.length >= 6, `looks at the password fields: ${looks.length}`)
    for (const look of looks) assert.deepEqual([look.observed.value, look.observed.valueWithheld], [null, 'password'], JSON.stringify(look.observed))

    // The reads and the attribute check: refused under R1 on the Playwright driver, by name on Retest's own driver.
    for (const name of [names.read, names.attributeRead, names.shownRead]) {
      const refused = ending(finished, name)
      if (onPlaywright) assert.deepEqual([refused.class, refused.details?.['rule'], refused.details?.['withheld']], ['usage', 'R1', 'password'], `${name}: ${JSON.stringify(refused)}`)
      else assert.deepEqual([refused.class, refused.details?.['capability']], ['unsupported', 'elementReads'], `${name}: ${JSON.stringify(refused)}`)
    }
    // The attribute check fails on the Playwright driver saying it does not read the attribute, with none received; Retest's
    // own driver refuses it by name before any look.
    const attributeCheck = ending(finished, names.attributeCheck)
    if (onPlaywright) {
      assert.equal(attributeCheck.class, 'check_failed', JSON.stringify(attributeCheck))
      assert.match(attributeCheck.message ?? '', /^Retest does not read the value attribute of a password field, since a page can keep what was typed there \(R1\)\./)
      assert.equal(attributeCheck.details?.['received'], null)
    } else assert.equal(attributeCheck.class, 'unsupported', JSON.stringify(attributeCheck))

    // inspect names the withheld value where it would have printed one.
    const inspected = await runCli(t, ['inspect', finished.output, '--test', `${file} > ${names.failing}`], { env: { NO_COLOR: '1' } })
    assert.equal(inspected.exit.code, 0, inspected.stderr)
    assert.match(inspected.stdout, /a password field, its value withheld/)

    // No event, no file of the run, no report and nothing inspect prints holds the page's value, nor the text the test
    // typed into a password field in any event.
    const searched = { events: JSON.stringify(finished.events), report: `${finished.stdout}\n${finished.stderr}`, inspect: `${inspected.stdout}\n${inspected.stderr}` }
    for (const [where, text] of Object.entries(searched)) assert.equal(textHolds(text, PASSWORD_CANARY), false, `the ${where} hold the page's value`)
    assert.deepEqual(filesHolding(finished.output, PASSWORD_CANARY, (paths) => t.diagnostic(`files a running browser held for itself, not searched: ${paths.join(', ')}`)), [], 'no file of the run holds the value in any form')
    assert.equal(textHolds(searched.events, typedText), false, 'no event holds the plain text typed into a password field')
    // Some tests failed their checks, so the run exits 1 on either driver, though Retest's own refuses members by name.
    assert.equal(finished.exit.code, 1, finished.stderr)
  })
}

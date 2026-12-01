import type { TestContext } from 'node:test'
import type { TaskApp } from '../../fixtures/task-app/server.ts'
import type { EngineName, TestEngine } from './engines.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { HELD_IMAGE_MS, READS_TITLE } from '../../fixtures/task-app/reads-page.ts'
import { leftOutMembers, leftOutMessage } from '../../src/api/left-out.ts'
import { openApp } from './browser-harness.ts'
import { configSource, eventsOf, filesHolding, runProject, testNamed, textHolds, writeProject, type FinishedRun } from './cli-harness.ts'
import { drivenByPlaywright, engineUnderTest } from './engines.ts'

// Lane D6, C-065 to C-070b: navigation options, the whole address and title, the reads of an element, the waits, and
// clear, focus, blur and a scroll into view, through whole runs of `retest run` on Chromium, Firefox and WebKit on the
// Playwright driver. Each read is a look the runner serves and records; a value check on it is the test's own, so a test
// with only such checks passes with R2's warning. A password field's value and a field a secret was typed into are
// never read (R1). focus() goes only to an element a person could reach (R7). With the switch off, Retest's own
// Chromium driver refuses each new member by name with the one error, and what it already did stays as it was.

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

// The secrets the runs declare. Each is made of characters an address writes as they are.
const cardSecret = 'card-4242-value'
const querySecret = 'query-7Q-secret'

const names = {
  address: 'page.url() gives the whole address at once, and follows a new query',
  secretAddress: 'page.url() hides a secret the page put in its address',
  title: 'page.title() gives the whole title',
  commit: 'goto waits for the commit alone when the test asks',
  referer: 'goto sends the Referer the test gives',
  missing: 'a navigation to a 404 page passes, and its event records the status',
  noEntry: 'goBack with no earlier entry stays where it is and passes',
  reads: 'each read gives what the page holds',
  valueOnly: 'a test whose only check is of a read value passes with R2 warning',
  ambiguous: 'a read that waits for one element fails at once on several',
  notFound: 'a read that finds no element fails when its time runs out',
  notHtml: 'innerText() of an element that is not HTML fails',
  password: "inputValue() of a password field is refused under R1",
  secretField: "inputValue() of a field a secret was typed into is refused under R1, whatever the page made of it",
  secretCheck: 'a value check on a field a secret was typed into judges its value and writes neither form of the secret',
  waits: 'waitFor, waitForURL, waitForLoadState and waitForTimeout wait in the runner',
  waitHidden: 'waitFor hidden fails when the element stays visible',
  later: 'waitForURL waits for an address the page changes a while later, so a check of it right after passes',
  notWaited: 'a check of an address the page changes a while later, made right after the click, fails without the wait',
  predicate: 'waitForURL refuses a function by name',
  clearFocus: 'clear, focus, blur and scrollIntoViewIfNeeded act as a person would',
  focusHidden: 'focus on a hidden element is refused under R7',
  focusCovered: 'focus on a covered element is refused under R7',
  focusPlain: 'focus on an element that cannot take the focus fails',
  content: 'page.content() is refused by name',
  ariaSnapshot: 'locator.ariaSnapshot() is refused by name',
} as const

function playwrightTests(app: TaskApp): string {
  return `import { expect, secret, test } from '@rehearsal-labs/retest'

const base = ${JSON.stringify(app.url)}

test(${JSON.stringify(names.address)}, async ({ page }) => {
  await page.goto('/reads/next?page=2&token=open-token')
  expect(page.url()).toBe(base + '/reads/next?page=2&token=open-token')
  await page.getByTestId('move').click()
  await expect(page.getByTestId('moved')).toHaveText('Moved')
  expect(page.url()).toBe(base + '/reads/next?page=3#moved')
  expect(await page.url()).toBe(base + '/reads/next?page=3#moved')
})

test(${JSON.stringify(names.secretAddress)}, async ({ page }) => {
  await page.goto('/reads/secrets')
  await page.getByLabel('Query').fill(secret('query'))
  await page.getByRole('button', { name: 'Search' }).click()
  await expect(page.getByTestId('heading')).toHaveText('Next')
  expect(page.url()).toBe(base + '/reads/next?q={{query}}')
})

test(${JSON.stringify(names.title)}, async ({ page }) => {
  await page.goto('/reads')
  expect(await page.title()).toBe(${JSON.stringify(READS_TITLE)})
  await expect(page).toHaveTitle(${JSON.stringify(READS_TITLE)})
})

test(${JSON.stringify(names.commit)}, async ({ page }) => {
  await page.goto('/reads/slow', { waitUntil: 'commit' })
  await page.waitForLoadState('load')
  await page.goto('/reads/slow')
  await expect(page.getByTestId('slow')).toHaveText('Slow page')
})

test(${JSON.stringify(names.referer)}, async ({ page }) => {
  await page.goto('/reads/referer', { referer: 'https://example.com/from' })
  await expect(page.getByTestId('referer')).toHaveText('https://example.com/from')
})

test(${JSON.stringify(names.missing)}, async ({ page }) => {
  await page.goto('/reads/missing')
  await expect(page.getByTestId('missing')).toHaveText('Not here')
})

test(${JSON.stringify(names.noEntry)}, async ({ page }) => {
  await page.goBack()
  await page.goto('/reads/next')
  await expect(page.getByTestId('heading')).toHaveText('Next')
})

test(${JSON.stringify(names.reads)}, async ({ page }) => {
  await page.goto('/reads')
  const mixed = page.getByTestId('mixed')
  expect(await mixed.textContent()).toBe("Shown hidden/* a script's text */")
  expect(await mixed.innerText()).toBe('Shown')
  expect(await page.getByTestId('email-label').inputValue()).toBe('ada@tasks.example')
  expect(await page.getByTestId('name').inputValue()).toBe('Ada')
  expect(await page.getByTestId('docs').getAttribute('href')).toBe('/reads/next?page=2')
  expect(await page.getByTestId('docs').getAttribute('target')).toBe(null)
  expect(await page.getByRole('listitem').count()).toBe(3)
  expect(await page.getByRole('listitem').allTextContents()).toEqual(['Milk', 'Bread', 'Eggs'])
  const items = await page.getByRole('listitem').all()
  expect(items.length).toBe(3)
  await expect(items[1]!).toHaveText('Bread')
  expect(await page.getByTestId('off').isEnabled()).toBe(false)
  expect(await page.getByTestId('agree').isChecked()).toBe(true)
  expect(await page.getByTestId('status').isVisible()).toBe(true)
  expect(await page.getByTestId('nothing-here').isVisible()).toBe(false)
  expect(await page.getByTestId('box').boundingBox()).toEqual({ x: 10, y: 20, width: 100, height: 50 })
  await expect(page.getByTestId('status')).toHaveText('Saved')
})

test(${JSON.stringify(names.valueOnly)}, async ({ page }) => {
  await page.goto('/reads')
  expect(await page.getByTestId('status').textContent()).toBe('Saved')
})

test(${JSON.stringify(names.ambiguous)}, async ({ page }) => {
  await page.goto('/reads')
  await page.getByRole('listitem').textContent()
})

test(${JSON.stringify(names.notFound)}, async ({ page }) => {
  await page.goto('/reads')
  await page.getByTestId('nothing-here').textContent({ timeout: 500 }) // nothing matches, so the read only has to run out
})

test(${JSON.stringify(names.notHtml)}, async ({ page }) => {
  await page.goto('/reads')
  await page.getByTestId('drawing').innerText()
})

test(${JSON.stringify(names.password)}, async ({ page }) => {
  await page.goto('/reads')
  await page.getByTestId('password').inputValue()
})

test(${JSON.stringify(names.secretField)}, async ({ page }) => {
  await page.goto('/reads/secrets')
  await page.getByLabel('Card').fill(secret('card'))
  await page.getByLabel('Query').focus()
  await page.getByLabel('Card').inputValue()
})

test(${JSON.stringify(names.secretCheck)}, async ({ page }) => {
  await page.goto('/reads/secrets')
  await expect(page.getByLabel('Password')).toHaveValue('')
  await page.getByLabel('Card').fill(secret('card'))
  await expect(page.getByLabel('Card')).toHaveValue('{{card}}')
  await page.getByLabel('Query').focus()
  await expect(page.getByLabel('Card')).toHaveValue('wrong', { timeout: 500 }) // the page turned the card round, so the check only has to run out
})

test(${JSON.stringify(names.waits)}, async ({ page }) => {
  await page.goto('/reads')
  await page.getByTestId('later').waitFor()
  await page.getByTestId('spinner').waitFor({ state: 'detached' })
  await page.waitForTimeout(50)
  await page.getByTestId('docs').click()
  await page.waitForURL('**/reads/next?page=2')
  await page.getByTestId('move').click()
  await page.waitForURL(/page=3#moved$/, { waitUntil: 'domcontentloaded' })
  await page.waitForLoadState('networkidle')
  await expect(page.getByTestId('moved')).toHaveText('Moved')
})

test(${JSON.stringify(names.later)}, async ({ page }) => {
  await page.goto('/reads/later')
  await page.getByTestId('later').click()
  await page.waitForURL(/\\?done=1$/)
  expect(page.url()).toMatch(/\\?done=1$/)
})

test(${JSON.stringify(names.notWaited)}, async ({ page }) => {
  await page.goto('/reads/later')
  await page.getByTestId('later').click()
  expect(page.url()).toMatch(/\\?done=1$/) // the page changes its address a while after the click
})

test(${JSON.stringify(names.waitHidden)}, async ({ page }) => {
  await page.goto('/reads')
  await page.getByTestId('status').waitFor({ state: 'hidden', timeout: 500 }) // the status stays shown, so the wait only has to run out
})

test(${JSON.stringify(names.predicate)}, async ({ page }) => {
  await page.goto('/reads')
  await page.waitForURL((url) => url.pathname === '/reads')
})

test(${JSON.stringify(names.clearFocus)}, async ({ page }) => {
  await page.goto('/reads')
  await page.getByTestId('search').clear()
  await expect(page.getByTestId('search')).toHaveValue('')
  await page.getByTestId('title').focus()
  await page.getByTestId('title').blur()
  await expect(page.getByTestId('heard')).toHaveText('search= title-focus title-blur')
  await page.getByTestId('far').scrollIntoViewIfNeeded()
  await expect(page.getByTestId('heard')).toHaveText('search= title-focus title-blur scrolled')
})

test(${JSON.stringify(names.focusHidden)}, async ({ page }) => {
  await page.goto('/reads')
  await page.getByTestId('hidden-field').focus({ timeout: 500 }) // the field stays hidden, so the focus only has to run out
})

test(${JSON.stringify(names.focusCovered)}, async ({ page }) => {
  await page.goto('/reads')
  await page.getByTestId('covered').focus({ timeout: 500 }) // the cover stays, so the focus only has to run out
})

test(${JSON.stringify(names.focusPlain)}, async ({ page }) => {
  await page.goto('/reads')
  await page.getByTestId('plain').focus({ timeout: 500 }) // the text never takes the focus, so the focus only has to run out
})

test(${JSON.stringify(names.content)}, async ({ page }) => {
  await page.goto('/reads')
  page.content()
})

test(${JSON.stringify(names.ariaSnapshot)}, async ({ page }) => {
  await page.goto('/reads')
  page.getByTestId('status').ariaSnapshot()
})
`
}

// On Retest's own drivers each new member that needs the driver is refused with the one error, by its capability.
const ownNames = {
  read: 'a read of an element is refused by name',
  waitFor: 'locator.waitFor() is refused by name',
  waitForURL: 'page.waitForURL() is refused by name',
  loadState: 'goto with a load state other than load is refused by name',
  focus: 'focus() is refused by name',
  scroll: 'scrollIntoViewIfNeeded() is refused by name',
  stays: 'what Retest already did stays: page.url() is the awaited origin and path, clear() is fill(""), goBack with no entry fails',
} as const

function ownDriverTests(): string {
  return `import { expect, test } from '@rehearsal-labs/retest'

test(${JSON.stringify(ownNames.read)}, async ({ page }) => {
  await page.goto('/reads')
  await page.getByTestId('status').textContent()
})

test(${JSON.stringify(ownNames.waitFor)}, async ({ page }) => {
  await page.goto('/reads')
  await page.getByTestId('status').waitFor()
})

test(${JSON.stringify(ownNames.waitForURL)}, async ({ page }) => {
  await page.goto('/reads')
  await page.waitForURL('**/reads')
})

test(${JSON.stringify(ownNames.loadState)}, async ({ page }) => {
  await page.goto('/reads', { waitUntil: 'networkidle' })
})

test(${JSON.stringify(ownNames.focus)}, async ({ page }) => {
  await page.goto('/reads')
  await page.getByTestId('title').focus()
})

test(${JSON.stringify(ownNames.scroll)}, async ({ page }) => {
  await page.goto('/reads')
  await page.getByTestId('far').scrollIntoViewIfNeeded()
})

test(${JSON.stringify(ownNames.stays)}, async ({ page }) => {
  await page.goto('/reads?tab=1', { waitUntil: 'load' })
  expect(await page.url()).toMatch(/\\/reads$/)
  await page.getByTestId('search').clear()
  await expect(page.getByTestId('search')).toHaveValue('')
  await page.waitForTimeout(10)
})
`
}

async function run(t: TestContext, engine: TestEngine, app: TaskApp, source: string): Promise<FinishedRun> {
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: ${engine.target(`baseUrl: ${JSON.stringify(app.url)}`)} }, secrets: { card: env('RETEST_D6_CARD'), query: env('RETEST_D6_QUERY') } }`),
    'tests/reads.retest.ts': source,
  })
  return runProject(t, root, { env: { ...engine.environment, RETEST_D6_CARD: cardSecret, RETEST_D6_QUERY: querySecret } })
}

/** What a test ended as: its status, the failure's class, its message and its details. */
function ending(finished: FinishedRun, name: string): { status: string; class?: string; message?: string; details?: Readonly<Record<string, unknown>> } {
  const result = testNamed(finished, name)
  const failed = result.failure
  return { status: result.status, ...(failed === undefined ? {} : { class: failed.class, message: failed.message, ...(failed.details === undefined ? {} : { details: failed.details }) }) }
}

function testIdOf(finished: FinishedRun, name: string): string {
  return testNamed(finished, name).testId
}

for (const engine of engines) {
  test(`${engine.label}: navigation and page reads on the Playwright driver`, { skip: onPlaywright ? false : 'the Playwright driver only' }, async (t) => {
    const app = await openApp(t)
    const finished = await run(t, engine, app, playwrightTests(app))
    assert.equal(finished.exit.code, 1, finished.stderr)

    for (const name of [names.address, names.secretAddress, names.title, names.commit, names.referer, names.missing, names.noEntry, names.reads, names.waits, names.clearFocus]) {
      assert.deepEqual(ending(finished, name), { status: 'passed' }, name)
      assert.equal(testNamed(finished, name).warning, undefined, `${name} checked the page`)
    }

    // C-065: the commit came before the held image let the page load; the goto that waited for load took that long.
    const gotos = eventsOf(finished.events, 'action.completed').filter((event) => event.testId === testIdOf(finished, names.commit) && event.command === 'goto')
    assert.deepEqual(gotos.map((event) => event.waitUntil), ['commit', undefined])
    const [committed, loaded] = gotos
    assert.ok(committed !== undefined && committed.durationMs < HELD_IMAGE_MS, `the goto that waited for the commit took ${committed?.durationMs} ms`)
    assert.ok(loaded !== undefined && loaded.durationMs >= HELD_IMAGE_MS - 100, `the goto that waited for load took ${loaded?.durationMs} ms`)
    const referred = eventsOf(finished.events, 'action.completed').find((event) => event.testId === testIdOf(finished, names.referer) && event.command === 'goto')
    assert.equal(referred?.referer, 'https://example.com/from')
    const missing = eventsOf(finished.events, 'navigation').filter((event) => event.testId === testIdOf(finished, names.missing))
    assert.deepEqual(missing.map((event) => event.status), [404])
    const back = eventsOf(finished.events, 'action.completed').find((event) => event.testId === testIdOf(finished, names.noEntry) && event.command === 'goBack')
    assert.equal(back?.stayed, true, 'the step records that goBack stayed where it was')

    // C-067: the test reads the whole title; the record keeps its cut.
    const titled = eventsOf(finished.events, 'navigation').find((event) => event.testId === testIdOf(finished, names.title))
    assert.equal(titled?.title, READS_TITLE.slice(0, 300).trimEnd())

    // C-069: each read is a look the runner served and recorded, with what it read.
    const looks = eventsOf(finished.events, 'observation').filter((event) => event.testId === testIdOf(finished, names.reads))
    assert.ok(looks.some((look) => look.observed.read?.textContent?.text === "Shown hidden/* a script's text */"), 'the textContent read is recorded')
    assert.ok(looks.some((look) => look.observed.read?.box?.width === 100), 'the boundingBox read is recorded')

    // The page changes its address 1.5 seconds after the click (reads-page.ts): the check after waitForURL passes, and
    // the same check made at once fails on the address as it still was. Its only check is of a read, so R2 may warn.
    assert.equal(ending(finished, names.later).status, 'passed', JSON.stringify(ending(finished, names.later)))
    const notWaited = ending(finished, names.notWaited)
    assert.deepEqual([notWaited.status, notWaited.class], ['failed', 'check_failed'], JSON.stringify(notWaited))
    assert.ok(notWaited.message?.includes('/reads/later') === true && !notWaited.message.includes('done=1"'), notWaited.message)

    // R2: a value check on a read is the test's own.
    const valueOnly = testNamed(finished, names.valueOnly)
    assert.equal(valueOnly.status, 'passed')
    assert.equal(valueOnly.warning?.message.includes('Nothing in this test checked the page.'), true, JSON.stringify(valueOnly.warning))

    const ambiguous = ending(finished, names.ambiguous)
    assert.equal(ambiguous.class, 'ambiguous', JSON.stringify(ambiguous))
    assert.match(ambiguous.message ?? '', /^getByRole\('listitem'\)\.textContent\(\) needs exactly one element, and getByRole\('listitem'\) matches 3\./)
    const notFound = ending(finished, names.notFound)
    assert.equal(notFound.class, 'not_found', JSON.stringify(notFound))
    assert.match(notFound.message ?? '', /^getByTestId\('nothing-here'\)\.textContent\(\) found no element within 500 ms\./)
    assert.equal(ending(finished, names.notHtml).class, 'usage')
    assert.match(ending(finished, names.notHtml).message ?? '', /its element is not an HTML element/)

    // R1: the field's value never leaves the page, and no record holds what the page made of the secret.
    const password = ending(finished, names.password)
    assert.deepEqual([password.class, password.details?.['rule'], password.details?.['withheld']], ['usage', 'R1', 'password'], JSON.stringify(password))
    const secretField = ending(finished, names.secretField)
    assert.deepEqual([secretField.class, secretField.details?.['rule'], secretField.details?.['withheld']], ['usage', 'R1', 'secret'], JSON.stringify(secretField))
    // R1 for every look: the checks judged the card's value, and its failure says the value is withheld, so no event and
    // no file of the run holds the secret or what the page made of it.
    const secretCheck = ending(finished, names.secretCheck)
    assert.equal(secretCheck.class, 'check_failed', JSON.stringify(secretCheck))
    assert.match(
      secretCheck.message ?? '',
      /^getByLabel\('Card'\) has a value Retest does not write down, since it is the value of a field Retest typed a secret into \(R1\), expected "wrong"\./,
    )
    const checked = eventsOf(finished.events, 'assertion.passed').filter((event) => event.testId === testIdOf(finished, names.secretCheck))
    // An empty password field's value is withheld too (D143); the card field Retest typed a secret into shows its name.
    assert.deepEqual(checked.map((event) => [event.matcher, event.actual?.text]), [['toHaveValue', 'withheld: the value of a password field (R1)'], ['toHaveValue', '{{card}}']])
    const failedCheck = eventsOf(finished.events, 'assertion.failed').find((event) => event.testId === testIdOf(finished, names.secretCheck))
    assert.equal(failedCheck?.actual?.text, 'withheld: the value of a field Retest typed a secret into (R1)')
    const withheldLooks = eventsOf(finished.events, 'observation').filter((event) => event.testId === testIdOf(finished, names.secretCheck) && event.observed.valueWithheld !== undefined)
    for (const [why, field] of [['secret', 'the turned card'], ['password', 'the empty password field']] as const) {
      const looks = withheldLooks.filter((look) => look.observed.valueWithheld === why)
      assert.ok(looks.length > 0 && looks.every((look) => look.observed.value === null), `each look at ${field} withheld its value`)
    }
    const written = JSON.stringify(finished.events)
    for (const value of [cardSecret, [...cardSecret].reverse().join(''), querySecret]) {
      assert.equal(textHolds(written, value), false, `no event holds ${value}`)
      assert.deepEqual(filesHolding(finished.output, value), [], `no file of the run holds ${value}`)
    }

    const waitHidden = ending(finished, names.waitHidden)
    assert.equal(waitHidden.class, 'timeout', JSON.stringify(waitHidden))
    assert.match(waitHidden.message ?? '', /^getByTestId\('status'\)\.waitFor\(\{ state: 'hidden' \}\) ran out of its 500 ms: its element is still visible\./)
    const predicate = ending(finished, names.predicate)
    assert.deepEqual([predicate.class, predicate.details?.['rule']], ['unsupported', 'R6'], JSON.stringify(predicate))
    assert.match(predicate.message ?? '', /Raw Playwright access has a predicate for page\.waitForURL\(\): give the test \{ raw: true \} and call page\.raw\(\)\.$/)

    const hidden = ending(finished, names.focusHidden)
    assert.deepEqual([hidden.class, hidden.details?.['rule']], ['not_actionable', 'R7'], JSON.stringify(hidden))
    assert.match(hidden.message ?? '', /^Refused: R7 real-input\nCould not focus getByTestId\('hidden-field'\) within 500 ms: it is not visible\./)
    const covered = ending(finished, names.focusCovered)
    assert.deepEqual([covered.class, covered.details?.['rule'], covered.details?.['check']], ['not_actionable', 'R7', 'hit-target'], JSON.stringify(covered))
    const plain = ending(finished, names.focusPlain)
    assert.deepEqual([plain.class, plain.details?.['rule'], plain.details?.['check']], ['not_actionable', 'R7', 'focused'], JSON.stringify(plain))

    // Each is a row of the one table of what Retest leaves out, refused in its words (src/api/left-out.ts).
    for (const [name, owner, member] of [[names.content, 'page', 'content'], [names.ariaSnapshot, 'locator', 'ariaSnapshot']] as const) {
      const row = leftOutMembers[owner].find((each) => each.name === member)
      assert.ok(row !== undefined, `${owner}.${member} is a row of the table`)
      const refused = ending(finished, name)
      assert.equal(refused.class, 'unsupported', name)
      assert.equal(refused.message, leftOutMessage(owner, row), name)
      assert.ok(refused.message?.endsWith(` Raw Playwright access has ${owner}.${member}(): give the test { raw: true } and call page.raw().`), name)
    }
  })

  test(`${engine.label}: Retest's own driver refuses each new member by name and keeps what it did`, { skip: onPlaywright ? "Retest's own drivers only" : false }, async (t) => {
    const app = await openApp(t)
    const finished = await run(t, engine, app, ownDriverTests())
    // A refusal by name ends its test as Retest's own error, and a run with one exits 2.
    assert.equal(finished.exit.code, 2, finished.stderr)
    for (const [name, capability] of [[ownNames.read, 'elementReads'], [ownNames.waitFor, 'elementReads'], [ownNames.waitForURL, 'loadStates'], [ownNames.loadState, 'loadStates'], [ownNames.focus, 'focus'], [ownNames.scroll, 'scroll']] as const) {
      const refused = ending(finished, name)
      assert.equal(refused.class, 'unsupported', `${name}: ${JSON.stringify(refused)}`)
      assert.equal(refused.details?.['capability'], capability, name)
      assert.match(refused.message ?? '', new RegExp(`^Not supported: ${capability}\\nRetest's own Chromium driver cannot `), name)
    }
    assert.deepEqual(ending(finished, ownNames.stays), { status: 'passed' })
  })
}

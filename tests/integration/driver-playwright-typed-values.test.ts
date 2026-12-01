import type { TestContext } from 'node:test'
import type { TaskApp } from '../../fixtures/task-app/server.ts'
import type { EngineName, TestEngine } from './engines.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PASSWORD_CANARY } from '../../fixtures/task-app/reads-page.ts'
import { openApp } from './browser-harness.ts'
import { configSource, eventsOf, runCli, runProject, testNamed, writeProject, type FinishedRun } from './cli-harness.ts'
import { drivenByPlaywright, engineUnderTest } from './engines.ts'
import { filesHolding, reformattedForms, textHolds } from './secret-search.ts'

// R1 (D143, D190), on the Playwright driver: what a page makes of a secret Retest typed, and of a password field's
// value, reaches no record in any form Retest recognises. The page groups a card number in fours and keeps it in its
// value attribute and a data- mirror, upper-cases a code in the field and in a data- copy, sets a PIN field's maxlength to
// the PIN, upper-cases an editable note and a textarea's text, swaps a password field for a new text field, and turns a
// password field in a frame to text from a button in the top page. Retest judges each as it is; the checks' words and
// actual, the looks' records and the reads give none of it. A data- attribute that does not hold the field's value, as a
// data-state, reads as usual on a password field and on a secret's field. One form is the named loss of D190: a key the
// page reversed into a data- attribute is not recognised, so a read gives it and the events hold it; the search finds
// exactly that and nothing else in any event, file of the run, report or `retest inspect`. Retest's own drivers cover
// none of these but a password field's own value (docs/rules.md), so this file runs with the driver only.

const onPlaywright = drivenByPlaywright()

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

const engines: readonly TestEngine[] = (['chromium', 'firefox', 'webkit'] as const).map(engineNamed)

// The secrets the run declares, each made of characters an address writes as they are.
const secrets = { card: '4242424242424242', code: 'code-canary-xyz7', note: 'note-canary-qwer', key: 'key-canary-asdfgh', rev: 'rev-canary-plmk', pin: '7391' } as const
// The PIN is left out of the search: four digits turn up by chance in timings, sizes and pictures.
const searchedSecrets = [secrets.card, secrets.code, secrets.note, secrets.key, secrets.rev, PASSWORD_CANARY]
// D190's named loss: the key the page reversed into a data- attribute.
const reversedKey = [...secrets.rev].reverse().join('')
const file = 'tests/typed.retest.ts'

const names = {
  cardAttribute: "a check of the value attribute of a field a secret was typed into is refused, whatever the page made of it",
  cardRead: "a read of the value attribute of a field a secret was typed into is refused",
  cardMirror: "a read of a data- attribute that holds a secret field's value in groups is refused",
  upper: "a failing check of a data- attribute that holds a secret field's value upper-cased says it holds what the field holds",
  pin: 'a check of the maxlength of a PIN field that equals the PIN typed says it holds what the field holds',
  stateSecret: "a data-state of a field a secret was typed into reads as any attribute does",
  statePassword: 'a data-state and a data-invalid of a password field read as any attribute does',
  reversed: 'a read of a data- attribute holding a secret reversed gives it, which is the named loss',
  code: 'a failing value check on a field whose secret the page upper-cased writes none of it',
  note: 'a failing text check on an editable element a secret was typed into writes [withheld] for its text',
  box: 'a failing text check on an element holding a textarea a secret was typed into leaves the textarea out',
  swap: 'a password field the page swapped for a new text field keeps its value out',
  swapRead: 'a read of a password field the page swapped for a new text field is refused',
  frame: 'a password field in a frame, turned to text from the top page, keeps its value out',
} as const

// The checks give a value that never matches only their own short time, since nothing on the page changes it.
const source = `import { expect, secret, test } from '@rehearsal-labs/retest'

async function typed(page, field, name) {
  await page.goto('/reads/typed')
  await page.getByTestId(field).fill(secret(name))
  await page.getByTestId('other').focus()
}

test(${JSON.stringify(names.cardAttribute)}, async ({ page }) => {
  await typed(page, 'card', 'card')
  await expect(page.getByTestId('card')).toHaveAttribute('value', /\\d{4}$/, { timeout: 500 }) // withheld, so the check only has to run out
})

test(${JSON.stringify(names.cardRead)}, async ({ page }) => {
  await typed(page, 'card', 'card')
  await page.getByTestId('card').getAttribute('value')
})

test(${JSON.stringify(names.cardMirror)}, async ({ page }) => {
  await typed(page, 'card', 'card')
  await page.getByTestId('card').getAttribute('data-value')
})

test(${JSON.stringify(names.upper)}, async ({ page }) => {
  await typed(page, 'code', 'code')
  await expect(page.getByTestId('code')).toHaveAttribute('data-upper', 'nothing like it', { timeout: 500 }) // withheld, so the check only has to run out
})

test(${JSON.stringify(names.pin)}, async ({ page }) => {
  await typed(page, 'pin', 'pin')
  await expect(page.getByTestId('pin')).toHaveAttribute('maxlength', '7391', { timeout: 500 }) // withheld, so the check only has to run out
})

test(${JSON.stringify(names.stateSecret)}, async ({ page }) => {
  await typed(page, 'code', 'code')
  await expect(page.getByTestId('code')).toHaveAttribute('data-state', 'ready')
})

test(${JSON.stringify(names.statePassword)}, async ({ page }) => {
  await page.goto('/reads/swap')
  await expect(page.getByLabel('Secret')).toHaveAttribute('data-state', 'invalid')
  await expect(page.getByLabel('Secret')).toHaveAttribute('data-invalid', '')
})

test(${JSON.stringify(names.reversed)}, async ({ page }) => {
  await typed(page, 'rev', 'rev')
  await expect(page.getByTestId('rev')).toBeVisible()
  const shown = await page.getByTestId('rev').getAttribute('data-reversed')
  expect(shown?.length).toBe(15)
})

test(${JSON.stringify(names.code)}, async ({ page }) => {
  await typed(page, 'code', 'code')
  await expect(page.getByTestId('code')).toHaveValue('nothing like it', { timeout: 500 }) // the value never matches, so the check only has to run out
})

test(${JSON.stringify(names.note)}, async ({ page }) => {
  await typed(page, 'note', 'note')
  await expect(page.getByTestId('note')).toHaveText('nothing like it', { timeout: 500 }) // the text never matches, so the check only has to run out
})

test(${JSON.stringify(names.box)}, async ({ page }) => {
  await typed(page, 'key', 'key')
  await expect(page.getByTestId('box')).toContainText('nothing like it', { timeout: 500 }) // the text never holds it, so the check only has to run out
})

test(${JSON.stringify(names.swap)}, async ({ page }) => {
  await page.goto('/reads/swap')
  await expect(page.getByTestId('status')).toHaveText('Hidden')
  await page.getByTestId('show').click()
  await expect(page.getByTestId('status')).toHaveText('Shown')
  await expect(page.getByLabel('Secret')).toHaveValue('nothing like it', { timeout: 500 }) // the value never matches, so the check only has to run out
})

test(${JSON.stringify(names.swapRead)}, async ({ page }) => {
  await page.goto('/reads/swap')
  await expect(page.getByTestId('status')).toHaveText('Hidden')
  await page.getByTestId('show').click()
  await expect(page.getByTestId('status')).toHaveText('Shown')
  await page.getByLabel('Secret').inputValue()
})

test(${JSON.stringify(names.frame)}, async ({ page }) => {
  await page.goto('/reads/framed')
  await expect(page.getByTestId('status')).toHaveText('Hidden')
  await page.getByTestId('show').click()
  await expect(page.getByTestId('status')).toHaveText('Shown')
  await expect(page.frame(page.getByTestId('widget')).getByTestId('inner')).toHaveValue('nothing like it', { timeout: 500 }) // the value never matches, so the check only has to run out
})
`

async function run(t: TestContext, engine: TestEngine, app: TaskApp): Promise<FinishedRun> {
  const declared = Object.keys(secrets)
    .map((name) => `${name}: env('RETEST_TYPED_${name.toUpperCase()}')`)
    .join(', ')
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: ${engine.target(`baseUrl: ${JSON.stringify(app.url)}`)} }, secrets: { ${declared} } }`),
    [file]: source,
  })
  const values = Object.fromEntries(Object.entries(secrets).map(([name, value]) => [`RETEST_TYPED_${name.toUpperCase()}`, value]))
  // The human report is what the run printed; the HTML report is written into the run folder after, so both are searched.
  const finished = await runProject(t, root, { env: { ...engine.environment, ...values }, reporter: 'human' })
  const reported = await runCli(t, ['report', finished.output], { env: { NO_COLOR: '1' } })
  assert.equal(reported.exit.code, 0, reported.stderr)
  return finished
}

function ending(finished: FinishedRun, name: string): { status: string; class?: string; message?: string; details?: Readonly<Record<string, unknown>> } {
  const result = testNamed(finished, name)
  const failed = result.failure
  return { status: result.status, ...(failed === undefined ? {} : { class: failed.class, message: failed.message, ...(failed.details === undefined ? {} : { details: failed.details }) }) }
}

const passwordActual = 'withheld: the value of a password field (R1)'
const withheldNote = 'Retest writes [withheld] in place of the text of a field it typed a secret into (R1).'

for (const engine of engines) {
  test(`${engine.label}: what a page makes of a typed secret or a password reaches no record`, { skip: onPlaywright ? false : 'the Playwright driver only' }, async (t) => {
    const app = await openApp(t)
    const finished = await run(t, engine, app)
    assert.equal(finished.exit.code, 1, finished.stderr)

    // Finding 1: the value attribute and a data- mirror of a secret's field are withheld, from a check and from a read.
    const attribute = ending(finished, names.cardAttribute)
    assert.equal(attribute.class, 'check_failed', JSON.stringify(attribute))
    assert.match(attribute.message ?? '', /^Retest does not read the value attribute of a field it typed a secret into, since the page may have changed the secret into a form no redactor finds \(R1\)\./)
    for (const name of [names.cardRead, names.cardMirror]) {
      const refused = ending(finished, name)
      assert.deepEqual([refused.class, refused.details?.['rule'], refused.details?.['withheld']], ['usage', 'R1', 'secret'], `${name}: ${JSON.stringify(refused)}`)
    }
    const cardLooks = eventsOf(finished.events, 'observation').filter((event) => [names.cardAttribute, names.cardRead, names.cardMirror].some((name) => event.testId === testNamed(finished, name).testId) && event.observed.read !== undefined)
    assert.ok(cardLooks.length > 0, 'the looks of the card checks and reads are recorded')
    for (const look of cardLooks) assert.deepEqual(look.observed.read, { withheld: 'secret' }, JSON.stringify(look.observed))

    // A secret the page upper-cased in its field: the value is withheld.
    // D190: a data- attribute holding the value, upper-cased, and a maxlength equal to the PIN are withheld, and the words
    // say they hold what the field holds, never the value.
    for (const [name, attribute] of [[names.upper, 'data-upper'], [names.pin, 'maxlength']] as const) {
      const held = ending(finished, name)
      assert.equal(held.class, 'check_failed', `${name}: ${JSON.stringify(held)}`)
      assert.match(held.message ?? '', new RegExp(`^Retest does not read the attribute "${attribute}" of a field it typed a secret into: it holds what the field holds, which Retest never writes down \\(R1\\)\\.`), name)
    }
    // A data- attribute that does not hold the value is read as usual, on a secret's field and on a password field.
    for (const name of [names.stateSecret, names.statePassword]) assert.deepEqual(ending(finished, name), { status: 'passed' }, name)
    const states = eventsOf(finished.events, 'assertion.passed').filter((event) => [names.stateSecret, names.statePassword].some((name) => event.testId === testNamed(finished, name).testId))
    assert.deepEqual(states.map((event) => event.actual?.text), ['ready', 'invalid', ''])
    // The named loss: the reversed key is not recognised, so the read gives it.
    assert.equal(ending(finished, names.reversed).status, 'passed', JSON.stringify(ending(finished, names.reversed)))

    const code = ending(finished, names.code)
    assert.equal(code.class, 'check_failed', JSON.stringify(code))
    assert.match(code.message ?? '', /has a value Retest does not write down, since it is the value of a field Retest typed a secret into \(R1\)/)

    // Finding 2: an editable element's text, and a textarea's inside the element a check reads, are written as [withheld].
    const note = ending(finished, names.note)
    assert.equal(note.class, 'check_failed', JSON.stringify(note))
    assert.match(note.message ?? '', /^getByTestId\('note'\) has text "\[withheld\]", expected "nothing like it"\./)
    assert.ok(note.message?.includes(withheldNote), note.message)
    const box = ending(finished, names.box)
    assert.equal(box.class, 'check_failed', JSON.stringify(box))
    assert.match(box.message ?? '', /^getByTestId\('box'\) has text "[^"]*\[withheld\][^"]*Saved[^"]*", expected it to contain "nothing like it"\./)
    assert.ok(box.message?.includes(withheldNote), box.message)
    const textLooks = eventsOf(finished.events, 'observation').filter((event) => [names.note, names.box].some((name) => event.testId === testNamed(finished, name).testId) && event.observed.textWithheld === true)
    assert.ok(textLooks.length > 0 && textLooks.every((look) => look.observed.text?.text.includes('[withheld]') === true), 'each look at the note and the box writes [withheld]')

    // Finding 3: a password field swapped for a new text field, and one in a frame turned to text, stay withheld.
    for (const name of [names.swap, names.frame]) {
      const failed = ending(finished, name)
      assert.equal(failed.class, 'check_failed', `${name}: ${JSON.stringify(failed)}`)
      assert.match(failed.message ?? '', /has a value Retest does not write down, since it is the value of a password field \(R1\)/, name)
      const assertion = eventsOf(finished.events, 'assertion.failed').find((event) => event.testId === testNamed(finished, name).testId && event.matcher === 'toHaveValue')
      assert.equal(assertion?.actual?.text, passwordActual, name)
    }
    const swapRead = ending(finished, names.swapRead)
    assert.deepEqual([swapRead.class, swapRead.details?.['rule'], swapRead.details?.['withheld']], ['usage', 'R1', 'password'], JSON.stringify(swapRead))

    // Nothing holds a secret, or the page's password, in any form the page made of it, but the named loss: the reversed
    // key, which the events hold since a read gave it.
    const inspected = await runCli(t, ['inspect', finished.output], { env: { NO_COLOR: '1' } })
    const searched = { events: JSON.stringify(finished.events), report: `${finished.stdout}\n${finished.stderr}`, inspect: `${inspected.stdout}\n${inspected.stderr}` }
    const found: string[] = []
    for (const value of searchedSecrets) {
      for (const form of reformattedForms(value)) {
        for (const [where, text] of Object.entries(searched)) if (textHolds(text, form)) found.push(`${where}: ${form}`)
        for (const held of filesHolding(finished.output, form, (paths) => t.diagnostic(`files a running browser held for itself, not searched: ${paths.join(', ')}`))) found.push(`file ${JSON.stringify(held)}: ${form}`)
      }
    }
    assert.deepEqual(found.filter((line) => !line.endsWith(`: ${reversedKey}`)), [], 'nothing but the named loss is found')
    assert.ok(found.includes(`events: ${reversedKey}`), `the search finds the named loss in the events: ${found.join('; ')}`)
  })
}

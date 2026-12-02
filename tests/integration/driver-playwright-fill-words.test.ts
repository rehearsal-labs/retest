import type { TestContext } from 'node:test'
import type { EngineName, TestEngine } from './engines.ts'
import type { FinishedRun } from './cli-harness.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { servePages } from './browser-harness.ts'
import { configSource, runCli, runProject, testNamed, writeProject } from './cli-harness.ts'
import { engineUnderTest } from './engines.ts'
import { filesHolding, reformattedForms, textHolds } from './secret-search.ts'

// R1 for a fill the page refuses (the guard review of lane E, finding 1): a fill whose field took none of its text fails
// without the text and without what the field holds, whether the text was a name or a password typed as plain text, and
// a clear the page refuses reads as a clear. The fields refuse in each engine's own way: a beforeinput listener cancels
// the text where the browser lets it, so the read after the fill finds the field empty; on Firefox, whose fill is one
// composition no listener can cancel, and which tells of an input even into a field that keeps none of it, the field
// turns read-only as the composition starts, and the text never reaches it. The marker strings reach no event, file of
// the run, report or inspect.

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

const markers = { name: 'marker-name-qv7tz', password: 'marker-pass-h3wk9', code: 'marker-code-p4xr8' } as const

const refusing = `<!doctype html><meta charset="utf-8"><title>Refusing</title>
<label>Name <input id="name"></label>
<label>Password <input id="password" type="password"></label>
<label>Note <input id="note" value="Keep me"></label>
<label>Code <input id="code" maxlength="0"></label>
<script>
  for (const field of [document.querySelector('#name'), document.querySelector('#password')]) {
    field.addEventListener('beforeinput', (event) => event.preventDefault())
    field.addEventListener('compositionstart', () => { field.readOnly = true })
  }
  document.querySelector('#note').addEventListener('keydown', (event) => { if (event.key === 'Delete') event.preventDefault() })
</script>`

const names = { name: 'a name the field refuses', password: 'a password typed as plain text that the field refuses', clear: 'a clear the field refuses', code: 'a code into a field that can take no text' } as const

// The test file makes each marker from its parts as it runs, so the file itself holds no part of it the search looks for.
const made = (marker: string): string => `[${marker.split('-').map((part) => JSON.stringify(part)).join(', ')}].join('-')`

const source = `import { test } from '@rehearsal-labs/retest'

test(${JSON.stringify(names.name)}, async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Name').fill(${made(markers.name)})
})

test(${JSON.stringify(names.password)}, async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Password').fill(${made(markers.password)})
})

test(${JSON.stringify(names.code)}, async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Code').fill(${made(markers.code)})
})

test(${JSON.stringify(names.clear)}, async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Note').clear()
})
`

async function run(t: TestContext, engine: TestEngine): Promise<FinishedRun> {
  const site = await servePages(t, { '/': refusing })
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: ${engine.target(`baseUrl: ${JSON.stringify(site.url)}`)} } }`),
    'tests/refusing.retest.ts': source,
  })
  // The human report is what the run printed; the HTML report is written into the run folder after, so both are searched.
  const finished = await runProject(t, root, { env: { ...engine.environment }, reporter: 'human' })
  const reported = await runCli(t, ['report', finished.output], { env: { NO_COLOR: '1' } })
  assert.equal(reported.exit.code, 0, reported.stderr)
  return finished
}

const refused = 'Retest typed it once and does not type again. To check that the field refuses this text, type it with pressSequentially() and check its value.'

// What a fill into each refusing field answers: the read after it, or on Firefox the guard, which heard no text arrive.
function refusedFill(engine: TestEngine, label: string, field: string): { class: string; message: string } {
  if (engine.name === 'firefox') {
    return { class: 'outcome_unknown', message: `Retest typed into getByLabel('${label}'), but the text never reached the element's document, and the keyboard focus is on ${field}. Retest cannot tell what received the text.` }
  }
  return { class: 'not_actionable', message: `Could not fill getByLabel('${label}') with the text: the page received the text, but the field took none of it, and it is empty. ${refused}` }
}

for (const engine of engines) {
  test(`${engine.label}: a fill the field refuses fails without the text or what the field holds, and a refused clear reads as a clear`, async (t) => {
    const finished = await run(t, engine)
    assert.equal(finished.exit.code, 1, finished.stderr)
    const failure = (name: string): { class?: string; message?: string } => {
      const failed = testNamed(finished, name).failure
      return failed === undefined ? {} : { class: failed.class, message: failed.message }
    }
    assert.deepEqual(failure(names.name), refusedFill(engine, 'Name', '<input id="name">'))
    assert.deepEqual(failure(names.password), refusedFill(engine, 'Password', '<input id="password">'))
    // A field of maxlength 0: Firefox and WebKit tell of an input that changed nothing, which the guard reads at the event.
    assert.deepEqual(failure(names.code), { class: 'not_actionable', message: `Could not fill getByLabel('Code') with the text: the page received the text, but the field took none of it, and it is empty. ${refused}` })
    assert.deepEqual(failure(names.clear), { class: 'not_actionable', message: "Could not clear getByLabel('Note'): Retest pressed Delete to empty it, and the field kept its text. Retest pressed it once and does not press it again." })

    const inspected = await runCli(t, ['inspect', finished.output], { env: { NO_COLOR: '1' } })
    const searched = { events: JSON.stringify(finished.events), report: `${finished.stdout}\n${finished.stderr}`, inspect: `${inspected.stdout}\n${inspected.stderr}` }
    const found: string[] = []
    for (const marker of Object.values(markers)) {
      for (const form of reformattedForms(marker)) {
        for (const [where, text] of Object.entries(searched)) if (textHolds(text, form)) found.push(`${where}: ${form}`)
        for (const held of filesHolding(finished.output, form, (paths) => t.diagnostic(`files a running browser held for itself, not searched: ${paths.join(', ')}`))) found.push(`file ${JSON.stringify(held)}: ${form}`)
      }
    }
    assert.deepEqual(found, [], 'no record holds a marker the test typed')
  })
}

import type { TestContext } from 'node:test'
import type { OwnedPage } from '../../src/browser/contract.ts'
import type { CommandResult } from '../../src/protocol/commands.ts'
import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import type { OptionChoiceRecord } from '../../src/protocol/option-choices.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { assertOk, byTestId, failureOf, goto, observe, openPage, servePages, sharedBrowser } from './browser-harness.ts'
import { drivenByPlaywright } from './engines.ts'

// Playwright's forms of selectOption on the Playwright driver (lane D3: C-020), on the engine RETEST_TEST_ENGINE names:
// a string that names an option by its value or its label, an object of value, label and index, each of which must
// match, and a list of these for a select that takes several. Each choice is made with keys, as select() makes it, and
// the answer names the values of the options chosen.

const skip = drivenByPlaywright() ? false : "selectOption's forms are the Playwright driver's; run with RETEST_DRIVER=playwright"
const browser = sharedBrowser()
const country = byTestId('country')
const toppings = byTestId('toppings')
const quoted = byTestId('quoted')

const page = `<!doctype html><meta charset="utf-8"><body>
<select data-testid="country" aria-label="Country"><option value="">Choose</option><option value="ca">Canada</option><option value="cl">Chile</option><option value="mx">Mexico</option><option value="b">Brazil</option><option value="br">b</option></select>
<select data-testid="toppings" aria-label="Toppings" multiple size="4"><option value="ch">Cheese</option><option value="ol">Olives</option><option value="pe">Peppers</option><option value="on">Onions</option></select>
<select data-testid="quoted" aria-label="Quoted"><option value="">Choose</option><option value="it's">Ada's task</option><option value='say "hi"'>Say "hi"</option><option value="run \`make\`">Run \`make\`</option><option value="a &gt;&gt; b">Pipe a &gt;&gt; b</option></select>
</body>`

async function opened(t: TestContext): Promise<OwnedPage> {
  const site = await servePages(t, { '/': page })
  const owned = await openPage(t, browser(), site.url)
  assertOk(await goto(owned, '/'))
  return owned
}

function selectOption(owned: OwnedPage, locator: LocatorRecipe, choices: OptionChoiceRecord[], multiple = false): Promise<CommandResult> {
  return owned.execute({ kind: 'select', locator, choices, ...(multiple ? { multiple: true as const } : {}), method: 'selectOption' }, defaultTimeouts.action)
}

function valuesOf(result: CommandResult): readonly string[] | undefined {
  assertOk(result)
  return result.ok && result.kind === 'select' ? result.values : undefined
}

test('each form chooses its option with keys and answers with its value', { skip }, async (t) => {
  const owned = await opened(t)
  assert.deepEqual(valuesOf(await selectOption(owned, country, [{ label: 'Chile' }])), ['cl'])
  assert.deepEqual(valuesOf(await selectOption(owned, country, [{ value: 'mx' }])), ['mx'])
  assert.deepEqual(valuesOf(await selectOption(owned, country, [{ index: 1 }])), ['ca'])
  assert.deepEqual(valuesOf(await selectOption(owned, country, [{ text: 'Chile' }])), ['cl'])
  assert.deepEqual(valuesOf(await selectOption(owned, country, [{ text: 'mx' }])), ['mx'])
  assert.deepEqual(valuesOf(await selectOption(owned, country, [{ label: 'Canada', value: 'ca', index: 1 }])), ['ca'])
  assert.equal((await observe(owned, 'country')).value, 'ca')
})

// The choices reach Retest's engine in its selector part, written with a quote as %27 (third review, finding 2).
test('an option whose label or value holds a quote, a double quote, a backtick or >> is chosen by it', { skip }, async (t) => {
  const owned = await opened(t)
  assert.deepEqual(valuesOf(await selectOption(owned, quoted, [{ label: "Ada's task" }])), ["it's"])
  assert.deepEqual(valuesOf(await selectOption(owned, quoted, [{ value: 'say "hi"' }])), ['say "hi"'])
  assert.deepEqual(valuesOf(await selectOption(owned, quoted, [{ label: 'Run `make`' }])), ['run `make`'])
  assert.deepEqual(valuesOf(await selectOption(owned, quoted, [{ text: 'Pipe a >> b' }])), ['a >> b'])
  assert.deepEqual(valuesOf(await selectOption(owned, quoted, [{ value: "it's" }])), ["it's"])
})

test('an option already chosen sends nothing and still answers with its value', { skip }, async (t) => {
  const owned = await opened(t)
  assertOk(await selectOption(owned, country, [{ label: 'Mexico' }]))
  const again = await selectOption(owned, country, [{ value: 'mx' }])
  assert.deepEqual(again.ok && again.kind === 'select' ? [again.changed, again.values] : again, [false, ['mx']])
})

test('a list chooses exactly those options of a select that takes several, and answers with their values', { skip }, async (t) => {
  // One unbroken run of options, which WebKit's list box can be given with keys too.
  const owned = await opened(t)
  assert.deepEqual(valuesOf(await selectOption(owned, toppings, [{ index: 1 }, { label: 'Peppers' }, { text: 'on' }], true)), ['ol', 'pe', 'on'])
  const held = (await observe(owned, 'toppings')).items ?? []
  t.diagnostic(JSON.stringify(held))
})

test('a string that names one option by its value and another by its label fails as ambiguous, and keys that match no option fail as not found', { skip }, async (t) => {
  const owned = await opened(t)
  const ambiguous = failureOf(await selectOption(owned, country, [{ text: 'b' }]))
  assert.equal(ambiguous.class, 'ambiguous', JSON.stringify(ambiguous))
  assert.equal(ambiguous.message, "Could not select 'b' in getByTestId('country'): 2 options match 'b', and each choice must match exactly one. Retest selected nothing.")
  const mismatched = failureOf(await owned.execute({ kind: 'select', locator: country, choices: [{ label: 'Canada', value: 'mx' }], method: 'selectOption' }, 1000))
  assert.equal(mismatched.class, 'not_found', JSON.stringify(mismatched))
  assert.match(mismatched.message, /no option matched \{ label: 'Canada', value: 'mx' \} within 1000 ms/)
  assert.equal((await observe(owned, 'country')).value, '')
})

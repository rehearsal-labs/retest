import type { BrowserCommand } from '../../src/browser/contract.ts'
import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import type { FinishedRun } from './cli-harness.ts'
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { EDIT_HEADING } from '../../fixtures/task-app/leaving-page.ts'
import { hasElementIdentity } from '../../src/agent/identity.ts'
import { sendAction } from '../../src/runner/before-action.ts'
import { assertOk, byTestId, click, failureOf as commandFailure, goto, launch, observe, openApp, openPage, scratchFolder, servePages } from './browser-harness.ts'
import { configSource, eventsOf, hostScript, runCli, runHost, runProject, testNamed, writeProject } from './cli-harness.ts'
import { drivenByPlaywright, engineUnderTest } from './engines.ts'

// Lane C2: the rules the runner judges before and after an action, through whole runs on the engine under test. On the
// Playwright driver the runner looks before every action and words each refusal, with the rule's id in its details; on
// Retest's own drivers, which still look for themselves, the same cases hold with their own words. Each case is named
// for the rule it proves, so the gate of phase C can list it by browser. The Firefox and WebKit files run this suite on
// those engines.

const engine = engineUnderTest()
const playwright = drivenByPlaywright()

const names = {
  several: 'one match: an action whose locator matches several elements is refused, and the page hears no click',
  hidden: 'R7: a key on a hidden element is refused, and the page hears no key',
  disabled: 'R7: a key on a disabled element is refused, and the page hears no key',
  picker: 'R8: a file picker the page opens on a timer after the last click fails the test',
  row: 'a table row is found by its name where the driver names rows',
  partial: "R9: an action whose locator's name is only part of an element's, in another case, finds nothing and clicks nothing",
} as const

const page = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Rules</title><link rel="icon" href="data:,"></head>
<body>
<button type="button" class="save">Save</button>
<button type="button" class="save">Save</button>
<input aria-label="Hidden" data-testid="hidden" style="visibility: hidden">
<input aria-label="Disabled" data-testid="disabled" disabled>
<input type="file" data-testid="upload" style="display: none">
<button type="button" data-testid="late-picker">Open the picker later</button>
<button type="button" data-testid="partial">Not saved yet</button>
<p data-testid="late-status"></p>
<table><tbody><tr><td>Grace Hopper</td><td>1906</td></tr><tr><td>Ada Lovelace</td><td>1815</td></tr></tbody></table>
<script>
const byTestId = (id) => document.querySelector('[data-testid="' + id + '"]')
for (const button of document.querySelectorAll('.save')) button.addEventListener('click', () => fetch('/clicked', { method: 'POST' }))
byTestId('partial').addEventListener('click', () => fetch('/partial', { method: 'POST' }))
addEventListener('keydown', () => fetch('/key', { method: 'POST' }), true)
byTestId('late-picker').addEventListener('click', () => setTimeout(() => {
  byTestId('upload').click()
  setTimeout(() => { byTestId('late-status').textContent = 'Picker opened' }, 200)
}, 300))
</script>
</body>
</html>`

const tests = `import { expect, test } from '@rehearsal-labs/retest'

test(${JSON.stringify(names.several)}, async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'Save' }).click()
})

test(${JSON.stringify(names.hidden)}, async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('hidden').press('Enter', { timeout: 500 }) // the key is refused; a short time keeps the run quick
})

test(${JSON.stringify(names.disabled)}, async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('disabled').press('Enter', { timeout: 500 }) // the key is refused; a short time keeps the run quick
})

test(${JSON.stringify(names.picker)}, async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('late-picker').click()
  await expect(page.getByTestId('late-status')).toHaveText('Picker opened')
})

test(${JSON.stringify(names.row)}, async ({ page }) => {
  await page.goto('/')
  await expect(page.getByRole('row', { name: 'Grace Hopper 1906' })).toBeVisible()
})

test(${JSON.stringify(names.partial)}, async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'saved' }).click({ timeout: 500 }) // nothing matches; a short time keeps the run quick
})
`

function failureOf(run: FinishedRun, name: string): { readonly class: string; readonly message: string; readonly details: Readonly<Record<string, unknown>> } {
  const found = testNamed(run, name)
  assert.equal(found.status, 'failed', `${name} ${found.status}`)
  const failure = found.failure
  assert.ok(failure !== undefined, `${name} has a failure`)
  return { class: failure.class, message: failure.message, details: failure.details ?? {} }
}

test(`the rules before and after an action hold through a whole run on ${engine.label}`, async (t) => {
  const site = await servePages(t, { '/': page })
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: ${engine.target(`baseUrl: ${JSON.stringify(site.url)}`)} } }`),
    'tests/rules.retest.ts': tests,
  })
  const run = await runProject(t, root, { env: engine.environment })
  assert.equal(run.exit.code, 1, run.stderr)

  await t.test(names.several, () => {
    const refused = failureOf(run, names.several)
    assert.equal(refused.class, 'ambiguous')
    assert.equal(refused.details['count'], 2)
    if (playwright) assert.equal(refused.message, "Could not click getByRole('button', { name: 'Save' }): it matches 2 elements, and a locator must match exactly one. Retest did not click any of them.")
    assert.equal(site.posts('/clicked'), 0, 'no click reached the page')
  })

  for (const [name, check, reason, todo] of [
    [names.hidden, 'visible', 'it is not visible', 'Wait until a person can see the element, or act on one they can see.'],
    [names.disabled, 'enabled', 'it is disabled', 'Wait until the element is enabled, or check why the page keeps it disabled.'],
  ] as const) {
    await t.test(name, () => {
      const refused = failureOf(run, name)
      assert.equal(refused.class, 'not_actionable')
      assert.equal(refused.details['check'], check)
      // The runner words R7's refusal on the Playwright driver, and Retest's own drivers in the same shared words, each in
      // the rule's form (lane C4).
      assert.equal(refused.message, `Refused: R7 real-input\nCould not press Enter on getByTestId('${check === 'visible' ? 'hidden' : 'disabled'}') within 500 ms: ${reason}.\n${todo}`)
      assert.equal(refused.details['rule'], 'R7')
    })
  }
  await t.test('R7: neither refused key reached the page', () => assert.equal(site.posts('/key'), 0))

  await t.test(names.picker, () => {
    const refused = failureOf(run, names.picker)
    assert.equal(refused.class, 'not_actionable')
    assert.deepEqual([refused.details['rule'], refused.details['picker'], refused.details['pickers']], ['R8', 'file', 1])
    assert.equal(
      refused.message,
      "Refused: R8 nothing-unasked\nThe page opened a file picker after the test's last action, and nothing was waiting for one. Retest closed the picker.\nTo give a picker files, wrap the action that opens it in page.fileChooser(), or call setInputFiles() on the file input.",
    )
    assert.equal(testNamed(run, names.picker).failure?.location?.line, 20, "placed at the test's last action")
  })

  await t.test(names.partial, () => {
    // R9: a name matches whole and case-sensitive unless the test says otherwise, so 'saved' finds no "Not saved yet".
    const refused = failureOf(run, names.partial)
    assert.equal(refused.class, 'not_found')
    if (playwright) assert.match(refused.message, /^Could not click getByRole\('button', \{ name: 'saved' \}\): no element matched within 500 ms\./)
    assert.equal(site.posts('/partial'), 0, 'nothing was clicked')
  })

  await t.test(names.row, () => {
    // Playwright's role finder names a row from its cells (lane B1), so the runner no longer refuses it there. Retest's
    // own drivers still refuse it, since their accessibility trees give a row no name.
    const found = testNamed(run, names.row)
    if (playwright) return assert.equal(found.status, 'passed')
    // A refusal by name is Retest's own, which ends the test as an error, not as a failure of the app.
    assert.deepEqual([found.status, found.failure?.class], ['error', 'unsupported'])
  })
})

// C-054 and D97: a host check right after a click that posts a form reads the page the server answers, never the form
// it is leaving. The save answers after 600 ms with an error page that does not show the edit page's heading, so a check
// for that heading passes only on the page being left.
test(`a host check right after a click that posts a form reads the page the server answers, on ${engine.label}`, async (t) => {
  // C-054: Retest's own Firefox and WebKit drivers never say a document is on its way, so nothing holds their looks.
  if (!playwright && engine.name !== 'chromium') return t.skip("Retest's own Firefox and WebKit drivers read the document they hold while another is on its way (C-054)")
  const app = await openApp(t)
  const file = 'tests/leaving.retest.ts'
  const source = `import { test } from '@rehearsal-labs/retest'

test('saves the form', async ({ page }) => {
  await page.goto('/leaving/edit')
  await page.getByTestId('save').click()
})
`
  const script = hostScript({
    config: `{ apps: { web: ${engine.target(`baseUrl: ${JSON.stringify(app.url)}`)} } }`,
    files: [file],
    options: `hostChecks: { '${file} > saves the form': [{ kind: 'text', text: ${JSON.stringify(EDIT_HEADING)} }] },`,
  })
  const root = await writeProject(t, { 'package.json': '{ "type": "module" }\n', 'host.ts': script, [file]: source })
  const run = await runHost(t, { cwd: root, command: [process.execPath, '--conditions=retest-source', 'host.ts'], env: engine.environment })
  const saved = testNamed(run, 'saves the form')
  assert.equal(saved.status, 'failed', 'the host check read the page the server answered')
  assert.deepEqual((saved.hostChecks ?? []).map((entry) => entry.status), ['failed'])
  assert.equal(saved.failure?.class, 'host_check_failed')
  assert.match(saved.failure?.message ?? '', /the page does not show "Editing: Release checklist"/)
})

// D28, D46, D127: what the guard on input did for an action reaches the step's record and both reports. A cover that
// the mouse brings up over the button takes the first presses, which the guard stops before the page hears them and
// sends again until the click lands; a page that rewrote itself with document.open() has no guard, so a fill there goes
// unguarded, and a person reading either report sees it.
const coverPage = `<!doctype html><meta charset="utf-8"><title>Cover</title>
<button data-testid="save" style="display:block;width:200px;height:60px;margin:40px">Save</button>
<p data-testid="saved">0</p>
<div id="cover" style="position:fixed;left:0;top:0;width:100vw;height:100vh;display:none;background:rgba(0,0,0,0.1)"></div>
<script>
  const button = document.querySelector('[data-testid="save"]')
  const cover = document.getElementById('cover')
  let shown = false
  button.addEventListener('pointerover', () => {
    if (shown) return
    shown = true
    cover.style.display = 'block'
    setTimeout(() => { cover.style.display = 'none' }, 500)
  })
  button.addEventListener('click', () => { const saved = document.querySelector('[data-testid="saved"]'); saved.textContent = String(Number(saved.textContent) + 1) })
</script>`

const rewrittenPage = `<!doctype html><meta charset="utf-8"><title>Rewritten</title><script>
  setTimeout(() => {
    document.open()
    document.write('<!doctype html><meta charset="utf-8"><title>Rewritten</title><input aria-label="Name" data-testid="field">')
    document.close()
  }, 0)
</script>`

const guardTests = `import { expect, test } from '@rehearsal-labs/retest'

test('a click the guard held while a cover passed over the button', async ({ page }) => {
  await page.goto('/cover')
  await page.getByTestId('save').click()
  await expect(page.getByTestId('saved')).toHaveText('1')
})

test('a fill into a page that rewrote itself', async ({ page }) => {
  await page.goto('/rewritten')
  await expect(page.locator('body > input')).toBeVisible()
  await page.getByTestId('field').fill('plain words')
  await expect(page.getByTestId('field')).toHaveValue('plain words')
})
`

test(`the guard's facts reach the step and both reports, on ${engine.label}`, async (t) => {
  if (!playwright) return t.skip("Retest's own drivers do not say what their guard on input did")
  const site = await servePages(t, { '/cover': coverPage, '/rewritten': rewrittenPage })
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: ${engine.target(`baseUrl: ${JSON.stringify(site.url)}`)} } }`),
    'tests/guard.retest.ts': guardTests,
  })
  const run = await runProject(t, root, { env: engine.environment, reporter: 'human' })
  assert.equal(run.exit.code, 0, run.stderr)
  const actions = [...eventsOf(run.events, 'action.completed'), ...eventsOf(run.events, 'action.failed')]
  const click = actions.find((event) => event.command === 'click')
  const fill = actions.find((event) => event.command === 'fill')
  assert.ok(click !== undefined && fill !== undefined, 'both actions were written')
  assert.ok((click.stoppedEvents ?? 0) >= 1, `the guard stopped what the cover took: ${JSON.stringify(click)}`)
  assert.equal(click.unguarded, undefined)
  assert.equal(fill.unguarded, true, 'the fill went where no guard was in place')

  const said = "fill getByTestId('field') went unguarded: Retest's guard on input was not in place in the page"
  assert.ok(run.stdout.includes(said), `the human report says the fill went unguarded:\n${run.stdout}`)
  const report = await runCli(t, ['report', run.output])
  assert.equal(report.exit.code, 0, report.stderr)
  const html = await readFile(join(run.output, 'report.html'), 'utf8')
  assert.ok(html.includes('went unguarded: Retest&#39;s guard on input was not in place in the page'), 'the HTML report says the fill went unguarded')
  assert.match(html, /the guard stopped \d+ input events? the page never heard/, 'the HTML report says what the guard stopped')
})

// Two buttons alike and one alone; each click is written down, so a case shows that nothing was sent.
const handOverPage = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Hand-over</title><link rel="icon" href="data:,"></head>
<body>
<button type="button" data-testid="twin">Twin</button>
<button type="button" data-testid="twin">Twin</button>
<p data-testid="heard"></p>
<script>
for (const button of document.querySelectorAll('button')) button.addEventListener('click', () => { document.querySelector('[data-testid="heard"]').textContent += 'click ' })
</script>
</body>
</html>`

test(`the driver answers stale at the hand-over when the element is not the one a look found, and the runner words it, on ${engine.label}`, async (t) => {
  if (!playwright) return t.skip("Retest's own drivers look for their element themselves")
  const site = await servePages(t, { '/': handOverPage })
  const opened = await openPage(t, await launch(t), site.url)
  assertOk(await goto(opened, '/'))

  // Sent with no look before it, as if the page changed after the runner's: the driver neither waits nor words it.
  for (const [testId, count] of [['gone', 0], ['twin', 2]] as const) {
    const startedAt = performance.now()
    const answer = commandFailure(await opened.execute({ kind: 'click', locator: byTestId(testId) }, 5000))
    assert.equal(answer.class, 'not_actionable', answer.message)
    assert.deepEqual(answer.details, { stale: true, count, inputSent: false })
    assert.ok(performance.now() - startedAt < 2500, `the driver looked once and waited for nothing (${Math.round(performance.now() - startedAt)} ms)`)
  }

  // Through the runner's look, several elements are refused at once in the runner's words.
  const refused = commandFailure(await click(opened, 'twin', 2000))
  assert.equal(refused.class, 'ambiguous')
  assert.equal(refused.message, "Could not click getByTestId('twin'): it matches 2 elements, and a locator must match exactly one. Retest did not click any of them.")
  assert.equal((await observe(opened, 'heard')).text, '', 'the page heard no click')
})


// Review finding 7: the runner's look is keyed, and the action pinned to the element it judged; a key is judged visible
// and enabled again as it goes; and a page hears Retest focus a field once, however the hand-over ends. The page writes
// what it heard, each focus and each key with the test id of its element.
const identityPage = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Identity</title><link rel="icon" href="data:,"></head>
<body>
<div data-testid="slot"><input aria-label="Code" data-testid="code"></div>
<button type="button" data-testid="validate">Validate</button>
<input aria-label="Locked" data-testid="locked" aria-disabled="true">
<input aria-label="Restless" data-testid="restless">
<select aria-label="Country" data-testid="restless-select"><option>Armenia</option><option>Canada</option></select>
<p data-testid="heard"></p>
<script>
const byTestId = (id) => document.querySelector('[data-testid="' + id + '"]')
const heard = (what) => { byTestId('heard').textContent += what + ' ' }
addEventListener('keydown', (event) => heard('key:' + (event.target.dataset?.testid ?? 'page')), true)
addEventListener('focus', (event) => {
  const target = event.target
  if (!(target instanceof HTMLElement) || target.dataset.testid === undefined) return
  heard('focus:' + target.dataset.testid)
  // The app replaces this field and this select with a copy each time either takes the focus.
  if (target.dataset.testid === 'restless' || target.dataset.testid === 'restless-select') target.replaceWith(target.cloneNode(true))
}, true)
// While it validates, the app replaces the field with a disabled one of the same name, as a form that renders again does.
byTestId('validate').addEventListener('click', () => { byTestId('slot').innerHTML = '<input aria-label="Code" data-testid="code" aria-disabled="true">' })
</script>
</body>
</html>`

// How often the page heard `what`.
function heardTimes(text: string | null | undefined, what: string): number {
  return (text ?? '').split(' ').filter((word) => word === what).length
}

test(`review finding 7: an action reaches the element the runner judged, a key is judged again as it goes, and a page hears one focus, on ${engine.label}`, async (t) => {
  if (!playwright) return t.skip("Retest's own drivers look for their element themselves")
  const site = await servePages(t, { '/': identityPage })
  const opened = await openPage(t, await launch(t), site.url)
  assertOk(await goto(opened, '/'))
  const code = byTestId('code')

  await t.test('an action pinned to the element a look found, which the page then replaced, sends nothing', async () => {
    assert.ok(hasElementIdentity(opened), 'the page offers element identity')
    const looked = await opened.lookToAct?.(code, 2000)
    assert.ok(looked !== undefined && looked.result.ok && looked.keys.length === 1, JSON.stringify(looked))
    const [key] = looked.keys
    assert.ok(key !== undefined)
    assertOk(await click(opened, 'validate', 2000))
    const pinned = await opened.dispatchTo({ kind: 'press', locator: code, key: 'Enter' }, key, 2000)
    assert.deepEqual([pinned.result.ok ? undefined : pinned.result.failure.details?.['refused'], pinned.input], ['moved', 'not_sent'], JSON.stringify(pinned.result))
    const heard = (await observe(opened, 'heard')).text
    assert.equal(heardTimes(heard, 'key:code'), 0, 'the page heard no key')
    assert.equal(heardTimes(heard, 'focus:code'), 0, 'nor a focus of the field')
  })

  await t.test('R7: a key on the disabled field the page put in its place is refused through the runner, and the page hears no key', async () => {
    const refused = commandFailure(await sendAction(opened, { kind: 'press', locator: code, key: 'Enter' }, 1000))
    assert.equal(refused.class, 'not_actionable', refused.message)
    assert.equal(refused.details?.['rule'], 'R7', refused.message)
    assert.equal(refused.details?.['check'], 'enabled', refused.message)
    assert.equal(heardTimes((await observe(opened, 'heard')).text, 'key:code'), 0)
  })

  await t.test('R7: a key the driver is handed for a field that is not enabled, as one the page disabled after the look, is refused as it goes', async () => {
    const refused = commandFailure(await opened.execute({ kind: 'press', locator: byTestId('locked'), key: 'a' }, 1000))
    assert.equal(refused.class, 'not_actionable', refused.message)
    assert.equal(refused.details?.['check'], 'enabled', refused.message)
    assert.equal(refused.details?.['rule'], 'R7', refused.message)
    assert.match(refused.message, /^Refused: R7 real-input\n/)
    const heard = (await observe(opened, 'heard')).text
    assert.equal(heardTimes(heard, 'key:locked'), 0, 'the page heard no key')
    assert.equal(heardTimes(heard, 'focus:locked'), 0, 'nor a focus of the field')
  })

  await t.test('a field the page replaces as it takes the focus hears Retest focus it once, and no text', async () => {
    const result = await sendAction(opened, { kind: 'fill', locator: byTestId('restless'), value: 'Ada' }, 1500)
    assert.equal(result.ok, false, JSON.stringify(result))
    const heard = (await observe(opened, 'heard')).text
    assert.equal(heardTimes(heard, 'focus:restless'), 1, `the page heard: ${heard ?? ''}`)
    assert.equal(heardTimes(heard, 'key:restless'), 0)
  })

  // Review 3, finding 5: the select's own plan read focuses it, and the call says so, as a field's read does.
  await t.test('a select the page replaces as it takes the focus hears Retest focus it once, and no key', async () => {
    const result = await sendAction(opened, { kind: 'select', locator: byTestId('restless-select'), choices: [{ label: 'Canada' }] }, 1500)
    assert.equal(result.ok, false, JSON.stringify(result))
    const refused = commandFailure(result)
    assert.equal(refused.details?.['focusSent'], true, refused.message)
    const heard = (await observe(opened, 'heard')).text
    assert.equal(heardTimes(heard, 'focus:restless-select'), 1, `the page heard: ${heard ?? ''}`)
    assert.equal(heardTimes(heard, 'key:restless-select'), 0)
  })
})

// The door's pinned fill cases on the driver: an action pinned to an element that moves while it waits for that element
// ends as moved, nothing sent. A wait of Retest's own (a key, a select, files) ends at once. Playwright's own wait (a
// click, setChecked) cannot be stopped from outside without risking input, so it ends when its time runs out, and only
// then says the element moved. Every element is disabled, so each action waits; two seconds after the page loads it puts
// each list's last element first, so another element takes the pinned one's place. The page writes every input event
// it hears.
const movingPage = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Moving</title><link rel="icon" href="data:,"></head>
<body>
<div data-testid="buttons"><button type="button" disabled>One</button><button type="button" disabled>Two</button><button type="button" disabled>Three</button></div>
<div data-testid="fields"><input aria-label="One" disabled><input aria-label="Two" disabled><input aria-label="Three" disabled></div>
<div data-testid="selects"><select aria-label="One" disabled><option>a</option><option>b</option></select><select aria-label="Two" disabled><option>a</option><option>b</option></select><select aria-label="Three" disabled><option>a</option><option>b</option></select></div>
<div data-testid="boxes"><input type="checkbox" aria-label="One" disabled><input type="checkbox" aria-label="Two" disabled><input type="checkbox" aria-label="Three" disabled></div>
<div data-testid="uploads"><input type="file" aria-label="One" disabled><input type="file" aria-label="Two" disabled><input type="file" aria-label="Three" disabled></div>
<p data-testid="heard"></p>
<script>
for (const type of ['pointerdown', 'click', 'keydown', 'input', 'change']) addEventListener(type, () => { document.querySelector('[data-testid="heard"]').textContent += type + ' ' }, true)
setTimeout(() => { for (const list of document.querySelectorAll('div[data-testid]')) list.prepend(list.lastElementChild) }, 2000)
</script>
</body>
</html>`

// The second element of a list, by its place.
function second(list: string): LocatorRecipe {
  return { by: 'css', selector: `[data-testid=${list}] > *`, pick: 1 }
}

test(`an action pinned to an element that moves while it waits ends as moved, and the page hears nothing, on ${engine.label}`, async (t) => {
  if (!playwright) return t.skip("Retest's own drivers look for their element themselves")
  const site = await servePages(t, { '/': movingPage })
  const opened = await openPage(t, await launch(t), site.url)
  assert.ok(hasElementIdentity(opened), 'the page offers element identity')
  const file = join(await scratchFolder(t), 'notes.txt')
  await writeFile(file, 'notes')
  // Each action, and whose wait it is: Retest's own, which ends at once, or Playwright's, which runs out its time.
  const actions: readonly (readonly [string, BrowserCommand, 'retest' | 'playwright'])[] = [
    ['a click', { kind: 'click', locator: second('buttons') }, 'playwright'],
    ['a key', { kind: 'press', locator: second('fields'), key: 'a' }, 'retest'],
    ['a select', { kind: 'select', locator: second('selects'), choices: [{ label: 'b' }] }, 'retest'],
    ['setChecked', { kind: 'check', locator: second('boxes'), method: 'setChecked' }, 'playwright'],
    ['a file', { kind: 'setInputFiles', locator: second('uploads'), files: [{ path: file, folder: '/' }], paths: [file], mimeTypes: [null] }, 'retest'],
  ]
  for (const [name, command, waits] of actions) {
    await t.test(name, async () => {
      assertOk(await goto(opened, '/'))
      const locator = 'locator' in command && command.locator !== undefined ? command.locator : assert.fail('every action here names its element')
      const looked = await opened.lookToAct?.(locator, 2000)
      const [key] = looked?.keys ?? []
      assert.ok(key !== undefined, JSON.stringify(looked))
      const startedAt = performance.now()
      const answered = await opened.dispatchTo(command, key, 4000) // a time past the move at two seconds, which a wait of Retest's own must not run out
      const tookMs = performance.now() - startedAt
      assert.deepEqual([answered.result.ok ? undefined : answered.result.failure.details?.['refused'], answered.input], ['moved', 'not_sent'], JSON.stringify(answered.result))
      if (waits === 'retest') assert.ok(tookMs < 3500, `answered ${Math.round(tookMs)} ms after it was handed over, not at the move`)
      assert.equal((await observe(opened, 'heard')).text, '', 'the page heard no input')
    })
  }
})

// The pin is for the input, not for the read after it (the Electron flow's check()): an app that draws its list again
// on each change replaces the box Retest clicked with a new one, here within the change itself, so the box is gone when
// Retest reads. The state is then read through the test's own locator as it finds the box. `/unchecked` draws the new box
// unchecked, as when the tick did not take; `/twice` draws two boxes of the same name in its place. A select is drawn
// again on each change the same way.
const redrawPage = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Redraw</title><link rel="icon" href="data:,"></head>
<body>
<div data-testid="list"></div>
<div data-testid="aside"></div>
<div data-testid="sizes"></div>
<p data-testid="changes">0</p>
<script>
const mode = location.pathname.slice(1)
let changes = 0
const heard = () => { changes += 1; document.querySelector('[data-testid="changes"]').textContent = String(changes) }
const list = document.querySelector('[data-testid="list"]')
// The page's main thread busy for two seconds in slices of 300 ms, so it answers Retest only now and then.
function busy() {
  const until = performance.now() + 2000
  const slice = () => {
    const end = performance.now() + 300
    while (performance.now() < end) {}
    if (performance.now() < until) setTimeout(slice, 0)
  }
  setTimeout(slice, 0)
}
function drawList(copies, checked) {
  list.innerHTML = Array.from({ length: copies }, () => '<label><input type="checkbox" aria-label="Done"' + (checked ? ' checked' : '') + '> Done</label>').join('')
  for (const box of list.querySelectorAll('input')) box.addEventListener('change', (event) => {
    heard()
    if (mode === 'moved-busy') {
      // The clicked box is moved aside, untouched, under another name, and an already ticked box takes its place.
      event.target.checked = false
      event.target.setAttribute('aria-label', 'Moved')
      document.querySelector('[data-testid="aside"]').append(event.target.closest('label'))
      list.innerHTML = '<label><input type="checkbox" aria-label="Done" checked> Done</label>'
      busy()
      return
    }
    drawList(mode === 'twice' ? 2 : 1, mode === 'unchecked' ? false : event.target.checked)
    if (mode === 'redraw-busy') busy()
  })
}
const sizes = document.querySelector('[data-testid="sizes"]')
function drawSizes(value) {
  sizes.innerHTML = '<select aria-label="Size"><option>Small</option><option>Large</option></select>'
  const select = sizes.querySelector('select')
  select.value = value
  select.addEventListener('change', (event) => {
    heard()
    drawSizes(event.target.value)
  })
}
drawList(1, false)
drawSizes('Small')
</script>
</body>
</html>`

test(`a box or a select the page draws again as it changes is read through the test's locator after the one input, on ${engine.label}`, async (t) => {
  if (!playwright) return t.skip("Retest's own drivers read the box through the test's locator already")
  const site = await servePages(t, { '/': redrawPage, '/unchecked': redrawPage, '/twice': redrawPage, '/moved-busy': redrawPage, '/redraw-busy': redrawPage })
  const opened = await openPage(t, await launch(t), site.url)
  const done: LocatorRecipe = { by: 'role', role: 'checkbox', name: 'Done' }
  const changes = async (): Promise<string | null | undefined> => (await observe(opened, 'changes')).text

  await t.test('check(), uncheck() and setChecked(true) each read the box now in its place, and click it once', async () => {
    assertOk(await goto(opened, '/'))
    const commands: readonly BrowserCommand[] = [{ kind: 'check', locator: done }, { kind: 'uncheck', locator: done }, { kind: 'check', locator: done, method: 'setChecked' }]
    for (const command of commands) {
      const ticked = await sendAction(opened, command, 5000)
      assert.deepEqual(ticked.ok ? [ticked.kind, 'changed' in ticked ? ticked.changed : undefined] : ticked, [command.kind, true])
    }
    assert.equal(await changes(), '3', 'one click each')
  })

  await t.test('selectOption reads the select now in its place, and names the value it chose', async () => {
    assertOk(await goto(opened, '/'))
    const chosen = await sendAction(opened, { kind: 'select', locator: { by: 'label', text: 'Size' }, choices: [{ label: 'Large' }], method: 'selectOption' }, 5000)
    assert.deepEqual(chosen.ok && chosen.kind === 'select' ? [chosen.changed, 'values' in chosen ? chosen.values : undefined] : chosen, [true, ['Large']])
  })

  await t.test('a box drawn again unchecked fails as one that stayed unchecked, clicked once', async () => {
    assertOk(await goto(opened, '/unchecked'))
    const failed = commandFailure(await sendAction(opened, { kind: 'check', locator: done }, 1500))
    assert.equal(failed.class, 'not_actionable', failed.message)
    assert.equal(failed.message, "Could not check getByRole('checkbox', { name: 'Done' }): Retest clicked it once, and it stayed unchecked. Retest does not click again.")
    assert.equal(await changes(), '1', 'clicked once')
  })

  // Review 3, finding 1: a page too busy to answer whether the clicked box is still there is not a page that removed it.
  await t.test('on a busy page, a box moved aside unticked fails as one that stayed unchecked, never read from the box now in its place', async () => {
    assertOk(await goto(opened, '/moved-busy'))
    const failed = commandFailure(await sendAction(opened, { kind: 'check', locator: done }, 5000))
    assert.equal(failed.class, 'not_actionable', failed.message)
    assert.equal(failed.message, "Could not check getByRole('checkbox', { name: 'Done' }): Retest clicked it once, and it stayed unchecked. Retest does not click again.")
    assert.equal(await changes(), '1', 'clicked once')
  })

  await t.test('on a busy page, a box drawn again ticked still reads as checked', async () => {
    assertOk(await goto(opened, '/redraw-busy'))
    const ticked = await sendAction(opened, { kind: 'check', locator: done }, 5000)
    assert.deepEqual(ticked.ok ? [ticked.kind, 'changed' in ticked ? ticked.changed : undefined] : ticked, ['check', true])
    assert.equal(await changes(), '1', 'clicked once')
  })

  await t.test('two boxes drawn in its place fail by name, and Retest picks neither', async () => {
    assertOk(await goto(opened, '/twice'))
    const failed = commandFailure(await sendAction(opened, { kind: 'check', locator: done }, 1500))
    assert.equal(failed.class, 'outcome_unknown', failed.message)
    assert.equal(failed.message, "Could not check getByRole('checkbox', { name: 'Done' }): Retest clicked it once, and then getByRole('checkbox', { name: 'Done' }) matched 2 elements, not one, so it cannot tell whether it is checked. Retest does not click again.")
    assert.deepEqual(failed.details, { check: 'state', count: 2, inputSent: true })
    assert.equal(await changes(), '1', 'clicked once')
  })
})

// Review finding 2: R7's tap is asked of the page an action is for, so a popup of a touch screen's page taps too.
const touchOpener = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Opener</title><link rel="icon" href="data:,"></head>
<body><button type="button" data-testid="open" onclick="window.open('/popup')">Open</button></body></html>`

const touchPopup = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Popup</title><link rel="icon" href="data:,"></head>
<body><button type="button" data-testid="target" style="width: 200px; height: 80px">Confirm</button><p data-testid="heard"></p>
<script>
  const heard = []
  for (const type of ['touchstart', 'pointerdown']) {
    addEventListener(type, (event) => {
      heard.push(type + (typeof event.pointerType === 'string' && event.pointerType !== '' ? ':' + event.pointerType : ''))
      document.querySelector('[data-testid="heard"]').textContent = heard.join(' ')
    }, true)
  }
</script></body></html>`

const touchPopupTests = `import { expect, test } from '@rehearsal-labs/retest'

test('R7: a click in a popup of a touch screen goes as a tap', async ({ page }) => {
  await page.goto('/')
  const popup = await page.popup(() => page.getByTestId('open').click())
  await popup.getByTestId('target').click()
  await expect(popup.getByTestId('heard')).toHaveText(/touchstart|pointerdown:touch/)
})
`

test(`R7: a click in a popup of a touch screen goes as a tap, and its step says so, on ${engine.label}`, async (t) => {
  if (!playwright) return t.skip("Retest's own drivers decide a tap themselves")
  const site = await servePages(t, { '/': touchOpener, '/popup': touchPopup })
  const screen = 'emulate: { viewport: { width: 412, height: 915 }, deviceScaleFactor: 2, touch: true }'
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: ${engine.target(`baseUrl: ${JSON.stringify(site.url)}, ${screen}`)} } }`),
    'tests/touch.retest.ts': touchPopupTests,
  })
  const run = await runProject(t, root, { env: engine.environment })
  const result = testNamed(run, 'R7: a click in a popup of a touch screen goes as a tap')
  assert.equal(result.status, 'passed', JSON.stringify(result.failure))
  const actions = eventsOf(run.events, 'action.completed').filter((event) => event.testId === result.testId)
  assert.deepEqual(actions.map((event) => [event.session, event.command]), [['web', 'goto'], ['web', 'tap'], ['web/popup-1', 'tap']], 'each click went, and was recorded, as a tap')
})

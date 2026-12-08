import type { TestContext } from 'node:test'
import type { BrowserCommand } from '../../src/driver/contract.ts'
import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import type { FinishedRun } from './cli-harness.ts'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { EDIT_HEADING, HELD_PATH, TELL_PATH } from '../../fixtures/task-app/leaving-page.ts'
import { hasElementIdentity } from '../../src/agent/identity.ts'
import { stepFile } from '../../src/protocol/run-folder.ts'
import { parse } from '../../src/protocol/schema.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { createAgentReporter } from '../../src/reporters/agent.ts'
import { formatGitHubAnnotations, formatGitHubSummary } from '../../src/reporters/github.ts'
import { renderJunitXml } from '../../src/reporters/junit.ts'
import { recordEvents } from '../../src/reporters/run-record.ts'
import { shortTrace } from '../../src/reporters/trace.ts'
import { sendAction } from '../../src/runner/before-action.ts'
import { stepsRecordSchema, type StepsRecord } from '../../src/runner/step-pictures.ts'
import { OwnedProcessGroup } from '../../src/shared/process-ownership.ts'
import { launchesHeldByJob } from '../../src/shared/process-system.ts'
import {
  assertOk,
  awaitPosts,
  browserPath,
  byTestId,
  click,
  failureOf as commandFailure,
  goto,
  launch,
  observe,
  openApp,
  openPage,
  servePages,
} from './browser-harness.ts'
import {
  assertStdoutIsEvents,
  budgets,
  configSource,
  eventsOf,
  finishRun,
  hostScript,
  resultOf,
  resultsNamed,
  runCli,
  runHost,
  runProject,
  runRetest,
  scenario,
  scratchFolder,
  startHost,
  startRun,
  testNamed,
  writeProject,
} from './cli-harness.ts'
import { engineUnderTest } from './engines.ts'
import { killBrowserFromOutside } from './outside-kill.ts'
import { filesHolding, textHolds } from './secret-search.ts'

// Runner action-gating rules, leaving-page and never-matched checks, trust rules R1-R9, visibility/text semantics,
// R2 proof warnings, lookup scenarios, and held-page interactive line execution.

const engine = engineUnderTest()

describe('runner before-action rules', () => {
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
      assert.equal(refused.message, "Could not click getByRole('button', { name: 'Save' }): it matches 2 elements, and a locator must match exactly one. Retest did not click any of them.")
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
      const refused = failureOf(run, names.partial)
      assert.equal(refused.class, 'not_found')
      assert.match(refused.message, /^Could not click getByRole\('button', \{ name: 'saved' \}\): no element matched within 500 ms\./)
      assert.equal(site.posts('/partial'), 0, 'nothing was clicked')
    })

    await t.test(names.row, () => {
      const found = testNamed(run, names.row)
      assert.equal(found.status, 'passed')
    })
  })

  test(`a host check right after a click that posts a form reads the page the server answers, on ${engine.label}`, async (t) => {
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
    const site = await servePages(t, { '/cover': coverPage, '/rewritten': rewrittenPage })
    const root = await writeProject(t, {
      'retest.config.ts': configSource(`{ apps: { web: ${engine.target(`baseUrl: ${JSON.stringify(site.url)}`)} } }`),
      'tests/guard.retest.ts': guardTests,
    })
    const run = await runProject(t, root, { env: engine.environment, reporter: 'human' })
    assert.equal(run.exit.code, 0, run.stderr)
    const actions = [...eventsOf(run.events, 'action.completed'), ...eventsOf(run.events, 'action.failed')]
    const clicked = actions.find((event) => event.command === 'click')
    const fill = actions.find((event) => event.command === 'fill')
    assert.ok(clicked !== undefined && fill !== undefined, 'both actions were written')
    assert.ok((clicked.stoppedEvents ?? 0) >= 1, `the guard stopped what the cover took: ${JSON.stringify(clicked)}`)
    assert.deepEqual([clicked.unguarded, clicked.guardErased], [undefined, undefined])
    assert.deepEqual([fill.unguarded, fill.guardErased], [undefined, true], 'the guard listened again and judged the fill, and the step says the page had erased it')
    assert.equal(testNamed(run, 'a fill into a page that rewrote itself').unguardedSteps, undefined, 'no step of the test went unguarded')

    assert.ok(!run.stdout.includes('went unguarded'), `the human report says nothing went unguarded:\n${run.stdout}`)
    const report = await runCli(t, ['report', run.output])
    assert.equal(report.exit.code, 0, report.stderr)
    const html = await readFile(join(run.output, 'report.html'), 'utf8')
    assert.ok(html.includes('the page had erased Retest&#39;s guard on input, which listened again before this input'), 'the HTML report says the page had erased the guard')
    assert.ok(!html.includes('went unguarded'), 'the HTML report says nothing went unguarded')
    assert.match(html, /the guard stopped \d+ input events? the page never heard/, 'the HTML report says what the guard stopped')
  })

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
    const site = await servePages(t, { '/': handOverPage })
    const opened = await openPage(t, await launch(t), site.url)
    assertOk(await goto(opened, '/'))

    for (const [testId, count] of [['gone', 0], ['twin', 2]] as const) {
      const startedAt = performance.now()
      const answer = commandFailure(await opened.execute({ kind: 'click', locator: byTestId(testId) }, 5000))
      assert.equal(answer.class, 'not_actionable', answer.message)
      assert.deepEqual(answer.details, { stale: true, count, inputSent: false })
      assert.ok(performance.now() - startedAt < 2500, `the driver looked once and waited for nothing (${Math.round(performance.now() - startedAt)} ms)`)
    }

    const refused = commandFailure(await click(opened, 'twin', 2000))
    assert.equal(refused.class, 'ambiguous')
    assert.equal(refused.message, "Could not click getByTestId('twin'): it matches 2 elements, and a locator must match exactly one. Retest did not click any of them.")
    assert.equal((await observe(opened, 'heard')).text, '', 'the page heard no click')
  })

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
  if (target.dataset.testid === 'restless' || target.dataset.testid === 'restless-select') target.replaceWith(target.cloneNode(true))
}, true)
byTestId('validate').addEventListener('click', () => { byTestId('slot').innerHTML = '<input aria-label="Code" data-testid="code" aria-disabled="true">' })
</script>
</body>
</html>`

  function heardTimes(text: string | null | undefined, what: string): number {
    return (text ?? '').split(' ').filter((word) => word === what).length
  }

  test(`review finding 7: an action reaches the element the runner judged, a key is judged again as it goes, and a page hears one focus, on ${engine.label}`, async (t) => {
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

  function second(list: string): LocatorRecipe {
    return { by: 'css', selector: `[data-testid=${list}] > *`, pick: 1 }
  }

  test(`an action pinned to an element that moves while it waits ends as moved, and the page hears nothing, on ${engine.label}`, async (t) => {
    const site = await servePages(t, { '/': movingPage })
    const opened = await openPage(t, await launch(t), site.url)
    assert.ok(hasElementIdentity(opened), 'the page offers element identity')
    const file = join(await scratchFolder(t), 'notes.txt')
    await writeFile(file, 'notes')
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
        const answered = await opened.dispatchTo(command, key, 4000)
        const tookMs = performance.now() - startedAt
        assert.deepEqual([answered.result.ok ? undefined : answered.result.failure.details?.['refused'], answered.input], ['moved', 'not_sent'], JSON.stringify(answered.result))
        if (waits === 'retest') assert.ok(tookMs < 3500, `answered ${Math.round(tookMs)} ms after it was handed over, not at the move`)
        assert.equal((await observe(opened, 'heard')).text, '', 'the page heard no input')
      })
    }
  })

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
})

describe('checks on leaving page', () => {
  const file = 'tests/leaving.retest.ts'

  const sourceFor = (appUrl: string): string => `import { expect, test } from '@rehearsal-labs/retest'

const appUrl = ${JSON.stringify(appUrl)}
const held = async () => ((await (await fetch(appUrl + '${HELD_PATH}')).json()) as { held: number }).held

test('the heading check', async ({ page }) => {
  await page.goto('/leaving/edit')
  await page.getByTestId('save').click()
  await expect(page.getByTestId('task-heading')).toBeVisible()
})

test('the error banner check', async ({ page }) => {
  await page.goto('/leaving/edit')
  await page.getByTestId('save').click()
  await expect(page.getByTestId('error-banner')).toBeHidden()
})

test('the address check', async ({ page }) => {
  await page.goto('/leaving/edit')
  await page.getByTestId('save').click()
  await expect(page).toHaveURL(/leaving\\/edit/)
})

test('the negated address check', async ({ page }) => {
  await page.goto('/leaving/edit')
  await page.getByTestId('save').click()
  await expect(page).not.toHaveURL(/leaving\\/save/)
})

test('the title check', async ({ page }) => {
  await page.goto('/leaving/edit')
  await page.getByTestId('save').click()
  await expect(page).toHaveTitle('Edit task')
})

test('the layout check', async ({ page }) => {
  await page.goto('/leaving/edit')
  await page.getByTestId('save').click()
  await expect(page.getByTestId('task-heading')).not.toOverflowViewport()
})

test('the address read', async ({ page }) => {
  await page.goto('/leaving/edit')
  await page.getByTestId('save').click()
  expect(await page.url()).toMatch(/leaving\\/save$/)
})

test('the check while the save is still on its way', async ({ page }) => {
  await page.goto('/leaving/edit?held=1')
  await page.getByTestId('save-when-told').click()
  await fetch(appUrl + '${TELL_PATH}', { method: 'POST' })
  await expect.poll(held).toBe(1)
  await expect(page.getByTestId('task-heading')).toBeVisible({ timeout: 1000 })
})
`

  function checkLine(name: string): number {
    const lines = sourceFor('').split('\n')
    const start = lines.findIndex((line) => line.includes(`test('${name}'`))
    return start + 1 + lines.slice(start).findIndex((line) => line.includes('expect(page'))
  }

  function outcome(run: FinishedRun, name: string): [string, string | undefined, number | undefined] {
    const result = testNamed(run, name)
    return [result.status, result.failure?.class, result.failure?.location?.line]
  }

  test('a check on the line after a click that posts a form reads the page the server answers, and one still waiting for it fails naming it', async (t) => {
    const app = await openApp(t)
    const root = await writeProject(t, {
      'retest.config.ts': configSource(`{ apps: { web: chrome({ baseUrl: ${JSON.stringify(app.url)} }) } }`),
      [file]: sourceFor(app.url),
    })
    const run = await runProject(t, root, { timeouts: budgets() })
    assert.equal(run.exit.code, 1, run.stderr)
    const save = `${app.url}/leaving/save`

    assert.deepEqual(outcome(run, 'the heading check'), ['failed', 'not_found', checkLine('the heading check')])
    assert.match(testNamed(run, 'the heading check').failure?.message ?? '', /^getByTestId\('task-heading'\) matched no element\./)
    assert.deepEqual(outcome(run, 'the error banner check'), ['failed', 'check_failed', checkLine('the error banner check')])
    assert.deepEqual(outcome(run, 'the address check'), ['failed', 'check_failed', checkLine('the address check')])
    assert.match(testNamed(run, 'the address check').failure?.message ?? '', new RegExp(`^The page is at "${save}\\?wait=600"`))
    assert.deepEqual(outcome(run, 'the negated address check'), ['failed', 'check_failed', checkLine('the negated address check')])
    assert.deepEqual(outcome(run, 'the title check'), ['failed', 'check_failed', checkLine('the title check')])
    assert.match(testNamed(run, 'the title check').failure?.message ?? '', /"Server error"/)
    assert.deepEqual(outcome(run, 'the layout check'), ['failed', 'not_found', checkLine('the layout check')])
    assert.equal(testNamed(run, 'the address read').status, 'failed')

    const waiting = testNamed(run, 'the check while the save is still on its way')
    assert.deepEqual(outcome(run, 'the check while the save is still on its way'), ['failed', 'timeout', checkLine('the check while the save is still on its way')])
    assert.equal(waiting.failure?.message, `The page was still opening ${save} when the check's 1000 ms ran out, so the check read nothing.`)
  })
})

describe('checks never matched', () => {
  const file = 'tests/gone.retest.ts'

  const source = `import { expect, test } from '@rehearsal-labs/retest'

test('a misspelt banner check', async ({ page }) => {
  await page.goto('/leaving/edit')
  await expect(page.getByTestId('eror-banner')).toBeHidden()
})

test('a heading seen, then gone', async ({ page }) => {
  await page.goto('/leaving/edit')
  await expect(page.getByTestId('task-heading')).toBeVisible()
  await page.getByTestId('save').click()
  await expect(page.getByTestId('task-heading')).toBeHidden()
})
`

  test('a check that passed on a locator no look of its test found is marked in its event, counted in the result and named in the report', async (t) => {
    const app = await openApp(t)
    const root = await writeProject(t, {
      'retest.config.ts': configSource(`{ apps: { web: chrome({ baseUrl: ${JSON.stringify(app.url)} }) } }`),
      [file]: source,
    })
    const run = await runProject(t, root, { reporter: 'human', timeouts: budgets() })
    assert.equal(run.exit.code, 2, run.stdout)
    const misspelt = testNamed(run, 'a misspelt banner check')
    const gone = testNamed(run, 'a heading seen, then gone')
    const passed = eventsOf(run.events, 'assertion.passed')
    assert.deepEqual(
      passed.map((event) => [event.testId === misspelt.testId ? 'misspelt' : event.testId === gone.testId ? 'gone' : 'other', event.matcher, event.neverMatched ?? false]),
      [
        ['misspelt', 'toBeHidden', true],
        ['gone', 'toBeVisible', false],
        ['gone', 'toBeHidden', false],
      ],
    )
    assert.equal(run.result?.neverMatchedChecks, 1)
    assert.deepEqual([misspelt.status, misspelt.warning?.rule, misspelt.warning?.reason], ['passed', 'R2', 'never_matched'], "the misspelt check is the test's only check of the page")
    assert.deepEqual([gone.status, gone.warning], ['passed', undefined])
    const lines = run.stdout.split('\n').filter((line) => line.includes('No match'))
    assert.equal(lines.length, 1, run.stdout)
    assert.match(lines[0] ?? '', /^ {2}No match +1 check passed with a locator that matched nothing in its test$/)
  })
})

describe('checks before the app answered', () => {
  const password = 'say "lamp" 7Kq2xW9vB'
  const code = "it's lamp 4Rt8zP1mC"
  const late = 'plum-harbor-77'
  // One button that sends one request by the query's method to /api/<click>, unless `frame` hands it to a frame of the
  // page. The count shows the answer, at once too with `optimistic` or from the second click, and blank for two frames
  // first with `flicker`; a typed name shows at once, and as saved after the answer. With `slow` the first click's request
  // is never answered and the count waits for every answer. `background` sends a request every 100 ms, and one at load
  // the server never answers. 250 ms after the click, `leave` opens another page.
  const page = `<!doctype html><input aria-label="Name"><button>Go</button><p data-testid="count">0</p><ul><li>none</li></ul><p data-testid="greeting">Hi ${code}</p><script>
const query = new URLSearchParams(location.search)
const [count, item, greeting, field] = ['[data-testid="count"]', 'li', '[data-testid="greeting"]', 'input'].map((selector) => document.querySelector(selector))
let clicks = 0
if (query.has('background')) setInterval(() => fetch('/beat', { method: 'POST' }), 100), fetch('/poll', { method: 'POST' })
if (query.has('frame')) document.body.append(Object.assign(document.createElement('iframe'), { src: '/frame' }))
document.querySelector('button').addEventListener('click', async () => {
  const shown = String(++clicks)
  if (query.has('optimistic') || (clicks > 1 && !query.has('slow'))) count.textContent = shown
  if (field.value !== '') [item.textContent, greeting.textContent] = [field.value, 'Hi ' + field.value]
  if (query.has('frame')) return frames[0].fetch('/api/1?wait=300', { method: 'POST' }).then(() => (count.textContent = '1'))
  if (query.has('leave')) setTimeout(() => location.assign('/frame'), 250)
  const sent = fetch('/api/' + clicks + '?' + (clicks === 1 && query.has('slow') ? 'never' : query), { method: query.get('method') ?? 'POST' })
  const body = await sent.then((answer) => answer.text(), () => undefined)
  if (body === undefined) return void (count.textContent = 'lost')
  if (query.has('flicker')) count.textContent = ''
  await new Promise((resolve) => (query.has('flicker') ? requestAnimationFrame(() => requestAnimationFrame(resolve)) : setTimeout(resolve, Number(query.get('later') ?? 0))))
  count.textContent = query.has('show') ? body : shown
  item.textContent = field.value === '' ? 'none' : 'saved ' + field.value
  if (query.has('bye')) greeting.textContent = 'Bye'
})
</script>`
  const frame = '<!doctype html><p>Frame</p>'
  const source = `import { expect, secret, test } from '@rehearsal-labs/retest'

test('stale', async ({ page }) => {
  await page.goto('/?wait=300')
  await expect(page.getByTestId('count')).toHaveText('0')
  await page.getByRole('button', { name: 'Go' }).click()
  await expect(page.getByTestId('count')).toHaveText('0')
})

const cases = [['correct', 'wait=300', '1'], ['optimistic', 'wait=150&optimistic', '1'], ['get', 'wait=300&method=GET', '0'], ['background', 'wait=100&background', '1'], ['frame', 'frame', '0'], ['redraw', 'wait=150&optimistic&flicker', '1'], ['body later', 'wait=200&body=80', '0'], ['page later', 'wait=200&later=60', '0'], ['navigation abort', 'never&leave', '0'], ['destroyed socket', 'wait=250&destroy', '0']]
for (const [name, query, count] of cases) {
  test(name, async ({ page }) => {
    await page.goto('/?' + query)
    await page.getByRole('button', { name: 'Go' }).click()
    await expect(page.getByTestId('count')).toHaveText(count)
  })
}

for (const [name, last] of [['two steps', '2'], ['two steps stale', '0']]) {
  test(name, async ({ page }) => {
    await page.goto('/?wait=100&slow')
    await page.getByRole('button', { name: 'Go' }).click()
    await expect(page.getByTestId('count')).toHaveText('0')
    await page.getByRole('button', { name: 'Go' }).click()
    await expect(page.getByTestId('count')).toHaveText(last)
  })
}

test('two checks', async ({ page }) => {
  await page.goto('/?wait=150')
  await page.getByRole('button', { name: 'Go' }).click()
  await expect(page.getByTestId('count')).toHaveText('1')
  await page.getByRole('button', { name: 'Go' }).click()
  await expect(page.getByTestId('count')).toHaveText('2')
})

test('secret', async ({ page }) => {
  await page.goto('/?wait=150')
  await page.getByLabel('Name').fill(secret('password'))
  await page.getByRole('button', { name: 'Go' }).click()
  await expect(page.getByTestId('greeting')).toHaveText('Hi {{password}}')
})

test('secret list', async ({ page }) => {
  await page.goto('/?wait=150')
  await page.getByLabel('Name').fill(secret('password'))
  await page.getByRole('button', { name: 'Go' }).click()
  await expect(page.getByRole('listitem')).toHaveText(['{{password}}'])
})

test('secret locator', async ({ page }) => {
  await page.goto('/?wait=150&bye')
  await page.getByRole('button', { name: 'Go' }).click()
  await expect(page.getByText(${JSON.stringify(`Hi ${code}`)})).toBeVisible()
})
`

  // The site of every case: its page, a frame page, and /api, which answers with headers after `wait` and the body `body`
  // ms after them, never with `never`, or ends the connection with no answer after `wait` with `destroy`. `heard` hears
  // each request to /api.
  const serve = async (t: TestContext, heard?: (address: URL) => void): Promise<number> => {
    const server = createServer((request, response) => {
      const address = new URL(request.url ?? '/', 'http://127.0.0.1')
      if (address.pathname.startsWith('/api')) heard?.(address)
      const wait = Number(address.searchParams.get('wait') ?? 0)
      if (address.pathname === '/poll') return
      if (address.pathname === '/beat') return response.end()
      if (!address.pathname.startsWith('/api')) return response.writeHead(200, { 'content-type': 'text/html' }).end(address.pathname === '/frame' ? frame : page)
      if (address.searchParams.has('never')) return
      if (address.searchParams.has('destroy')) return setTimeout(() => request.socket.destroy(), wait)
      setTimeout(() => {
        response.writeHead(200, { 'content-type': 'text/plain' }).flushHeaders()
        setTimeout(() => response.end(address.searchParams.has('show') ? `Server: ${late}` : '{}'), Number(address.searchParams.get('body') ?? 0))
      }, wait)
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => {
      server.closeAllConnections()
      server.close()
    })
    const address = server.address()
    assert.ok(address !== null && typeof address === 'object')
    return address.port
  }

  test('a check that passed before the app answered its last input warns once the answer changes what it read, and no other check does', async (t) => {
    const port = await serve(t)
    const root = await writeProject(t, {
      'retest.config.ts': configSource(`{ apps: { web: chrome({ baseUrl: 'http://127.0.0.1:${port}' }) }, secrets: { password: env('RETEST_STALE_PASSWORD'), code: env('RETEST_STALE_CODE') } }`),
      'tests/answers.retest.ts': source,
    })
    const run = await runProject(t, root, { timeouts: budgets({ assertion: 2000 }), args: ['--repeat-each', '5'], env: { RETEST_STALE_PASSWORD: password, RETEST_STALE_CODE: code } })
    assert.equal(run.exit.code, 2, 'a strict run fails on the warning')
    const outcomes = (name: string): string => [...new Set(resultsNamed(run, name).map((result) => `${result.status} ${result.warning?.reason ?? 'clean'}`))].join(' or ')
    const stale = ['stale', 'body later', 'page later', 'two steps stale', 'secret list', 'secret locator']
    const clean = ['correct', 'optimistic', 'get', 'background', 'frame', 'redraw', 'navigation abort', 'destroyed socket', 'two steps', 'two checks', 'secret']
    assert.deepEqual(Object.fromEntries([...stale, ...clean].map((name) => [name, outcomes(name)])), Object.fromEntries([...stale.map((name) => [name, 'passed stale_check']), ...clean.map((name) => [name, 'passed clean'])]), 'each case ends the same way in all five runs')
    assert.deepEqual([...stale, ...clean].map((name) => resultsNamed(run, name).length), [...stale, ...clean].map(() => 5))
    const said = (name: string): string | undefined => resultsNamed(run, name)[0]?.warning?.message.split('\n')[1]
    assert.equal(said('stale'), `The check toHaveText (tests/answers.retest.ts:7) passed before the app answered POST /api/1. After the answer: getByTestId('count') has text "1", expected "0". Compared whole text, zero-width spaces and soft hyphens dropped, ends trimmed, each run of spaces or line breaks read as one space.`)
    assert.match(said('two steps stale') ?? '', /^The check toHaveText \(tests\/answers\.retest\.ts:\d+\) passed before the app answered POST \/api\/2\. After the answer: getByTestId\('count'\) has text "2", expected "0"\./)
    // A request the page sent on its own, or an earlier input's, is never waited for: each would hold its test for the
    // one second the wait may last.
    const durations = (name: string): number[] => resultsNamed(run, name).map((result) => result.durationMs)
    for (const name of ['background', 'two steps']) assert.ok(Math.max(...durations(name)) < 1000, `${name} ${durations(name).join(', ')} ms`)
    for (const value of [password, code]) {
      assert.deepEqual(filesHolding(run.output, value, (paths) => t.diagnostic(`files a running browser held for itself, not searched: ${paths.join(', ')}`)), [], 'no file the run wrote holds the value in any form')
      assert.ok(!textHolds(run.stdout, value) && !textHolds(run.stderr, value), 'nor does what the run printed')
    }
  })

  test("the terminal names a warning as the test ends and words it once the run is over, so a secret a later test read stays hidden; a wait lasts the check's time at most", async (t) => {
    const port = await serve(t)
    const root = await writeProject(t, {
      'retest.config.ts': configSource(`{ apps: { web: chrome({ baseUrl: 'http://127.0.0.1:${port}' }) }, secrets: { late: () => process.env['RETEST_LATE_SECRET'] ?? '' } }`),
      'tests/late.retest.ts': `import { expect, secret, test } from '@rehearsal-labs/retest'

test('shows the server', async ({ page }) => {
  await page.goto('/?wait=100&show')
  await page.getByRole('button', { name: 'Go' }).click()
  await expect(page.getByTestId('count')).toHaveText('0')
})

test('reads the secret', async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Name').fill(secret('late'))
  await expect(page.getByRole('button', { name: 'Go' })).toBeVisible()
})

test('never answered', async ({ page }) => {
  await page.goto('/?never')
  await page.getByRole('button', { name: 'Go' }).click()
  await expect(page.getByTestId('count')).toHaveText('0')
})
`,
    })
    const run = await runProject(t, root, { timeouts: budgets({ assertion: 300 }), reporter: 'human', args: ['--workers', '1', '--no-agent'], env: { RETEST_LATE_SECRET: late } })
    assert.equal(run.exit.code, 2, run.stdout)
    assert.ok(!textHolds(run.stdout, late) && !textHolds(run.stderr, late), run.stdout)
    assert.match(run.stdout, /! shows the server {2}[^\n]+? {2}passed with a warning\n {6}Warning: R2 must-check\n {4}✓ reads the secret/)
    assert.match(run.stdout, /\n {2}Warnings {2}1 test passed with a warning[^\n]*\n {4}! tests\/late\.retest\.ts › shows the server {2}tests\/late\.retest\.ts:3\n {6}Warning: R2 must-check\n {6}The check toHaveText \(tests\/late\.retest\.ts:6\) passed before the app answered POST \/api\/1\. After the answer: getByTestId\('count'\) has text "Server: \{\{late\}\}", expected "0"\./)
    // The answer that never comes is waited for 300 ms, the check's time, and the test passes clean.
    const [ms, seconds] = /✓ never answered {2}(?:(\d+) ms|([\d.]+)s)/.exec(run.stdout)?.slice(1) ?? []
    const never = ms === undefined ? Number(seconds) * 1000 : Number(ms)
    assert.ok(never >= 300 && never < 5000, `never answered took ${never} ms`)
  })

  test('a page lost while the answer to its click is awaited ends the wait at once', async (t) => {
    const asked = Promise.withResolvers<void>()
    const port = await serve(t, (address) => (address.searchParams.has('lost') ? asked.resolve() : undefined))
    const root = await writeProject(t, {
      'retest.config.ts': configSource(`{ apps: { web: chrome({ baseUrl: 'http://127.0.0.1:${port}' }) } }`),
      'tests/lost.retest.ts': `import { expect, test } from '@rehearsal-labs/retest'

test('lost', async ({ page }) => {
  await page.goto('/?never&lost')
  await page.getByRole('button', { name: 'Go' }).click()
  await expect(page.getByTestId('count')).toHaveText('0')
})
`,
    })
    const started = await startRun(t, { files: [], cwd: root, browser: false, timeouts: budgets({ assertion: 2000 }) })
    const browser = await started.retest.waitForEvent('browser.started')
    const begun = Date.parse((await started.retest.waitForEvent('test.started')).time)
    await asked.promise
    const clickedAfter = Date.now() - begun
    // The check passes at once, and Retest waits for the answer to the click; the browser goes during that wait. A page
    // whose browser is gone fires no requestfailed, so only its close ends the wait.
    await sleep(250)
    if (launchesHeldByJob) killBrowserFromOutside(started.retest.pid, browser.pid)
    else {
      const launched = new OwnedProcessGroup(started.retest.pid)
      launched.capture()
      assert.deepEqual(launched.groupFor(browser.pid)?.signalReport('SIGKILL').problems, [], 'the browser the run launched was killed')
    }
    const killedAfter = Date.now() - begun - clickedAfter
    const run = await finishRun(started)
    const [lost] = resultsNamed(run, 'lost')
    assert.ok(lost !== undefined)
    // Counted from the click, so a slow start of the test is left out: without the close the wait lasts a second. The
    // kill's time is read once its call returns, after the signal; one a slow machine delivered later than 750 ms
    // after the click cannot show the difference.
    const endedAfter = lost.durationMs - clickedAfter
    t.diagnostic(`the click came ${clickedAfter} ms into the test, the kill ${killedAfter} ms after the click, the end ${endedAfter} ms after the click`)
    if (killedAfter < 750) assert.ok(endedAfter < 900, `the test ended ${endedAfter} ms after its click, ${endedAfter - killedAfter} ms after its browser was killed`)
    assert.equal(lost.warning, undefined)
  })
})

describe('trust rules (R1-R9)', () => {
  const fakeJudge = fileURLToPath(new URL('../support/fake-evaluator.ts', import.meta.url))
  const password = 'gateC-7Rq2x91vTpL4w8zN'

  const names = {
    r1: 'R1: a secret is never typed on an origin it may not go to, and the refusal names the rule',
    r1Browser: "R1: the browser lives only in Retest's process, never in the test's",
    r1Written: 'R1: a secret typed on its own origin and shown on the page is in no text of any file the run wrote, a failed check included',
    r1Late: 'R1: a secret read from a function after the page showed it is in no text of any file the run wrote, its report and its trace included',
    r1Steps: 'R1: the steps of a failed test that typed a secret into a field that shows it keep no tree of the value, and no text of its report holds it',
    r1StepsLate: 'R1: a secret from a function that the page showed before its first use is in no text of any file of the run',
    r1StepsCut: "R1: a step's long text keeps a secret whole until the run learns it, and keeps no start of one it was cut inside",
    r1StepsApps: 'R1: a secret one app typed and a second app shows is in no text of the steps of the second app',
    stepsSideBySide: 'each action and check run side by side, on one app and on two, opens on the picture and tree of its own app',
    r2: "R2: a pass the test file reports from its own check, which the runner never judged, carries R2's warning",
    r3: "R3: a test whose only passed check is a model's passes with R2's warning, never as proof",
    r4: 'R4: a click whose browser is killed while the click is with the page is no pass: its outcome is unknown',
    r4After: 'R4: the test after the browser was lost does not run',
    r5: 'R5: a failed check the test caught still fails the test',
    r5Retry: 'R5: a failed check stays in the record when a retry passes, and the test is unsteady, never passed',
    r5Then: 'R5: a caught failure names R5, and an uncaught one after it does not lead',
    r5Escaped: 'R5: a failure nobody caught never names R5, though the test caught a later one',
    r5Before: 'R5: a failure a beforeEach hook caught names R5',
    r5After: 'R5: a failure an afterEach hook caught names R5',
    r5Poll: 'R5: a failed expect.poll the test caught names R5',
    r6: 'R6: toHaveURL() with a function is refused, since only the runner judges the page',
    r6Forged: "R6: a pass the test's process sends itself, on a look where the element was hidden, is refused by the runner",
    r6End: "R6: a click the test's process sends after it said the test had ended is refused, and the test fails",
    r7: 'R7: force is refused by name, and the page hears no click',
    r7Cover: "R7: a press a cover takes at the moment of the click is stopped by Retest's guard and refused, and the page hears no click",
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
<button type="button" data-testid="covered" style="display:block;width:200px;height:60px">Covered</button>
<label>Password <input type="password" data-testid="password"></label>
<p data-testid="status">Ready</p>
<p data-testid="echo"></p>
<p data-testid="later" hidden>Later</p>
<div data-testid="cover" style="position:fixed;left:0;top:0;width:100vw;height:100vh;display:none"></div>
<script>
const byTestId = (id) => document.querySelector('[data-testid="' + id + '"]')
byTestId('password').addEventListener('input', () => { byTestId('echo').textContent = byTestId('password').value })
byTestId('save').addEventListener('click', () => fetch('/clicked', { method: 'POST' }))
byTestId('partial').addEventListener('click', () => fetch('/partial', { method: 'POST' }))
byTestId('late').addEventListener('click', () => fetch('/late', { method: 'POST' }))
byTestId('pay').addEventListener('click', () => { alert('Card declined'); byTestId('status').textContent = 'Paid' })
byTestId('covered').addEventListener('pointerover', () => { byTestId('cover').style.display = 'block' })
byTestId('covered').addEventListener('click', () => fetch('/covered', { method: 'POST' }))
for (const heard of ['pointerdown', 'mousedown', 'click']) byTestId('cover').addEventListener(heard, () => fetch('/cover', { method: 'POST' }))
</script>
</body>
</html>`

  const processTree = `import { execFileSync } from 'node:child_process'

const browserCommand = /chrom|headless_shell|firefox|webkit|minibrowser|pw_run/i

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
  await expect(page.getByTestId('status')).toHaveText('Signed in', { timeout: 500 })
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
  await expect(page.getByTestId('missing')).toBeVisible({ timeout: 300 }).catch(() => undefined)
  await expect(page.getByTestId('status')).toHaveText('Ready')
})

test(${JSON.stringify(names.r5Then)}, async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('status')).toHaveText('Caught', { timeout: 300 }).catch(() => undefined)
  await expect(page.getByTestId('status')).toHaveText('Not caught', { timeout: 300 })
})

test(${JSON.stringify(names.r5Escaped)}, async ({ page }) => {
  await page.goto('/')
  void page.getByTestId('missing').click({ timeout: 150 })
  await new Promise((resolve) => setTimeout(resolve, 500))
  await expect(page.getByTestId('status')).toHaveText('Caught', { timeout: 300 }).catch(() => undefined)
})

test.describe('caught in a beforeEach hook', (test) => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/')
    await expect(page.getByTestId('status')).toHaveText('Caught', { timeout: 300 }).catch(() => undefined)
  })
  test(${JSON.stringify(names.r5Before)}, async ({ page }) => {
    await expect(page.getByTestId('status')).toHaveText('Ready')
  })
})

test.describe('caught in an afterEach hook', (test) => {
  test.afterEach(async ({ page }) => {
    await expect(page.getByTestId('status')).toHaveText('Caught', { timeout: 300 }).catch(() => undefined)
  })
  test(${JSON.stringify(names.r5After)}, async ({ page }) => {
    await page.goto('/')
    await expect(page.getByTestId('status')).toHaveText('Ready')
  })
})

test(${JSON.stringify(names.r5Poll)}, async ({ page }) => {
  await page.goto('/')
  await expect.poll(() => page.getByTestId('missing').textContent({ timeout: 100 }), { timeout: 300 }).toBe('x').catch(() => undefined)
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

test(${JSON.stringify(names.r7Cover)}, async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('covered').click({ timeout: 1000 })
})

test(${JSON.stringify(names.r8)}, async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('pay').click()
})

test(${JSON.stringify(names.r9)}, async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'not saved' }).click({ timeout: 500 })
})
`
  }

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

  function assertRefused(run: FinishedRun, name: string, refusal: { readonly rule: string; readonly title: string; readonly class: string; readonly words: RegExp }): void {
    const result = testNamed(run, name)
    assert.equal(result.status, 'failed', `${name}: ${JSON.stringify(result.failure)}`)
    assert.equal(result.failure?.class, refusal.class, result.failure?.message)
    assert.equal(result.failure?.details?.['rule'], refusal.rule, result.failure?.message)
    assert.match(result.failure?.message ?? '', new RegExp(`^Refused: ${refusal.rule} ${refusal.title}\\n`), result.failure?.message)
    assert.match(result.failure?.message ?? '', refusal.words)
  }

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
      // The failure names R5 in its details, and keeps the message of the check that failed, so its card finds the check.
      assert.equal(caught.failure?.details?.['rule'], 'R5')
      const failed = eventsOf(run.events, 'assertion.failed').filter((event) => event.testId === caught.testId).map((event) => event.failure.message)
      assert.deepEqual(failed, [caught.failure?.message])
    })
    await t.test('R5 names only the failure the test caught, in the body, in a hook or in a poll', () => {
      const ruleOf = (name: string): unknown => testNamed(run, name).failure?.details?.['rule']
      for (const name of [names.r5Then, names.r5Before, names.r5After, names.r5Poll]) {
        assert.deepEqual([testNamed(run, name).status, ruleOf(name)], ['failed', 'R5'], `${name}: ${JSON.stringify(testNamed(run, name).failure)}`)
      }
      assert.match(testNamed(run, names.r5Then).failure?.message ?? '', /"Caught"/)
      assert.match(String(testNamed(run, names.r5Then).failure?.details?.['also']), /"Not caught"/)
      const escaped = testNamed(run, names.r5Escaped)
      assert.deepEqual([escaped.status, escaped.failure?.details?.['rule']], ['failed', undefined], JSON.stringify(escaped.failure))
      assert.match(escaped.failure?.message ?? '', /getByTestId\('missing'\)/)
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
    await t.test(names.r7Cover, () => {
      const said = /\nCould not click getByTestId\('covered'\)(?: within \d+ ms)?: another element, <div[^\n]*>, (?:covers its centre|was on top of it each time Retest pressed\. Retest stopped each press before the page received it)\.\nClose what covers it first, or check that it belongs there\.$/
      assertRefused(run, names.r7Cover, { rule: 'R7', title: 'real-input', class: 'not_actionable', words: said })
      const details = testNamed(run, names.r7Cover).failure?.details
      assert.match(String(details?.['interceptedBy']), /cover/, 'the guard names the cover that took the press')
      assert.ok(Number(details?.['stoppedEvents']) > 0, "Retest's guard stopped the press before the page heard it")
      assert.equal(site.posts('/covered'), 0, 'the button heard no click')
      assert.equal(site.posts('/cover'), 0, 'the cover heard no press and no click')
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
    const started = await startRun(t, { files: [], cwd: root, browser: false, timeouts: budgets({ action: 20_000, test: 30_000 }), env: engine.environment })
    const browser = await started.retest.waitForEvent('browser.started')
    await awaitPosts(site, '/pressed', 1, 20_000)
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
      const after = testNamed(run, names.r4After)
      assert.deepEqual([after.status, after.failure?.class], ['not_run', 'session_lost'], JSON.stringify(after.failure))
      assert.equal(site.posts('/pressed'), 1, 'the press was never sent again')
    })
  })

  // The test counts its attempts in a file beside it, and checks for the right text only from its second attempt on.
  const retriedTests = `import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { expect, test } from '@rehearsal-labs/retest'

test(${JSON.stringify(names.r5Retry)}, async ({ page }) => {
  const counter = new URL('./attempts.txt', import.meta.url)
  const attempt = existsSync(counter) ? Number(readFileSync(counter, 'utf8')) + 1 : 1
  writeFileSync(counter, String(attempt))
  await page.goto('/')
  await expect(page.getByTestId('status')).toHaveText(attempt === 1 ? 'Saved' : 'Ready', { timeout: 300 })
})
`

  test(`gate C: R5, a retry that passes after a failed check, on ${engine.label}`, async (t) => {
    const site = await servePages(t, { '/': page })
    const root = await writeProject(t, {
      'retest.config.ts': configSource(`{ apps: { web: ${engine.target(`baseUrl: ${JSON.stringify(site.url)}`)} } }`),
      'tests/retried.retest.ts': retriedTests,
    })
    const run = await runProject(t, root, { reporter: 'human', args: ['--retries', '1'], env: engine.environment })

    await t.test(names.r5Retry, () => {
      assert.equal(run.exit.code, 0, run.stderr)
      const retried = testNamed(run, names.r5Retry)
      assert.deepEqual([retried.status, retried.attempts, retried.failure?.class, retried.failure?.details?.['expected']], ['unsteady', 2, 'check_failed', { text: 'Saved', truncated: false, length: 5 }], 'the result keeps the first failure')
      assert.deepEqual([resultOf(run).counts.passed, resultOf(run).counts.unsteady], [0, 1])
      assert.deepEqual(eventsOf(run.events, 'test.started').map((event) => event.retry), [undefined, 1])
      assert.deepEqual(eventsOf(run.events, 'test.finished').map((event) => event.status), ['failed', 'unsteady'], 'no attempt ends as passed')
      assert.equal(eventsOf(run.events, 'assertion.failed').length, 1, "the first attempt's failed check stays in the events")
      assert.match(run.stdout, /- Expected +"Saved"\n.*\+ Received +"Ready"/s, 'the terminal prints the first failure in full')
      assert.match(run.stdout, /^ +Attempts +2, the last one passed$/m)
      assert.match(run.stdout, /^ {2}Tests +0 passed\n {2}Unsteady +1 test did not pass at first, then passed on a retry$/m)
    })

    await t.test('R5: no report shows a run whose only test was unsteady as passed', async () => {
      const result = resultOf(run)
      const record = recordEvents(run.events)
      assert.deepEqual([result.status, result.exitCode], ['unsteady', 0], 'result.json')
      assert.deepEqual(eventsOf(run.events, 'run.finished').map((event) => event.status), ['unsteady'], 'the events, as jsonl prints them')
      assert.match(run.stdout, /retry 1 · (\d+ ms|[\d.]+s) {2}unsteady$/m, 'the terminal')
      assert.doesNotMatch(run.stdout, /^ {2}Tests .*[1-9] passed/m)
      let agent = ''
      const reporter = createAgentReporter({ stdout: { write: (text: string) => void (agent += text) }, runFolder: run.output })
      for (const event of run.events) await reporter.onEvent(event)
      await reporter.onRunEnd(result)
      assert.match(agent, /^unsteady \S+ R5: a failed check stays/m, 'the agent report')
      assert.match(agent, /^ {2}attempts 2, the last one passed$/m)
      const reported = await runCli(t, ['report', run.output], { env: { NO_COLOR: '1' } })
      assert.equal(reported.exit.code, 0, reported.stderr)
      const html = await readFile(join(run.output, 'report.html'), 'utf8')
      assert.match(html, /<title>Retest run \S+: Unsteady<\/title>/, 'the HTML report')
      assert.match(html, /<h1>Retest run <span class="status status-unsteady">~ Unsteady<\/span><\/h1>/)
      assert.match(html, /"status":"unsteady","exitCode":0/)
      assert.match(html, /Unsteady<\/span> 1 test did not pass at first, then passed on a retry/)
      assert.match(html, /Attempts<\/[a-z]+>.*2, the last one passed/s)
      const junit = renderJunitXml(result, { record, runFolder: run.output })
      assert.match(junit, /failures="0" errors="0"/, 'the JUnit report')
      assert.match(junit, /<testcase [^>]*>\n\s*<flakyFailure message="[^"]*" type="check_failed">/)
      assert.match(formatGitHubAnnotations(result, { record, runFolder: run.output }), /^::warning file=[^:]+,line=\d+::/m, 'the GitHub annotation')
      assert.match(formatGitHubSummary(result, { record, runFolder: run.output }), /\| Tests \| Unsteady \| Time \| Exit \|\n\| --- \| --- \| --- \| --- \|\n\| 0 passed \| 1 test did not pass at first/)
      const trace = shortTrace({ result, events: run.events, runFolder: run.output })
      assert.equal(trace?.status, 'unsteady', 'the short trace')
    })
  })

  // Part 4 of 0.7: page.request carries a secret only in a header, a form field or a query parameter, and what comes back
  // reaches the test with the secret hidden in every form the test can read; page.mouse presses on no frame.
  const callsKey = 'Calls-Key-4Hw8Qz2Lp6Tx'

  const callNames = {
    r1Echo: 'R1: a response that echoes a secret in a header name and as base64 reaches the test and the run with the secret hidden',
    r1Data: 'R1: page.request refuses a secret in data, and sends nothing',
    r7Frame: 'R7: page.mouse refuses a press on a frame, and the frame hears nothing',
    r7FrameLocator: "R7: a click on a frame's button through frameLocator() reaches it",
  } as const

  const callsPage = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Calls</title><link rel="icon" href="data:,"></head>
<body>
<iframe title="Pay" style="position:absolute;left:0;top:0;width:300px;height:120px;border:0" srcdoc="<button style='width:280px;height:100px' onpointerdown='fetch(&quot;/framed&quot; + parent.location.search, { method: &quot;POST&quot; })'>Pay</button>"></iframe>
<p data-testid="status" style="position:absolute;top:200px">Ready</p>
</body>
</html>`

  const callsTests = `import { expect, secret, test } from '@rehearsal-labs/retest'

test(${JSON.stringify(callNames.r1Echo)}, async ({ page }) => {
  await page.goto('/')
  const answered = await page.request.get('/echo', { headers: { Authorization: secret('callsKey') } })
  console.log(JSON.stringify({ headers: answered.headers(), body: await answered.text() }))
  expect(Object.keys(answered.headers())).toContain('x-echo-{{callsKey}}')
  expect(await answered.text()).toBe('{{callsKey}}')
  await expect(page.getByTestId('status')).toHaveText('Signed in', { timeout: 300 })
})

test(${JSON.stringify(callNames.r1Data)}, async ({ page }) => {
  await page.goto('/')
  await page.request.post('/echo', { data: { key: secret('callsKey') } })
})

test(${JSON.stringify(callNames.r7Frame)}, async ({ page }) => {
  await page.goto('/?refused')
  await page.mouse.click(100, 50)
})

test(${JSON.stringify(callNames.r7FrameLocator)}, async ({ page }) => {
  await page.goto('/?through')
  await page.frameLocator('iframe').getByRole('button', { name: 'Pay' }).click()
  await expect(page.getByTestId('status')).toHaveText('Ready')
})
`

  // The page, and an address that answers with the authorization it received in a header's name and as base64.
  async function serveCalls(t: TestContext): Promise<{ readonly url: string; readonly heard: (path: string) => number }> {
    const heard = new Map<string, number>()
    const server = createServer((request, response) => {
      const path = request.url ?? '/'
      heard.set(path, (heard.get(path) ?? 0) + 1)
      if (!path.startsWith('/echo')) {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        response.end(path.startsWith('/framed') ? '' : callsPage)
        return
      }
      const authorization = request.headers.authorization ?? ''
      response.writeHead(200, { 'content-type': 'text/plain', [`x-echo-${authorization}`]: '1' })
      response.end(Buffer.from(authorization).toString('base64'))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => {
      server.closeAllConnections()
      server.close()
    })
    const address = server.address()
    assert.ok(address !== null && typeof address === 'object')
    return { url: `http://127.0.0.1:${address.port}`, heard: (path) => heard.get(path) ?? 0 }
  }

  test(`gate C: R1 and R7 hold for page.request and page.mouse on ${engine.label}`, async (t) => {
    const site = await serveCalls(t)
    const root = await writeProject(t, {
      'retest.config.ts': configSource(`{ apps: { web: ${engine.target(`baseUrl: ${JSON.stringify(site.url)}`)} }, secrets: { callsKey: env('RETEST_RULES_CALLS_KEY') } }`),
      'tests/calls.retest.ts': callsTests,
    })
    const run = await runProject(t, root, { env: { ...engine.environment, RETEST_RULES_CALLS_KEY: callsKey } })

    await t.test(callNames.r1Echo, () => {
      const result = testNamed(run, callNames.r1Echo)
      assert.deepEqual([result.status, result.failure?.class], ['failed', 'check_failed'], result.failure?.message)
      assert.equal(site.heard('/echo'), 1, 'the request reached the server')
      for (const form of [callsKey, callsKey.toLowerCase()]) {
        assert.deepEqual(filesHolding(run.output, form, (paths) => t.diagnostic(`files a running browser held for itself, not searched: ${paths.join(', ')}`)), [], `no file the run wrote holds ${form === callsKey ? 'the key' : 'the key in lower case'}`)
        assert.ok(!textHolds(run.stdout, form) && !textHolds(run.stderr, form), 'nor does what the run printed')
      }
    })
    await t.test(callNames.r1Data, () => {
      const result = testNamed(run, callNames.r1Data)
      assert.deepEqual([result.status, result.failure?.class, result.failure?.details?.['rule']], ['failed', 'usage', undefined], result.failure?.message)
      assert.equal(result.failure?.message, 'page.request.post() takes a secret only in headers, form or params, not in data. Move the secret into headers, form or params.')
      assert.equal(site.heard('/echo'), 1, 'the refused request never reached the server')
    })
    await t.test(callNames.r7Frame, () => {
      assertRefused(run, callNames.r7Frame, { rule: 'R7', title: 'real-input', class: 'not_actionable', words: /\nCould not call page\.mouse\.click\(100, 50\): the point is on a frame, <iframe[^\n]*>, where Retest's guard on input cannot judge a press\. Retest sent nothing\.\nFind the element with a locator inside page\.frameLocator\(\), and use that locator's click\(\)\.$/ })
      assert.equal(site.heard('/framed?refused'), 0, 'the frame heard no press')
    })
    await t.test(callNames.r7FrameLocator, () => {
      const result = testNamed(run, callNames.r7FrameLocator)
      assert.equal(result.status, 'passed', JSON.stringify(result.failure))
      assert.equal(site.heard('/framed?through'), 1, "the frame heard the locator's press")
    })
  })

  const lateKey = 'late-K3y9w2Qx7vRt5mZp'

  const keyPage = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Key</title><link rel="icon" href="data:,"></head>
<body>
<p data-testid="key">${lateKey}</p>
<label>Token <input data-testid="token"></label>
</body>
</html>`

  const lateTests = `import { expect, secret, test } from '@rehearsal-labs/retest'

test(${JSON.stringify(names.r1Late)}, async ({ page }) => {
  await page.goto('/key')
  await expect(page.getByTestId('key')).toHaveText('Not the key', { timeout: 300 }).catch(() => undefined)
  await page.getByLabel('Token').fill(secret('apiKey'))
  await expect(page.getByTestId('key')).toBeVisible()
})
`

  test(`gate C: R1, a secret from a function, read after the page showed it, on ${engine.label}`, async (t) => {
    const site = await servePages(t, { '/key': keyPage })
    const root = await writeProject(t, {
      'retest.config.ts': configSource(`{
  apps: { web: ${engine.target(`baseUrl: ${JSON.stringify(site.url)}`)} },
  secrets: { apiKey: () => ${JSON.stringify(lateKey)} },
}`),
      'tests/late.retest.ts': lateTests,
    })
    const events = await runRetest(t, { files: [], cwd: root, browser: false, env: engine.environment })
    const report = await runRetest(t, { files: [], cwd: root, browser: false, reporter: 'html', env: engine.environment })

    await t.test(names.r1Late, () => {
      for (const run of [events, report]) {
        assert.equal(run.exit.code, 1, run.stderr)
        const result = testNamed(run, names.r1Late)
        assert.deepEqual([result.status, result.failure?.class], ['failed', 'check_failed'], result.failure?.message)
        assert.match(result.failure?.message ?? '', /\{\{apiKey\}\}/, 'the failure names the text the check saw by its placeholder')
        assert.deepEqual(filesHolding(run.output, lateKey, (paths) => t.diagnostic(`files a running browser held for itself, not searched: ${paths.join(', ')}`)), [], 'no file the run wrote holds the value in any form')
        const trace = shortTrace({ result: resultOf(run), events: run.events, runFolder: run.output })
        assert.match(JSON.stringify(trace?.failure ?? null), /\{\{apiKey\}\}/, `the trace says what the check saw by its placeholder: ${JSON.stringify(trace)}`)
        assert.ok(!textHolds(JSON.stringify(trace), lateKey), 'the short trace of the run holds none of it')
      }
      assert.ok(existsSync(join(report.output, 'report.html')), 'the HTML report was written, and searched with the rest')
      assert.ok(textHolds(events.stdout, lateKey), 'the events printed before the secret was first read hold the text the page showed, which Retest cannot take back')
      assert.ok(!textHolds(report.stdout, lateKey), 'the report printed at the end holds none of it')
    })
  })

  const shownPage = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Shown</title><link rel="icon" href="data:,"></head>
<body>
<label>Token <input data-testid="token"></label>
<p data-testid="status">Ready</p>
</body>
</html>`

  const picturesTests = `import { expect, secret, test } from '@rehearsal-labs/retest'

test(${JSON.stringify(names.r1Steps)}, async ({ page }) => {
  await page.goto('/shown')
  await page.getByLabel('Token').fill(secret('password'))
  await expect(page.getByTestId('status')).toHaveText('Signed in', { timeout: 500 })
})
`

  test(`gate C: R1, the steps of a field that shows a secret, on ${engine.label}`, { timeout: 240_000 }, async (t) => {
    const site = await servePages(t, { '/shown': shownPage })
    const root = await writeProject(t, {
      'retest.config.ts': configSource(`{
  apps: { web: ${engine.target(`baseUrl: ${JSON.stringify(site.url)}`)} },
  secrets: { password: env('RETEST_RULES_PASSWORD') },
  recording: { record: true, keep: 'all', fps: 10, size: { width: 320, height: 240 } },
}`),
      'tests/pictures.retest.ts': picturesTests,
    })
    const run = await runProject(t, root, { env: { ...engine.environment, RETEST_RULES_PASSWORD: password } })

    await t.test(names.r1Steps, async () => {
      const result = testNamed(run, names.r1Steps)
      assert.deepEqual([result.status, result.failure?.class], ['failed', 'check_failed'], result.failure?.message)
      const read = parse(stepsRecordSchema, JSON.parse(await readFile(join(run.output, stepFile(result.testId, result.attemptId, 'steps.json')), 'utf8')))
      assert.ok(read.ok, 'the failed attempt kept its steps')
      const [opened, filled, checked] = read.value.steps
      assert.equal(read.value.steps.length, 3, 'one step for the goto, the fill and the check')
      assert.ok(opened !== undefined && 'picture' in opened, `the page before the fill has its picture: ${JSON.stringify(opened)}`)
      assert.ok(filled !== undefined && checked !== undefined)
      for (const step of [filled, checked]) {
        const field = step.tree?.state === 'read' ? step.tree.lines.find((line) => line.role === 'textbox' && line.name === 'Token') : undefined
        assert.deepEqual([field?.valueWithheld, field?.value], [undefined, '{{password}}'], `the tree names the field and redacts its value: ${JSON.stringify(step?.tree)}`)
      }
      const reported = await runCli(t, ['report', run.output], { env: { NO_COLOR: '1' } })
      assert.equal(reported.exit.code, 0, reported.stderr)
      const report = await readFile(join(run.output, 'report.html'), 'utf8')
      assert.equal(report.split('<summary>The page as this step ended</summary>').length - 1, 3, 'the report opens each step')
      assert.ok(report.includes(`<img src="${opened.picture}"`), 'the report shows the picture before the fill')
      assert.deepEqual(filesHolding(run.output, password, (paths) => t.diagnostic(`files a running browser held for itself, not searched: ${paths.join(', ')}`)), [], 'no file of the run or its report holds the value')
    })
  })

  const stepsKey = 'steps-W4k9Lr2 Tq7xZ5mVb'
  const plainKey = 'plain-H7v2Nq9Kw4Rz8'
  const stepsPage = (body: string): string => `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Steps</title><link rel="icon" href="data:,"></head>
<body>
${body}
<p data-testid="status">Ready</p>
</body>
</html>`

  const stepsTests = `import { expect, secret, test } from '@rehearsal-labs/retest'

test(${JSON.stringify(names.r1StepsCut)}, { apps: ['web'] }, async ({ web }) => {
  await web.goto('/key-long')
  await expect(web.getByTestId('status')).toHaveText('Signed in', { timeout: 300 })
})

test(${JSON.stringify(names.r1StepsLate)}, { apps: ['web'] }, async ({ web }) => {
  await web.goto('/key-shown')
  await web.getByLabel('Token').fill(secret('apiKey'))
  await web.getByLabel('Token').fill(secret('plainKey'))
  await expect(web.getByTestId('status')).toHaveText('Signed in', { timeout: 300 })
})

test(${JSON.stringify(names.r1StepsApps)}, { apps: ['web', 'admin'] }, async ({ web, admin }) => {
  await web.goto('/shown')
  await web.getByLabel('Token').fill(secret('password'))
  await admin.goto('/seen')
  await expect(admin.getByTestId('status')).toHaveText('Signed in', { timeout: 300 })
})

test(${JSON.stringify(names.stepsSideBySide)}, { apps: ['web', 'admin'] }, async ({ web, admin }) => {
  await Promise.all([web.goto('/web'), admin.goto('/admin')])
  await Promise.all([expect(web.getByRole('heading')).toHaveText('Web'), expect(web.getByRole('button')).toHaveText('Web')])
  await Promise.all([expect(web.getByRole('heading')).toBeVisible(), expect(admin.getByRole('heading')).toBeVisible()])
  await expect(web.getByTestId('status')).toHaveText('Signed in', { timeout: 300 })
})
`

  test(`gate C: R1, the steps a failed test keeps of a secret the page showed, on ${engine.label}`, { timeout: 240_000 }, async (t) => {
    const site = await servePages(t, {
      '/key-shown': stepsPage(`<h1>Key ${stepsKey}</h1><label>Token <input data-testid="token"></label>`),
      // The key from the 106th character on, across where a look cuts a text, before the next test first reads it, and
      // again from the 188th, so the record's cut at 200 falls between its two words; the key with no space from the
      // 191st; and a word of 50,000 characters.
      '/key-long': stepsPage(
        `<p>${'Lamp '.repeat(21)}${stepsKey} ${'Lamp '.repeat(8)}${'Lamps '.repeat(3)}${stepsKey} ${'and more words '.repeat(12)}</p><p>${'Lamp '.repeat(38)}${plainKey} and more</p><p>${'W'.repeat(50_000)}</p>`,
      ),
      '/shown': shownPage,
      '/seen': stepsPage(`<h1>Token ${password}</h1>`),
      '/web': stepsPage('<h1>Web</h1><button>Web</button>'),
      '/admin': stepsPage('<h1>Admin</h1>'),
    })
    const target = engine.target(`baseUrl: ${JSON.stringify(site.url)}`)
    const root = await writeProject(t, {
      'retest.config.ts': configSource(`{
  apps: { web: ${target}, admin: ${target} },
  secrets: { password: env('RETEST_RULES_PASSWORD'), apiKey: () => ${JSON.stringify(stepsKey)}, plainKey: () => ${JSON.stringify(plainKey)} },
  recording: { record: true, fps: 10, size: { width: 320, height: 240 } },
}`),
      'tests/steps.retest.ts': stepsTests,
    })
    const run = await runProject(t, root, { env: { ...engine.environment, RETEST_RULES_PASSWORD: password } })
    assert.equal(run.exit.code, 1, run.stderr)
    const stepsOf = async (name: string): Promise<StepsRecord['steps']> => {
      const result = testNamed(run, name)
      assert.deepEqual([result.status, result.failure?.class], ['failed', 'check_failed'], result.failure?.message)
      const read = parse(stepsRecordSchema, JSON.parse(await readFile(join(run.output, stepFile(result.testId, result.attemptId, 'steps.json')), 'utf8')))
      assert.ok(read.ok, `the failed attempt kept its steps: ${JSON.stringify(read)}`)
      return read.value.steps
    }
    const reported = await runCli(t, ['report', run.output], { env: { NO_COLOR: '1' } })
    assert.equal(reported.exit.code, 0, reported.stderr)

    await t.test(names.r1StepsCut, async () => {
      const [opened] = await stepsOf(names.r1StepsCut)
      const texts = opened?.tree?.state === 'read' ? opened.tree.lines.filter((line) => line.role === 'text').map((line) => line.name) : []
      const [spaced, plain] = texts.filter((each) => each.startsWith('Lamp'))
      assert.ok(spaced?.includes('{{apiKey}} Lamp') === true && spaced.endsWith('Lamps {{apiKey}}…'), `the record hides the key whole, and the first word of the one it was cut inside: ${spaced}`)
      assert.ok(plain?.endsWith('Lamp {{plainKey}}…') === true, `the record hides the start of a key with no space it was cut inside: ${plain}`)
      assert.ok(texts.includes(`${'W'.repeat(200)}…`), 'a word of 50,000 characters is kept as 200 characters and the cut mark')
      const noteLocked = (paths: readonly string[]): void => t.diagnostic(`files a running browser held for itself, not searched: ${paths.join(', ')}`)
      for (const value of [stepsKey, plainKey, `${stepsKey.split(' ')[0]}…`]) assert.deepEqual(filesHolding(run.output, value, noteLocked), [], `no file of the run holds ${value} or a part of it`)
    })

    await t.test(names.r1StepsLate, async () => {
      assert.equal((await stepsOf(names.r1StepsLate)).length, 4, 'one step for the goto, one for each fill and one for the check')
      assert.ok(existsSync(join(run.output, 'report.html')), 'the HTML report was written, and is searched with the rest')
      assert.deepEqual(filesHolding(run.output, stepsKey, (paths) => t.diagnostic(`files a running browser held for itself, not searched: ${paths.join(', ')}`)), [], 'no file of the run or its report holds the value')
    })

    await t.test(names.r1StepsApps, async () => {
      const steps = await stepsOf(names.r1StepsApps)
      assert.deepEqual(steps.map((step) => step.app), ['web', 'web', 'admin', 'admin'])
      assert.deepEqual(filesHolding(run.output, password, (paths) => t.diagnostic(`files a running browser held for itself, not searched: ${paths.join(', ')}`)), [], 'no file of the run or its report holds the value')
    })

    await t.test(names.stepsSideBySide, async () => {
      const result = testNamed(run, names.stepsSideBySide)
      const steps = new Map((await stepsOf(names.stepsSideBySide)).map((step) => [step.sequence, step]))
      const ended = run.events.filter((event) => (event.type === 'action.completed' || event.type === 'assertion.passed' || event.type === 'assertion.failed') && event.attemptId === result.attemptId)
      assert.equal(ended.length, 7, 'two pages opened, four checks side by side and the failed check')
      const headings = { web: 'Web', admin: 'Admin' }
      for (const event of ended) {
        const step = steps.get(event.sequence)
        const app = event.session === 'admin' ? 'admin' : 'web'
        const heading = step?.tree?.state === 'read' ? step.tree.lines.find((line) => line.role === 'heading')?.name : undefined
        assert.deepEqual([step?.app, heading, step !== undefined && 'picture' in step], [app, headings[app], true], `the step of event ${event.sequence} is its own app's: ${JSON.stringify(step)}`)
      }
      const report = await readFile(join(run.output, 'report.html'), 'utf8')
      const start = report.indexOf(`data-test-id="${result.testId.replaceAll('&', '&amp;').replaceAll('>', '&gt;')}"`)
      const card = report.slice(start, report.indexOf('data-test-id="', start + 1))
      const rows = card.split(/<tr(?: class="row-failed")? data-elapsed-ms=/).filter((row) => row.includes('<summary>The page as this step ended</summary>'))
      assert.equal(rows.length, 7, 'the report opens each of them')
      for (const [index, event] of ended.entries()) {
        const step = steps.get(event.sequence)
        const row = rows[index] ?? ''
        const pictured = step !== undefined && 'picture' in step && row.includes(`<img src="${step.picture}" alt="The page of ${step.app} as this step ended"`)
        assert.ok(pictured && row.includes(`heading &quot;${step.app === 'admin' ? 'Admin' : 'Web'}&quot;`), `the row of event ${event.sequence} opens on its own picture and tree: ${row.slice(0, 600)}`)
      }
    })
  })
})

describe('what a person sees', () => {
  const names = {
    contentsShown: 'a wrapper with display contents whose text is on screen is visible',
    contentsNotHidden: 'toBeHidden() fails on a wrapper with display contents whose text is on screen',
    contentsChildrenHidden: 'a wrapper with display contents whose children are all hidden is hidden',
    contentsNested: 'nested wrappers with display contents around text on screen are visible',
    contentsEmpty: 'a wrapper with display contents and no children is hidden',
    contentsText: 'a wrapper with display contents around its own text is visible',
    componentShown: 'a web component with display contents whose open shadow root shows text is visible',
    componentNotHidden: 'toBeHidden() fails on a web component with display contents whose open shadow root shows text',
    componentClosed: 'a web component with display contents whose text is in a closed shadow root reads hidden',
    option: 'an option of a list box on screen is visible',
    inert: 'a click on a button inside an inert part of the page fails saying it is inert, and the page hears no click',
    shadowText: 'an element whose text is in its open shadow root is not empty',
    shadowEmpty: 'toBeEmpty() fails on an element whose text is in its open shadow root',
    containsNothing: "toContainText('') is refused by name",
    containsBlank: "toContainText('  ') is refused by name",
    containsNone: 'toContainText([]) is refused by name',
    containsListEmpty: "toContainText(['Card declined', '']) is refused by name",
    containsAnyPattern: 'toContainText(/x?/) is refused by name',
    containsEmptyPattern: 'toContainText(/^$/) is taken, since it needs an empty text',
  } as const

  const page = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Seen</title><link rel="icon" href="data:,"></head>
<body>
<div data-testid="banner" style="display: contents"><p>Card declined</p></div>
<div data-testid="gone" style="display: contents"><p style="display: none">Gone</p><span hidden>Also gone</span></div>
<div data-testid="outer" style="display: contents"><div style="display: contents"><span>Nested text</span></div></div>
<div data-testid="empty" style="display: contents"></div>
<div data-testid="loose" style="display: contents">Loose text</div>
<select multiple aria-label="Roles"><option>Admin</option><option>Viewer</option></select>
<div inert><button type="button" data-testid="inert-save">Save</button></div>
<error-list data-testid="errors"></error-list>
<error-banner data-testid="component"></error-banner>
<closed-banner data-testid="closed"></closed-banner>
<script>
customElements.define('error-banner', class extends HTMLElement {
  constructor() {
    super()
    this.attachShadow({ mode: 'open' }).innerHTML = '<style>:host { display: contents }</style><p>Payment refused</p>'
  }
})
customElements.define('closed-banner', class extends HTMLElement {
  constructor() {
    super()
    this.attachShadow({ mode: 'closed' }).innerHTML = '<style>:host { display: contents }</style><p>Closed text</p>'
  }
})
customElements.define('error-list', class extends HTMLElement {
  constructor() {
    super()
    this.attachShadow({ mode: 'open' }).textContent = '3 errors'
  }
})
document.querySelector('[data-testid="inert-save"]').addEventListener('click', () => fetch('/inert-click', { method: 'POST' }))
</script>
</body>
</html>`

  const tests = `import { expect, test } from '@rehearsal-labs/retest'

test(${JSON.stringify(names.contentsShown)}, async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('banner')).toBeVisible()
})

test(${JSON.stringify(names.contentsNotHidden)}, async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('banner')).toBeHidden({ timeout: 500 })
})

test(${JSON.stringify(names.contentsChildrenHidden)}, async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('gone')).toBeHidden()
})

test(${JSON.stringify(names.contentsNested)}, async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('outer')).toBeVisible()
})

test(${JSON.stringify(names.contentsEmpty)}, async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('empty')).toBeHidden()
})

test(${JSON.stringify(names.contentsText)}, async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('loose')).toBeVisible()
})

test(${JSON.stringify(names.componentShown)}, async ({ page }) => {
  await page.goto('/')
  await expect(page.getByText('Payment refused')).toBeVisible()
  await expect(page.getByTestId('component')).toBeVisible()
})

test(${JSON.stringify(names.componentNotHidden)}, async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('component')).toBeHidden({ timeout: 500 })
})

test(${JSON.stringify(names.componentClosed)}, async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('closed')).toBeHidden()
})

test(${JSON.stringify(names.option)}, async ({ page }) => {
  await page.goto('/')
  await expect(page.getByRole('option', { name: 'Admin' })).toBeVisible()
})

test(${JSON.stringify(names.inert)}, async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('inert-save').click({ timeout: 500 })
})

test(${JSON.stringify(names.shadowText)}, async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('errors')).not.toBeEmpty()
})

test(${JSON.stringify(names.shadowEmpty)}, async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('errors')).toBeEmpty({ timeout: 500 })
})

test(${JSON.stringify(names.containsNothing)}, async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('banner')).toContainText('')
})

test(${JSON.stringify(names.containsBlank)}, async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('banner')).toContainText('  ')
})

test(${JSON.stringify(names.containsNone)}, async ({ page }) => {
  await page.goto('/')
  await expect(page.locator('#nothing-here')).toContainText([])
})

test(${JSON.stringify(names.containsListEmpty)}, async ({ page }) => {
  await page.goto('/')
  await expect(page.locator('p')).toContainText(['Card declined', ''])
})

test(${JSON.stringify(names.containsAnyPattern)}, async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('banner')).toContainText(/x?/)
})

test(${JSON.stringify(names.containsEmptyPattern)}, async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('banner')).toContainText(/^$/, { timeout: 500 })
})
`

  test(`what a person sees decides each check and each action, on ${engine.label}`, async (t) => {
    const site = await servePages(t, { '/': page })
    const root = await writeProject(t, {
      'retest.config.ts': configSource(`{ apps: { web: ${engine.target(`baseUrl: ${JSON.stringify(site.url)}`)} } }`),
      'tests/seen.retest.ts': tests,
    })
    const run = await runProject(t, root, { env: engine.environment })
    const passed = (name: string): void => {
      const result = testNamed(run, name)
      assert.equal(result.status, 'passed', `${name}: ${result.failure?.message}`)
    }
    const failed = (name: string, failureClass: string): string => {
      const result = testNamed(run, name)
      assert.deepEqual([result.status, result.failure?.class], ['failed', failureClass], `${name}: ${result.failure?.message}`)
      return result.failure?.message ?? ''
    }

    await t.test('display contents', () => {
      passed(names.contentsShown)
      assert.match(failed(names.contentsNotHidden, 'check_failed'), /^getByTestId\('banner'\) is visible\./)
      passed(names.contentsChildrenHidden)
      passed(names.contentsNested)
      passed(names.contentsEmpty)
      passed(names.contentsText)
    })
    await t.test('a web component with display contents', () => {
      passed(names.componentShown)
      assert.match(failed(names.componentNotHidden, 'check_failed'), /^getByTestId\('component'\) is visible\./)
      passed(names.componentClosed)
    })
    await t.test(names.option, () => passed(names.option))
    await t.test(names.inert, () => {
      const said = failed(names.inert, 'not_actionable')
      assert.match(said, /^Could not click getByTestId\('inert-save'\) within \d+ ms: it is inert\. The page has switched it off, as pages do behind an open dialog\.\nClose the dialog or panel the page opened in front of it, or check why the page keeps it inert\.$/)
      assert.equal(site.posts('/inert-click'), 0, 'the page heard no click')
    })
    await t.test('text in an open shadow root', () => {
      passed(names.shadowText)
      failed(names.shadowEmpty, 'check_failed')
    })
    await t.test('an expected text that every element contains', () => {
      for (const name of [names.containsNothing, names.containsBlank]) {
        assert.match(failed(name, 'usage'), /^toContainText\(\) got an empty text, which every element contains, so the check proves nothing\. If the text comes from a variable, it was empty when the check ran\.\nName the text you expect the element to contain\.$/)
      }
      assert.match(failed(names.containsNone, 'usage'), /^toContainText\(\) got an empty list, which any elements match, none included, so the check proves nothing\.\nName the texts you expect, or check how many elements match with toHaveCount\(\)\.$/)
      assert.match(failed(names.containsListEmpty, 'usage'), /^toContainText\(\) got a list that holds an empty text, which every element contains, so the check proves nothing\. If a text comes from a variable, it was empty when the check ran\.\nName each text you expect, or check how many elements match with toHaveCount\(\)\.$/)
      assert.match(failed(names.containsAnyPattern, 'usage'), /^toContainText\(\) got the pattern \/x\?\/, which finds a match in any text, so the check proves nothing\.\nUse a pattern that needs some of the text you expect\.$/)
      assert.match(failed(names.containsEmptyPattern, 'check_failed'), /getByTestId\('banner'\)/)
    })
  })
})

describe('proof warnings (R2)', () => {
  const file = 'tests/proof.retest.ts'

  const names = {
    misspelt: 'a misspelt test id inside toBeHidden() passes with a warning that names it',
    countNone: 'toHaveCount(0) on a misspelt test id passes with the same warning',
    withRealCheck: 'the same test with one check of something the page shows is clean',
    goneAfterClick: 'a button checked hidden after a click on it is clean',
    goneAfterInside: 'a part checked hidden after a click inside it is clean',
    goneAfterSeen: 'a banner checked hidden after a check saw it is clean',
    madeUp: 'a page the test made up passes with a warning that names the route',
    dataRoute: "a route that answers only a request for data, on the app's own page, is clean",
    both: 'a made-up page and a misspelt test id together pass with one warning that names both',
    behindIf: 'a check behind isVisible() of something never there never runs, and the test passes with a warning',
  } as const

  const checkout = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Checkout</title><link rel="icon" href="data:,"></head>
<body>
<h1>Checkout</h1>
<button type="button" data-testid="pay">Pay now</button>
<p data-testid="error-banner">Card declined</p>
<div data-testid="cookies"><button type="button" data-testid="accept">Accept cookies</button></div>
<p data-testid="status">Loading</p>
<script>
document.querySelector('[data-testid="accept"]').addEventListener('click', () => document.querySelector('[data-testid="cookies"]').remove())
fetch('/api/status').then((response) => response.json()).then((status) => { document.querySelector('[data-testid="status"]').textContent = status.state }, () => undefined)
</script>
</body>
</html>`

  const tests = `import { expect, test } from '@rehearsal-labs/retest'

test(${JSON.stringify(names.misspelt)}, async ({ page }) => {
  await page.goto('/checkout')
  await page.getByTestId('pay').click()
  await expect(page.getByTestId('eror-banner')).toBeHidden()
})

test(${JSON.stringify(names.countNone)}, async ({ page }) => {
  await page.goto('/checkout')
  await expect(page.getByTestId('eror-banner')).toHaveCount(0)
})

test(${JSON.stringify(names.withRealCheck)}, async ({ page }) => {
  await page.goto('/checkout')
  await page.getByTestId('pay').click()
  await expect(page.getByTestId('eror-banner')).toBeHidden()
  await expect(page.getByRole('heading', { name: 'Checkout' })).toBeVisible()
})

test(${JSON.stringify(names.goneAfterClick)}, async ({ page }) => {
  await page.goto('/checkout')
  await page.getByTestId('accept').click()
  await expect(page.getByTestId('accept')).toBeHidden()
})

test(${JSON.stringify(names.goneAfterInside)}, async ({ page }) => {
  await page.goto('/checkout')
  await page.getByTestId('cookies').getByRole('button', { name: 'Accept cookies' }).click()
  await expect(page.getByTestId('cookies')).toBeHidden()
})

test(${JSON.stringify(names.goneAfterSeen)}, async ({ page }) => {
  await page.goto('/checkout')
  await expect(page.getByTestId('cookies')).toBeVisible()
  await page.getByTestId('accept').click()
  await expect(page.getByTestId('cookies')).not.toBeVisible()
})

test(${JSON.stringify(names.madeUp)}, async ({ page }) => {
  await page.route('**/checkout', { contentType: 'text/html', body: '<h1>Order placed</h1>' })
  await page.goto('/checkout')
  await expect(page.getByRole('heading', { name: 'Order placed' })).toBeVisible()
})

test(${JSON.stringify(names.dataRoute)}, async ({ page }) => {
  await page.route('**/api/status', { contentType: 'application/json', body: '{"state":"Ready"}' })
  await page.goto('/checkout')
  await expect(page.getByTestId('status')).toHaveText('Ready')
})

test(${JSON.stringify(names.both)}, async ({ page }) => {
  await page.route('**/checkout', { contentType: 'text/html', body: '<h1>Order placed</h1>' })
  await page.goto('/checkout')
  await expect(page.getByRole('heading', { name: 'Order placed' })).toBeVisible()
  await expect(page.getByTestId('eror-banner')).toBeHidden()
})

test(${JSON.stringify(names.behindIf)}, async ({ page }) => {
  await page.goto('/checkout')
  await page.getByTestId('pay').click()
  if (await page.getByTestId('order-confirmation').isVisible()) {
    await expect(page.getByTestId('order-confirmation')).toHaveText('Thank you')
  }
})
`

  function lineOf(text: string): number {
    return tests.slice(0, tests.indexOf(text)).split('\n').length
  }

  test(`a test whose checks proved nothing about the app passes with R2's warning, on ${engine.label}`, async (t) => {
    const site = await servePages(t, { '/checkout': checkout })
    const root = await writeProject(t, {
      'retest.config.ts': configSource(`{ apps: { web: ${engine.target(`baseUrl: ${JSON.stringify(site.url)}`)} } }`),
      [file]: tests,
    })
    const run = await runProject(t, root, { env: engine.environment, args: ['--no-strict'] })
    const strict = await runProject(t, root, { env: engine.environment })
    const asked = await runProject(t, root, { env: engine.environment, args: ['--strict'] })

    const warned = (name: string, reason: string): string => {
      const result = testNamed(run, name)
      assert.equal(result.status, 'passed', `${name}: ${result.failure?.message}`)
      assert.deepEqual([result.warning?.rule, result.warning?.reason], ['R2', reason], `${name}: ${JSON.stringify(result.warning)}`)
      return result.warning?.message ?? ''
    }
    const clean = (name: string): void => {
      const result = testNamed(run, name)
      assert.equal(result.status, 'passed', `${name}: ${result.failure?.message}`)
      assert.equal(result.warning, undefined, `${name}: ${JSON.stringify(result.warning)}`)
    }

    await t.test('checks that never matched anything', () => {
      assert.equal(warned(names.misspelt, 'never_matched'), `Warning: R2 must-check\nEvery check of the page in this test passed on a locator that matched nothing: getByTestId('eror-banner') matched nothing at any point in this test (${file}:${lineOf("page.getByTestId('eror-banner')).toBeHidden()")}). A check on a locator that matches nothing passes whatever the app does.\nCheck the spelling, or first check that it is there.`)
      assert.equal(testNamed(run, names.misspelt).warning?.details?.['neverMatched'], "getByTestId('eror-banner')")
      assert.match(warned(names.countNone, 'never_matched'), /getByTestId\('eror-banner'\) matched nothing at any point in this test/)
    })
    await t.test('checks of something that was there are clean', () => {
      clean(names.withRealCheck)
      clean(names.goneAfterClick)
      clean(names.goneAfterInside)
      clean(names.goneAfterSeen)
    })
    await t.test('a page the test made up', () => {
      assert.equal(warned(names.madeUp, 'made_up_page'), `Warning: R2 must-check\nEvery check of the page in this test read a page the test's own route answered: the test's route for '**/checkout' answered ${site.url}/checkout (${file}:${lineOf("getByRole('heading', { name: 'Order placed' })).toBeVisible()")}). A check of a page the test's own route answered passes whatever the app does.\nCheck a page the app serves, and route only the requests that page makes.`)
      assert.deepEqual([testNamed(run, names.madeUp).madeUpResponses, testNamed(run, names.madeUp).madeUpDocuments], [1, 1], 'the result counts the response the route made up, a document')
      clean(names.dataRoute)
      assert.deepEqual([testNamed(run, names.dataRoute).madeUpResponses, testNamed(run, names.dataRoute).madeUpDocuments], [1, undefined], 'a route that answered data made up a response and no document, and the result says so')
    })
    await t.test('both together', () => {
      const said = warned(names.both, 'made_up_page')
      assert.match(said, /^Warning: R2 must-check\nEvery check of the page in this test read a page the test's own route answered, or passed on a locator that matched nothing: the test's route for '\*\*\/checkout' answered http:\/\/127\.0\.0\.1:\d+\/checkout \(tests\/proof\.retest\.ts:\d+\); getByTestId\('eror-banner'\) matched nothing at any point in this test \(tests\/proof\.retest\.ts:\d+\)\. Such a check passes whatever the app does\.\n/)
      assert.match(said, /\nCheck a page the app serves, and first check that what you look for is there\.$/)
    })
    await t.test('a check that never ran', () => {
      assert.match(warned(names.behindIf, 'no_checks'), /^Warning: R2 must-check\nThere are no checks in this test\./)
    })
    await t.test('a run stops on the warnings and names each warned test by its rule, --strict changes nothing, and --no-strict lets it pass', () => {
      assert.equal(run.exit.code, 0, run.stderr)
      assert.equal(strict.exit.code, 2, strict.stderr)
      const message = strict.result?.failure?.message ?? ''
      assert.match(message, /^5 tests passed with a warning, and this run is strict\./)
      for (const name of [names.misspelt, names.countNone, names.madeUp, names.both, names.behindIf]) assert.ok(message.includes(`\n${file}:${testNamed(strict, name).location.line} ${name}: R2 must-check`), `${name}: ${message}`)
      assert.deepEqual([asked.exit.code, asked.result?.failure?.message], [2, message])
    })
  })
})

describe('lookup scenario', () => {
  function outcome(run: FinishedRun, name: string): [string, string | undefined, string | undefined] {
    const found = testNamed(run, name)
    return [found.status, found.failure?.class, found.failure?.message]
  }

  function durationOf(run: FinishedRun, name: string, type: 'action.failed' | 'assertion.failed'): number {
    const { testId } = testNamed(run, name)
    const [event] = eventsOf(run.events, type).filter((each) => each.testId === testId)
    return event?.durationMs ?? Number.POSITIVE_INFINITY
  }

  test('scoped locators, picks, CSS, placeholders, patterns, state and page matchers, history, hover and shortcuts, against real Chrome', async (t) => {
    const app = await openApp(t)
    const run = await runRetest(t, { files: [scenario('lookup')], baseUrl: app.url, timeouts: budgets() })
    assertStdoutIsEvents(run)
    assert.equal(run.exit.code, 1, JSON.stringify({ stderr: run.stderr, failure: run.result?.failure, counts: run.result?.counts }))

    for (const name of [
      'scoped lookups find inside a list, and picks choose among its matches',
      'CSS, placeholders and patterns find elements, and a step never finds the elements it looks inside',
      'state matchers and their negations pass on what the page shows',
      'reload, back and forward move through the history, and the page reads its address and title',
      'hover moves the mouse onto an element, again at the same place, and onto a disabled one',
      'shortcuts hold their modifiers, and the editing ones edit',
      'toHaveURL compares the whole address, query and fragment included, and page.url() reads the address',
    ]) {
      const [status, kind, message] = outcome(run, name)
      assert.equal(status, 'passed', `${name}: ${kind} ${message}`)
    }

    const passed = eventsOf(run.events, 'assertion.passed')
    const looked = passed.filter((event) => event.locator !== undefined || event.matcher.endsWith('URL') || event.matcher.endsWith('Title'))
    assert.ok(looked.length > 40, `${looked.length} looking assertions`)
    for (const event of passed.filter((each) => each.matcher !== 'toBe' && each.matcher !== 'toMatch')) {
      assert.equal(event.judgedBy, 'parent', `${event.matcher} on ${JSON.stringify(event.locator)}`)
      assert.match(event.observationId ?? '', /^o\d+$/, event.matcher)
    }
    const matchers = new Set(passed.map((event) => event.matcher))
    for (const matcher of ['toBeChecked', 'not.toBeChecked', 'toBeEnabled', 'not.toBeEnabled', 'toBeDisabled', 'toContainText', 'not.toHaveText', 'not.toBeVisible', 'not.toBeHidden', 'not.toHaveCount', 'toHaveURL', 'not.toHaveURL', 'toHaveTitle']) {
      assert.ok(matchers.has(matcher), `${matcher} passed somewhere`)
    }
    const pageLook = passed.find((event) => event.matcher === 'toHaveTitle')
    assert.deepEqual([pageLook?.locator, pageLook?.pageUrl, pageLook?.actual?.text], [undefined, `${app.url}/lookup/history/one`, 'One'])

    const clicks = eventsOf(run.events, 'action.completed').filter((event) => event.command === 'click' && event.locator?.within !== undefined)
    assert.deepEqual(clicks[0]?.locator, { by: 'role', role: 'button', name: 'Delete', pick: 1, within: [{ by: 'testId', value: 'inbox' }] })

    assert.deepEqual(outcome(run, 'a scoped click that matches several elements is ambiguous'), [
      'failed',
      'ambiguous',
      "Could not click getByTestId('inbox').getByRole('button', { name: 'Delete' }): it matches 3 elements, and a locator must match exactly one. Retest did not click any of them.",
    ])
    assert.deepEqual(outcome(run, 'a click whose outer step matches nothing names that step'), [
      'failed',
      'not_found',
      "Could not click getByTestId('trash').getByRole('button'): no element matched within 1500 ms. getByTestId('trash') matched no element.",
    ])
    assert.deepEqual(outcome(run, 'a click whose index is past the matches says how many there were'), [
      'failed',
      'not_found',
      "Could not click getByRole('listitem').nth(9): no element matched within 1500 ms. getByRole('listitem') matched 4 elements, and nth(9) keeps none of them.",
    ])
    const [invalidStatus, invalidKind, invalidMessage] = outcome(run, 'a CSS selector the page cannot read fails at once')
    assert.deepEqual([invalidStatus, invalidKind], ['failed', 'usage'])
    assert.match(invalidMessage ?? '', /^Could not click locator\('li:no-such-thing'\): the page cannot read the CSS selector in locator\('li:no-such-thing'\)\. .*not a valid selector/)
    const invalidMs = durationOf(run, 'a CSS selector the page cannot read fails at once', 'action.failed')
    const nothingMs = durationOf(run, 'a click whose outer step matches nothing names that step', 'action.failed')
    assert.ok(invalidMs < nothingMs, `it fails at once, in ${invalidMs} ms, and the click on nothing ran out of its time in ${nothingMs} ms`)
    const [stepStatus, stepKind, stepMessage] = outcome(run, 'an assertion whose outer step matches nothing names that step')
    assert.deepEqual([stepStatus, stepKind], ['failed', 'not_found'])
    assert.match(stepMessage ?? '', /^getByTestId\('trash'\)\.getByRole\('button'\) matched no element\. getByTestId\('trash'\) matched no element\. Looked \d+ times in 1500 ms\.$/)

    const states: [string, string, RegExp][] = [
      ['toBeChecked fails on an unchecked box', 'check_failed', /^getByTestId\('newsletter'\) is unchecked\. Looked/],
      ['toBeChecked fails on what cannot be checked', 'check_failed', /^getByTestId\('status'\) is not a checkbox, a radio button or an element with a checkable role\./],
      ['toBeDisabled fails on an enabled button within its own shorter timeout', 'check_failed', /^getByTestId\('save'\) is enabled\. Looked \d+ times in 300 ms\.$/],
      ['a negation never passes on a missing element', 'not_found', /^getByTestId\('missing'\) matched no element\./],
      ['a negation fails on what shows the condition true', 'check_failed', /^getByTestId\('status'\) has text "Saved   3 tasks", which contains "3 tasks", expected it not to\./],
      ['a negation of a single-element matcher is ambiguous on several matches', 'ambiguous', /matched 4 elements, and not\.toBeChecked needs exactly one/],
    ]
    for (const [name, kind, message] of states) {
      const [status, failed, text] = outcome(run, name)
      assert.deepEqual([status, failed], ['failed', kind], name)
      assert.match(text ?? '', message, name)
    }
    const shortened = eventsOf(run.events, 'assertion.failed').find((event) => event.testId === testNamed(run, 'toBeDisabled fails on an enabled button within its own shorter timeout').testId)
    assert.equal(shortened?.timeoutMs, 300)

    const stayed = testNamed(run, 'goBack with no earlier entry fails and sends nothing')
    assert.deepEqual([stayed.status, stayed.failure, stayed.warning?.rule], ['passed', undefined, 'R2'])

    const [urlStatus, urlKind, urlMessage] = outcome(run, 'toHaveURL fails naming both addresses')
    assert.deepEqual([urlStatus, urlKind], ['failed', 'check_failed'])
    assert.equal(urlMessage?.replace(/Looked \d+ times/, 'Looked n times'), `The page is at "${app.url}/lookup/history/one", expected "${app.url}/lookup/history/two". Looked n times in 300 ms.`)
    const [titleStatus, titleKind, titleMessage] = outcome(run, 'toHaveTitle fails naming the title')
    assert.deepEqual([titleStatus, titleKind], ['failed', 'check_failed'])
    assert.match(titleMessage ?? '', /^The page's title is "One", which matches \/\^On\/, expected it not to\./)
    const [queryStatus, queryKind, queryMessage] = outcome(run, 'a negation of toHaveURL sees the query')
    assert.deepEqual([queryStatus, queryKind], ['failed', 'check_failed'])
    assert.match(queryMessage ?? '', new RegExp(`^The page is at "${app.url}/lookup/find\\?error=1", which matches /\\[\\?&\\]error=/, expected it not to\\.`))
    const [longStatus, longKind, longMessage] = outcome(run, 'a title longer than Retest records is compared whole, both ways')
    assert.deepEqual([longStatus, longKind], ['failed', 'check_failed'], 'the whole title passed toHaveTitle, so its negation fails')
    assert.match(longMessage ?? '', /^The page's title is "Quarterly report Quarterly report .*, expected any other title\./)
    const wholeUrl = eventsOf(run.events, 'assertion.passed').find((event) => event.matcher === 'toHaveURL' && event.pageUrl?.includes('?tab=notes') === true)
    assert.equal(wholeUrl?.pageUrl, `${app.url}/lookup/find?tab=notes#top`, 'a page assertion records the whole address it judged')

    const covered = testNamed(run, 'does not move onto a covered element')
    assert.deepEqual([covered.status, covered.failure?.class, covered.failure?.details], [
      'failed',
      'not_actionable',
      { check: 'hit-target', covering: '<span class="cover" data-testid="cover">', waitedMs: 1500 },
    ])

    const reloads = eventsOf(run.events, 'action.completed').filter((event) => ['reload', 'goBack', 'goForward', 'hover'].includes(event.command))
    const moves = ['goBack', 'goForward', 'goBack', 'reload', 'goBack']
    assert.deepEqual(reloads.map((event) => event.command), [...moves, 'hover', 'hover', 'hover'])
    const navigations = eventsOf(run.events, 'navigation').filter((event) => event.testId === testNamed(run, 'reload, back and forward move through the history, and the page reads its address and title').testId)
    assert.ok(navigations.filter((event) => event.cause === 'goto').length >= 5, 'goto, back, forward and reload each opened a page as the test asked')
  })
})

describe('held page', () => {
  const tests = `import { expect, test } from '@rehearsal-labs/retest'

test('saves a task', async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('task-title').fill('Draft')
  await page.getByTestId('save-task').click()
  await expect(page.getByTestId('saved-task')).toHaveText('Release checklist', { timeout: 1000 })
})
`

  const host = `import { runFiles, runLine } from '@rehearsal-labs/retest/runner'

const [browserPath = '', baseUrl = '', ending = '', outputDir = ''] = process.argv.slice(2)
const say = (label: string, value: string[]) => process.stderr.write(label + ' ' + JSON.stringify(value) + '\\n')
const alive = (pid: number) => { try { process.kill(pid, 0); return 'alive' } catch { return 'gone' } }
const { result, held, notHeld } = await runFiles(
  {
    files: ['tests/held.retest.ts'],
    rootDir: process.cwd(),
    apps: { kind: 'browser', browserPath, baseUrl },
    timeouts: ${JSON.stringify({ ...defaultTimeouts, test: 6000 })},
    outputDir,
    headless: true,
    signal: new AbortController().signal,
    lastRunFile: false,
    keep: 'on-failure',
  },
  [],
)
say('result', [result.status, result.files[0]?.tests[0]?.failure?.class ?? '', String(result.complete)])
if (held === undefined) {
  say('not held', [notHeld])
  process.exit(3)
}
say('held', [held.app, alive(held.browser.pid)])
const lines = [
  "await expect(page.getByTestId('saved-task')).toHaveText('Draft')",
  "await page.getByTestId('task-title').fill('Release checklist')",
  "await page.getByTestId('save-task').click()",
  "await expect(page.getByTestId('saved-task')).toHaveText('Release checklist')",
  "await expect(page.getByTestId('saved-task')).toHaveText('Never saved', { timeout: 1000 })",
  "for (;;) await expect(page.getByTestId('saved-task')).toHaveText('Release checklist')",
  "await expect(page.getByTestId('saved-task')).toHaveText('Release checklist')",
]
for (const line of lines) {
  const answer = await runLine(held, line)
  const judged = answer.steps.map((step) => step.type === 'assertion.passed' ? step.judgedBy : '-')
  say('line', [answer.status, answer.failure?.class ?? '', answer.steps.map((step) => step.type).join(','), judged.join(','), answer.looks.length > 0 ? 'looked' : 'no look'])
}
say('still held', [String(held.connected), alive(held.browser.pid)])
if (ending === 'release') say('released', (await held.release()).map((failure) => failure.message))
else process.exit(0)
`

  type Told = { label: string; value: string[] }

  function told(stderr: string): Told[] {
    return stderr.split('\n').flatMap((text) => {
      const match = /^(result|not held|held|line|still held|released) (\[.*\])$/.exec(text)
      if (match?.[1] === undefined || match[2] === undefined) return []
      const parsed: unknown = JSON.parse(match[2])
      const words = Array.isArray(parsed) ? parsed.filter((each): each is string => typeof each === 'string') : []
      return [{ label: match[1], value: words }]
    })
  }

  function valuesOf(said: readonly Told[], label: string): string[][] {
    return said.filter((each) => each.label === label).map((each) => each.value)
  }

  async function runHeld(t: TestContext, ending: 'release' | 'exit'): Promise<Told[]> {
    const app = await openApp(t)
    const root = await writeProject(t, { 'package.json': '{ "type": "module" }\n', 'host.ts': host, 'tests/held.retest.ts': tests })
    const started = await startHost(t, { cwd: root, command: [process.execPath, '--conditions=retest-source', 'host.ts', browserPath(), app.url, ending] })
    const run = await finishRun(started)
    assert.equal(run.exit.code, 0, run.stderr)
    return told(run.stderr)
  }

  const lineAnswers = [
    ['passed', '', 'assertion.passed', 'parent', 'looked'],
    ['passed', '', 'action.completed', '-', 'no look'],
    ['passed', '', 'action.completed', '-', 'no look'],
    ['passed', '', 'assertion.passed', 'parent', 'looked'],
    ['failed', 'check_failed', 'assertion.failed', '-', 'looked'],
    ['failed', 'timeout'],
    ['passed', '', 'assertion.passed', 'parent', 'looked'],
  ]

  function assertLines(answers: readonly string[][]): void {
    assert.equal(answers.length, lineAnswers.length, JSON.stringify(answers))
    for (const [index, expected] of lineAnswers.entries()) {
      const answer = answers[index] ?? []
      assert.deepEqual(answer.slice(0, expected.length), expected, `line ${index + 1}: ${JSON.stringify(answer)}`)
    }
  }

  test('a failed test keeps its page, lines read and act on it, and release leaves no browser behind', async (t) => {
    const said = await runHeld(t, 'release')
    assert.deepEqual(valuesOf(said, 'result'), [['failed', 'check_failed', 'true']], 'the result was final and written first')
    assert.deepEqual(valuesOf(said, 'held'), [['page', 'alive']], 'the browser was still running once the run had ended')
    assertLines(valuesOf(said, 'line'))
    assert.deepEqual(valuesOf(said, 'still held'), [['true', 'alive']])
    assert.deepEqual(valuesOf(said, 'released'), [[]], 'release closed everything with no failure')
  })

  test('a held page nobody releases ends with the program that holds it', async (t) => {
    const said = await runHeld(t, 'exit')
    assert.deepEqual(valuesOf(said, 'held'), [['page', 'alive']])
    assertLines(valuesOf(said, 'line'))
    assert.deepEqual(valuesOf(said, 'released'), [])
  })
})

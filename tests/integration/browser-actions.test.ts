import type { TestContext } from 'node:test'
import type { DragMove } from '../../fixtures/task-app/drag-page.ts'
import type { TaskApp, TaskAppOptions } from '../../fixtures/task-app/server.ts'
import type { OwnedPage } from '../../src/driver/contract.ts'
import type { CommandResult, Observation } from '../../src/protocol/commands.ts'
import type { FrameRecipe, LocatorRecipe } from '../../src/protocol/locator.ts'
import type { DeclaredValue } from './engine-expectations.ts'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { DRAG_PAGE } from '../../fixtures/task-app/drag-page.ts'
import { BrowserError } from '../../src/driver/browser-error.ts'
import { launchElectron } from '../../src/driver/playwright/index.ts'
import { ruleMessage } from '../../src/protocol/rules.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { sendAction } from '../../src/runner/before-action.ts'
import {
  assertOk,
  awaitFirstLook,
  byLabel,
  byRole,
  byTestId,
  byText,
  check,
  click,
  failureOf,
  fill,
  goto,
  launch,
  observe,
  observeUntil,
  openApp,
  openPage,
  press,
  scratchFolder,
  scroll,
  select,
  servePages,
  sharedBrowser,
  timed,
  uncheck,
} from './browser-harness.ts'
import { engineExpectations } from './engine-expectations.ts'
import { observationOf } from '../support/observation.ts'

const browser = sharedBrowser()

// Cases another engine ends otherwise assert through this, which holds Chrome's outcome or the engine's declared one.
const engineCase = engineExpectations('browser-actions')

async function taskPage(t: TestContext, options?: TaskAppOptions) {
  const app = await openApp(t, options)
  const page = await openPage(t, browser(), app.url)
  assertOk(await goto(page, '/'))
  return { app, page }
}

async function customPage(t: TestContext, body: string) {
  const site = await servePages(t, { '/': `<!doctype html><meta charset="utf-8"><body>${body}</body>` })
  const page = await openPage(t, browser(), site.url)
  assertOk(await goto(page, '/'))
  return { site, page }
}

// The page's save handler shows "Saving…" before it sends anything, so an empty result means it never ran,
// and no request can still be on its way to the counter.
async function assertNothingSaved(page: OwnedPage, app: TaskApp): Promise<void> {
  assert.equal((await observe(page, 'saved-task')).text, '')
  assert.equal(app.submissions(), 0)
}

// Looks again, as observeUntil does, until the observation satisfies `expected` or the time runs out, and gives the last
// look either way, for a case that holds an engine to what its page showed when that is not what Chrome's shows.
async function lastLook(page: OwnedPage, target: string, expected: (observation: Observation) => boolean, timeoutMs = 5000): Promise<Observation> {
  const end = performance.now() + timeoutMs
  for (;;) {
    const observation = await observe(page, target)
    if (expected(observation) || performance.now() > end) return observation
    await delay(25)
  }
}

// Shows a field's value in a testid-addressed element, since observe reads text, not values.
const mirror = (field: string) => `<pre data-testid="mirror"></pre><script>
  const field = document.querySelector('[data-testid="${field}"]')
  const mirror = document.querySelector('[data-testid="mirror"]')
  mirror.textContent = field.value
  field.addEventListener('input', () => { mirror.textContent = field.value })
</script>`

test('fills the title, clicks save once and reads the saved title back', async (t) => {
  const { app, page } = await taskPage(t)
  assertOk(await fill(page, 'task-title', 'Release checklist'))
  assertOk(await click(page, 'save-task'))
  const saved = await observeUntil(page, 'saved-task', (seen) => seen.text === 'Release checklist')
  assert.deepEqual(saved, observationOf([{ text: 'Release checklist', visible: true }]))
  assert.equal(app.submissions(), 1)
})

test('the broken app shows the wrong title after the same actions', async (t) => {
  const { app, page } = await taskPage(t, { mode: 'broken' })
  assertOk(await fill(page, 'task-title', 'Release checklist'))
  assertOk(await click(page, 'save-task'))
  const saved = await observeUntil(page, 'saved-task', (seen) => seen.text !== '' && seen.text !== 'Saving…')
  assert.equal(saved.text, 'Release checklis')
  assert.equal(app.submissions(), 1)
})

test('two elements with the test id fail as ambiguous at once, and neither is clicked', async (t) => {
  const { app, page } = await taskPage(t, { mode: 'duplicate' })
  const { value: result, ms } = await timed(click(page, 'save-task', 5000))
  const failure = failureOf(result)
  assert.equal(failure.class, 'ambiguous')
  assert.deepEqual(failure.details, { count: 2 })
  assert.match(failure.message, /getByTestId\('save-task'\): it matches 2 elements/)
  assert.ok(ms < 1000, `ambiguity should fail at once, took ${ms} ms`)
  await assertNothingSaved(page, app)
})

test('an overlay stops the click, names what covers the button, and nothing is submitted', async (t) => {
  const { app, page } = await taskPage(t, { mode: 'overlay' })
  const failure = failureOf(await click(page, 'save-task', 500))
  assert.equal(failure.class, 'not_actionable')
  assert.deepEqual(failure.details, { check: 'hit-target', covering: '<div>', waitedMs: 500 })
  assert.equal(failure.message, "Could not click getByTestId('save-task') within 500 ms: another element, <div>, covers its centre.")
  await assertNothingSaved(page, app)
})

test('a cover that appears when the button is pressed takes the release, and Retest stops it before the page hears it', async (t) => {
  const { app, page } = await taskPage(t, { mode: 'covered-on-press' })
  assertOk(await fill(page, 'task-title', 'Release checklist'))
  const failure = failureOf(await click(page, 'save-task'))
  assert.equal(failure.class, 'not_actionable')
  assert.equal(
    failure.message,
    ruleMessage('R7', 'refused', { happened: `Could not click getByTestId('save-task'): it took the press, but another element, <div data-testid="cover">, took the release. Retest stopped the release and the click before the page received them.`, todo: 'Close what covers it first, or check that it belongs there.' }),
  )
  // On the Playwright driver the guard on input (lane B6) also counts the events it stopped; nothing reached the page.
  const stopped = { stoppedEvents: 3 }
  assert.deepEqual(failure.details, { check: 'hit-target', interceptedBy: '<div data-testid="cover">', event: 'pointerup', rule: 'R7', ...stopped })
  await assertNothingSaved(page, app)
})

test('a cover that appears when the pointer arrives takes the press, and the page never hears the click', async (t) => {
  const { app, page } = await taskPage(t, { mode: 'covered-on-hover' })
  assertOk(await fill(page, 'task-title', 'Release checklist'))
  const failure = failureOf(await click(page, 'save-task'))
  assert.equal(failure.class, 'not_actionable')
  // On the Playwright driver the guard stops the press the cover took, Playwright tries again, and its own wait finds
  // the cover over the button until the time runs out: nothing reached the page.
  // R7's words (lane C4), and the details also name the press the guard stopped.
  assert.equal(failure.message, ruleMessage('R7', 'refused', { happened: `Could not click getByTestId('save-task') within ${defaultTimeouts.action} ms: another element, <div data-testid="cover">, covers its centre.`, todo: 'Close what covers it first, or check that it belongs there.' }))
  const stoppedEvents = failure.details?.['stoppedEvents']
  assert.ok(typeof stoppedEvents === 'number' && stoppedEvents > 0, JSON.stringify(failure.details))
  assert.deepEqual(failure.details, { check: 'hit-target', covering: '<div data-testid="cover">', waitedMs: defaultTimeouts.action, rule: 'R7', interceptedBy: '<div data-testid="cover">', event: 'pointerdown', stoppedEvents })
  await assertNothingSaved(page, app)
})

test('a frame that covers the button when the pointer arrives takes the click, and the outcome is unknown', async (t) => {
  const { page } = await customPage(
    t,
    `<button data-testid="button" style="width: 200px; height: 60px">Press</button><p data-testid="status">none</p>
    <iframe data-testid="frame" style="position: fixed; inset: 0; width: 100%; height: 100%; border: 0; visibility: hidden"
      srcdoc="<script>addEventListener('click', () => { parent.document.querySelector('[data-testid=status]').textContent = 'frame clicked' })</script>"></iframe>
    <script>
      document.querySelector('[data-testid="button"]').addEventListener('pointerover', () => {
        document.querySelector('[data-testid="frame"]').style.visibility = 'visible'
      }, { once: true })
    </script>`,
  )
  const failure = failureOf(await click(page, 'button'))
  assert.equal(failure.class, 'outcome_unknown')
  // On the Playwright driver the guard on input words it: the press reached no listener of the button's document.
  const unknown = "Retest began to click getByTestId('button'), but the press never reached the element's document, so Retest cannot tell whether it took effect."
  assert.equal(failure.message, unknown)
  assert.equal((await observe(page, 'status')).text, 'frame clicked')
})

test('a click on a label reaches the label, and the click it passes on reaches its field', async (t) => {
  const { page } = await customPage(
    t,
    `<label data-testid="agree" for="box">I agree</label><input id="box" type="checkbox"><p data-testid="state">false</p>
    <script>
      const box = document.getElementById('box')
      box.addEventListener('change', () => { document.querySelector('[data-testid="state"]').textContent = String(box.checked) })
    </script>`,
  )
  assertOk(await click(page, 'agree'))
  await observeUntil(page, 'state', (seen) => seen.text === 'true')
})

test('an overlay also stops fill from reaching the field', async (t) => {
  const { page } = await taskPage(t, { mode: 'overlay' })
  const failure = failureOf(await fill(page, 'task-title', 'Release checklist', 500))
  assert.equal(failure.class, 'not_actionable')
  assert.equal(failure.details?.['check'], 'hit-target')
})

test('a disabled field is not filled and keeps its value', async (t) => {
  const { page } = await taskPage(t, { mode: 'disabled' })
  const failure = failureOf(await fill(page, 'task-title', 'Release checklist', 500))
  assert.equal(failure.class, 'not_actionable')
  // Playwright's own wait holds a fill back from a disabled field, so no rule names it (D151).
  assert.equal(failure.message, "Could not fill getByTestId('task-title') within 500 ms: it is disabled.")
  assert.equal(failure.details?.['rule'], undefined)
  assertOk(await click(page, 'save-task'))
  await observeUntil(page, 'saved-task', (seen) => seen.text === 'Existing task')
})

test('a read-only field is not filled and keeps its value', async (t) => {
  const { page } = await taskPage(t, { mode: 'readonly' })
  const failure = failureOf(await fill(page, 'task-title', 'Release checklist', 500))
  assert.equal(failure.class, 'not_actionable')
  assert.equal(failure.details?.['check'], 'editable')
  assertOk(await click(page, 'save-task'))
  await observeUntil(page, 'saved-task', (seen) => seen.text === 'Existing task')
})

test('a save button replaced after load is found again and the new one saves', async (t) => {
  const { app, page } = await taskPage(t, { mode: 'replaced' })
  assertOk(await fill(page, 'task-title', 'Release checklist'))
  await observeUntil(page, 'save-replaced', (seen) => seen.count === 1)
  assertOk(await click(page, 'save-task'))
  await observeUntil(page, 'saved-task', (seen) => seen.text === 'Release checklist')
  assert.equal(app.submissions(), 1)
})

test('a locator resolves the element that is there now, never one it saw before', async (t) => {
  const { page } = await customPage(
    t,
    `<button data-testid="target">Old</button><button data-testid="swap">Swap</button><p data-testid="status">none</p>
    <script>
      const status = document.querySelector('[data-testid="status"]')
      document.querySelector('[data-testid="target"]').addEventListener('click', () => { status.textContent = 'old clicked' })
      document.querySelector('[data-testid="swap"]').addEventListener('click', () => {
        const next = document.createElement('button')
        next.dataset.testid = 'target'
        next.textContent = 'New'
        next.addEventListener('click', () => { status.textContent = 'new clicked' })
        document.querySelector('[data-testid="target"]').replaceWith(next)
        status.textContent = 'swapped'
      })
    </script>`,
  )
  assert.equal((await observe(page, 'target')).text, 'Old')
  assertOk(await click(page, 'swap'))
  await observeUntil(page, 'status', (seen) => seen.text === 'swapped')
  assertOk(await click(page, 'target'))
  await observeUntil(page, 'status', (seen) => seen.text === 'new clicked')
  assert.equal((await observe(page, 'target')).text, 'New')
})

test('a slow save is waited for by looking again, and is submitted once', async (t) => {
  const { app, page } = await taskPage(t, { mode: 'delayed', delayMs: 800 })
  assertOk(await fill(page, 'task-title', 'Release checklist'))
  assertOk(await click(page, 'save-task'))
  const seen = new Set<string | null>()
  await observeUntil(page, 'saved-task', (observation) => {
    seen.add(observation.text)
    return observation.text === 'Release checklist'
  })
  assert.ok(seen.has('Saving…'), 'the page should have shown its pending state while Retest looked')
  assert.equal(app.submissions(), 1)
})

test('an element that never appears fails as not found when the time runs out', async (t) => {
  const { page } = await taskPage(t)
  const { value: result, ms } = await timed(click(page, 'missing', 500))
  const failure = failureOf(result)
  assert.equal(failure.class, 'not_found')
  assert.equal(failure.message, "Could not click getByTestId('missing'): no element matched within 500 ms.")
  assert.ok(ms >= 490 && ms < 1500, `took ${ms} ms`)
})

test('an element that appears while the action waits is used', async (t) => {
  const { page } = await customPage(
    t,
    `<p data-testid="status">none</p><script>
      setTimeout(() => {
        const button = document.createElement('button')
        button.dataset.testid = 'late'
        button.textContent = 'Late'
        button.addEventListener('click', () => { document.querySelector('[data-testid="status"]').textContent = 'clicked' })
        document.body.append(button)
      }, 300)
    </script>`,
  )
  assertOk(await click(page, 'late', defaultTimeouts.action))
  await observeUntil(page, 'status', (seen) => seen.text === 'clicked')
})

test('fill replaces the whole current value', async (t) => {
  const { page } = await customPage(t, `<input data-testid="field" value="Existing">${mirror('field')}`)
  assert.equal((await observe(page, 'mirror')).text, 'Existing')
  assertOk(await fill(page, 'field', 'Release checklist'))
  assert.equal((await observe(page, 'mirror')).text, 'Release checklist')
  assertOk(await fill(page, 'field', 'Second'))
  assert.equal((await observe(page, 'mirror')).text, 'Second')
})

test('fill with an empty value clears the field', async (t) => {
  const { page } = await customPage(t, `<input data-testid="field" value="Existing">${mirror('field')}`)
  assertOk(await fill(page, 'field', ''))
  assert.equal((await observe(page, 'mirror')).text, '')
})

test('fill types line breaks into a textarea', async (t) => {
  const { page } = await customPage(t, `<textarea data-testid="notes">Old</textarea>${mirror('notes')}`)
  assertOk(await fill(page, 'notes', 'line one\nline two'))
  assert.equal((await observe(page, 'mirror')).text, 'line one\nline two')
})

test('fill replaces the value of every supported input type', async (t) => {
  const types = ['text', 'search', 'email', 'url', 'tel', 'password', 'number']
  const fields = types.map((type) => `<input type="${type}" data-testid="${type}" value="${type === 'number' ? 7 : 'old@example.test'}">`)
  const { page } = await customPage(
    t,
    `${fields.join('')}<input data-testid="untyped" value="old"><pre data-testid="values"></pre><script>
      addEventListener('input', () => {
        document.querySelector('[data-testid="values"]').textContent =
          [...document.querySelectorAll('input')].map((input) => input.value).join('|')
      })
    </script>`,
  )
  for (const type of [...types, 'untyped']) assertOk(await fill(page, type, type === 'number' ? '42' : `${type}@example.test`))
  assert.equal(
    (await observe(page, 'values')).text,
    'text@example.test|search@example.test|email@example.test|url@example.test|tel@example.test|password@example.test|42|untyped@example.test',
  )
})

// Moves the keyboard focus once Retest has focused and checked the field, and before its text arrives.
const STEAL_FOCUS = `<input data-testid="field" value="Old"><input data-testid="other" value="Other"><pre data-testid="values"></pre>
<script>
  const values = document.querySelector('[data-testid="values"]')
  const show = () => { values.textContent = [...document.querySelectorAll('input')].map((input) => input.value).join('|') }
  show()
  addEventListener('input', show)
  document.querySelector('[data-testid="field"]').addEventListener('focus', () => {
    queueMicrotask(() => document.querySelector('[data-testid="other"]').focus())
  })
</script>`

test('fill stops the typing when the focus moves after Retest focused the field, and names where it went', async (t) => {
  const { page } = await customPage(t, STEAL_FOCUS)
  // Each value is a subtest, so a value that fails still lets the other run every check.
  for (const value of ['Release checklist', '']) {
    await t.test(value === '' ? 'the empty value' : value, async () => {
      const failure = failureOf(await fill(page, 'field', value))
      assert.equal(failure.class, 'not_actionable')
      // The field is found without the focus just before the text would go, so nothing is typed and no event is
      // stopped: the failure names where the focus went.
      assert.equal(failure.message, ruleMessage('R7', 'refused', { happened: `Could not fill getByTestId('field'): the keyboard focus moved to another element, <input data-testid="other">, before Retest typed. Retest typed nothing.`, todo: 'Check what moves the keyboard focus away from the element.' }))
      assert.deepEqual(failure.details, { check: 'focused', focus: '<input data-testid="other">', rule: 'R7' })
      assert.equal((await observe(page, 'values')).text, 'Old|Other')
    })
  }
})

test('fill replaces the whole value even when the page moves the caret after Retest selected it', async (t) => {
  const { page } = await customPage(
    t,
    `<input data-testid="field" value="Existing"><button data-testid="elsewhere">Elsewhere</button>${mirror('field')}<script>
      const moved = document.querySelector('[data-testid="field"]')
      moved.addEventListener('focus', () => queueMicrotask(() => moved.setSelectionRange(moved.value.length, moved.value.length)))
    </script>`,
  )
  assertOk(await fill(page, 'field', 'New'))
  assert.equal((await observe(page, 'mirror')).text, 'New')
  assertOk(await click(page, 'elsewhere'))
  assertOk(await fill(page, 'field', ''))
  assert.equal((await observe(page, 'mirror')).text, '')
})

test('fill refuses a checkbox at once and leaves it unchanged', async (t) => {
  const { page } = await customPage(
    t,
    `<input type="checkbox" data-testid="agree"><p data-testid="state"></p><script>
      const box = document.querySelector('[data-testid="agree"]')
      const state = document.querySelector('[data-testid="state"]')
      state.textContent = String(box.checked)
      box.addEventListener('change', () => { state.textContent = String(box.checked) })
    </script>`,
  )
  const { value: result, ms } = await timed(fill(page, 'agree', 'yes', 5000))
  const failure = failureOf(result)
  assert.equal(failure.class, 'unsupported')
  // C-014: on the Playwright driver fill also takes an element the page lets a person type into, and says so.
  const kinds = 'a textarea, an element the page lets a person type into (contenteditable), or an input of type text, search, email, url, tel, password or number'
  assert.equal(failure.message, `Could not fill getByTestId('agree'): it is <input type="checkbox">, and fill supports ${kinds}.`)
  assert.ok(ms < 1000, `an unsupported field should fail at once, took ${ms} ms`)
  assert.equal((await observe(page, 'state')).text, 'false')
})

test('fill refuses an element that is not a field', async (t) => {
  // C-014: the Playwright driver fills an element the page lets a person type into, and refuses one it does not.
  const { page } = await customPage(t, `<div data-testid="box" contenteditable>Text</div><div data-testid="plain">Plain</div>`)
  assertOk(await fill(page, 'box', 'New'))
  assert.equal((await observe(page, 'box')).text, 'New')
  const refused = failureOf(await fill(page, 'plain', 'New'))
  assert.equal(refused.class, 'unsupported')
  assert.deepEqual(refused.details, { field: '<div>' })
  assert.equal((await observe(page, 'plain')).text, 'Plain')
})

test('a hidden element is not clicked, and the failure names visibility', async (t) => {
  const { page } = await customPage(t, `<button data-testid="hidden" style="visibility: hidden">Hidden</button>`)
  const failure = failureOf(await click(page, 'hidden', 300))
  assert.equal(failure.class, 'not_actionable')
  assert.equal(failure.details?.['check'], 'visible')
})

test('a disabled button is not clicked, and the failure names it', async (t) => {
  const { page } = await customPage(t, `<fieldset disabled><button data-testid="inside">Save</button></fieldset>`)
  const failure = failureOf(await click(page, 'inside', 300))
  assert.equal(failure.class, 'not_actionable')
  assert.equal(failure.details?.['check'], 'enabled')
})

test('an element that keeps moving is not clicked', async (t) => {
  const { page } = await customPage(
    t,
    `<button data-testid="moving" style="position: relative">Moving</button>
    <p data-testid="status">none</p>
    <script>
      // A step on every frame, never back to where it stood the frame before, so no two frames see one box.
      const moving = document.querySelector('[data-testid="moving"]')
      let left = 0
      const step = () => {
        left = (left + 7) % 300
        moving.style.left = left + 'px'
        requestAnimationFrame(step)
      }
      requestAnimationFrame(step)
      moving.addEventListener('click', () => {
        document.querySelector('[data-testid="status"]').textContent = 'clicked'
      })
    </script>`,
  )
  const failure = failureOf(await click(page, 'moving', 500))
  assert.equal(failure.class, 'not_actionable')
  assert.equal(failure.details?.['check'], 'stable')
  assert.equal((await observe(page, 'status')).text, 'none')
})

test('an element below the fold is scrolled into view and clicked', async (t) => {
  const { page } = await customPage(
    t,
    `<div style="height: 3000px"></div><button data-testid="far">Far</button><p data-testid="status">none</p>
    <script>document.querySelector('[data-testid="far"]').addEventListener('click', () => {
      document.querySelector('[data-testid="status"]').textContent = 'clicked ' + Math.round(scrollY > 0)
    })</script>`,
  )
  assertOk(await click(page, 'far'))
  await observeUntil(page, 'status', (seen) => seen.text === 'clicked 1')
})

test('a click at the centre may land on a child of the element', async (t) => {
  const { page } = await customPage(
    t,
    `<button data-testid="parent"><span style="display: inline-block; padding: 20px">Label</span></button>
    <p data-testid="status">none</p>
    <script>document.querySelector('[data-testid="parent"]').addEventListener('click', (event) => {
      document.querySelector('[data-testid="status"]').textContent = event.target.localName
    })</script>`,
  )
  assertOk(await click(page, 'parent'))
  await observeUntil(page, 'status', (seen) => seen.text === 'span')
})

test('a click is a real press and release that page scripts see as trusted', async (t) => {
  const { page } = await customPage(
    t,
    `<button data-testid="button">Press</button><p data-testid="events"></p><script>
      const events = []
      for (const type of ['mousedown', 'mouseup', 'click']) {
        document.querySelector('[data-testid="button"]').addEventListener(type, (event) => {
          events.push(type + ':' + event.isTrusted)
          document.querySelector('[data-testid="events"]').textContent = events.join(' ')
        })
      }
    </script>`,
  )
  assertOk(await click(page, 'button'))
  await observeUntil(page, 'events', (seen) => seen.text === 'mousedown:true mouseup:true click:true')
})

test('observe counts matches and reads visibility and text only for exactly one', async (t) => {
  const { page } = await taskPage(t, { mode: 'duplicate' })
  const save = { text: 'Save', visible: true }
  assert.deepEqual(await observe(page, 'save-task'), observationOf([save, save]))
  assert.deepEqual(await observe(page, 'missing'), observationOf([]))
  assert.deepEqual(await observe(page, 'task-title'), observationOf([{ text: '', visible: true }], ''))
})

test('observe reads elements hidden in each way as not visible', async (t) => {
  const { page } = await customPage(
    t,
    `<p data-testid="none" style="display: none">a</p>
    <p data-testid="hidden" style="visibility: hidden">b</p>
    <div style="display: none"><p data-testid="inside">c</p></div>
    <p data-testid="empty"></p>
    <p data-testid="shown">d</p>`,
  )
  for (const testId of ['none', 'hidden', 'inside', 'empty']) {
    assert.equal((await observe(page, testId)).visible, false, testId)
  }
  assert.deepEqual(await observe(page, 'shown'), observationOf([{ text: 'd', visible: true }]))
})

test('a test id matches exactly, and its value is never read as code or a selector', async (t) => {
  const tricky = `a"b'c\\] , * ); throw 1; //`
  const { page } = await customPage(
    t,
    `<p data-testid="save">exact</p><p data-testid="save-task">longer</p><p data-testid="Save">case</p>
    <p id="tricky">tricky</p><script>document.getElementById('tricky').dataset.testid = ${JSON.stringify(tricky)}</script>`,
  )
  assert.deepEqual(await observe(page, 'save'), observationOf([{ text: 'exact', visible: true }]))
  assert.deepEqual(await observe(page, tricky), observationOf([{ text: 'tricky', visible: true }]))
  for (const value of ['sav', '*', '', 'save ', 'SAVE']) assert.equal((await observe(page, value)).count, 0, value)
})

test('page scripts cannot replace the functions Retest uses to find and check elements', async (t) => {
  const { page } = await customPage(
    t,
    `<button data-testid="button">Press</button><p data-testid="status">none</p><script>
      document.querySelectorAll = () => []
      Element.prototype.getAttribute = () => 'button'
      Element.prototype.getBoundingClientRect = () => ({ x: 0, y: 0, width: 0, height: 0, left: 0, top: 0, right: 0, bottom: 0 })
      document.elementFromPoint = () => null
      document.querySelector('[data-testid="button"]').addEventListener('click', () => {
        document.querySelector('[data-testid="status"]').textContent = 'clicked'
      })
    </script>`,
  )
  assert.equal((await observe(page, 'button')).count, 1)
  assertOk(await click(page, 'button'))
  await observeUntil(page, 'status', (seen) => seen.text === 'clicked')
})

// Chrome's page answers an alert nothing waited for at once, so the click fails naming it and the page goes on; an engine
// that does not hand dialogs to a test declares that the alert holds its page instead.
test('a click that opens an alert nothing waited for fails at once, and the next command and a screenshot do not wait on it', async (t) => {
  const { page } = await customPage(
    t,
    `<button data-testid="warn">Warn</button><script>
      document.querySelector('[data-testid="warn"]').addEventListener('click', () => alert('Careful'))
    </script>`,
  )
  const { value: result, ms: clickMs } = await timed(click(page, 'warn', 5000))
  assert.ok(clickMs < 1500, `the click that opened the dialog should fail at once, took ${clickMs} ms of its 5000`)
  const clicked = failureOf(result)
  const { value, ms } = await timed(page.execute({ kind: 'observe', locator: { by: 'testId', value: 'warn' } }, 1000))
  assert.ok(ms < 500, `the next command should not wait on the dialog, took ${ms} ms`)
  const screenshot = await page.screenshot(defaultTimeouts.action).then(
    () => 'taken',
    (error: unknown) => (error instanceof BrowserError ? error.failure.class : 'thrown'),
  )
  const observed = { click: { class: clicked.class, message: clicked.message, details: clicked.details ?? null }, next: value.ok ? 'answered' : (failureOf(value).details ?? null), screenshot }
  engineCase.assertOutcome(t, observed, {
    click: {
      class: 'not_actionable',
      message: "Refused: R8 nothing-unasked\nThe page opened an alert dialog while Retest tried to click getByTestId('warn'). Retest dismissed it.\nTo answer it, wrap the action in page.dialog().",
      details: { dialog: 'alert', dialogMessage: 'Careful', answered: 'dismissed', command: "click getByTestId('warn')", inputSent: true, rule: 'R8' },
    },
    next: 'answered',
    screenshot: 'taken',
  })
})

async function actionsPage(t: TestContext) {
  const app = await openApp(t)
  const page = await openPage(t, browser(), app.url)
  const visited: string[] = []
  page.onNavigation((navigation) => void visited.push(navigation.url))
  assertOk(await goto(page, '/actions'))
  return { app, page, visited }
}

test('Enter in a form field submits the form once, and the page that answers is followed as a navigation', async (t) => {
  const { app, page, visited } = await actionsPage(t)
  assertOk(await fill(page, 'query', 'release notes'))
  assert.deepEqual(await press(page, 'query', 'Enter'), { ok: true, kind: 'press', page: { url: `${app.url}/actions`, title: 'Actions' } })
  await observeUntil(page, 'submitted', (seen) => seen.text === 'Searched for release notes')
  assert.equal(app.searches(), 1)
  assert.deepEqual(visited, [`${app.url}/actions`, `${app.url}/actions/submit`])
})

test("Enter on the page's keyboard goes to the field a fill left the focus in, and submits its form once", async (t) => {
  const { app, page, visited } = await actionsPage(t)
  assertOk(await fill(page, 'query', 'keyboard'))
  assert.deepEqual(await press(page, undefined, 'Enter'), { ok: true, kind: 'press', page: { url: `${app.url}/actions`, title: 'Actions' } })
  await observeUntil(page, 'submitted', (seen) => seen.text === 'Searched for keyboard')
  assert.equal(app.searches(), 1)
  assert.equal(visited.at(-1), `${app.url}/actions/submit`)
})

test('Tab moves the focus to the next field, and Shift+Tab moves it back, each heard once', async (t) => {
  const { page } = await actionsPage(t)
  assertOk(await press(page, 'first', 'Tab'))
  await observeUntil(page, 'focus', (seen) => seen.text === 'second')
  assertOk(await press(page, undefined, 'Shift+Tab'))
  await observeUntil(page, 'focus', (seen) => seen.text === 'first')
  // Shift is held as a real key, as a person holds it, so the page hears it go down before the Tab it changes.
  assert.equal((await observe(page, 'keys-heard')).text, 'Tab Shift:shift Tab:shift')
})

test('Space on a button presses it once', async (t) => {
  const { app, page } = await actionsPage(t)
  assertOk(await press(page, 'count', 'Space'))
  await observeUntil(page, 'clicks-answered', (seen) => seen.text === '1')
  assert.equal(app.clicks(), 1)
})

test('a character is typed with the key a person presses for it, and Shift for an uppercase letter or a shifted symbol', async (t) => {
  const { page } = await customPage(
    t,
    `<input data-testid="field"><pre data-testid="mirror"></pre><p data-testid="keys"></p><script>
      const field = document.querySelector('[data-testid="field"]')
      const keys = []
      field.addEventListener('input', () => { document.querySelector('[data-testid="mirror"]').textContent = field.value })
      field.addEventListener('keydown', (event) => {
        keys.push([event.key, event.code, event.shiftKey ? 'shift' : ''].join(':'))
        document.querySelector('[data-testid="keys"]').textContent = keys.join(' ')
      })
    </script>`,
  )
  for (const key of ['a', 'A', '7', '!', 'é']) assertOk(await press(page, 'field', key))
  await t.test('the field receives every character', async () => {
    assert.equal((await observe(page, 'mirror')).text, 'aA7!é')
  })
  await t.test('the page hears each key and its modifiers', async (each) => {
    // C-022: on the Playwright driver a key is Playwright's: an uppercase letter or a shifted symbol goes with no Shift
    // held, and a character no key of its US layout types goes in as text, with no key of its own.
    const heard = 'a:KeyA: A:KeyA: 7:Digit7: !:Digit1:'
    engineCase.assertOutcome(each, (await observe(page, 'keys')).text, heard)
  })
})

test('each editing key edits a field once', async (t) => {
  const { page } = await customPage(t, `<input data-testid="field">${mirror('field')}`)
  const cases: [keys: string[], value: string][] = [
    [['Backspace'], 'abc'],
    [['ArrowLeft', 'Backspace'], 'abd'],
    [['ArrowLeft', 'ArrowLeft', 'Delete'], 'abd'],
    [['ArrowLeft', 'ArrowLeft', 'ArrowRight', 'X'], 'abcXd'],
    [['Shift+ArrowLeft', 'X'], 'abcX'],
    [['Home', 'X'], 'Xabcd'],
    [['Home', 'End', 'X'], 'abcdX'],
    [['Shift+Home', 'X'], 'X'],
  ]
  // Each case is a subtest, so an engine whose editing key differs in one still runs the others.
  for (const [keys, value] of cases) {
    await t.test(keys.join(' then '), async (each) => {
      assertOk(await fill(page, 'field', 'abcd'))
      for (const key of keys) assertOk(await press(page, 'field', key))
      engineCase.assertOutcome(each, (await observe(page, 'mirror')).text, value)
    })
  }
})

test('a key whose keydown the page cancels still reached its element, and the press passes', async (t) => {
  const { page, site } = await customPage(
    t,
    `<input data-testid="field">${mirror('field')}<script>
      document.querySelector('[data-testid="field"]').addEventListener('keydown', (event) => event.preventDefault())
    </script>`,
  )
  assert.deepEqual(await press(page, 'field', 'a'), { ok: true, kind: 'press', page: { url: `${site.url}/` } })
  assert.equal((await observe(page, 'mirror')).text, '')
})

test('a key the focus left for another element before it arrived is stopped before any listener of the page hears it', async (t) => {
  const { page } = await customPage(
    t,
    `<input data-testid="field"><div data-testid="dialog" tabindex="-1">Dialog</div><p data-testid="heard"></p><script>
      const heard = []
      for (const type of ['keydown', 'keypress', 'keyup']) {
        addEventListener(type, (event) => { heard.push(type); document.querySelector('[data-testid="heard"]').textContent = heard.join(' ') }, true)
      }
      document.querySelector('[data-testid="field"]').addEventListener('focus', () => {
        queueMicrotask(() => document.querySelector('[data-testid="dialog"]').focus())
      })
    </script>`,
  )
  assert.deepEqual(failureOf(await press(page, 'field', 'Enter')), {
    class: 'not_actionable',
    message: `Refused: R7 real-input\nCould not press Enter on getByTestId('field'): the keyboard focus moved to another element, <div data-testid="dialog">, before the key arrived. Retest stopped the key before the page received it.\nWait for what moved the keyboard focus, or find the element again.`,
    details: { check: 'focused', focus: '<div data-testid="dialog">', event: 'keydown', rule: 'R7' },
  })
  assert.equal((await observe(page, 'heard')).text, '', 'no listener of the page heard any part of the key')
})

test('a key is not pressed on an element that is hidden, disabled or cannot take the focus, and each failure says why', async (t) => {
  const { page } = await customPage(
    t,
    `<input data-testid="hidden" style="visibility: hidden"><input data-testid="disabled" disabled><div data-testid="plain">Text</div>`,
  )
  const cases = [
    ['hidden', 'visible', 'it is not visible', 'Wait until a person can see the element, or act on one they can see.'],
    ['disabled', 'enabled', 'it is disabled', 'Wait until the element is enabled, or check why the page keeps it disabled.'],
    ['plain', 'focused', 'it did not keep the keyboard focus', 'Check what moves the keyboard focus away from the element.'],
  ] as const
  for (const [testId, check, reason, todo] of cases) {
    // Lane C2: on the Playwright driver the runner judges what R7 asks of a key's element before the driver is asked;
    // keeping the focus is the driver's guard's, at the moment of input. Every driver words each in R7's form (lane C4).
    assert.deepEqual(failureOf(await press(page, testId, 'Enter', 300)), {
      class: 'not_actionable',
      message: ruleMessage('R7', 'refused', { happened: `Could not press Enter on getByTestId('${testId}') within 300 ms: ${reason}.`, todo }),
      details: { check, covering: null, waitedMs: 300, rule: 'R7' },
    })
  }
})

// The keyboard walks: a field, a frame and a field after it. Each document notes every key it hears, with the field
// that had the focus, so a test reads where each key went.
const keysNoted = `<p data-testid="keys"></p><script>
  const keys = []
  addEventListener('keydown', (event) => {
    keys.push(event.key + '@' + document.activeElement.dataset.testid)
    document.querySelector('[data-testid="keys"]').textContent = keys.join(' ')
  }, true)
</script>`
const walkFrames = {
  '/frame': `<!doctype html><meta charset="utf-8"><input data-testid="code" aria-label="Code"><input data-testid="note" aria-label="Note">${keysNoted}`,
  '/outer': `<!doctype html><meta charset="utf-8"><iframe title="Inner" src="/frame"></iframe>`,
}
const couponFrame: FrameRecipe[] = [{ by: 'css', selector: 'iframe[title="Coupon"]' }]

async function walkPage(t: TestContext, frameSource: string): Promise<OwnedPage> {
  const fields = `<input data-testid="before" aria-label="Before"><iframe title="Coupon" src="${frameSource}"></iframe><input data-testid="after" aria-label="After">`
  const site = await servePages(t, { ...walkFrames, '/': `<!doctype html><meta charset="utf-8">${fields}${keysNoted}` })
  const page = await openPage(t, browser(), site.url)
  assertOk(await goto(page, '/'))
  return page
}

// By keys alone: Tab into the frame's first field, type there, Tab to its second field, Tab out to the field after the
// frame, and type there.
async function walkThroughFrame(page: OwnedPage, frame: FrameRecipe[]): Promise<void> {
  await awaitFirstLook(page, { ...byTestId('code'), frame })
  assertOk(await click(page, 'before'))
  for (const key of ['Tab', 'Ada', 'Tab', 'Tab', 'Bo']) {
    assertOk(key === 'Tab' ? await press(page, undefined, key) : await sendAction(page, { kind: 'press', key, typed: 'keys' }, defaultTimeouts.action))
  }
  assert.equal((await observe(page, { ...byTestId('code'), frame })).value, 'Ada')
  assert.equal((await observe(page, 'after')).value, 'Bo')
  assert.equal((await observe(page, { ...byTestId('keys'), frame })).text, 'A@code d@code a@code Tab@code Tab@note')
  assert.equal((await observe(page, 'keys')).text, 'Tab@before B@after o@after')
}

test("Tab on the page's keyboard moves into a frame of the page's own origin and out again, and the frame's field takes the typing", async (t) => {
  await walkThroughFrame(await walkPage(t, '/frame'), couponFrame)
})

test("Tab on the page's keyboard moves into a frame of another site and out again, and the frame's field takes the typing", async (t) => {
  const other = await servePages(t, walkFrames)
  await walkThroughFrame(await walkPage(t, `${other.url.replace('127.0.0.1', 'localhost')}/frame`), couponFrame)
})

test("Tab on the page's keyboard moves into a frame inside a frame and out again, and the inner frame's field takes the typing", async (t) => {
  await walkThroughFrame(await walkPage(t, '/outer'), [...couponFrame, { by: 'css', selector: 'iframe[title="Inner"]' }])
})

test("a key for the page's keyboard waits while the page opens another document, and fails naming it when that document never arrives", async (t) => {
  const never = await servePages(t, { '/': '<!doctype html><input autofocus>' }, { hold: () => new Promise(() => {}) })
  const { page } = await customPage(
    t,
    `<input data-testid="field" autofocus><p data-testid="heard"></p><script>
      addEventListener('keydown', () => { document.querySelector('[data-testid="heard"]').textContent = 'heard' }, true)
      addEventListener('load', () => { location.href = ${JSON.stringify(`${never.url}/`)} })
    </script>`,
  )
  assert.deepEqual(failureOf(await press(page, undefined, 'a', 1000)), {
    class: 'not_actionable',
    message: `Could not press a within 1000 ms: the page was still opening ${never.url}/, and Retest does not press in a document about to be replaced.`,
    details: { check: 'navigation', url: `${never.url}/`, waitedMs: 1000 },
  })
})

async function choicesPage(t: TestContext) {
  const app = await openApp(t)
  const page = await openPage(t, browser(), app.url)
  assertOk(await goto(page, '/actions/choices'))
  return { app, page, facts: { url: `${app.url}/actions/choices`, title: 'Choices' } }
}

test('select chooses an option by its label or its value with the keyboard, and the page hears trusted input then change', async (t) => {
  const { page, facts } = await choicesPage(t)
  assert.deepEqual(await select(page, 'country', 'Canada'), { ok: true, kind: 'select', changed: true, page: facts })
  assert.equal((await observe(page, 'country-shown')).text, 'ca')
  assert.deepEqual(await select(page, byLabel('Country'), { value: 'mx' }), { ok: true, kind: 'select', changed: true, page: facts })
  assert.equal((await observe(page, 'country-shown')).text, 'mx')
  assert.equal((await observe(page, 'changes-heard')).text, 'input:country:true change:country:true input:country:true change:country:true')
  // The option already chosen is left alone, and the page hears nothing.
  assert.deepEqual(await select(page, 'country', 'Mexico'), { ok: true, kind: 'select', changed: false, page: facts })
  assert.equal((await observe(page, 'changes-heard')).text, 'input:country:true change:country:true input:country:true change:country:true')
})

test('a select its own change takes off the page passes on what it held as the change arrived, and one whose change puts another option back fails', async (t) => {
  const { site, page } = await customPage(
    t,
    `<select data-testid="plan"><option>Free</option><option>Team</option></select>
    <select data-testid="size"><option>Small</option><option>Large</option></select><script>
      document.querySelector('[data-testid="plan"]').addEventListener('change', (event) => event.target.remove())
      const size = document.querySelector('[data-testid="size"]')
      size.addEventListener('change', () => { size.value = 'Small' })
    </script>`,
  )
  assert.deepEqual(await select(page, 'plan', 'Team'), { ok: true, kind: 'select', changed: true, page: { url: `${site.url}/` } })
  assert.equal((await observe(page, 'plan')).count, 0)
  // The guard read Large as the change arrived, and the page put Small back: the select holds Small, so it fails.
  assert.deepEqual(failureOf(await select(page, 'size', 'Large', 400)), {
    class: 'not_actionable',
    message: `Could not select 'Large' in getByTestId('size'): Retest typed the keys that choose it, and the select holds "Small". Retest does not type again.`,
    details: { check: 'selection', inputSent: true },
  })
})

test('a list chooses exactly those options of a select multiple and clears the others; one option chooses just that one', async (t) => {
  const { app, page, facts } = await choicesPage(t)
  assert.equal((await observe(page, 'toppings-shown')).text, 'cheese')
  // Every choice is made and read before one comparison, so an engine that refuses a choice is held to what it did
  // with the others too.
  const several = await select(page, 'toppings', ['Basil', { value: 'olives' }])
  const shownAfterSeveral = (await observe(page, 'toppings-shown')).text
  const same = await select(page, 'toppings', ['Olives', 'Basil'])
  const one = await select(page, 'toppings', 'Garlic')
  const shownAfterOne = (await observe(page, 'toppings-shown')).text
  engineCase.assertOutcome(
    t,
    { several, shownAfterSeveral, same, one, shownAfterOne },
    {
      several: { ok: true, kind: 'select', changed: true, page: facts },
      shownAfterSeveral: 'olives,basil',
      same: { ok: true, kind: 'select', changed: false, page: facts },
      one: { ok: true, kind: 'select', changed: true, page: facts },
      shownAfterOne: 'garlic',
    },
    { origin: app.url },
  )
})

test('an option that arrives late is waited for, and one that never does fails as not found, naming it', async (t) => {
  const { page } = await choicesPage(t)
  assertOk(await click(page, 'add-peru'))
  const { value: late, ms } = await timed(select(page, 'country', 'Peru', defaultTimeouts.action))
  assertOk(late)
  assert.ok(ms >= 150, `the option arrived about 300 ms after the click, and the select waited ${ms} ms`)
  assert.equal((await observe(page, 'country-shown')).text, 'pe')
  const { value: missing, ms: waited } = await timed(select(page, 'country', 'Atlantis', 400))
  assert.deepEqual(failureOf(missing), {
    class: 'not_found',
    message: "Could not select 'Atlantis' in getByTestId('country'): no option matched 'Atlantis' within 400 ms.",
    details: { choice: "'Atlantis'", waitedMs: 400 },
  })
  assert.ok(waited >= 390, `waited ${waited} ms`)
  assert.equal((await observe(page, 'country-shown')).text, 'pe')
})

test('two options whose labels differ only in spacing fail as ambiguous at once, and nothing is chosen', async (t) => {
  const { page } = await choicesPage(t)
  const { value, ms } = await timed(select(page, 'city', 'Paris', 5000))
  assert.deepEqual(failureOf(value), {
    class: 'ambiguous',
    message: "Could not select 'Paris' in getByTestId('city'): 2 options match 'Paris', and each choice must match exactly one. Retest selected nothing.",
    details: { choice: "'Paris'", count: 2 },
  })
  assert.ok(ms < 1000, `ambiguity fails at once, took ${ms} ms`)
  assert.equal((await observe(page, 'city-shown')).text, 'paris-fr')
  assert.equal((await observe(page, 'changes-heard')).text, '')
})

test('a disabled option, on its own or in a disabled group, waits and fails as not actionable', async (t) => {
  const { page } = await choicesPage(t)
  for (const choice of ['France', 'Germany']) {
    assert.deepEqual(failureOf(await select(page, 'country', choice, 300)), {
      class: 'not_actionable',
      message: `Could not select '${choice}' in getByTestId('country') within 300 ms: the option '${choice}' is disabled.`,
      details: { check: 'enabled', choice: `'${choice}'`, waitedMs: 300 },
    })
  }
  assert.equal((await observe(page, 'country-shown')).text, 'none')
})

test('a list for a select that takes one option is usage, and an element that is not a select is unsupported, both at once', async (t) => {
  const { page } = await choicesPage(t)
  const { value: list, ms } = await timed(select(page, 'country', ['Canada'], 5000))
  assert.deepEqual(failureOf(list), {
    class: 'usage',
    message: `Could not select ['Canada'] in getByTestId('country'): it is <select id="country" data-testid="country">, which takes one option, and select() was given a list. Pass one option, not a list.`,
    details: { element: '<select id="country" data-testid="country">' },
  })
  assert.ok(ms < 1000, `took ${ms} ms`)
  const notSelect = failureOf(await select(page, 'agree', 'Canada', 5000))
  assert.equal(notSelect.class, 'unsupported')
  assert.equal(
    notSelect.message,
    `Could not select 'Canada' in getByTestId('agree'): it is <input data-testid="agree">, and select() chooses from a <select> element. Choose from a list the page draws itself with click().`,
  )
  assert.equal((await observe(page, 'country-shown')).text, 'none')
})

test('a click on a checkbox lets the input and change events the checkbox fires reach the page', async (t) => {
  const { page } = await choicesPage(t)
  assertOk(await click(page, 'agree'))
  await observeUntil(page, 'changes-heard', (seen) => seen.text === 'input:agree:true change:agree:true')
})

test('check clicks a native checkbox once; one already checked is left alone; uncheck clicks it once more', async (t) => {
  const { page, facts } = await choicesPage(t)
  assert.deepEqual(await check(page, byLabel('I agree')), { ok: true, kind: 'check', changed: true, page: facts })
  assert.deepEqual(await check(page, 'agree'), { ok: true, kind: 'check', changed: false, page: facts })
  assert.equal((await observe(page, 'clicks-heard')).text, 'agree=1', 'the second check sent nothing')
  assert.deepEqual(await uncheck(page, 'agree'), { ok: true, kind: 'uncheck', changed: true, page: facts })
  assert.equal((await observe(page, 'clicks-heard')).text, 'agree=2')
  assert.match((await observe(page, 'checks-shown')).text ?? '', /agree=false/)
})

test('check and uncheck work an element whose role is checkbox, by its aria-checked', async (t) => {
  const { page, facts } = await choicesPage(t)
  assert.deepEqual(await check(page, byRole('checkbox', 'Remember me')), { ok: true, kind: 'check', changed: true, page: facts })
  assert.match((await observe(page, 'checks-shown')).text ?? '', /remember=true/)
  assert.deepEqual(await uncheck(page, 'remember'), { ok: true, kind: 'uncheck', changed: true, page: facts })
  assert.match((await observe(page, 'checks-shown')).text ?? '', /remember=false/)
})

test('a hidden checkbox is checked through its styled label, which passes the click on to it', async (t) => {
  const { page, facts } = await choicesPage(t)
  assert.deepEqual(await check(page, byLabel('Newsletter')), { ok: true, kind: 'check', changed: true, via: 'label', page: facts })
  assert.match((await observe(page, 'checks-shown')).text ?? '', /newsletter=true/)
  assert.equal((await observe(page, 'clicks-heard')).text, 'newsletter-label=1 newsletter=1')
  assert.deepEqual(await uncheck(page, 'newsletter'), { ok: true, kind: 'uncheck', changed: true, via: 'label', page: facts })
  assert.match((await observe(page, 'checks-shown')).text ?? '', /newsletter=false/)
})

test('a control that takes its click and stays as it was fails after one click, and is not clicked again', async (t) => {
  const { app, page } = await choicesPage(t)
  const { value, ms } = await timed(check(page, 'locked', 500))
  assert.deepEqual(failureOf(value), {
    class: 'not_actionable',
    message: "Could not check getByTestId('locked'): Retest clicked it once, and it stayed unchecked. Retest does not click again.",
    details: { check: 'state', inputSent: true },
  })
  assert.ok(ms >= 450, `the state was read until the time ran out, ${ms} ms`)
  await observeUntil(page, 'clicks-heard', (seen) => seen.text === 'locked=1')
  const end = performance.now() + defaultTimeouts.assertion
  while (app.toggles() < 1 && performance.now() < end) await delay(10)
  assert.equal(app.toggles(), 1, 'the server heard one click')
})

test('uncheck refuses a radio button at once, and check on another radio button unchecks the first', async (t) => {
  const { page, facts } = await choicesPage(t)
  const { value, ms } = await timed(uncheck(page, 'small', 5000))
  assert.deepEqual(failureOf(value), {
    class: 'unsupported',
    message: `Could not uncheck getByTestId('small'): it is a radio button, <input data-testid="small">. A person unchecks a radio button by choosing another one, so check that one instead.`,
    details: { element: '<input data-testid="small">' },
  })
  assert.ok(ms < 1000, `took ${ms} ms`)
  assert.equal((await observe(page, 'clicks-heard')).text, '')
  assert.deepEqual(await check(page, byLabel('Large')), { ok: true, kind: 'check', changed: true, page: facts })
  assert.match((await observe(page, 'checks-shown')).text ?? '', /small=false large=true/)
})

test('a covered checkbox is not checked, and no listener of the page hears any part of a click', async (t) => {
  const { page } = await choicesPage(t)
  await observeUntil(page, 'cover', (seen) => seen.visible === true)
  // The controlled actionability tests check the exact short deadline. This browser check uses the public action budget.
  assert.deepEqual(failureOf(await check(page, 'covered')), {
    class: 'not_actionable',
    message: `Could not check getByTestId('covered') within ${defaultTimeouts.action} ms: another element, <span class="cover" data-testid="cover">, covers its centre.`,
    details: { check: 'hit-target', covering: '<span class="cover" data-testid="cover">', waitedMs: defaultTimeouts.action },
  })
  // On the Playwright driver the guard stops the press the cover took, and Playwright's own wait then finds the cover
  // over the box until the time runs out: nothing reached the page.
  // Its details also name the press the guard stopped.
  const hoverFailure = failureOf(await check(page, 'hover-covered'))
  const stoppedEvents = hoverFailure.details?.['stoppedEvents']
  const hoverCovered = {
        class: 'not_actionable',
        message: ruleMessage('R7', 'refused', { happened: `Could not check getByTestId('hover-covered') within ${defaultTimeouts.action} ms: another element, <span class="cover" data-testid="hover-cover">, covers its centre.`, todo: 'Close what covers it first, or check that it belongs there.' }),
        details: { check: 'hit-target', covering: '<span class="cover" data-testid="hover-cover">', waitedMs: defaultTimeouts.action, rule: 'R7', interceptedBy: '<span class="cover" data-testid="hover-cover">', event: 'pointerdown', stoppedEvents },
      }
  assert.ok(typeof stoppedEvents === 'number' && stoppedEvents > 0, JSON.stringify(hoverFailure.details))
  assert.deepEqual(hoverFailure, hoverCovered)
  assert.equal((await observe(page, 'pointer-heard')).text, '')
  assert.match((await observe(page, 'checks-shown')).text ?? '', /covered=false/)
})

async function scrollPage(t: TestContext, options: Parameters<typeof openPage>[3] = {}) {
  const app = await openApp(t)
  const page = await openPage(t, browser(), app.url, options)
  assertOk(await goto(page, '/actions/scroll'))
  return { app, page, facts: { url: `${app.url}/actions/scroll`, title: 'Scroll' } }
}

test('the wheel turned at the centre of the viewport scrolls the page, which loads more items once', async (t) => {
  const { app, page, facts } = await scrollPage(t)
  assert.equal((await observe(page, 'items-count')).text, '20')
  assert.deepEqual(await scroll(page, undefined, { y: 5000 }), { ok: true, kind: 'scroll', page: facts })
  const items = (await lastLook(page, 'items-count', (seen) => seen.text === '30', defaultTimeouts.assertion)).text
  // A feed that did not grow says what the page heard and what the server counted, so a wheel the page never heard is
  // told apart from a load it never asked for.
  assert.equal(items, '30', `the page heard the wheels "${(await observe(page, 'wheels-heard')).text ?? ''}" and the server counted ${app.loads()} loads`)
  assert.equal(app.loads(), 1)
  assert.match((await observe(page, 'wheels-heard')).text ?? '', /^[^ ]+$/, 'the page heard one wheel')
})

test('the wheel turned on the terms scrolls them to their end, which enables Accept', async (t) => {
  const { app, page, facts } = await scrollPage(t)
  assert.equal((await observe(page, 'accept-state')).text, 'disabled')
  const scrolled = await scroll(page, 'terms', { y: 2000 })
  const accept = (await lastLook(page, 'accept-state', (seen) => seen.text === 'enabled')).text
  // Read once Accept has settled, so an engine that scrolls the terms less is held to their having moved at all.
  const moved = Number((await observe(page, 'terms-scrolled')).text) > 0
  const clicked = await click(page, 'accept', defaultTimeouts.action)
  engineCase.assertOutcome(
    t,
    { scrolled, moved, accept, clicked },
    { scrolled: { ok: true, kind: 'scroll', page: facts }, moved: true, accept: 'enabled', clicked: { ok: true, kind: 'click', page: facts } },
    { origin: app.url },
  )
})

// Opens the scroll page with `options` and scrolls the terms by 60 CSS pixels: says they moved by them, or gives the
// failure of a page that could not open with those options, or of a scroll the driver refused by name there.
async function scrollSixty(t: TestContext, options: Parameters<typeof openPage>[3]): Promise<DeclaredValue> {
  let opened: Awaited<ReturnType<typeof scrollPage>>
  try {
    opened = await scrollPage(t, options)
  } catch (error) {
    if (error instanceof BrowserError) return { refused: error.failure }
    throw error
  }
  const scrolled = await scroll(opened.page, 'terms', { y: 60 })
  // A wheel the driver refuses by name on such a page sent no wheel, and says so.
  if (!scrolled.ok && scrolled.failure.class === 'unsupported') return { refused: scrolled.failure }
  assertOk(scrolled)
  await observeUntil(opened.page, 'terms-scrolled', (seen) => Math.abs(Number(seen.text) - 60) <= 2)
  return 'moved by 60'
}

test('a scroll delta is in CSS pixels, also on a phone page zoomed out to fit, where the wheel still scrolls', async (t) => {
  const phone = { emulation: { viewport: { width: 412, height: 915 }, deviceScaleFactor: 2.625, touch: true, isMobile: true } }
  const plain = await scrollSixty(t, {})
  engineCase.assertOutcome(t, { plain, phone: await scrollSixty(t, phone) }, { plain: 'moved by 60', phone: 'moved by 60' })
})

test('a desktop viewport applies its pixel ratio without enabling touch or a mobile layout', async (t) => {
  const site = await servePages(t, {
    '/': `<!doctype html><meta name="viewport" content="width=device-width"><p data-testid="screen"></p><script>
      document.querySelector('[data-testid="screen"]').textContent = JSON.stringify({ width: innerWidth, height: innerHeight, ratio: devicePixelRatio, touch: navigator.maxTouchPoints });
    </script>`,
  })
  const page = await openPage(t, browser(), site.url, { emulation: { viewport: { width: 600, height: 500 }, deviceScaleFactor: 2.625, touch: false, isMobile: false } })
  assertOk(await goto(page, '/'))
  assert.equal((await observe(page, 'screen')).text, JSON.stringify({ width: 600, height: 500, ratio: 2.625, touch: 0 }))
})

test('a covered list is not scrolled, and no listener of the page hears the wheel', async (t) => {
  const { page } = await scrollPage(t)
  assert.deepEqual(failureOf(await scroll(page, 'covered-list', { y: 100 }, 300)), {
    class: 'not_actionable',
    message: `Could not scroll getByTestId('covered-list') within 300 ms: another element, <div class="cover" data-testid="list-cover">, covers its centre.`,
    details: { check: 'hit-target', covering: '<div class="cover" data-testid="list-cover">', waitedMs: 300 },
  })
  assert.equal((await observe(page, 'wheels-heard')).text, '')
})

test('a scroll with no distance is usage, and sends nothing', async (t) => {
  const { page } = await scrollPage(t)
  const failure = failureOf(await scroll(page, 'terms', {}))
  assert.equal(failure.class, 'usage')
  assert.equal(failure.message, 'scroll() takes x and y in CSS pixels, one of them other than 0, received { x: 0, y: 0 }.')
  assert.equal((await observe(page, 'wheels-heard')).text, '')
})

// The page tells Retest when its document changes, so a look that waits for a change answers when the change
// comes, not on a timer, and a look at a page that does not change answers when its wait runs out.
test('an observe with after answers on the next change, or after waitMs when nothing changes', async (t) => {
  const { page } = await taskPage(t, { mode: 'delayed', delayMs: 600 })
  const first = await page.execute({ kind: 'observe', locator: { by: 'testId', value: 'saved-task' } }, defaultTimeouts.action)
  assert.ok(first.ok && first.kind === 'observe' && first.changes !== undefined, JSON.stringify(first))
  const quiet = await timed(page.execute({ kind: 'observe', locator: { by: 'testId', value: 'saved-task' }, after: { changes: first.changes, waitMs: 300 } }, 2000))
  assert.ok(quiet.value.ok && quiet.value.kind === 'observe', JSON.stringify(quiet.value))
  assert.ok(quiet.ms >= 290 && quiet.ms < 700, `a quiet page answered after ${quiet.ms} ms`)
  assert.ok(quiet.value.waitedMs !== undefined && quiet.value.waitedMs >= 290, `waited ${quiet.value.waitedMs} ms`)
  assert.equal(quiet.value.changes, first.changes)

  assertOk(await fill(page, 'task-title', 'Release checklist'))
  assertOk(await click(page, 'save-task'))
  // The click showed "Saving…" at once; the server's answer, 600 ms later, is the change the next look waits for.
  const saving = await page.execute({ kind: 'observe', locator: { by: 'testId', value: 'saved-task' } }, defaultTimeouts.action)
  assert.ok(saving.ok && saving.kind === 'observe' && saving.changes !== undefined, JSON.stringify(saving))
  assert.ok(saving.changes > first.changes, 'the click changed the document')
  const saved = await timed(page.execute({ kind: 'observe', locator: { by: 'testId', value: 'saved-task' }, after: { changes: saving.changes, waitMs: 3000 } }, 5000))
  assert.ok(saved.value.ok && saved.value.kind === 'observe', JSON.stringify(saved.value))
  assert.equal(saved.value.observation.text, 'Release checklist')
  assert.ok(saved.ms < 1500, `the saved text was seen only after ${saved.ms} ms`)
  assert.ok(saved.value.waitedMs !== undefined && saved.value.waitedMs >= 300 && saved.value.waitedMs < 1500, `waited ${saved.value.waitedMs} ms`)
})

// --- Drag and drop ---

type DragPage = { page: OwnedPage; moves: () => Promise<DragMove[]> }

async function dragPage(t: TestContext): Promise<DragPage> {
  const app = await openApp(t)
  const page = await openPage(t, browser(), app.url)
  assertOk(await goto(page, '/drag'))
  const moves = async (): Promise<DragMove[]> => (await (await fetch(`${app.url}/drag/moves`)).json()) as DragMove[]
  return { page, moves }
}

function drag(page: OwnedPage, source: LocatorRecipe, target: LocatorRecipe, options: { steps?: number; timeoutMs?: number } = {}): Promise<CommandResult> {
  const steps = options.steps === undefined ? {} : { steps: options.steps }
  return sendAction(page, { kind: 'dragTo', locator: source, target, ...steps }, options.timeoutMs ?? defaultTimeouts.action)
}

async function dragTextOf(page: OwnedPage, testId: string): Promise<string | null> {
  return (await observe(page, testId)).text
}

test('an HTML drag carries a card to another column, whose drop handler takes it, and the server records the move', async (t) => {
  const { page, moves } = await dragPage(t)
  const result = await drag(page, byText('Write release notes'), byTestId('done-column'))
  assert.equal(result.ok && result.kind === 'dragTo' ? result.through : result, 'drag-events')
  await observeUntil(page, 'board-status', (seen) => seen.text === 'saved notes in done 201')
  assert.equal((await observe(page, { by: 'testId', value: 'card-notes', within: [{ by: 'testId', value: 'done-column' }] })).count, 1)
  assert.equal((await observe(page, { by: 'testId', value: 'card-notes', within: [{ by: 'testId', value: 'todo-column' }] })).count, 0)
  assert.equal(await dragTextOf(page, 'board-ended'), 'ended notes move')
  assert.deepEqual(await moves(), [{ card: 'notes', column: 'done' }])
  assert.equal(await dragTextOf(page, 'presses'), '1')
  assert.equal(await dragTextOf(page, 'releases'), '0')
  const one = await drag(page, byText('Fix login bug'), byTestId('done-column'), { steps: 1 })
  assert.equal(one.ok && one.kind === 'dragTo' ? one.through : one, 'drag-events')
  await observeUntil(page, 'board-status', (seen) => seen.text === 'saved login in done 201')
  assert.deepEqual(await moves(), [{ card: 'notes', column: 'done' }, { card: 'login', column: 'done' }])
})

test('a drag by the handle moves the mouse through every step with the button held, and the list sorts itself', async (t) => {
  const { page } = await dragPage(t)
  const result = await drag(page, byTestId('handle'), byTestId('slot-3'), { steps: 10 })
  assert.equal(result.ok && result.kind === 'dragTo' ? result.through : result, 'mouse')
  assert.equal(await dragTextOf(page, 'order'), 'alpha in slot-3')
  assert.equal(await dragTextOf(page, 'pointer-moves'), '10')
  const fewer = await drag(page, byTestId('handle'), byTestId('slot-1'))
  assertOk(fewer)
  assert.equal(await dragTextOf(page, 'order'), 'alpha in slot-1')
  assert.equal(await dragTextOf(page, 'pointer-moves'), '5')
})

test("the page's drop handler reads every type and value its drag's dataTransfer carries", async (t) => {
  const { page } = await dragPage(t)
  assertOk(await drag(page, byTestId('data-source'), byTestId('data-zone')))
  assert.equal(await dragTextOf(page, 'dropped-data'), 'text/plain=release notes; application/x-task={"id":7}')
})

test('a target under an overlay fails not_actionable, naming the overlay and the target, and nothing is sent', async (t) => {
  const { page } = await dragPage(t)
  const failure = failureOf(await drag(page, byTestId('data-source'), byTestId('locked-slot'), { timeoutMs: 600 }))
  assert.deepEqual(failure, {
    class: 'not_actionable',
    message: `Could not drag getByTestId('data-source') to getByTestId('locked-slot') within 600 ms: another element, <div class="overlay" data-testid="overlay">, covers the centre of getByTestId('locked-slot').`,
    details: { element: 'target', check: 'hit-target', covering: '<div class="overlay" data-testid="overlay">', waitedMs: 600 },
  })
  assert.equal(await dragTextOf(page, 'presses'), '0')
  assert.equal(await dragTextOf(page, 'locked-status'), 'Untouched')
})

test('a source or a target that matches nothing fails not_found, naming it, before anything is sent', async (t) => {
  const { page } = await dragPage(t)
  const noSource = failureOf(await drag(page, byTestId('no-such-card'), byTestId('done-column'), { timeoutMs: 400 }))
  assert.equal(noSource.class, 'not_found')
  assert.equal(noSource.message, "Could not drag getByTestId('no-such-card') to getByTestId('done-column'): no element matched getByTestId('no-such-card') within 400 ms.")
  assert.deepEqual(noSource.details, { element: 'source', waitedMs: 400 })
  const noTarget = failureOf(await drag(page, byTestId('card-notes'), byTestId('no-such-column'), { timeoutMs: 400 }))
  assert.equal(noTarget.message, "Could not drag getByTestId('card-notes') to getByTestId('no-such-column'): no element matched getByTestId('no-such-column') within 400 ms.")
  assert.deepEqual(noTarget.details, { element: 'target', waitedMs: 400 })
  assert.equal(await dragTextOf(page, 'presses'), '0')
})

test('two matches fail at once as ambiguous, naming the locator, and steps out of range fail usage, before anything is sent', async (t) => {
  const { page } = await dragPage(t)
  const ambiguous = failureOf(await drag(page, { by: 'css', selector: '.card' }, byTestId('done-column')))
  assert.equal(ambiguous.class, 'ambiguous')
  assert.equal(ambiguous.message, "Could not drag locator('.card') to getByTestId('done-column'): locator('.card') matches 7 elements, and a locator must match exactly one. Retest did not drag.")
  const steps = failureOf(await drag(page, byTestId('card-notes'), byTestId('done-column'), { steps: 101 }))
  assert.deepEqual(steps, { class: 'usage', message: 'dragTo() takes steps as a whole number from 1 to 100, received 101.', details: { inputSent: false } })
  assert.equal(await dragTextOf(page, 'presses'), '0')
})

test('a target that leaves the page during an HTML drag gets no drop: Retest cancels the drag and says so', async (t) => {
  const { page } = await dragPage(t)
  const failure = failureOf(await drag(page, byTestId('vanish-card'), byTestId('vanishing-zone')))
  assert.deepEqual(failure, {
    class: 'not_actionable',
    message: `Could not drag getByTestId('vanish-card') to getByTestId('vanishing-zone'): getByTestId('vanishing-zone') left the page while Retest dragged, so the drag ended with nothing dropped.`,
    details: { element: 'target', check: 'attached', through: 'drag-events', inputSent: true },
  })
  await observeUntil(page, 'vanish-status', (seen) => seen.text === 'ended none')
})

test('a target that leaves the page during a drag by the handle: Retest releases where the moves ended, and says so', async (t) => {
  const { page } = await dragPage(t)
  const failure = failureOf(await drag(page, byTestId('vanish-handle'), byTestId('vanishing-slot')))
  assert.deepEqual(failure, {
    class: 'not_actionable',
    message: "Could not drag getByTestId('vanish-handle') to getByTestId('vanishing-slot'): getByTestId('vanishing-slot') left the page while Retest dragged. Retest stopped the release before the page received it, so nothing was dropped.",
    details: { element: 'target', check: 'attached', through: 'mouse', inputSent: true },
  })
  assert.equal(await dragTextOf(page, 'order'), 'Unsorted')
})

test('dragTo drags on Firefox and WebKit (C-027)', async (t) => {
  for (const [engine, label] of [['firefox', 'Firefox'], ['webkit', 'WebKit']] as const) {
    await t.test(label, async (t) => {
      const previous = process.env['RETEST_TEST_ENGINE']
      process.env['RETEST_TEST_ENGINE'] = engine
      const owned = await launch(t).finally(() => {
        if (previous === undefined) delete process.env['RETEST_TEST_ENGINE']
        else process.env['RETEST_TEST_ENGINE'] = previous
      })
      const app = await openApp(t)
      const page = await openPage(t, owned, app.url)
      assertOk(await goto(page, '/drag'))
      const carried = await drag(page, byText('Write release notes'), byTestId('done-column'))
      assert.equal(carried.ok && carried.kind === 'dragTo' ? carried.through : carried, 'drag-events')
      await observeUntil(page, 'board-status', (seen) => seen.text === 'saved notes in done 201')
    })
  }
})

test('a cover the mouse brings up over the source takes the press: Retest stops the press and its release, and fails not_actionable', async (t) => {
  const { page } = await dragPage(t)
  const failure = failureOf(await drag(page, byTestId('shy-handle'), byTestId('slot-2')))
  const cover = '<div class="overlay" data-testid="shy-cover">'
  assert.deepEqual(failure, {
    class: 'not_actionable',
    message: `Could not drag getByTestId('shy-handle') to getByTestId('slot-2') within ${defaultTimeouts.action} ms: another element, ${cover}, covers the centre of getByTestId('shy-handle').`,
    details: { element: 'source', check: 'hit-target', covering: cover, waitedMs: defaultTimeouts.action },
  })
  assert.equal(await dragTextOf(page, 'cover-status'), 'Untouched')
  assert.equal(await dragTextOf(page, 'presses'), '0')
  assertOk(await drag(page, byTestId('handle'), byTestId('slot-2')))
  assert.equal(await dragTextOf(page, 'order'), 'alpha in slot-2')
})

const electronBinary = process.env['RETEST_TEST_ELECTRON'] ?? join(homedir(), 'Library/Caches/retest-proofs/electron/44.5.1/dist/Electron.app/Contents/MacOS/Electron')
const noElectron = process.platform !== 'darwin' && process.env['RETEST_TEST_ELECTRON'] === undefined ? 'unverified: RETEST_TEST_ELECTRON is not set, and Retest has no route yet to an Electron build here' : false

const ELECTRON_DRAG_MAIN = `import { app, BrowserWindow } from 'electron'
import { fileURLToPath } from 'node:url'
app.whenReady().then(() => {
  const window = new BrowserWindow({ width: 800, height: 600, x: 40, y: 40, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } })
  void window.loadFile(fileURLToPath(new URL('./index.html', import.meta.url)))
  window.webContents.once('did-finish-load', () => {
    const cover = new BrowserWindow({ width: 900, height: 700, x: 0, y: 0, alwaysOnTop: true, backgroundColor: '#336699' })
    cover.webContents.once('did-finish-load', () => {
      cover.focus()
      void window.webContents.executeJavaScript("document.body.dataset.covered = 'yes'")
    })
    void cover.loadURL('data:text/html,<title>Cover</title>')
  })
})
app.on('window-all-closed', () => app.quit())
`

test('an Electron window another window covers takes an HTML drag with its data and a drag by the handle, as a Chrome page does', { skip: noElectron }, async (t) => {
  const folder = await scratchFolder(t)
  const appPath = join(folder, 'app')
  mkdirSync(appPath)
  writeFileSync(join(appPath, 'package.json'), JSON.stringify({ name: 'retest-drag-electron', private: true, main: 'main.mjs' }))
  writeFileSync(join(appPath, 'main.mjs'), ELECTRON_DRAG_MAIN)
  writeFileSync(join(appPath, 'index.html'), DRAG_PAGE)
  const electron = await launchElectron({ executablePath: electronBinary, appPath, args: [], windowsFile: join(folder, 'windows.json'), logFile: join(folder, 'electron.log'), app: 'desk', target: 'electron', launch: 1 }, defaultTimeouts.setup)
  t.after(() => electron.close(defaultTimeouts.cleanup))
  const page = await electron.newPage({}, defaultTimeouts.setup)
  await observeUntil(page, { by: 'css', selector: 'body[data-covered="yes"]' }, (observation) => observation.count === 1, 10_000)
  await delay(1500)
  const carried = await drag(page, byTestId('data-source'), byTestId('data-zone'))
  assert.equal(carried.ok && carried.kind === 'dragTo' ? carried.through : carried, 'drag-events')
  assert.equal(await dragTextOf(page, 'dropped-data'), 'text/plain=release notes; application/x-task={"id":7}')
  const sorted = await drag(page, byTestId('handle'), byTestId('slot-3'), { steps: 4 })
  assert.equal(sorted.ok && sorted.kind === 'dragTo' ? sorted.through : sorted, 'mouse')
  assert.equal(await dragTextOf(page, 'order'), 'alpha in slot-3')
  assert.equal(await dragTextOf(page, 'pointer-moves'), '4')
})

test('a target the page moves aside during the drag gets the drop where it stands, by the handle and by an HTML drag', async (t) => {
  const { page } = await dragPage(t)
  assertOk(await drag(page, byTestId('moving-handle'), byTestId('moving-slot')))
  assert.equal(await dragTextOf(page, 'order'), 'moving in moving-slot')
  const fresh = await dragPage(t)
  assertOk(await drag(fresh.page, byTestId('moving-card'), byTestId('moving-slot')))
  assert.equal(await dragTextOf(fresh.page, 'moving-status'), 'dropped moving')
})

test('a cover the page shows over the target once the drag begins gets no drop: Retest cancels the drag, names the cover, and the page takes input again', async (t) => {
  const { page } = await dragPage(t)
  const failure = failureOf(await drag(page, byTestId('cover-card'), byTestId('covered-zone')))
  assert.deepEqual(failure, {
    class: 'not_actionable',
    message: `Could not drag getByTestId('cover-card') to getByTestId('covered-zone'): another element, <div class="overlay" data-testid="drop-cover">, covered the centre of getByTestId('covered-zone') when Retest was to drop, so the drag ended with nothing dropped.`,
    details: { element: 'target', check: 'hit-target', covering: '<div class="overlay" data-testid="drop-cover">', through: 'drag-events', inputSent: true },
  })
  await observeUntil(page, 'cover-ended', (seen) => seen.text === 'ended none')
  assert.equal(await dragTextOf(page, 'covered-status'), 'Untouched')
  assertOk(await click(page, 'after'))
  assert.equal(await dragTextOf(page, 'after-status'), 'clicked')
})

test("a page that stops every dragstart from going further: Retest's own drivers carry its HTML drag to the drop and the page takes input after; the Playwright driver fails the drag by name and drops nothing (C-027, D111)", async (t) => {
  const { page } = await dragPage(t)
  assertOk(await goto(page, '/drag/stopped'))
  const result = await drag(page, byTestId('stopped-card'), byTestId('stopped-zone'))
  assert.deepEqual(failureOf(result), {
    class: 'not_actionable',
    message: "Could not drag getByTestId('stopped-card') to getByTestId('stopped-zone'): the page began an HTML drag, and no drag event reached getByTestId('stopped-zone'), so nothing was dropped.",
    details: { element: 'target', check: 'drop', through: 'drag-events', inputSent: true },
  })
  assert.equal(await dragTextOf(page, 'stopped-status'), 'Nothing dropped')
})

test('an HTML drag whose time runs out on a busy page is cancelled, so the page takes input again', async (t) => {
  const { page } = await dragPage(t)
  const failure = failureOf(await drag(page, byTestId('busy-card'), byTestId('busy-zone'), { timeoutMs: 700 }))
  assert.equal(failure.class, 'outcome_unknown')
  assert.equal(failure.details?.['inputSent'], true)
  await observeUntil(page, 'busy-status', (seen) => seen.text === 'ended')
  assertOk(await click(page, 'after'))
  assert.equal(await dragTextOf(page, 'after-status'), 'clicked')
})

import type { Server } from 'node:http'
import type { Browser, Page } from 'playwright'
import type { InputAction } from '../../src/driver/playwright/input-state.ts'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { playwrightVersion } from '../../src/driver/playwright/library.ts'
import { callLog, readInputState } from '../../src/driver/playwright/input-state.ts'
import { browserPath } from '../support/test-browser.ts'
import { drivenByPlaywright } from './engines.ts'

// The signs the Playwright driver reads to tell input that was not sent from input that may have arrived (R4,
// src/driver/playwright/input-state.ts), pinned on the real library: probe A2's 25 checks, one case each, and the signs
// of a tap and of files the review of phase B found unpinned (finding 6), on the engine
// RETEST_TEST_ENGINE names. A Playwright release that changes one of them fails here before it can change what a run
// reports. The last three hold what the rule cannot see, so a change to them is noticed too. Each case acts on a page
// whose capturing listeners on `window`, added while it parses and so before Playwright's own script, keep what the page
// heard.

const skip = drivenByPlaywright() ? false : 'the signs are read on the Playwright driver; run with RETEST_DRIVER=playwright'
const engineName = process.env['RETEST_TEST_ENGINE'] ?? 'chromium'

type PageConfig = {
  readonly hide?: readonly string[]
  readonly cover?: readonly string[]
  readonly readonly?: readonly string[]
  readonly block?: { readonly events: readonly string[]; readonly element: string; readonly ms: number; readonly untrusted?: boolean }
  readonly swallow?: { readonly events: readonly string[]; readonly element: string; readonly ms: number }
  readonly replaceOnChange?: 'keep' | 'reset'
}

type Heard = { readonly listener: string; readonly type: string; readonly trusted: boolean }

const events = ['pointerover', 'pointermove', 'pointerdown', 'pointerup', 'mousemove', 'mousedown', 'mouseup', 'click', 'touchstart', 'touchend', 'keydown', 'keyup', 'beforeinput', 'input', 'change']

// The probe's page, with its settings written in: the elements each case acts on, and listeners that keep what they hear.
function probePage(config: PageConfig): string {
  return `<!doctype html><meta charset="utf-8"><title>Signs</title>
<style>
  body { margin: 0; width: 900px; height: 700px; position: relative; font: 16px sans-serif }
  .spot { position: absolute; box-sizing: border-box }
  #target { left: 40px; top: 40px; width: 160px; height: 50px }
  #text { left: 40px; top: 120px; width: 200px; height: 30px }
  #box { left: 40px; top: 180px; width: 24px; height: 24px; margin: 0 }
  #source { left: 40px; top: 240px; width: 80px; height: 80px; background: #ccc }
  #dest { left: 300px; top: 240px; width: 120px; height: 120px; background: #eee }
  #file { left: 40px; top: 400px }
  .overlay { position: absolute; z-index: 10; background: rgba(200, 0, 0, 0.3) }
</style>
<script>
  const config = ${JSON.stringify(config)}
  const state = { blocked: false, swallowed: false }
  window.__heard = []
  const inside = (node, id) => { for (let current = node; current; current = current.parentNode) if (current.id === id) return true; return false }
  window.__cover = (id, ms) => {
    const box = document.getElementById(id).getBoundingClientRect()
    const overlay = document.createElement('div')
    overlay.className = 'overlay'
    overlay.id = 'overlay-' + id
    Object.assign(overlay.style, { left: (box.left - 4) + 'px', top: (box.top - 4) + 'px', width: (box.width + 8) + 'px', height: (box.height + 8) + 'px' })
    document.body.appendChild(overlay)
    if (ms > 0) setTimeout(() => overlay.remove(), ms)
  }
  for (const type of ${JSON.stringify(events)}) {
    addEventListener(type, (event) => {
      window.__heard.push({ listener: 'window-early', type: event.type, trusted: event.isTrusted })
      if (config.swallow && !state.swallowed && config.swallow.events.includes(event.type) && inside(event.target, config.swallow.element)) {
        state.swallowed = true
        window.__cover(config.swallow.element, config.swallow.ms)
      }
      if (config.block && !state.blocked && (event.isTrusted || config.block.untrusted) && config.block.events.includes(event.type) && inside(event.target, config.block.element)) {
        state.blocked = true
        const end = performance.now() + config.block.ms
        while (performance.now() < end) {}
      }
    }, { capture: true })
  }
</script>
<button id="target" class="spot">Press me</button>
<input id="text" class="spot" type="text" value="">
<input id="box" class="spot" type="checkbox">
<div id="source" class="spot">drag</div>
<div id="dest" class="spot">drop</div>
<input id="file" class="spot" type="file">
<script>
  for (const id of config.hide || []) document.getElementById(id).style.display = 'none'
  for (const id of config.readonly || []) document.getElementById(id).readOnly = true
  for (const id of config.cover || []) window.__cover(id, 0)
  if (config.replaceOnChange) {
    const replace = (event) => {
      const old = event.target
      const fresh = document.createElement('input')
      fresh.type = 'checkbox'
      fresh.id = 'box'
      fresh.className = 'spot'
      fresh.checked = config.replaceOnChange === 'keep' ? old.checked : false
      fresh.addEventListener('change', replace)
      old.replaceWith(fresh)
    }
    document.getElementById('box').addEventListener('change', replace)
  }
</script>`
}

let browser: Browser | undefined
let server: Server | undefined
let origin = ''
const pages = new Map<string, string>()
const upload = join(tmpdir(), `retest-input-signs-${process.pid}.txt`)

before(async () => {
  if (skip !== false) return
  const listening = createServer((request, response) => {
    const html = pages.get(request.url ?? '/')
    response.writeHead(html === undefined ? 404 : 200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    response.end(html ?? 'Not found')
  })
  server = listening
  listening.listen(0, '127.0.0.1')
  await new Promise((resolve) => listening.once('listening', resolve))
  const address = listening.address()
  assert.ok(address !== null && typeof address === 'object')
  origin = `http://127.0.0.1:${address.port}`
  writeFileSync(upload, 'pin\n')
  const library = await import('playwright')
  const type = engineName === 'firefox' ? library.firefox : engineName === 'webkit' ? library.webkit : library.chromium
  browser = await type.launch(engineName === 'chromium' ? { executablePath: browserPath(), headless: true } : { headless: true })
})

after(async () => {
  await browser?.close()
  server?.closeAllConnections()
  server?.close()
})

function isHeard(value: unknown): value is Heard {
  return typeof value === 'object' && value !== null && 'listener' in value && 'type' in value && 'trusted' in value
}

type Outcome = { readonly error: unknown; readonly state: string; readonly heard: readonly Heard[]; readonly lines: readonly string[]; readonly shown: string }

// Opens the probe's page with `config`, runs `act` on it, and reads what Playwright threw, what the rule says of it,
// and what the page's early listeners heard. `during` runs beside the action, as a stop or a close would.
async function attempt(action: InputAction, config: PageConfig, act: (page: Page) => Promise<unknown>, during?: (page: Page) => void, contextOptions: { readonly hasTouch?: boolean } = {}): Promise<Outcome> {
  assert.ok(browser !== undefined)
  const path = `/page-${pages.size}`
  pages.set(path, probePage(config))
  const context = await browser.newContext(contextOptions)
  const page = await context.newPage()
  await page.goto(`${origin}${path}`)
  await page.evaluate(() => {
    const kept: unknown = Reflect.get(globalThis, '__heard')
    if (Array.isArray(kept)) kept.splice(0)
  })
  let error: unknown
  const running = act(page)
  during?.(page)
  try {
    await running
  } catch (caught) {
    error = caught
  }
  await delay(300) // the page settles what its listeners heard before it is read, as in the probe
  const all: unknown = page.isClosed() ? [] : await page.evaluate(() => Reflect.get(globalThis, '__heard')).catch(() => [])
  await context.close().catch(() => undefined)
  const heard = (Array.isArray(all) ? all : []).filter(isHeard).filter((event) => event.listener === 'window-early' && event.trusted)
  const state = error === undefined ? 'sent' : readInputState(action, error).state
  const lines = error === undefined ? [] : callLog(error)
  const first = error instanceof Error ? (error.message.split('\n')[0] ?? '') : 'no error'
  return { error, state, heard, lines, shown: `${first} | state ${state} | heard ${heard.map((event) => event.type).join(',') || 'nothing'} | log ${lines.join(' / ')}` }
}

const heardAny = (outcome: Outcome, types: readonly string[]): boolean => outcome.heard.some((event) => types.includes(event.type))
const presses = (outcome: Outcome): number => outcome.heard.filter((event) => event.type === 'pointerdown').length
const firstLine = (outcome: Outcome): string => (outcome.error instanceof Error ? (outcome.error.message.split('\n')[0] ?? '') : '')

test('Playwright is the release the rule was measured on', { skip }, () => {
  const manifest: unknown = createRequire(import.meta.url)('playwright/package.json')
  assert.ok(typeof manifest === 'object' && manifest !== null && 'version' in manifest)
  assert.equal(manifest.version, playwrightVersion)
})

test('a covered click times out as a TimeoutError, keeps its first line and its call log, names the cover, and reads not sent', { skip }, async (t) => {
  const covered = await attempt('click', { cover: ['target'] }, (page) => page.locator('#target').click({ timeout: 1500 })) // the budget probe A2 measured this sign with
  await t.test('a TimeoutError', async () => {
    const { errors } = await import('playwright')
    assert.ok(covered.error instanceof errors.TimeoutError, covered.shown)
  })
  await t.test('its first line', () => assert.equal(firstLine(covered), 'locator.click: Timeout 1500ms exceeded.', covered.shown))
  await t.test('its call log as log', () => assert.ok(covered.error instanceof Error && Array.isArray(Reflect.get(covered.error, 'log')) && covered.lines.length > 0, covered.shown))
  await t.test('not sent, and the page heard no press', () => assert.ok(covered.state === 'not_sent' && !heardAny(covered, ['pointerdown', 'mousedown', 'click']), covered.shown))
  await t.test('the cover named', () => assert.ok(covered.lines.some((line) => / intercepts pointer events$/.test(line)), covered.shown))
})

test('a click cut after its press logs performing and reads unknown, and the page heard the press', { skip }, async () => {
  const cut = await attempt('click', {}, (page) => page.locator('#target').click({ delay: 4000, timeout: 1500 })) // the budget probe A2 measured this sign with
  assert.ok(cut.lines.includes('performing click action'), cut.shown)
  assert.ok(cut.state === 'unknown' && heardAny(cut, ['pointerdown', 'mousedown']), cut.shown)
})

test('a hover cut after its move reads unknown', { skip }, async () => {
  const cut = await attempt('hover', { block: { events: ['pointermove', 'mousemove'], element: 'target', ms: 4000 } }, (page) => page.locator('#target').hover({ timeout: 1500 })) // the budget probe A2 measured this sign with
  assert.ok(cut.state === 'unknown' && heardAny(cut, ['pointermove', 'mousemove']), cut.shown)
})

test('a fill on a read-only field says it is not editable and reads not sent', { skip }, async () => {
  const locked = await attempt('fill', { readonly: ['text'] }, (page) => page.locator('#text').fill('hello', { timeout: 1500 })) // the budget probe A2 measured this sign with
  assert.ok(locked.lines.includes('element is not editable'), locked.shown)
  assert.ok(locked.state === 'not_sent' && !heardAny(locked, ['beforeinput', 'input']), locked.shown)
})

test('a fill cut after its text went reads unknown', { skip }, async () => {
  const cut = await attempt('fill', { block: { events: ['beforeinput'], element: 'text', ms: 4000 } }, (page) => page.locator('#text').fill('hello', { timeout: 1500 })) // the budget probe A2 measured this sign with
  assert.ok(cut.state === 'unknown' && heardAny(cut, ['beforeinput']), cut.shown)
})

test('a press on nothing reads not sent, and one cut after its key went down reads unknown', { skip }, async () => {
  const missing = await attempt('press', {}, (page) => page.locator('#nothing').press('a', { timeout: 1500 })) // the budget probe A2 measured this sign with
  assert.ok(missing.state === 'not_sent' && !heardAny(missing, ['keydown']), missing.shown)
  const cut = await attempt('press', {}, (page) => page.locator('#text').press('a', { delay: 4000, timeout: 1500 })) // the budget probe A2 measured this sign with
  assert.ok(cut.state === 'unknown' && heardAny(cut, ['keydown']), cut.shown)
})

test('files for nothing read not sent, and files for a button fail at once as not an input and read not sent', { skip }, async () => {
  const missing = await attempt('setInputFiles', {}, (page) => page.locator('#nothing').setInputFiles(upload, { timeout: 1500 })) // the budget probe A2 measured this sign with
  assert.equal(missing.state, 'not_sent', missing.shown)
  const wrong = await attempt('setInputFiles', {}, (page) => page.locator('#target').setInputFiles(upload, { timeout: 1500 })) // the budget probe A2 measured this sign with
  assert.ok(wrong.state === 'not_sent' && /Node is not an HTMLInputElement/.test(firstLine(wrong)), wrong.shown)
})

test('a tap cut after its touch logs performing tap and reads unknown, and the page heard the touch (review of phase B, finding 6)', { skip }, async () => {
  const cut = await attempt('tap', { block: { events: ['touchstart', 'pointerdown'], element: 'target', ms: 4000 } }, (page) => page.locator('#target').tap({ timeout: 1500 }), undefined, { hasTouch: true }) // as the click cut after its press
  assert.ok(cut.lines.includes('performing tap action'), cut.shown)
  assert.ok(cut.state === 'unknown' && heardAny(cut, ['touchstart', 'pointerdown']), cut.shown)
})

test('files whose input event the page holds past the limit found their input, say so, and read unknown (review of phase B, finding 6)', { skip }, async () => {
  const held = await attempt('setInputFiles', { block: { events: ['input', 'change'], element: 'file', ms: 4000, untrusted: true } }, (page) => page.locator('#file').setInputFiles(upload, { timeout: 1500 })) // as the click cut after its press
  assert.ok(held.lines.some((line) => line.startsWith('locator resolved to')), held.shown)
  assert.equal(held.state, 'unknown', held.shown)
})

test('a covered double click and a click at a covered point read not sent, naming the cover (lane D3)', { skip }, async () => {
  const twice = await attempt('dblclick', { cover: ['target'] }, (page) => page.locator('#target').dblclick({ timeout: 1500 })) // as the covered click
  assert.ok(twice.state === 'not_sent' && twice.lines.some((line) => / intercepts pointer events$/.test(line)) && presses(twice) === 0, twice.shown)
  const point = await attempt('click', { cover: ['target'] }, (page) => page.locator('#target').click({ position: { x: 5, y: 5 }, timeout: 1500 })) // as the covered click
  assert.ok(point.state === 'not_sent' && point.lines.some((line) => / intercepts pointer events$/.test(line)) && presses(point) === 0, point.shown)
})

test('a double click cut after its first press logs performing dblclick and reads unknown, and the page heard the press (lane D3)', { skip }, async () => {
  const cut = await attempt('dblclick', {}, (page) => page.locator('#target').dblclick({ delay: 4000, timeout: 1500 })) // as the click cut after its press
  assert.ok(cut.lines.includes('performing dblclick action'), cut.shown)
  assert.ok(cut.state === 'unknown' && heardAny(cut, ['pointerdown', 'mousedown']), cut.shown)
})

test('a click that holds Shift presses it after "done scrolling" and before "performing click action", and a cut there reads unknown (lane D3)', { skip }, async (t) => {
  // The page holds its keydown four seconds, so the call is cut while Playwright presses the key, or just after.
  const holding: InputAction = { action: 'click', holding: ['Shift'] }
  const cut = await attempt(holding, { block: { events: ['keydown'], element: 'text', ms: 4000 } }, async (page) => {
    await page.focus('#text')
    await page.locator('#target').click({ modifiers: ['Shift'], timeout: 1500 }) // as the click cut after its press
  })
  await t.test('the page heard the key', () => assert.ok(heardAny(cut, ['keydown']), cut.shown))
  await t.test('unknown', () => assert.equal(cut.state, 'unknown', cut.shown))
  await t.test('the log stops at done scrolling, or went on to performing', () => {
    const pressed = cut.lines.includes('performing click action')
    assert.ok(pressed || cut.lines.at(-1) === 'done scrolling', cut.shown)
    t.diagnostic(`${engineName}: ${pressed ? 'the press went too' : 'cut at the keys'}`)
  })
})

test("what Playwright's typing calls write into their failures: insertText never its text, which is why a secret goes in with it alone (lane D3)", { skip }, async (t) => {
  const text = 'pin-text-7f3a'
  const shown = (outcome: Outcome): string => `${outcome.error instanceof Error ? outcome.error.message : ''}\n${outcome.lines.join('\n')}`
  const closedThen = (typing: (page: Page) => Promise<unknown>) => async (page: Page) => {
    await page.close()
    await typing(page)
  }
  const inserted = await attempt('fill', {}, closedThen((page) => page.keyboard.insertText(text)))
  const typed = await attempt('fill', {}, closedThen((page) => page.keyboard.type(text)))
  const sequential = await attempt('fill', { hide: ['text'] }, (page) => page.locator('#text').pressSequentially(text, { timeout: 1500 })) // as the hidden field's fill
  t.diagnostic(`insertText: ${shown(inserted).includes(text)}; keyboard.type: ${shown(typed).includes(text)}; pressSequentially: ${shown(sequential).includes(text)}`)
  assert.ok(inserted.error instanceof Error, inserted.shown)
  assert.equal(shown(inserted).includes(text), false, inserted.shown)
})

test('a drag whose target is covered pressed at the source and reads sent', { skip }, async () => {
  const drag = await attempt('dragTo', { cover: ['dest'] }, (page) => page.locator('#source').dragTo(page.locator('#dest'), { timeout: 2000 })) // the budget probe A2 measured this sign with
  assert.ok(drag.state === 'sent' && heardAny(drag, ['mousedown', 'pointerdown']) && drag.lines.includes('move and down action done'), drag.shown)
})

test('a context closed while Playwright waits says the target closed and reads not sent', { skip }, async () => {
  let closing: Promise<void> | undefined
  const closed = await attempt('click', { hide: ['target'] }, (page) => page.locator('#target').click({ timeout: 6000 }), (page) => {
    closing = delay(800).then(() => page.context().close()) // the context closes while Playwright waits, as in the probe
  })
  await closing
  assert.match(firstLine(closed), /Target page, context or browser has been closed/, closed.shown)
  assert.equal(closed.state, 'not_sent', closed.shown)
})

test("a click the runner stops while Playwright waits reads not sent, and one it stops after the press reads unknown", { skip }, async () => {
  const before = new AbortController()
  const waiting = await attempt('click', { hide: ['target'] }, (page) => page.locator('#target').click({ timeout: 6000, signal: before.signal }), () => {
    setTimeout(() => before.abort(new Error('the runner stopped the action')), 800)
  })
  assert.ok(waiting.state === 'not_sent' && !heardAny(waiting, ['pointerdown']), waiting.shown)
  const afterPress = new AbortController()
  const pressed = await attempt('click', {}, (page) => page.locator('#target').click({ delay: 4000, timeout: 6000, signal: afterPress.signal }), () => {
    setTimeout(() => afterPress.abort(new Error('the runner stopped the action')), 1500)
  })
  assert.ok(pressed.state === 'unknown' && heardAny(pressed, ['pointerdown']), pressed.shown)
})

test('a fill the runner stops after its text went reads unknown, though the stop adds a line after the last check', { skip }, async () => {
  const stop = new AbortController()
  const stopped = await attempt('fill', { block: { events: ['beforeinput'], element: 'text', ms: 4000 } }, (page) => page.locator('#text').fill('hello', { timeout: 6000, signal: stop.signal }), () => {
    setTimeout(() => stop.abort(new Error('the runner stopped the action')), 1500)
  })
  assert.ok(stopped.state === 'unknown' && heardAny(stopped, ['beforeinput']), stopped.shown)
  assert.equal(stopped.lines.at(-1), 'operation was aborted: the runner stopped the action', stopped.shown)
})

// What Playwright does by itself that the rule cannot see, pinned so a change to it is noticed.
test("a press that lands on another element is swallowed and sent again: the page's early listener hears two presses", { skip }, async () => {
  const swallowed = await attempt('click', { swallow: { events: ['pointermove', 'mousemove'], element: 'target', ms: 500 } }, (page) => page.locator('#target').click({ timeout: 5000 }))
  assert.ok(swallowed.error === undefined && presses(swallowed) === 2, swallowed.shown)
})

test("Playwright's check clicks again when the page replaces the box unticked, which is why the driver never calls it", { skip }, async () => {
  const again = await attempt('check', { replaceOnChange: 'reset' }, (page) => page.locator('#box').check({ timeout: 2500 })) // the budget probe A2 measured this sign with
  assert.ok(presses(again) >= 2, again.shown)
})

test('a trial click reaches the page: its early listener hears the press, which is why the driver never looks with one', { skip }, async () => {
  const trial = await attempt('click', {}, (page) => page.locator('#target').click({ trial: true, timeout: 3000 })) // the budget probe A2 measured this sign with
  assert.ok(trial.error === undefined && presses(trial) === 1, trial.shown)
})

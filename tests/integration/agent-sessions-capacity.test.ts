import type { TestContext } from 'node:test'
import type { AgentOpenRequest } from '../../src/agent/host.ts'
import type { ElementRef } from '../../src/agent/looks.ts'
import type { AgentAction, AgentSession } from '../../src/agent/session.ts'
import type { AgentLauncher, AgentLaunchers } from '../../src/agent/targets.ts'
import type { NewPageOptions, OwnedBrowser } from '../../src/driver/contract.ts'
import type { CaptureMode, CapturedFrame } from '../../src/media/capture.ts'
import type { RetestEvent } from '../../src/protocol/events.ts'
import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import type { RunResult } from '../../src/protocol/result.ts'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { withStandInBrowsers } from '../../src/agent/host.ts'
import { keptLooks } from '../../src/agent/looks.ts'
import { frameRoute } from '../../src/driver/playwright/capture-frames.ts'
import { endGroup } from '../../src/driver/playwright/runtime.ts'
import { eventsFile, resultFile, testId } from '../../src/protocol/run-folder.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { SessionBudget } from '../../src/runner/sessions.ts'
import { readPng } from '../../src/shared/png.ts'
import { agentHost, agentTarget, assertActed, engineName, onlyElement, openOn, signIn, TASK_APP_PASSWORD, waitForText } from './agent-harness.ts'
import { openApp, servePages } from './browser-harness.ts'
import { assertJudged, assertReleased, filesHolding, readEvents, readResult, RetestProcess, retestEntriesIn, scratchFolder, writeProject } from './cli-harness.ts'
import { engineUnderTest } from './engines.ts'
import { holders, resultNamed } from './participants-harness.ts'

// Agent sessions, pixel secret withholding (R1), and capacity/lifecycle on a real browser, on the engine
// tests/integration/engines.ts names (Chrome unless agent-firefox.test.ts or agent-webkit.test.ts imports this file).

const toolbar = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Toolbar</title></head>
<body>
<div data-testid="toolbar">
<button type="button" data-testid="save" onclick="fetch('/clicked/save', { method: 'POST' })">Save</button>
<button type="button" data-testid="cancel" onclick="fetch('/clicked/cancel', { method: 'POST' })">Cancel</button>
<button type="button" data-testid="archive" onclick="fetch('/clicked/archive', { method: 'POST' })">Archive</button>
</div>
<div data-testid="row-1"><span>First</span> <button type="button" onclick="fetch('/clicked/delete-1', { method: 'POST' })">Delete</button></div>
<div data-testid="row-2"><span>Second</span> <button type="button" onclick="fetch('/clicked/delete-2', { method: 'POST' })">Delete</button></div>
<button type="button" data-testid="grow" onclick="const b = document.createElement('button'); b.textContent = 'Undo'; document.querySelector('[data-testid=toolbar]').prepend(b)">Grow</button>
<a href="/other" data-testid="other-link">Other page</a>
</body></html>`

const other = '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Other</title></head><body><button type="button">Save</button></body></html>'

// Three empty fields, and a button that moves the last to the front, as an app that sorts its rows does. The second
// button locks the fields, then sorts and unlocks them when the test releases its route, as a loading app does.
const fields = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Fields</title></head>
<body>
<div data-testid="fields"><input data-testid="f-1" aria-label="First"><input data-testid="f-2" aria-label="Second"><input data-testid="f-3" aria-label="Third"></div>
<button type="button" data-testid="sort" onclick="const box = document.querySelector('[data-testid=fields]'); box.prepend(box.lastElementChild)">Sort</button>
<button type="button" data-testid="sort-later" onclick="const box = document.querySelector('[data-testid=fields]'); for (const field of box.children) field.readOnly = true; (async () => { while (await fetch('/sort-permitted').then(response => response.text()) !== 'sort') await new Promise(resolve => setTimeout(resolve, 20)); box.prepend(box.lastElementChild); for (const field of box.children) field.readOnly = false })()">Sort later</button>
</body></html>`

// The pad starts on a whole pixel, as in the driver's point test: WebKit reads a fractional box's offset one less.
const pointer = `<!doctype html><title>Pointer</title>
<button type="button" data-testid="twice" ondblclick="document.querySelector('[data-testid=said]').textContent = 'double-clicked'">Twice</button>
<div data-testid="pad" style="position: absolute; left: 40px; top: 80px; width: 200px; height: 100px; background: #ddd" onclick="document.querySelector('[data-testid=said]').textContent = 'at ' + event.offsetX + ',' + event.offsetY"></div>
<p data-testid="said">nothing yet</p>`

const files = `<!doctype html><title>Files and drag</title>
<label>Report <input type="file" data-testid="report" onchange="document.querySelector('[data-testid=report-name]').textContent = this.files[0]?.name ?? 'none'"></label>
<p data-testid="report-name">none</p>
<input type="file" id="hidden-upload" hidden onchange="document.querySelector('[data-testid=uploaded]').textContent = [...this.files].map((file) => file.name).join(', ')">
<button type="button" data-testid="upload" onclick="document.getElementById('hidden-upload').click()">Upload</button>
<p data-testid="uploaded">none</p>
<div data-testid="card" draggable="true" style="width: 120px; height: 40px; background: #cde">Card</div>
<div data-testid="slot" style="width: 200px; height: 80px; margin-top: 40px; background: #eee" ondragover="event.preventDefault()" ondrop="event.preventDefault(); this.textContent = 'dropped'">Drop here</div>`

const touchPage = `<!doctype html><title>Touch</title>
<button type="button" data-testid="press" ontouchstart="mark('touch')" onmousedown="mark('mouse')">Press</button>
<p data-testid="heard">nothing yet</p>
<script>
  const heard = []
  function mark(kind) {
    if (!heard.includes(kind)) heard.push(kind)
    document.querySelector('[data-testid=heard]').textContent = heard.join(' then ')
  }
</script>`

// No part of ten characters of the value is a word the session could write for another reason.
const apiKey = 'pk-live-9Xc4m27QwRt8LzB'

const secretKeyPage = `<!doctype html><html><head><meta charset="utf-8"><title>Key</title><link rel="icon" href="data:,"></head>
<body style="margin:0;background:rgb(0,0,255)"><input data-testid="key" type="text" style="position:absolute;left:10px;top:10px"
oninput="document.body.style.background = this.value === '' ? 'rgb(0,255,0)' : 'rgb(255,0,0)'"></body></html>`

type Colour = readonly number[]
const isRed = ([red = 0, green = 0, blue = 0]: Colour): boolean => red > green + blue + 80
const isGreen = ([red = 0, green = 0, blue = 0]: Colour): boolean => green > red + blue + 80

// A picture's colour away from the field.
function colourOf(png: Uint8Array): Colour {
  const image = readPng(png)
  const at = (200 * image.width + 300) * 4
  return [...image.data.subarray(at, at + 3)]
}

async function posted(site: { posts(path: string): number }, path: string, count: number): Promise<void> {
  const deadline = performance.now() + 5000
  while (site.posts(path) < count) {
    if (performance.now() > deadline) assert.fail(`${path} was posted ${site.posts(path)} times, expected ${count}`)
    await sleep(20)
  }
}

function clicks(site: { posts(path: string): number }): Record<string, number> {
  return Object.fromEntries(['save', 'cancel', 'archive', 'delete-1', 'delete-2'].map((name) => [name, site.posts(`/clicked/${name}`)]))
}

// The mode a page's frames come in: the route lane B5 chose for the engine and the system.
function captureMode(): CaptureMode {
  return frameRoute(engineName())
}

// An action as an agent's JSON can hold it, outside AgentCommand's type: act reads every action it is given.
function actAsJson(session: AgentSession, action: Record<string, unknown>): Promise<AgentAction> {
  return Reflect.apply(session.act, session, [action])
}

// Waits until the fields stand in `order`, by their test ids, as the page's sort left them.
async function waitForOrder(session: AgentSession, order: readonly string[]): Promise<void> {
  const deadline = performance.now() + 5000
  for (;;) {
    const places = await Promise.all(order.map((id, place) => session.observe({ by: 'css', selector: `[data-testid=fields] > input:nth-child(${place + 1})[data-testid=${id}]` })))
    if (places.every((look) => look.ok && look.look.observation.count === 1)) return
    if (performance.now() > deadline) assert.fail(`the fields did not reach the order ${order.join(', ')}`)
    await sleep(50)
  }
}

async function waitForCount(session: AgentSession, locator: LocatorRecipe, count: number, title?: string): Promise<void> {
  const deadline = performance.now() + 5000
  for (;;) {
    const look = await session.observe(locator)
    const page = title === undefined ? undefined : await session.observePage()
    const titled = title === undefined || (page?.ok === true && page.page.title === title)
    if (look.ok && look.look.observation.count === count && titled) return
    if (performance.now() > deadline) assert.fail(`${JSON.stringify(locator)} did not reach ${count} matches`)
    await sleep(50)
  }
}

// --- Shared-browser agent session & pixel R1 suite (1 browser launch per engine) ---

test('agent sessions: state isolation, pinned references, recipes, frames, checks, and R1 pixel withholding', { timeout: 600_000 }, async (t) => {
  const { host, logFolder } = await agentHost(t, { secrets: { values: { password: { value: TASK_APP_PASSWORD }, apiKey: { value: apiKey } } } })

  async function openSession(sub: TestContext, request: Partial<AgentOpenRequest> & Pick<AgentOpenRequest, 'app' | 'purpose'>): Promise<AgentSession> {
    const session = await openOn(host, request)
    sub.after(async () => {
      if (session.state === 'open') await session.end()
    })
    return session
  }

  await t.test('discovery and reproduction are distinct sessions: saved sign-in reaches only the session the host restores it into', async (sub) => {
    const app = await openApp(sub)
    const answers: unknown[] = []
    const discovery = await openSession(sub, { app: 'owner', purpose: 'discovery', baseUrl: app.url })
    await signIn(discovery, 'owner-a')
    const saved = await discovery.saveState()
    assert.ok(saved.ok, saved.ok ? '' : saved.failure.message)
    assert.equal(saved.state.savedFrom, discovery.sessionId)
    assert.ok(saved.state.storage.cookies.some((cookie) => cookie.name === 'task-app-session'), 'the saved state holds the session cookie')
    assert.ok(saved.state.storage.origins.some((origin) => origin.localStorage.some((item) => item.value === 'owner-a')), 'and the name the page kept')

    // After saving, discovery signs in as someone else: what it does from now on is its own.
    await signIn(discovery, 'owner-b')

    const reproduction = await openSession(sub, { app: 'owner', purpose: 'reproduction', baseUrl: app.url, state: saved.state })
    assert.notEqual(reproduction.sessionId, discovery.sessionId)
    assert.equal(reproduction.restoredFrom, discovery.sessionId)

    // The owner's state never restores into a session of another app or owner.
    for (const [changed, refused] of [[{ app: 'member' }, 'other-app'], [{ owner: 'agent-2' }, 'other-owner']] as const) {
      const borrowed = await host.open({ owner: 'agent-1', app: 'owner', purpose: 'reproduction', target: 'browser', engine: engineName(), baseUrl: app.url, state: saved.state, ...changed })
      assert.ok(!borrowed.ok)
      assert.equal(borrowed.failure.details?.['refused'], refused)
      answers.push(borrowed)
    }
    assertActed(await reproduction.act({ kind: 'goto', url: '/account' }), 'opened the account page')
    await waitForText(reproduction, { by: 'testId', value: 'account' }, 'Signed in as owner-a')
    await waitForText(reproduction, { by: 'testId', value: 'stored-user' }, 'owner-a')

    const fresh = await openSession(sub, { app: 'owner', purpose: 'reproduction', baseUrl: app.url })
    assertActed(await fresh.act({ kind: 'goto', url: '/account' }), 'opened the account page')
    await waitForText(fresh, { by: 'testId', value: 'account' }, 'Signed out')
    await waitForText(fresh, { by: 'testId', value: 'stored-user' }, '')

    // What reproduction does never reaches discovery.
    await signIn(reproduction, 'member-z')
    assertActed(await discovery.act({ kind: 'goto', url: '/account' }), 'discovery opened its account page')
    await waitForText(discovery, { by: 'testId', value: 'account' }, 'Signed in as owner-b')

    // A reference is good only in the session that served its look, both ways, and nothing is sent.
    const discoveryRef = await onlyElement(discovery, { by: 'testId', value: 'tasks-link' })
    const reproductionRef = await onlyElement(reproduction, { by: 'testId', value: 'tasks-link' })
    assert.deepEqual([discoveryRef.sessionId, reproductionRef.sessionId], [discovery.sessionId, reproduction.sessionId])
    for (const [session, ref] of [[reproduction, discoveryRef], [discovery, reproductionRef]] as const) {
      const refused = await session.act({ kind: 'click', ref })
      answers.push(refused)
      assert.ok(!refused.result.ok)
      assert.equal(refused.input, 'not_sent')
      assert.equal(refused.result.failure.details?.['refused'], 'other-session')
    }
    const stillThere = await reproduction.observePage()
    assert.ok(stillThere.ok)
    assert.match(stillThere.page.url ?? '', /\/account$/, 'the refused click opened no page')

    // A look at a password field holding the typed secret gives none of its value, not even the secret's placeholder, and
    // says the value is a password field's (R1, D143).
    assertActed(await fresh.act({ kind: 'goto', url: '/login' }), 'opened the sign-in page')
    assertActed(await fresh.act({ kind: 'fill', ref: await onlyElement(fresh, { by: 'testId', value: 'password' }), value: { secret: 'password' } }), 'typed the password')
    const field = await fresh.observe({ by: 'testId', value: 'password' })
    assert.ok(field.ok)
    assert.deepEqual([field.look.observation.value, field.look.observation.valueWithheld], [null, 'password'])
    answers.push(saved.ok ? { savedFrom: saved.state.savedFrom } : saved, field)
    assert.equal(JSON.stringify(answers).includes(TASK_APP_PASSWORD), false, 'no answer holds the password')
    for (const session of [discovery, reproduction, fresh]) assert.ok((await session.end()).ok)
    assert.deepEqual(filesHolding(logFolder, TASK_APP_PASSWORD), [], 'no browser log holds the password')
  })

  await t.test('a reference acts only on the one element its look listed, with the driver pinning rule asserted', async (sub) => {
    const site = await servePages(sub, { '/': toolbar, '/other': other })
    const session = await openSession(sub, { app: 'web', purpose: 'discovery', baseUrl: site.url })
    assertActed(await session.act({ kind: 'goto', url: '/' }), 'opened the toolbar')
    const look = await session.observe({ by: 'role', role: 'button', within: [{ by: 'testId', value: 'toolbar' }] })
    assert.ok(look.ok)
    assert.deepEqual(look.look.elements.map((element) => element.text), ['Save', 'Cancel', 'Archive'])
    const cancel = look.look.elements[1]
    assert.ok(cancel !== undefined)
    const pinned = await session.act({ kind: 'click', ref: cancel.ref })
    assertActed(pinned, 'the reference reaches its pinned Cancel node')
    await posted(site, '/clicked/cancel', 1)
    assert.deepEqual(clicks(site), { save: 0, cancel: 1, archive: 0, 'delete-1': 0, 'delete-2': 0 })

    const named: LocatorRecipe = { by: 'role', role: 'button', name: 'Cancel', within: [{ by: 'testId', value: 'toolbar' }] }
    const action = await session.act({ kind: 'click', ref: await onlyElement(session, named) })
    assertActed(action, 'clicked the only element its look listed')
    assert.deepEqual(action.locator, { ...named, pick: 0 }, 'the pinned recipe names its exact node')
    await posted(site, '/clicked/cancel', 2)
    assert.deepEqual(clicks(site), { save: 0, cancel: 2, archive: 0, 'delete-1': 0, 'delete-2': 0 })
  })

  await t.test('a reference to one of several elements, twins among them, acts on exactly that node', async (sub) => {
    const site = await servePages(sub, { '/': toolbar, '/other': other })
    const session = await openSession(sub, { app: 'web', purpose: 'discovery', baseUrl: site.url })
    assertActed(await session.act({ kind: 'goto', url: '/' }), 'opened the toolbar')
    const toolbarButtons: LocatorRecipe = { by: 'role', role: 'button', within: [{ by: 'testId', value: 'toolbar' }] }
    const look = await session.observe(toolbarButtons)
    assert.ok(look.ok)
    assert.deepEqual(look.look.elements.map((element) => element.text), ['Save', 'Cancel', 'Archive'])
    const cancel = look.look.elements[1]
    assert.ok(cancel !== undefined)
    const clicked = await session.act({ kind: 'click', ref: cancel.ref })
    assertActed(clicked, 'clicked the second of three')
    assert.deepEqual(clicked.locator, { ...toolbarButtons, pick: 1 }, "the look's locator at the element's place, held to its node")
    await posted(site, '/clicked/cancel', 1)

    // Two buttons that show the same: each reference reaches its own row only.
    const deletes = await session.observe({ by: 'role', role: 'button', name: 'Delete' })
    assert.ok(deletes.ok)
    assert.deepEqual(deletes.look.elements.map((element) => element.text), ['Delete', 'Delete'])
    const [firstRow, secondRow] = deletes.look.elements
    assert.ok(firstRow !== undefined && secondRow !== undefined)
    assertActed(await session.act({ kind: 'click', ref: secondRow.ref }), "clicked the second row's Delete")
    await posted(site, '/clicked/delete-2', 1)
    assert.deepEqual(clicks(site), { save: 0, cancel: 1, archive: 0, 'delete-1': 0, 'delete-2': 1 })
    assertActed(await session.act({ kind: 'click', ref: firstRow.ref }), "clicked the first row's Delete")
    await posted(site, '/clicked/delete-1', 1)
    assert.deepEqual(clicks(site), { save: 0, cancel: 1, archive: 0, 'delete-1': 1, 'delete-2': 1 })
  })

  await t.test('fields that show the same, put in another order, are never typed into through a reference from before', async (sub) => {
    const site = await servePages(sub, { '/fields': fields })
    const session = await openSession(sub, { app: 'web', purpose: 'discovery', baseUrl: site.url })
    // The driver reads the node gone from its place before it sends anything.
    assertActed(await session.act({ kind: 'goto', url: '/fields' }), 'opened the fields')
    const look = await session.observe({ by: 'role', role: 'textbox' })
    assert.ok(look.ok)
    assert.equal(look.look.elements.length, 3)
    const second = look.look.elements[1]
    assert.ok(second !== undefined)
    assertActed(await session.act({ kind: 'click', locator: { by: 'testId', value: 'sort' } }), 'sorted the fields')
    await waitForOrder(session, ['f-3', 'f-1', 'f-2'])
    const typed = await session.act({ kind: 'fill', ref: second.ref, value: 'meant for f-2' })
    assert.ok(!typed.result.ok)
    assert.equal(typed.input, 'not_sent')
    assert.equal(typed.result.failure.details?.['refused'], 'changed')
    for (const field of ['f-1', 'f-2', 'f-3']) {
      const value = await session.observe({ by: 'testId', value: field })
      assert.ok(value.ok)
      assert.equal(value.look.observation.value, '', `${field} holds nothing`)
    }
  })

  await t.test('fields put in another order while an action waits for its field are refused as moved, and nothing is typed', async (sub) => {
    const pages = { '/fields': fields, '/sort-permitted': 'wait' }
    const site = await servePages(sub, pages)
    const session = await openSession(sub, { app: 'web', purpose: 'discovery', baseUrl: site.url })
    assertActed(await session.act({ kind: 'goto', url: '/fields' }), 'opened the fields')
    // The page sorts only after the fill actually finds its field read-only.
    assertActed(await session.act({ kind: 'click', locator: { by: 'testId', value: 'sort-later' } }), 'asked the page to sort later')
    const look = await session.observe({ by: 'role', role: 'textbox' })
    assert.ok(look.ok)
    const second = look.look.elements[1]
    assert.ok(second !== undefined)
    const typing = session.act({ kind: 'fill', ref: second.ref, value: 'meant for f-2' }, { timeoutMs: defaultTimeouts.action })
    // Playwright's own wait for the read-only field is heard by no page script: a fill still unanswered a second after it
    // began, its field read-only all that while, is one that waits for that field.
    const settled = await Promise.race([typing.then(() => true), sleep(1000).then(() => false)]) // long enough for the hand-over's one look
    assert.equal(settled, false, 'the fill ended before it waited for its read-only field')
    pages['/sort-permitted'] = 'sort'
    const typed = await typing
    sub.diagnostic(`the pinned fill answered: ${JSON.stringify(typed)}`)
    // What the pin holds first: nothing reached any field, the pinned one or the one now in its place.
    assert.ok(!typed.result.ok)
    assert.equal(typed.input, 'not_sent')
    await waitForOrder(session, ['f-3', 'f-1', 'f-2'])
    for (const field of ['f-1', 'f-2', 'f-3']) {
      const value = await session.observe({ by: 'testId', value: field })
      assert.ok(value.ok)
      assert.equal(value.look.observation.value, '', `${field} holds nothing`)
    }
    // Then why: the pinned field was moved from the fill's place.
    assert.equal(typed.result.failure.class, 'not_actionable', typed.result.failure.message)
    assert.deepEqual(typed.result.failure.details, { refused: 'moved', inputSent: false }, typed.result.failure.message)
  })

  await t.test('C-024 and C-025: a session clicks twice fast and at a point', async (sub) => {
    const site = await servePages(sub, { '/pointer': pointer })
    const session = await openSession(sub, { app: 'web', purpose: 'discovery', baseUrl: site.url })
    assertActed(await session.act({ kind: 'goto', url: '/pointer' }), 'opened the page')
    assertActed(await session.act({ kind: 'click', locator: { by: 'testId', value: 'twice' }, clickCount: 2, method: 'dblclick' }), 'double-clicked')
    await waitForText(session, { by: 'testId', value: 'said' }, 'double-clicked')
    assertActed(await session.act({ kind: 'click', locator: { by: 'testId', value: 'pad' }, position: { x: 30, y: 20 } }), 'clicked at a point')
    await waitForText(session, { by: 'testId', value: 'said' }, 'at 30,20')
  })

  await t.test('C-111: a session gives an input files by path, gives the picker a click opens its files, and drags, or is refused by name where its driver has none', async (sub) => {
    const site = await servePages(sub, { '/files': files })
    const folder = mkdtempSync(join(tmpdir(), 'retest-agent-files-'))
    sub.after(() => rmSync(folder, { recursive: true, force: true }))
    const report = join(folder, 'quarterly-report.txt')
    writeFileSync(report, 'files-canary-6613 for the session test')
    const session = await openSession(sub, { app: 'web', purpose: 'discovery', baseUrl: site.url })
    assertActed(await session.act({ kind: 'goto', url: '/files' }), 'opened the page')
    const declared = session.page.capabilities.capabilities
    const refusedAs = (answer: Awaited<ReturnType<AgentSession['act']>>, capability: string): void => {
      assert.ok(!answer.result.ok)
      assert.deepEqual([answer.result.failure.class, answer.result.failure.details?.['capability'], answer.input], ['unsupported', capability, 'not_sent'], answer.result.failure.message)
    }

    const input = await onlyElement(session, { by: 'testId', value: 'report' })
    const given = await session.act({ kind: 'setInputFiles', ref: input, files: [report] })
    if (declared.has('setInputFiles')) {
      assertActed(given, 'gave the input a file')
      await waitForText(session, { by: 'testId', value: 'report-name' }, 'quarterly-report.txt')
      assert.ok(given.result.ok && given.result.kind === 'setInputFiles')
      assert.deepEqual(given.result.files?.map((file) => [file.name, file.size]), [['quarterly-report.txt', 38]], 'the answer names the file by its name and size')
    } else refusedAs(given, 'setInputFiles')

    const chosen = await session.act({ kind: 'chooseFiles', locator: { by: 'testId', value: 'upload' }, files: report })
    if (declared.has('filePicker')) {
      assertActed(chosen, 'gave the picker a file')
      await waitForText(session, { by: 'testId', value: 'uploaded' }, 'quarterly-report.txt')
    } else refusedAs(chosen, 'filePicker')

    const card = { by: 'testId', value: 'card' } as const
    const slot = { by: 'testId', value: 'slot' } as const
    const dragged = await session.act({ kind: 'dragTo', ref: await onlyElement(session, card), target: slot })
    if (declared.has('dragTo')) {
      assertActed(dragged, 'dragged the card to the slot')
      await waitForText(session, slot, 'dropped')
    } else refusedAs(dragged, 'dragTo')

    for (const answer of [given, chosen, dragged]) assert.equal(JSON.stringify(answer).includes('files-canary-6613'), false, "no answer holds the file's bytes")
  })

  await t.test('C-111: a session refuses by name to close its page, to compare a screenshot, and to use an inbox value', async (sub) => {
    const site = await servePages(sub, { '/files': files })
    const session = await openSession(sub, { app: 'web', purpose: 'discovery', baseUrl: site.url })
    assertActed(await session.act({ kind: 'goto', url: '/files' }), 'opened the page')
    for (const [action, refused, words] of [
      [{ kind: 'close' }, 'close', /does not close its page: the page stays open for its lease/],
      [{ kind: 'observeScreenshot', name: 'files' }, 'observeScreenshot', /does not compare screenshots/],
    ] as const) {
      const answer = await actAsJson(session, action)
      assert.ok(!answer.result.ok)
      assert.deepEqual([answer.result.failure.class, answer.result.failure.details?.['refused'], answer.input], ['unsupported', refused, 'not_sent'])
      assert.match(answer.result.failure.message, words)
    }
    const code = await actAsJson(session, { kind: 'fill', locator: { by: 'testId', value: 'report' }, value: { inbox: 'web', message: 'm1', code: 1 } })
    const link = await actAsJson(session, { kind: 'goto', url: { inbox: 'web', message: 'm1', link: 1 } })
    for (const [answer, words] of [[code, /holds no inbox, so Retest typed no code from one/], [link, /holds no inbox, so Retest opened no link from one/]] as const) {
      assert.ok(!answer.result.ok)
      assert.deepEqual([answer.result.failure.class, answer.input], ['unsupported', 'not_sent'])
      assert.match(answer.result.failure.message, words)
    }
    assert.equal(session.state, 'open', 'the page is still open')
  })

  await t.test('a stale reference is refused and sends nothing: another document, a changed list, an expired look', async (sub) => {
    const site = await servePages(sub, { '/': toolbar, '/other': other })
    const session = await openSession(sub, { app: 'web', purpose: 'discovery', baseUrl: site.url })
    assertActed(await session.act({ kind: 'goto', url: '/' }), 'opened the toolbar')
    const buttons: LocatorRecipe = { by: 'role', role: 'button', within: [{ by: 'testId', value: 'toolbar' }] }

    // A changed list: a button appears at the start of the toolbar, so the look's places name other buttons now.
    const before = await session.observe(buttons)
    assert.ok(before.ok)
    assertActed(await session.act({ kind: 'click', locator: { by: 'testId', value: 'grow' } }), 'grew the toolbar')
    await waitForCount(session, buttons, 4)
    const save = before.look.elements[0]
    assert.ok(save !== undefined)
    const changed = await session.act({ kind: 'click', ref: save.ref })
    assert.ok(!changed.result.ok)
    assert.deepEqual([changed.input, changed.result.failure.details?.['refused']], ['not_sent', 'changed'])
    assert.match(changed.result.failure.message, /has changed \(it saw 3 matches and the page now has 4\)\. Look again\.$/)

    // An expired look: a session keeps its last looks only.
    const first = await session.observe(buttons)
    assert.ok(first.ok)
    for (let look = 0; look < keptLooks; look++) assert.ok((await session.observe(buttons)).ok)
    const expiredRef = first.look.elements[1]
    assert.ok(expiredRef !== undefined)
    const expired = await session.act({ kind: 'click', ref: expiredRef.ref })
    assert.ok(!expired.result.ok)
    assert.deepEqual([expired.input, expired.result.failure.details?.['refused']], ['not_sent', 'expired'])

    // Another document: the page moves on, and every look of the one before is stale, even where the new page shows the same.
    const current = await session.observe({ by: 'role', role: 'button', name: 'Save' })
    assert.ok(current.ok)
    assertActed(await session.act({ kind: 'click', locator: { by: 'testId', value: 'other-link' } }), 'followed the link')
    await waitForCount(session, { by: 'role', role: 'button', name: 'Save' }, 1, 'Other')
    const moved = current.look.elements[0]
    assert.ok(moved !== undefined)
    const stale = await session.act({ kind: 'click', ref: moved.ref })
    assert.ok(!stale.result.ok)
    assert.deepEqual([stale.input, stale.result.failure.details?.['refused']], ['not_sent', 'new-document'])
    assert.deepEqual(clicks(site), { save: 0, cancel: 0, archive: 0, 'delete-1': 0, 'delete-2': 0 }, 'no refused reference clicked anything')
  })

  await t.test('a reference becomes a durable recipe only when one read proves the recipe finds its element', async (sub) => {
    const site = await servePages(sub, { '/': toolbar, '/other': other })
    const session = await openSession(sub, { app: 'web', purpose: 'discovery', baseUrl: site.url })
    assertActed(await session.act({ kind: 'goto', url: '/' }), 'opened the toolbar')
    const look = await session.observe({ by: 'role', role: 'button' })
    assert.ok(look.ok)
    assert.deepEqual(look.look.elements.map((element) => element.text), ['Save', 'Cancel', 'Archive', 'Delete', 'Delete', 'Grow'])
    const [save, , archive, firstDelete] = look.look.elements
    assert.ok(save !== undefined && archive !== undefined && firstDelete !== undefined)

    // A recipe other than the look's own locator: the driver compares the node each finds, and each of these finds the
    // referenced node.
    const others: [ElementRef, LocatorRecipe][] = [
      [archive.ref, { by: 'testId', value: 'archive' }],
      [save.ref, { by: 'role', role: 'button', name: 'Save' }],
      [firstDelete.ref, { by: 'role', role: 'button', name: 'Delete', within: [{ by: 'testId', value: 'row-1' }] }],
    ]
    for (const [ref, locator] of others) {
      const recipe = await session.recipe(ref, locator)
      assert.ok(recipe.ok, recipe.ok ? '' : recipe.failure.message)
      assert.deepEqual(recipe.locator, locator)
    }
    // The second row's Delete shows what the first row's does, and is another node.
    const twin = await session.recipe(firstDelete.ref, { by: 'role', role: 'button', name: 'Delete', within: [{ by: 'testId', value: 'row-2' }] })
    assert.ok(!twin.ok)
    assert.equal(twin.failure.details?.['refused'], 'other-element', twin.failure.message)
    const placed = await session.recipe(save.ref, { by: 'role', role: 'button', pick: 0 })
    assert.ok(!placed.ok)
    assert.equal(placed.failure.details?.['refused'], 'placed')

    // The look's own locator is proven only when that read finds one element: two Delete buttons are no recipe.
    const deletes: LocatorRecipe = { by: 'role', role: 'button', name: 'Delete' }
    const both = await session.observe(deletes)
    assert.ok(both.ok)
    const firstOfTwo = both.look.elements[0]
    assert.ok(firstOfTwo !== undefined)
    const twins = await session.recipe(firstOfTwo.ref, deletes)
    assert.ok(!twins.ok)
    assert.equal(twins.failure.class, 'ambiguous')

    // The second row's Delete, as a recipe: the row's button in a look that lists it alone, named by that look's locator.
    // Naming the first row's Delete instead, which shows the same text, is refused.
    const rowDelete: LocatorRecipe = { by: 'role', role: 'button', name: 'Delete', within: [{ by: 'testId', value: 'row-2' }] }
    const ref = await onlyElement(session, rowDelete)
    const wrongRow = await session.recipe(ref, { by: 'role', role: 'button', name: 'Delete', within: [{ by: 'testId', value: 'row-1' }] })
    assert.ok(!wrongRow.ok)
    assert.equal(wrongRow.failure.details?.['refused'], 'other-element')
    const scoped = await session.recipe(ref, rowDelete)
    assert.ok(scoped.ok, scoped.ok ? '' : scoped.failure.message)
    assert.deepEqual(scoped.locator, rowDelete)
    assertActed(await session.act({ kind: 'click', locator: scoped.locator }), 'clicked through the durable recipe')
    await posted(site, '/clicked/delete-2', 1)
    assert.deepEqual(clicks(site), { save: 0, cancel: 0, archive: 0, 'delete-1': 0, 'delete-2': 1 })
  })

  await t.test('a frame of the page is the PNG the driver gave, with the session', async (sub) => {
    const site = await servePages(sub, { '/': toolbar, '/other': other })
    const session = await openSession(sub, { app: 'web', purpose: 'discovery', baseUrl: site.url, viewport: { width: 640, height: 400 } })
    assertActed(await session.act({ kind: 'goto', url: '/' }), 'opened the toolbar')
    const framed = await session.frame()
    assert.ok(framed.ok, framed.ok ? '' : framed.failure.message)
    assert.deepEqual([...framed.frame.bytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    assert.equal(framed.frame.sessionId, session.sessionId)
  })

  await t.test("the browser frame source carries the session's identity and keeps its frames encoded in its exact capture mode", async (sub) => {
    const site = await servePages(sub, { '/': toolbar, '/other': other })
    const session = await openSession(sub, { app: 'web', purpose: 'discovery', baseUrl: site.url })
    assertActed(await session.act({ kind: 'goto', url: '/' }), 'opened the toolbar')
    const granted = session.frameSource()
    assert.ok(granted.ok, granted.ok ? '' : granted.failure.message)
    const frames: CapturedFrame[] = []
    const started = await granted.source.start({ fps: 5, clock: () => Math.round(performance.now() * 1000), deliver: (frame) => frames.push(frame), ended: () => undefined, timeoutMs: defaultTimeouts.setup })
    assert.deepEqual(started, { ok: true, mode: captureMode() })
    assertActed(await session.act({ kind: 'click', locator: { by: 'testId', value: 'grow' } }), 'changed the page')
    const deadline = performance.now() + 5000
    while (frames.length === 0 && performance.now() < deadline) await sleep(50)
    await granted.source.stop(defaultTimeouts.cleanup)
    const [frame] = frames
    assert.ok(frame !== undefined, 'the source handed over a frame')
    assert.deepEqual(frame.identity, { testId: 'discovery', attemptId: session.identity.owner.attemptId, app: 'web', sessionId: session.sessionId })
    // Every frame of the Playwright driver is a JPEG, from its stream or its screenshots.
    assert.equal(frame.format, 'jpeg')
    assert.deepEqual([...frame.bytes.subarray(0, 3)], [0xff, 0xd8, 0xff], 'a JPEG as the browser encoded it')
  })

  await t.test('ending a session stops its granted frame source and refuses another source', async (sub) => {
    const site = await servePages(sub, { '/': toolbar, '/other': other })
    const session = await openSession(sub, { app: 'web', purpose: 'discovery', baseUrl: site.url })
    assertActed(await session.act({ kind: 'goto', url: '/' }), 'opened the toolbar')
    const granted = session.frameSource()
    assert.ok(granted.ok, granted.ok ? '' : granted.failure.message)
    let delivered = 0
    assert.deepEqual(await granted.source.start({ fps: 5, clock: () => Math.round(performance.now() * 1000), deliver: () => { delivered += 1 }, ended: () => undefined, timeoutMs: defaultTimeouts.setup }),
      { ok: true, mode: captureMode() })
    const deadline = performance.now() + 5000
    while (delivered === 0 && performance.now() < deadline) await sleep(20)
    assert.ok(delivered > 0, 'the source actually captured this session')
    assert.ok((await session.end()).ok)
    const final = delivered
    await sleep(250)
    assert.equal(delivered, final, 'ending the session leaves no subsequent delivery')
    assert.equal((await granted.source.stop(defaultTimeouts.cleanup)).delivered, final)
    const refused = session.frameSource()
    assert.ok(!refused.ok)
    assert.equal(refused.failure.class, 'usage')
  })

  await t.test('a required check has one identity in every session that runs it', async (sub) => {
    const app = await openApp(sub)
    const signedIn = { kind: 'text', id: 'signed-in-as-owner', text: 'Signed in as owner-a' } as const
    const requirement = { version: 'sessions-v1' }
    const discovery = await openSession(sub, { app: 'owner', purpose: 'discovery', baseUrl: app.url })
    await signIn(discovery, 'owner-a')
    const saved = await discovery.saveState()
    assert.ok(saved.ok)
    const reproduction = await openSession(sub, { app: 'owner', purpose: 'reproduction', baseUrl: app.url, state: saved.state })
    assertActed(await reproduction.act({ kind: 'goto', url: '/account' }), 'opened the account page')
    const results = []
    for (const session of [discovery, reproduction] satisfies AgentSession[]) {
      const checked = await session.check(signedIn, requirement)
      assert.ok(checked.ok, checked.ok ? '' : checked.failure.message)
      results.push(checked.check)
    }
    const [first, second] = results
    assert.ok(first !== undefined && second !== undefined)
    assert.deepEqual([first.status, second.status], ['passed', 'passed'])
    assert.deepEqual(first.identity, second.identity)
    assert.equal(first.identity.version, 'sessions-v1')
    assert.match(first.identity.sha256, /^[0-9a-f]{64}$/)
    assert.deepEqual([first.sessionId, second.sessionId], [discovery.sessionId, reproduction.sessionId])

    // Frozen, the requirement refuses a changed check by name, in any session.
    const frozen = { version: 'sessions-v1', checks: { [first.identity.id]: first.identity.sha256 } }
    const changed = await reproduction.check({ ...signedIn, text: 'Signed in as owner-b' }, frozen)
    assert.ok(!changed.ok)
    assert.match(changed.failure.message, /changed since the requirement "sessions-v1" froze it/)
    const failing = await reproduction.check({ kind: 'text', id: 'signed-in-as-member', text: 'Signed in as member-b', timeoutMs: 2000 }, requirement)
    assert.ok(failing.ok)
    assert.equal(failing.check.status, 'failed')
    assert.equal(failing.check.failure?.class, 'host_check_failed', failing.check.failure?.message)
    assert.equal(failing.check.failure?.details?.['checkId'], 'signed-in-as-member')
  })

  await t.test('a frame taken while a field shows a typed secret is refused under R1, the live source hands none on, and both come back once the field is empty', { timeout: 120_000 }, async (sub) => {
    const site = await servePages(sub, { '/': secretKeyPage })
    const session = await openSession(sub, { app: 'web', purpose: 'discovery', baseUrl: site.url, viewport: { width: 640, height: 400 } })
    assertActed(await session.act({ kind: 'goto', url: '/' }), 'opened the page')
    const granted = session.frameSource()
    assert.ok(granted.ok, granted.ok ? '' : granted.failure.message)
    const clock = (): number => Math.round(performance.now() * 1000)
    const frames: CapturedFrame[] = []
    const started = await granted.source.start({ fps: 10, clock, deliver: (frame) => frames.push(frame), ended: () => undefined, timeoutMs: defaultTimeouts.setup })
    assert.ok(started.ok, started.ok ? '' : started.reason)
    const before = await session.frame()
    assert.ok(before.ok, before.ok ? '' : before.failure.message)

    assertActed(await session.act({ kind: 'fill', locator: { by: 'testId', value: 'key' }, value: { secret: 'apiKey' } }), 'typed the key')
    const typedUs = clock()
    const during = await session.frame()
    await sleep(1500) // the page stays red with the key in its field
    const heldUs = clock()
    assert.ok(!during.ok, 'no frame is handed over while the field shows the key')
    assert.equal(during.failure.details?.['rule'], 'R1')
    assert.match(during.failure.message, /^Refused: R1 secret-stays-out\n/)
    assert.equal(during.failure.message.includes(apiKey), false)
    const inside = frames.filter((frame) => frame.timestampUs > typedUs && frame.timestampUs < heldUs)
    assert.deepEqual(inside.map((frame) => frame.timestampUs), [], 'no live frame arrived while the field showed the key')

    assertActed(await session.act({ kind: 'fill', locator: { by: 'testId', value: 'key' }, value: '' }), 'emptied the field')
    const emptiedUs = clock()
    const deadline = performance.now() + 10_000
    while (!frames.some((frame) => frame.timestampUs > emptiedUs) && performance.now() < deadline) await sleep(50) // the source is read again for a frame it has yet to send
    assert.ok(frames.some((frame) => frame.timestampUs > emptiedUs), 'live frames come again once the field is empty')
    const after = await session.frame()
    assert.ok(after.ok, after.ok ? '' : after.failure.message)
    assert.ok(isGreen(colourOf(after.frame.bytes)), `the frame shows the emptied page: ${JSON.stringify(colourOf(after.frame.bytes))}`)
    assert.equal(isRed(colourOf(after.frame.bytes)), false)
    await granted.source.stop(defaultTimeouts.cleanup)
  })
})

// The browser a launcher started, every page of it opened with a touch screen, as a device target's pages are.
function withTouch(browser: OwnedBrowser): OwnedBrowser {
  const touch = { viewport: { width: 800, height: 600 }, deviceScaleFactor: 1, touch: true, isMobile: false }
  return new Proxy(browser, {
    get(target, name) {
      if (name === 'newPage') return (options: NewPageOptions, timeoutMs: number) => target.newPage({ ...options, emulation: touch }, timeoutMs)
      const value: unknown = Reflect.get(target, name, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

test("a click by a look's reference on a page with a touch screen is heard as a touch, as a test's click is (review 3, finding 13)", async (t) => {
  const site = await servePages(t, { '/touch': touchPage })
  const engine = engineUnderTest()
  const touchLaunch: AgentLauncher = async (launchOptions, timeoutMs) => withTouch(await engine.launch(launchOptions, timeoutMs))
  const launchers: AgentLaunchers = { [engine.name]: touchLaunch }
  const { host } = await agentHost(t)
  withStandInBrowsers(host, launchers)
  const session = await openOn(host, { app: 'web', purpose: 'discovery', baseUrl: site.url })
  assertActed(await session.act({ kind: 'goto', url: '/touch' }), 'opened the page')
  const pressed = await session.act({ kind: 'click', ref: await onlyElement(session, { by: 'testId', value: 'press' }) })
  assertActed(pressed, 'pressed the button by its reference')
  const heard = { by: 'testId', value: 'heard' } as const
  for (const deadline = performance.now() + 10_000; ; await sleep(100)) { // polls the page as waitForText does, up to ten seconds
    const observed = await session.observe(heard)
    const text = observed.ok ? (observed.look.observation.text ?? '') : ''
    if (text.startsWith('touch')) break
    assert.ok(performance.now() < deadline, `the page heard a touch first, not ${JSON.stringify(text)}`)
  }
})

// --- Agent capacity, lease, hold, stop, lost browser & shared budget (agent-capacity) ---

// Opens the page that holds `name` at the task app for as long as the session's context lives.
async function hold(session: AgentSession, name: string): Promise<void> {
  assertActed(await session.act({ kind: 'goto', url: `/shared/holding?name=${name}&ms=20000` }), `${session.app} opened the holding page`)
}

async function holdersReach(url: string, name: string, current: number, timeoutMs = 10_000): Promise<void> {
  const deadline = performance.now() + timeoutMs
  for (;;) {
    const seen = await holders(url, name)
    if (seen.current === current) return
    if (performance.now() > deadline) assert.fail(`the app saw ${seen.current} holders of ${name}, expected ${current}`)
    await sleep(50)
  }
}

test('owner and host limits hold across sessions on a real browser, and an ended session lets the next one in', async (t) => {
  const app = await openApp(t)
  const budget = new SessionBudget({ perOwner: 2, host: 3 })
  const { host } = await agentHost(t, { budget })
  const first = await openOn(host, { app: 'one', purpose: 'discovery', baseUrl: app.url })
  const second = await openOn(host, { app: 'two', purpose: 'discovery', baseUrl: app.url })
  await Promise.all([hold(first, 'limits'), hold(second, 'limits')])
  await holdersReach(app.url, 'limits', 2)

  const third = await host.open({ owner: 'agent-1', app: 'three', purpose: 'discovery', target: 'browser', engine: engineName(), baseUrl: app.url, waitMs: 300 })
  assert.ok(!third.ok)
  assert.match(third.failure.message, /^Not run: 1 session for "agent-1" did not come free within 300 ms\. When it gave up, "agent-1" held 2 of 2 and the host 2 of 3\.$/)

  const otherAgent = await openOn(host, { owner: 'agent-2', app: 'one', purpose: 'discovery', baseUrl: app.url })
  await hold(otherAgent, 'limits')
  await holdersReach(app.url, 'limits', 3)
  const full = await host.open({ owner: 'agent-2', app: 'two', purpose: 'discovery', target: 'browser', engine: engineName(), baseUrl: app.url, waitMs: 300 })
  assert.ok(!full.ok)
  assert.match(full.failure.message, /"agent-2" held 1 of 2 and the host 3 of 3\.$/)
  // The refusal names agent-2's own session and only counts agent-1's two.
  assert.equal(full.failure.details?.['heldBy'], otherAgent.sessionId)
  assert.equal(full.failure.details?.['heldByOthers'], 2)
  assert.doesNotMatch(JSON.stringify(full.failure), new RegExp(`${first.sessionId}|${second.sessionId}`))

  const waiting = host.open({ owner: 'agent-2', app: 'two', purpose: 'discovery', target: 'browser', engine: engineName(), baseUrl: app.url, waitMs: 30_000 })
  assert.ok((await first.end()).ok)
  await holdersReach(app.url, 'limits', 2)
  const next = await waiting
  assert.ok(next.ok, next.ok ? '' : next.failure.message)
  await hold(next.session, 'limits')
  await holdersReach(app.url, 'limits', 3)
  const counted = await holders(app.url, 'limits')
  assert.ok(counted.most <= 3, `the app saw ${counted.most} contexts hold at once, at most the host's 3`)
  assert.ok(budget.peak().host <= 3 && (budget.peak().owners.get('agent-1') ?? 0) <= 2)
})

test('a session that held its browser for its whole hold is ended: its context closes and its session comes back', async (t) => {
  const app = await openApp(t)
  const budget = new SessionBudget({ perOwner: 1, host: 1 })
  const { host } = await agentHost(t, { budget })
  const session = await openOn(host, { app: 'one', purpose: 'discovery', baseUrl: app.url, holdMs: 3000 })
  await hold(session, 'hold-ran-out')
  await holdersReach(app.url, 'hold-ran-out', 1)
  const ended = await session.ended
  assert.equal(ended.ok, true)
  assert.equal(ended.ending.kind, 'held_too_long')
  assert.equal(ended.ending.sessions, 'returned')
  await holdersReach(app.url, 'hold-ran-out', 0)
  assert.equal(budget.snapshot().host, 0)
  const after = await session.act({ kind: 'goto', url: '/account' })
  assert.ok(!after.result.ok)
  assert.equal(after.result.failure.class, 'timeout')
  assert.equal(after.input, 'not_sent')
  const next = await host.open({ owner: 'agent-1', app: 'two', purpose: 'discovery', target: 'browser', engine: engineName(), baseUrl: app.url, waitMs: defaultTimeouts.setup })
  assert.ok(next.ok, 'the session came back to the budget')
})

test('a session whose caller goes silent for its whole lease is ended: its context closes and its session comes back', async (t) => {
  const app = await openApp(t)
  const budget = new SessionBudget({ perOwner: 1, host: 1 })
  const { host } = await agentHost(t, { budget, timeouts: { setup: defaultTimeouts.setup, action: defaultTimeouts.action, navigation: defaultTimeouts.navigation, assertion: defaultTimeouts.assertion, cleanup: defaultTimeouts.cleanup, lease: 2000 } })
  const session = await openOn(host, { app: 'one', purpose: 'discovery', baseUrl: app.url })
  await hold(session, 'caller-silent')
  await holdersReach(app.url, 'caller-silent', 1)
  const ended = await session.ended
  assert.equal(ended.ok, true)
  assert.equal(ended.ending.kind, 'caller_silent')
  assert.equal(ended.ending.reason?.class, 'timeout')
  assert.deepEqual(ended.ending.reason?.details, { leaseMs: 2000 })
  assert.equal(ended.ending.sessions, 'returned')
  await holdersReach(app.url, 'caller-silent', 0)
  assert.equal(budget.snapshot().host, 0)
  const next = await host.open({ owner: 'agent-1', app: 'two', purpose: 'discovery', target: 'browser', engine: engineName(), baseUrl: app.url, waitMs: defaultTimeouts.setup })
  assert.ok(next.ok, 'the session came back to the budget')
})

test('stopping the host stops an action waiting on the page, ends its session and gives everything back', async (t) => {
  const app = await openApp(t)
  const budget = new SessionBudget({ perOwner: 2, host: 2 })
  const { host } = await agentHost(t, { budget })
  const session = await openOn(host, { app: 'one', purpose: 'discovery', baseUrl: app.url })
  await hold(session, 'stopped')
  await holdersReach(app.url, 'stopped', 1)
  const startedAt = performance.now()
  const waiting = session.act({ kind: 'click', locator: { by: 'testId', value: 'never-there' } }, { timeoutMs: 20_000 })
  await sleep(300)
  host.stop({ class: 'interrupted', message: 'The worker stopped.' })
  const action = await waiting
  assert.ok(performance.now() - startedAt < 5000, 'the stop ended the wait')
  assert.ok(!action.result.ok)
  assert.equal(action.result.failure.class, 'interrupted')
  assert.equal(action.input, 'not_sent')
  const ended = await session.ended
  assert.equal(ended.ending.kind, 'stopped')
  await holdersReach(app.url, 'stopped', 0)
  assert.equal(budget.snapshot().host, 0)
})

// A process's command line: from ps on macOS and Linux; on Windows, which has no ps, from its process list, as
// browser-harness.ts reads a browser's profile there.
function commandLineOf(pid: number): string {
  if (process.platform !== 'win32') return execFileSync('ps', ['-p', String(pid), '-o', 'args='], { encoding: 'utf8' })
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`], { encoding: 'utf8', windowsHide: true })
}

// Waits until no browser profile is left in `folder` but the host's own log folder.
async function profilesGone(folder: string, timeoutMs: number): Promise<void> {
  const deadline = performance.now() + timeoutMs
  for (;;) {
    const left = retestEntriesIn(folder).filter((name) => !name.startsWith('retest-agent-test-'))
    if (left.length === 0) return
    if (performance.now() > deadline) assert.fail(`the lost browser's profile was still there after ${timeoutMs} ms: ${left.join(', ')}`)
    await sleep(100)
  }
}

test('a lost browser ends its sessions as lost and gives their sessions back; the next session gets a new browser', async (t) => {
  const app = await openApp(t)
  // The browsers of this case keep their profiles in a folder of its own, so what a lost browser left can be looked for.
  const tmp = await scratchFolder(t, 'retest-agent-lost-')
  const before = process.env['TMPDIR']
  process.env['TMPDIR'] = tmp
  t.after(() => {
    if (before === undefined) delete process.env['TMPDIR']
    else process.env['TMPDIR'] = before
  })
  const budget = new SessionBudget({ perOwner: 2, host: 2 })
  const { host } = await agentHost(t, { budget })
  const session = await openOn(host, { app: 'one', purpose: 'discovery', baseUrl: app.url })
  await hold(session, 'lost')
  await holdersReach(app.url, 'lost', 1)
  const [pid] = session.runtime.processIds
  assert.ok(pid !== undefined)
  const command = commandLineOf(pid)
  assert.ok(command.includes(session.runtime.executablePath), `pid ${pid} runs ${session.runtime.executablePath}, the browser this host started: ${command}`)
  // The browser is lost as the driver's own tests lose it: its whole process group.
  endGroup(pid)
  const ended = await session.ended
  assert.equal(ended.ending.kind, 'lost')
  assert.equal(ended.ending.reason?.class, 'session_lost')
  assert.equal(budget.snapshot().host, 0)
  await holdersReach(app.url, 'lost', 0)
  // The host closes the lost browser at once, through its driver's close, which removes its profile, while the host
  // itself stays open.
  await profilesGone(tmp, 10_000)
  const next = await openOn(host, { app: 'two', purpose: 'reproduction', baseUrl: app.url })
  assert.notDeepEqual(next.runtime.processIds, session.runtime.processIds)
  assertActed(await next.act({ kind: 'goto', url: '/account' }), 'the new browser opened a page')
  assert.deepEqual(await host.close(), { ok: true })
  const left = retestEntriesIn(tmp).filter((name) => !name.startsWith('retest-agent-test-'))
  assert.deepEqual(left, [], 'neither the lost browser nor the new one left a profile behind')
})

type HostedRun = { events: RetestEvent[]; result: RunResult | undefined }

// Runs a host program of the test's own, in its own process group and temporary folder, and reads each run it wrote.
// Every browser and test process it started must be gone once it ends, its agent host's browsers among them, and
// nothing of Retest's may be left in its temporary folder.
async function runProgram(t: TestContext, root: string, runs: readonly string[], env: Readonly<Record<string, string>>): Promise<{ code: number | null; stdout: string; stderr: string; runs: Record<string, HostedRun> }> {
  const folder = await scratchFolder(t, 'retest-agent-hosted-')
  const retest = await RetestProcess.start(t, { cwd: root, command: [process.execPath, '--conditions=retest-source', 'host.ts'], args: [folder], env })
  const exit = await retest.exited
  const written: Record<string, HostedRun> = {}
  for (const name of runs) {
    const output = join(folder, name)
    const events = existsSync(join(output, eventsFile)) ? readEvents(readFileSync(join(output, eventsFile), 'utf8')) : []
    assertJudged(events)
    written[name] = { events, result: existsSync(join(output, resultFile)) ? readResult(readFileSync(join(output, resultFile), 'utf8')) : undefined }
  }
  await assertReleased(retest, Object.values(written).flatMap((run) => run.events))
  return { code: exit.code, stdout: retest.stdout, stderr: retest.stderr, runs: written }
}

// A host program: one budget with room for one session, an agent host and a test run that both draw on it.
// It imports the agent API by the package's own `./agent` subpath, as a program that depends on Retest does.
function sharedBudgetProgram(input: { appUrl: string; config: string; file: string; target: string; engine: string }): string {
  return `import { chrome, chromium, defineConfig } from '@rehearsal-labs/retest'
import { AgentHost } from '@rehearsal-labs/retest/agent'
import { resolveSecrets, runFiles, SessionBudget, validateConfig } from '@rehearsal-labs/retest/runner'
import { join } from 'node:path'

const folder = process.argv.at(-1) ?? ''
const loaded = validateConfig(defineConfig(${input.config}), join(process.cwd(), 'host.config.ts'))
if (!loaded.ok) throw new Error(loaded.failure.message)
const secrets = resolveSecrets(loaded.config, {})
if (!secrets.ok) throw new Error(secrets.failure.message)
const budget = new SessionBudget({ perOwner: 1, host: 1 })
const check = { kind: 'text', id: 'sign-in-shown', text: 'User name' }
const timeouts = ${JSON.stringify(defaultTimeouts)}
const run = (output, waitMs) => runFiles({
  files: [${JSON.stringify(input.file)}], rootDir: process.cwd(), apps: { kind: 'config', config: loaded.config, secrets: secrets.secrets }, timeouts,
  outputDir: join(folder, output), headless: true, signal: new AbortController().signal, lastRunFile: false,
  sessions: { owner: 'worker-1', budget, waitMs }, hostChecks: { ${JSON.stringify(input.file)}: [check] }, requirement: { version: 'shared-v1' },
}, [])
const host = new AgentHost({ targets: { browser: ${input.target} }, budget, logFolder: folder })
const agent = await host.open({ owner: 'agent-1', app: 'web', purpose: 'discovery', target: 'browser', engine: ${JSON.stringify(input.engine)}, baseUrl: ${JSON.stringify(input.appUrl)} })
if (!agent.ok) throw new Error(agent.failure.message)
const blocked = await run('blocked', 1500)
await agent.session.end()
// While the test run holds the host's one session, an agent session waits for it and does not open.
let settled = false
const testing = run('ran', 30000).finally(() => { settled = true })
while (!settled && budget.snapshot().host === 0) await new Promise((resolve) => setTimeout(resolve, 10))
const during = settled ? 'the run ended before its session was seen' : await host.open({ owner: 'agent-1', app: 'web', purpose: 'reproduction', target: 'browser', engine: ${JSON.stringify(input.engine)}, baseUrl: ${JSON.stringify(input.appUrl)}, waitMs: 300 })
const ran = await testing
const again = await host.open({ owner: 'agent-1', app: 'web', purpose: 'reproduction', target: 'browser', engine: ${JSON.stringify(input.engine)}, baseUrl: ${JSON.stringify(input.appUrl)}, waitMs: 30000 })
if (!again.ok) throw new Error(again.failure.message)
const opened = await again.session.act({ kind: 'goto', url: '/login' })
const checked = await again.session.check(check, { version: 'shared-v1' })
const pids = again.session.runtime.processIds
await again.session.end()
const closed = await host.close()
console.log(JSON.stringify({ blocked: blocked.exitCode, ran: ran.exitCode, opened: opened.result.ok, check: checked.ok ? { status: checked.check.status, identity: checked.check.identity } : checked.failure.message, peak: budget.peak().host, after: budget.snapshot().host, closed: closed.ok, pids, during: typeof during === 'string' ? during : during.ok ? 'opened' : { message: during.failure.message, heldByOthers: during.failure.details?.heldByOthers } }))
`
}

test('agent sessions and a test run draw on one budget, and a required check has one identity in both', async (t) => {
  const app = await openApp(t)
  const engine = engineUnderTest()
  const file = 'tests/sign-in.retest.ts'
  const config = `{ apps: { web: ${engine.target(`baseUrl: ${JSON.stringify(app.url)}`)} } }`
  const tests = `import { expect, test } from '@rehearsal-labs/retest'

test('the sign-in page asks for a user name', async ({ page }) => {
  await page.goto('/login')
  await expect(page.getByTestId('user')).toBeVisible()
  // Holds the host's one session well past the agent's 300 ms wait, so that open is refused for want of it and can
  // never be granted as this test ends.
  await new Promise((resolve) => setTimeout(resolve, 1500))
})
`
  const target = JSON.stringify(await agentTarget())
  const root = await writeProject(t, { 'package.json': '{ "type": "module" }\n', 'host.ts': sharedBudgetProgram({ appUrl: app.url, config, file, target, engine: engine.name }), [file]: tests })
  const hosted = await runProgram(t, root, ['blocked', 'ran'], engine.environment)
  assert.equal(hosted.code, 0, hosted.stderr)
  const printed: unknown = JSON.parse(hosted.stdout.trim().split('\n').at(-1) ?? '{}')
  assert.ok(typeof printed === 'object' && printed !== null)
  const { blocked, ran, opened, check, peak, after, closed, pids, during } = Object.fromEntries(Object.entries(printed))
  assert.deepEqual({ blocked, ran, opened, peak, after, closed }, { blocked: 2, ran: 0, opened: true, peak: 1, after: 0, closed: true })
  assert.deepEqual(during, { message: 'Not run: 1 session for "agent-1" did not come free within 300 ms. When it gave up, "agent-1" held 0 of 1 and the host 1 of 1.', heldByOthers: 1 }, 'while the test held the one session, the agent waited and did not open')

  // While the agent held the host's one session, the test waited for it and did not run.
  const name = 'the sign-in page asks for a user name'
  const refused = resultNamed(hosted.runs['blocked']?.result, name)
  assert.equal(refused.status, 'not_run')
  assert.match(refused.failure?.message ?? '', /^Not run: 1 session for "worker-1" did not come free within 1500 ms\. When it gave up, "worker-1" held 0 of 1 and the host 1 of 1\.$/)

  // Once the agent let go, the test ran, and its recorded check has the identity the agent's session gave the same check.
  const passed = resultNamed(hosted.runs['ran']?.result, name)
  assert.equal(passed.status, 'passed', passed.failure?.message)
  assert.equal(passed.testId, testId(file, name))
  const recorded = passed.execution?.requirement
  assert.ok(recorded !== undefined)
  assert.ok(typeof check === 'object' && check !== null && 'identity' in check && 'status' in check, JSON.stringify(check))
  assert.equal(check.status, 'passed')
  assert.deepEqual(check.identity, { version: recorded.version, ...recorded.checks[0] })
  assert.ok(Array.isArray(pids))
  for (const pid of pids) {
    assert.ok(typeof pid === 'number')
    assert.throws(() => process.kill(pid, 0), 'the agent host closed its browser')
  }
})

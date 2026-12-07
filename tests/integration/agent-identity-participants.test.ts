import type { TestContext } from 'node:test'
import type { AgentOpenRequest } from '../../src/agent/host.ts'
import type { AgentSession } from '../../src/agent/session.ts'
import type { ElementIdentity, OwnedBrowser, OwnedPage } from '../../src/driver/contract.ts'
import type { Observation } from '../../src/protocol/commands.ts'
import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { accountColour } from '../../fixtures/task-app/shared-records.ts'
import { hasElementIdentity } from '../../src/agent/identity.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { SessionBudget } from '../../src/runner/sessions.ts'
import { agentHost, assertActed, engineName, onlyElement, openOn, signIn, waitForText } from './agent-harness.ts'
import { launch, observe, openApp, openPage, servePages } from './browser-harness.ts'
import { pixelAt } from './participants-harness.ts'

// Element identity (`ElementIdentity` in the browser contract) and multi-participant agent sessions on a real browser,
// on the engine tests/integration/engines.ts names (Chrome unless agent-firefox.test.ts or agent-webkit.test.ts imports
// this file).

const rows = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Rows</title></head>
<body>
<div data-testid="toolbar">
<button type="button" data-testid="save" onclick="fetch('/clicked/save', { method: 'POST' })">Save</button>
<button type="button" data-testid="cancel" onclick="fetch('/clicked/cancel', { method: 'POST' })">Cancel</button>
</div>
<div data-testid="row-1"><span>First</span> <button type="button" onclick="fetch('/clicked/delete-1', { method: 'POST' })">Delete</button> <input type="checkbox" aria-label="Done"> <select aria-label="Owner"><option>Ann</option><option>Bob</option></select></div>
<div data-testid="row-2"><span>Second</span> <button type="button" onclick="fetch('/clicked/delete-2', { method: 'POST' })">Delete</button> <input type="checkbox" aria-label="Done"> <select aria-label="Owner"><option>Ann</option><option>Bob</option></select></div>
<div data-testid="fields"><input data-testid="f-1"><input data-testid="f-2"><input data-testid="f-3"></div>
<button type="button" data-testid="sort-later" onclick="const box = document.querySelector('[data-testid=fields]'); for (const field of box.children) field.readOnly = true; (async () => { while (await fetch('/sort-permitted').then(response => response.text()) !== 'sort') await new Promise(resolve => setTimeout(resolve, 20)); box.prepend(box.lastElementChild); for (const field of box.children) field.readOnly = false })()">Sort later</button>
</body></html>`

// Two checkboxes; clicking the second keeps it unchecked and moves it to the front, so the first, already checked, takes
// its place before Retest reads whether the click checked it.
const swapping = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Swapping</title></head>
<body>
<div data-testid="boxes"><label><input type="checkbox" data-testid="box-a" checked> A</label><label><input type="checkbox" data-testid="box-b" onclick="event.preventDefault(); const list = document.querySelector('[data-testid=boxes]'); list.prepend(list.lastElementChild)"> B</label></div>
</body></html>`

const deletes: LocatorRecipe = { by: 'role', role: 'button', name: 'Delete' }
const textboxes: LocatorRecipe = { by: 'css', selector: '[data-testid=fields] > input' }

// On the Playwright driver the fill hands its pinned field to Playwright's own wait, which no page script hears: a fill
// still unanswered a second after it began, its field read-only all that while, is one that waits for that field, since
// it can only end sooner by failing.
async function stillWaiting(typing: Promise<unknown>): Promise<void> {
  const settled = await Promise.race([typing.then(() => true), sleep(1000).then(() => false)]) // long enough for the hand-over's one look
  assert.equal(settled, false, 'The pinned fill ended before it waited for its read-only field.')
}

// The page under test, with the element identity every page of the driver offers.
async function identityPage(t: TestContext, browser: OwnedBrowser, baseUrl: string): Promise<OwnedPage & ElementIdentity> {
  const page = await openPage(t, browser, baseUrl)
  assert.ok(hasElementIdentity(page), `the ${engineName()} page offers element identity`)
  return page
}

async function keysOf(page: ElementIdentity, locators: readonly LocatorRecipe[]): Promise<{ observation: Observation; keys: readonly string[] }[]> {
  const reading = await page.readElements(locators, defaultTimeouts.action)
  assert.ok(reading.ok, reading.ok ? '' : reading.failure.message)
  return [...reading.reads]
}

async function posted(site: { posts(path: string): number }, path: string, count: number): Promise<void> {
  const deadline = performance.now() + 5000
  while (site.posts(path) < count) {
    if (performance.now() > deadline) assert.fail(`${path} was posted ${site.posts(path)} times, expected ${count}`)
    await sleep(20)
  }
}

async function seed(appUrl: string, record: { reference: string; title: string; createdBy: string }): Promise<void> {
  const response = await fetch(new URL('/shared/api/seed', appUrl), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(record) })
  assert.equal(response.status, 201, `seeded ${record.reference}`)
}

// Makes a record on the shared page the way an agent does: each field by the reference its look handed out, and the
// button its look of buttons listed as Create record.
async function makeRecord(session: AgentSession, reference: string, title: string): Promise<void> {
  assertActed(await session.act({ kind: 'goto', url: '/shared' }), 'opened the shared page')
  assertActed(await session.act({ kind: 'fill', ref: await onlyElement(session, { by: 'testId', value: 'record-reference' }), value: reference }), 'typed the reference')
  assertActed(await session.act({ kind: 'fill', ref: await onlyElement(session, { by: 'testId', value: 'record-title' }), value: title }), 'typed the title')
  const buttons = await session.observe({ by: 'role', role: 'button' })
  assert.ok(buttons.ok)
  const create = buttons.look.elements.find((element) => element.text === 'Create record')
  assert.ok(create !== undefined)
  assertActed(await session.act({ kind: 'click', ref: create.ref }), 'clicked Create record')
  await waitForText(session, { by: 'testId', value: 'record-status' }, `Created ${reference}`)
}

// --- Element identity (agent-identity, 1 shared browser) ---

test('element identity on a real page of the engine under test', async (outer) => {
  const browser = await launch(outer)
  await outer.test('a keyed read lists each locator as observe does, all at once, and keys each node alike in every read of its document', async (t) => {
    const site = await servePages(t, { '/': rows })
    const page = await identityPage(t, browser, site.url)
    assert.ok((await page.execute({ kind: 'goto', url: '/' }, defaultTimeouts.navigation)).ok)
    const locators: LocatorRecipe[] = [{ by: 'role', role: 'button', within: [{ by: 'testId', value: 'toolbar' }] }, deletes, { ...deletes, within: [{ by: 'testId', value: 'row-2' }] }]
    const [toolbar, both, second] = await keysOf(page, locators)
    assert.ok(toolbar !== undefined && both !== undefined && second !== undefined)
    for (const [place, locator] of locators.entries()) assert.deepEqual((await keysOf(page, [locator]))[0]?.observation, await observe(page, locator), `read ${place} reads as observe does`)
    assert.deepEqual([toolbar.keys.length, both.keys.length, second.keys.length], [2, 2, 1], 'a key for each element listed')
    assert.equal(new Set([...toolbar.keys, ...both.keys]).size, 4, 'four nodes, four keys, two of them showing the same')
    assert.deepEqual(second.keys, [both.keys[1]], "the second row's Delete has one key in every locator that finds it")
    assert.deepEqual((await keysOf(page, locators)).map((read) => read.keys), [toolbar.keys, both.keys, second.keys], 'a later read keys each node alike')
  })

  await outer.test('an action pinned to one of two twins goes to that node; pinned to the other, it is refused as moved and sends nothing', async (t) => {
    const site = await servePages(t, { '/': rows })
    const page = await identityPage(t, browser, site.url)
    assert.ok((await page.execute({ kind: 'goto', url: '/' }, defaultTimeouts.navigation)).ok)
    const [both] = await keysOf(page, [deletes])
    const [firstKey, secondKey] = both?.keys ?? []
    assert.ok(firstKey !== undefined && secondKey !== undefined)
    const clicked = await page.dispatchTo({ kind: 'click', locator: { ...deletes, pick: 1 } }, secondKey, defaultTimeouts.action)
    assert.ok(clicked.result.ok, clicked.result.ok ? '' : clicked.result.failure.message)
    assert.equal(clicked.input, 'sent')
    await posted(site, '/clicked/delete-2', 1)
    const refused = await page.dispatchTo({ kind: 'click', locator: { ...deletes, pick: 0 } }, secondKey, 5000)
    assert.ok(!refused.result.ok)
    assert.equal(refused.result.failure.class, 'not_actionable', refused.result.failure.message)
    assert.deepEqual(refused.result.failure.details, { refused: 'moved', inputSent: false })
    assert.equal(refused.input, 'not_sent')
    await sleep(300)
    assert.deepEqual([site.posts('/clicked/delete-1'), site.posts('/clicked/delete-2')], [0, 1], 'only the pinned node took a click')
  })

  await outer.test('a pinned check and a pinned select reach their own row of two that show the same', async (t) => {
    const site = await servePages(t, { '/': rows })
    const page = await identityPage(t, browser, site.url)
    assert.ok((await page.execute({ kind: 'goto', url: '/' }, defaultTimeouts.navigation)).ok)
    const boxes: LocatorRecipe = { by: 'css', selector: 'input[type=checkbox]' }
    const owners: LocatorRecipe = { by: 'css', selector: 'select' }
    const [checkKeys, selectKeys] = await keysOf(page, [boxes, owners])
    const checkKey = checkKeys?.keys[1]
    const selectKey = selectKeys?.keys[1]
    assert.ok(checkKey !== undefined && selectKey !== undefined)
    const checked = await page.dispatchTo({ kind: 'check', locator: { ...boxes, pick: 1 } }, checkKey, defaultTimeouts.action)
    assert.ok(checked.result.ok, checked.result.ok ? '' : checked.result.failure.message)
    const selected = await page.dispatchTo({ kind: 'select', locator: { ...owners, pick: 1 }, choices: [{ label: 'Bob' }] }, selectKey, defaultTimeouts.action)
    assert.ok(selected.result.ok, selected.result.ok ? '' : selected.result.failure.message)
    for (const [row, done, owner] of [['row-1', false, 'Ann'], ['row-2', true, 'Bob']] as const) {
      assert.equal((await observe(page, { by: 'css', selector: `[data-testid=${row}] input[type=checkbox]` })).checked, done, `${row} checked`)
      assert.equal((await observe(page, { by: 'css', selector: `[data-testid=${row}] select` })).value, owner, `${row} owner`)
    }
    const wrongBox = await page.dispatchTo({ kind: 'uncheck', locator: { ...boxes, pick: 0 } }, checkKey, 5000)
    assert.deepEqual([wrongBox.input, wrongBox.result.ok ? undefined : wrongBox.result.failure.details?.['refused']], ['not_sent', 'moved'])
  })

  await outer.test('a pinned check whose element the page moves before Retest reads its state is not confirmed by the element now in its place', async (t) => {
    const site = await servePages(t, { '/': swapping })
    const page = await identityPage(t, browser, site.url)
    assert.ok((await page.execute({ kind: 'goto', url: '/' }, defaultTimeouts.navigation)).ok)
    const boxes: LocatorRecipe = { by: 'css', selector: '[data-testid=boxes] input' }
    const [read] = await keysOf(page, [boxes])
    const secondKey = read?.keys[1]
    assert.ok(secondKey !== undefined)
    const checked = await page.dispatchTo({ kind: 'check', locator: { ...boxes, pick: 1 } }, secondKey, 1500)
    assert.ok(!checked.result.ok, 'the check is not reported as done: the element now at its place is another one, checked already')
    assert.equal(checked.input, 'sent', 'the click went, to the pinned box')
    assert.equal(checked.result.failure.class, 'not_actionable', checked.result.failure.message)
    assert.deepEqual(checked.result.failure.details, { check: 'state', inputSent: true })
    // Retest's own drivers say the pinned box went from its place; the Playwright driver reads the pinned box itself,
    // which stayed unchecked. Neither confirms the check by the box now in its place.
    assert.match(checked.result.failure.message, /Retest clicked it once, and it stayed unchecked\./)
    assert.equal((await observe(page, { by: 'testId', value: 'box-b' })).checked, false, 'the pinned box stayed unchecked')
    assert.equal((await observe(page, { by: 'testId', value: 'box-a' })).checked, true)
  })

  await outer.test('fields put in another order while a pinned fill waits for its field are refused as moved, and nothing is typed', async (t) => {
    const pages = { '/': rows, '/sort-permitted': 'wait' }
    const site = await servePages(t, pages)
    const page = await identityPage(t, browser, site.url)
    assert.ok((await page.execute({ kind: 'goto', url: '/' }, defaultTimeouts.navigation)).ok)
    assert.ok((await page.execute({ kind: 'click', locator: { by: 'testId', value: 'sort-later' } }, defaultTimeouts.action)).ok)
    const [before] = await keysOf(page, [textboxes])
    const secondKey = before?.keys[1]
    assert.ok(before !== undefined && secondKey !== undefined)
    // Sorting must follow an actual read-only wait, rather than a timer that can expire before the keyed read.
    const typing = page.dispatchTo({ kind: 'fill', locator: { ...textboxes, pick: 1 }, value: 'meant for f-2' }, secondKey, 5000)
    await stillWaiting(typing)
    pages['/sort-permitted'] = 'sort'
    const typed = await typing
    t.diagnostic(`the pinned fill answered: ${JSON.stringify(typed)}`)
    // What the pin holds first: nothing reached any field, the pinned one or the one now in its place.
    assert.ok(!typed.result.ok)
    assert.equal(typed.input, 'not_sent', typed.result.failure.message)
    const [after] = await keysOf(page, [textboxes])
    assert.deepEqual(after?.keys, [before.keys[2], before.keys[0], before.keys[1]], 'the page sorted the fields after the first read, while the fill waited')
    for (const field of ['f-1', 'f-2', 'f-3']) assert.equal((await observe(page, { by: 'testId', value: field })).value, '', `${field} holds nothing`)
    // Then why: the pinned field was moved from the fill's place.
    assert.deepEqual([typed.result.failure.class, typed.result.failure.details, typed.input], ['not_actionable', { refused: 'moved', inputSent: false }, 'not_sent'], typed.result.failure.message)
  })

  await outer.test('a key read in an earlier document names nothing in the next, even on the same page showing the same', async (t) => {
    const site = await servePages(t, { '/': rows })
    const page = await identityPage(t, browser, site.url)
    const save: LocatorRecipe = { by: 'testId', value: 'save' }
    assert.ok((await page.execute({ kind: 'goto', url: '/' }, defaultTimeouts.navigation)).ok)
    const [earlier] = await keysOf(page, [save])
    const earlierKey = earlier?.keys[0]
    assert.ok(earlierKey !== undefined)
    assert.ok((await page.execute({ kind: 'reload' }, defaultTimeouts.navigation)).ok)
    // The new document keys the same button first, so the earlier key could only match it by naming another document's.
    const [now] = await keysOf(page, [save])
    const refused = await page.dispatchTo({ kind: 'click', locator: save }, earlierKey, 5000)
    assert.ok(!refused.result.ok)
    assert.deepEqual([refused.result.failure.details?.['refused'], refused.input], ['moved', 'not_sent'])
    assert.notEqual(now?.keys[0], earlierKey, 'the new document keys the same button anew')
    await sleep(300)
    assert.equal(site.posts('/clicked/save'), 0)
  })

  await outer.test('a pinned dispatch of a command that names no element is refused, and a keyed read names a selector the page cannot read', async (t) => {
    const site = await servePages(t, { '/': rows })
    const page = await identityPage(t, browser, site.url)
    assert.ok((await page.execute({ kind: 'goto', url: '/' }, defaultTimeouts.navigation)).ok)
    const unpinnable = await page.dispatchTo({ kind: 'press', key: 'Enter' }, 'any-key', 5000)
    assert.deepEqual([unpinnable.input, unpinnable.result.ok ? undefined : unpinnable.result.failure.class], ['not_sent', 'usage'])
    const unreadable = await page.readElements([{ by: 'testId', value: 'save' }, { by: 'css', selector: '::nope' }], 5000)
    assert.ok(!unreadable.ok)
    assert.equal(unreadable.failure.class, 'usage')
    assert.match(unreadable.failure.message, /::nope/)
  })
})

// --- Multi-participant agent sessions (agent-participants, 1 shared host & app) ---

test('multi-participant agent sessions: handoff, four-account isolation, and concurrent typing', async (t) => {
  const app = await openApp(t)
  const budget = new SessionBudget({ perOwner: 4, host: 8 })
  const { host } = await agentHost(t, { budget })

  async function openSession(sub: TestContext, request: Partial<AgentOpenRequest> & Pick<AgentOpenRequest, 'app' | 'purpose'>): Promise<AgentSession> {
    const session = await openOn(host, request)
    sub.after(async () => {
      if (session.state === 'open') await session.end()
    })
    return session
  }

  await t.test('two accounts hand one exact record over through two sessions of their own', async (sub) => {
    const reference = `handoff-${randomUUID()}`
    const title = 'Release checklist'
    // Records with the same title, made by someone else, so only the exact reference finds the right one.
    for (const decoy of ['a', 'b']) await seed(app.url, { reference: `decoy-${decoy}-${randomUUID()}`, title, createdBy: 'someone-else' })

    const owner = await openSession(sub, { app: 'owner', purpose: 'discovery', baseUrl: app.url })
    const member = await openSession(sub, { app: 'member', purpose: 'discovery', baseUrl: app.url })
    await signIn(owner, 'owner-a')
    await signIn(member, 'member-b')
    await makeRecord(owner, reference, title)

    assertActed(await member.act({ kind: 'goto', url: `/shared/record?reference=${encodeURIComponent(reference)}` }), 'opened the record by its reference')
    await waitForText(member, { by: 'testId', value: 'shared-account' }, 'Signed in as member-b')
    await waitForText(member, { by: 'testId', value: 'record-reference-shown' }, reference)
    await waitForText(member, { by: 'testId', value: 'record-owner' }, 'owner-a')
    const requirement = { version: 'handoff-v1' }
    const madeBy = { kind: 'text', id: 'made-by-owner', app: 'member', text: 'Made by owner-a' } as const
    const checked = await member.check(madeBy, requirement)
    assert.ok(checked.ok, checked.ok ? '' : checked.failure.message)
    assert.equal(checked.check.status, 'passed')
    assert.equal(checked.check.sessionId, member.sessionId)

    // The owner's session still shows only the owner, and the app holds exactly one record under the reference.
    await waitForText(owner, { by: 'testId', value: 'shared-account' }, 'Signed in as owner-a')
    assert.deepEqual(app.sharedRecords().filter((record) => record.reference === reference), [{ reference, title, createdBy: 'owner-a' }])

    // A second member session, restored from the first one's saved sign-in, reads the same record and holds the check to
    // the same identity.
    const saved = await member.saveState()
    assert.ok(saved.ok)
    const verification = await openSession(sub, { app: 'member', purpose: 'reproduction', baseUrl: app.url, state: saved.state })
    assertActed(await verification.act({ kind: 'goto', url: `/shared/record?reference=${encodeURIComponent(reference)}` }), 'opened the record again')
    const again = await verification.check(madeBy, requirement)
    assert.ok(again.ok, again.ok ? '' : again.failure.message)
    assert.equal(again.check.status, 'passed')
    assert.deepEqual(again.check.identity, checked.check.identity)
    assert.notEqual(again.check.sessionId, checked.check.sessionId)
  })

  await t.test('four sessions signed in as four accounts keep their cookies, storage, looks and frames apart; a fifth waits for the owner', async (sub) => {
    const accounts = ['account-1', 'account-2', 'account-3', 'account-4']
    const sessions = await Promise.all(accounts.map((_, index) => openSession(sub, { app: `participant-${index + 1}`, purpose: 'discovery', baseUrl: app.url })))
    assert.equal(new Set(sessions.map((session) => session.sessionId)).size, 4)
    assert.deepEqual([budget.snapshot().host, budget.snapshot().owners.get('agent-1')], [4, 4])

    const fifth = await host.open({ owner: 'agent-1', app: 'participant-5', purpose: 'discovery', target: 'browser', engine: sessions[0]?.engine ?? 'chromium', baseUrl: app.url, waitMs: 200 })
    assert.ok(!fifth.ok)
    assert.match(fifth.failure.message, /^Not run: 1 session for "agent-1" did not come free within 200 ms\. When it gave up, "agent-1" held 4 of 4/)

    for (const [index, session] of sessions.entries()) await signIn(session, accounts[index] ?? '')
    await Promise.all(sessions.map((session) => session.act({ kind: 'goto', url: '/shared' })))
    for (const [index, session] of sessions.entries()) {
      const own = accounts[index] ?? ''
      await waitForText(session, { by: 'testId', value: 'shared-account' }, `Signed in as ${own}`)
      await waitForText(session, { by: 'testId', value: 'stored-user' }, own)
      const look = await session.observe({ by: 'css', selector: 'main' })
      assert.ok(look.ok)
      for (const other of accounts) if (other !== own) assert.equal(JSON.stringify(look.look).includes(other), false, `${session.app}'s look never shows ${other}`)
      const saved = await session.saveState()
      assert.ok(saved.ok)
      const kept = saved.state.storage.origins.flatMap((origin) => origin.localStorage.map((item) => item.value))
      assert.deepEqual(kept.filter((value) => accounts.includes(value)), [own], `${session.app}'s storage holds its own account only`)
      const framed = await session.frame()
      assert.ok(framed.ok)
      const { rgb } = pixelAt(Buffer.from(framed.frame.bytes), 12, 12)
      const expected = accountColour(own)
      assert.ok(rgb.every((value, channel) => Math.abs(value - (expected[channel] ?? 0)) <= 3), `${session.app}'s frame shows the banner of ${own}`)
    }
    const [first, second] = sessions
    assert.ok(first !== undefined && second !== undefined)
    const foreign = await second.act({ kind: 'click', ref: await onlyElement(first, { by: 'testId', value: 'create-record' }) })
    assert.ok(!foreign.result.ok)
    assert.equal(foreign.result.failure.details?.['refused'], 'other-session')

    // The fifth opens once one of the four ends.
    const waiting = host.open({ owner: 'agent-1', app: 'participant-5', purpose: 'discovery', target: 'browser', engine: first.engine, baseUrl: app.url, waitMs: 30_000 })
    assert.ok((await first.end()).ok)
    const opened = await waiting
    assert.ok(opened.ok, opened.ok ? '' : opened.failure.message)
    sub.after(async () => {
      if (opened.session.state === 'open') await opened.session.end()
    })
    assert.ok(budget.peak().host <= 4, `the budget saw ${budget.peak().host} sessions at once, at most 4`)
  })

  await t.test('four sessions type into their own pages at the same moment, and each page holds what its session typed', async (sub) => {
    const sessions = await Promise.all(['one', 'two', 'three', 'four'].map((name) => openSession(sub, { app: name, purpose: 'discovery', baseUrl: app.url })))
    const opened = await Promise.all(sessions.map((session) => session.act({ kind: 'goto', url: '/login' })))
    for (const action of opened) assertActed(action, 'opened the sign-in page')
    const typed = await Promise.all(sessions.map((session) => session.act({ kind: 'fill', locator: { by: 'testId', value: 'user' }, value: `typed-by-${session.app}` })))
    for (const action of typed) assertActed(action, 'typed the user name')
    const held = await Promise.all(sessions.map(async (session) => {
      const look = await session.observe({ by: 'testId', value: 'user' })
      return look.ok ? look.look.observation.value : look.failure.message
    }))
    assert.deepEqual(held, sessions.map((session) => `typed-by-${session.app}`), 'each field holds the text its own session typed, and nothing of another')
  })
})

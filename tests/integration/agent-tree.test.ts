import type { TestContext } from 'node:test'
import type { AgentTreeNode } from '../../src/agent/page-tree.ts'
import type { AgentObservedTree, AgentSession } from '../../src/agent/session.ts'
import type { WebEngine } from '../../src/browser/contract.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  adPage,
  checkoutPage,
  forgotPage,
  hiddenPage,
  innerPage,
  longPage,
  nestedPage,
  nestPage,
  oddsPage,
  orderPage,
  payFramePage,
  paymentPage,
  removablePage,
  secretPage,
  signInPage,
  slotPage,
  stepPage,
  stepsPage,
  toolbarPage,
  widgetPage,
  wrappedPasswordPage,
} from '../../fixtures/page-tree/pages.ts'
import { treeNodeLimit, treeTextLimit } from '../../src/protocol/page-tree.ts'
import { awaitPosts, servePages } from './browser-harness.ts'
import { agentHost, assertActed, engineName, openOn, TASK_APP_PASSWORD } from './agent-harness.ts'

// A look at the whole page on a real browser, the engine tests/integration/engines.ts names (Chrome unless a file of an
// engine of its own imports this one): the roles, names, values and states Chrome computes for the elements of a sign-in
// page, with the password field's value never in the answer; actions by reference, refused with nothing sent once the
// page has opened another document; the elements of a frame of the page's own site, of a frame of another site and of an
// open shadow root, each under its own parent and clicked by reference; hidden regions left out; the node cap; a secret
// the host holds shown as its placeholder; and recipes proven from references. A reference acts only in the documents the
// look read: a frame that opened another document refuses it, a frame put before its own moves nothing, and an element
// the page removed refuses it. Frames are found by their elements, three deep and whatever their role; a label around a
// password field holds nothing of it; and a frame not read, a cut name, an element in a closed shadow root and one found
// among every element are seen on a browser. Every case asserts which engines look at a whole page, so an engine that
// gains the look fails here, and an engine without it skips each case by name.

/** The engines whose drivers look at a whole page. */
const treeEngines: ReadonlySet<WebEngine> = new Set(['chromium'])

// Whether the engine under test looks at a whole page; a case on one that does not is skipped by name.
function looksOn(t: TestContext): boolean {
  if (treeEngines.has(engineName())) return true
  t.skip(`the ${engineName()} driver cannot look at a whole page yet`)
  return false
}

async function lookAt(session: AgentSession): Promise<AgentTreeNode> {
  const observed = await session.observeTree()
  assert.ok(observed.ok, observed.ok ? '' : observed.failure.message)
  return observed.tree.root
}

/** Every node of a tree, in the page's order. */
function nodesOf(root: AgentTreeNode): AgentTreeNode[] {
  return [root, ...root.children.flatMap(nodesOf)]
}

/** The one node of a tree with `role` and `name`, failing the test when there is none or more than one. */
function only(root: AgentTreeNode, role: string, name: string): AgentTreeNode {
  const found = nodesOf(root).filter((node) => node.role === role && node.name === name)
  assert.equal(found.length, 1, `one ${role} named ${JSON.stringify(name)} in ${JSON.stringify(nodesOf(root).map((node) => `${node.role} ${node.name}`))}`)
  const [node] = found
  assert.ok(node !== undefined)
  return node
}

/** The reference of an element node, failing the test when it has none. */
function refOf(node: AgentTreeNode): NonNullable<AgentTreeNode['ref']> {
  assert.ok(node.ref !== undefined, `${node.role} ${JSON.stringify(node.name)} is an element with a reference`)
  return node.ref
}

test('the engine under test looks at a whole page where its driver can, and refuses by name where it cannot', async (t) => {
  const site = await servePages(t, { '/sign-in': signInPage })
  const { host } = await agentHost(t)
  const session = await openOn(host, { app: 'web', purpose: 'discovery', baseUrl: site.url })
  assertActed(await session.act({ kind: 'goto', url: '/sign-in' }), 'opened the sign-in page')
  const observed: AgentObservedTree = await session.observeTree()
  assert.equal(observed.ok, treeEngines.has(engineName()), `the ${engineName()} driver ${treeEngines.has(engineName()) ? 'looks' : 'does not yet look'} at a whole page`)
  if (observed.ok) return
  assert.equal(observed.failure.class, 'unsupported')
  assert.equal(observed.failure.message, `The ${engineName()} driver cannot look at a whole page yet, so Retest read nothing.`)
})

test("a sign-in page's heading, fields, button and link carry Chrome's roles and names; the email's value is there and the password's is not", async (t) => {
  if (!looksOn(t)) return
  const site = await servePages(t, { '/sign-in': signInPage })
  const { host } = await agentHost(t)
  const session = await openOn(host, { app: 'web', purpose: 'discovery', baseUrl: site.url })
  assertActed(await session.act({ kind: 'goto', url: '/sign-in' }), 'opened the sign-in page')
  assertActed(await session.act({ kind: 'fill', locator: { by: 'label', text: 'Email' }, value: 'ada@example.com' }), 'typed the email')
  assertActed(await session.act({ kind: 'fill', locator: { by: 'label', text: 'Password' }, value: 'tulip-orbit-42' }), 'typed the password as plain text')
  const observed = await session.observeTree()
  assert.ok(observed.ok, observed.ok ? '' : observed.failure.message)
  const { root } = observed.tree
  assert.equal(root.role, 'RootWebArea')
  assert.equal(observed.tree.nodesTruncated, false)
  const heading = only(root, 'heading', 'Sign in to Tasks')
  assert.equal(heading.level, 1)
  const email = only(root, 'textbox', 'Email')
  assert.equal(email.value, 'ada@example.com')
  assert.equal(email.password, undefined)
  const password = only(root, 'textbox', 'Password')
  assert.equal(password.password, true, 'the password field is marked as one')
  assert.equal(password.value, undefined, 'and holds no value in the answer')
  assert.deepEqual(password.children, [], 'nor anything inside it')
  only(root, 'button', 'Sign in')
  only(root, 'link', 'Forgot password?')
  for (const node of [heading, email, password, only(root, 'button', 'Sign in'), only(root, 'link', 'Forgot password?')]) refOf(node)
  assert.equal(JSON.stringify(observed).includes('tulip-orbit-42'), false, 'the password is nowhere in the answer')
})

test('an action by reference: filling the email field by its reference types into it, and clicking the button changes the page', async (t) => {
  if (!looksOn(t)) return
  const site = await servePages(t, { '/sign-in': signInPage })
  const { host } = await agentHost(t)
  const session = await openOn(host, { app: 'web', purpose: 'discovery', baseUrl: site.url })
  assertActed(await session.act({ kind: 'goto', url: '/sign-in' }), 'opened the sign-in page')
  const root = await lookAt(session)
  const typed = await session.act({ kind: 'fill', ref: refOf(only(root, 'textbox', 'Email')), value: 'grace@example.com' })
  assertActed(typed, 'typed the email by its reference')
  assert.deepEqual(typed.locator, { by: 'role', role: 'textbox', name: 'Email', pick: 0 })
  const clicked = await session.act({ kind: 'click', ref: refOf(only(root, 'button', 'Sign in')) })
  assertActed(clicked, 'clicked Sign in by its reference')
  assert.deepEqual(clicked.locator, { by: 'role', role: 'button', name: 'Sign in', pick: 0 })
  await awaitPosts(site, '/clicked/sign-in', 1)
  const after = await lookAt(session)
  assert.equal(only(after, 'textbox', 'Email').value, 'grace@example.com')
  const status = nodesOf(after).find((node) => node.role === 'status')
  assert.ok(status !== undefined, 'the page has its status')
  assert.deepEqual(status.children.map((node) => [node.role, node.name]), [['StaticText', 'Signed in']])
})

test('a reference from before the page opened another document is refused as new-document, and nothing is sent', async (t) => {
  if (!looksOn(t)) return
  const site = await servePages(t, { '/sign-in': signInPage, '/forgot': forgotPage })
  const { host } = await agentHost(t)
  const session = await openOn(host, { app: 'web', purpose: 'discovery', baseUrl: site.url })
  assertActed(await session.act({ kind: 'goto', url: '/sign-in' }), 'opened the sign-in page')
  const button = refOf(only(await lookAt(session), 'button', 'Sign in'))
  assertActed(await session.act({ kind: 'goto', url: '/forgot' }), 'opened another page')
  const refused = await session.act({ kind: 'click', ref: button })
  assert.ok(!refused.result.ok)
  assert.equal(refused.input, 'not_sent')
  assert.equal(refused.result.failure.details?.['refused'], 'new-document')
  assert.equal(refused.locator, undefined, 'no recipe was made for it')
  await sleep(300) // nothing was sent, so no event marks the end: a click that got through would have posted by now
  assert.equal(site.posts('/clicked/sign-in'), 0)
})

test('the elements of a frame of the same site, a frame of another site and an open shadow root are under their own parents, and each takes a click by reference', async (t) => {
  if (!looksOn(t)) return
  const payment = await servePages(t, { '/payment': paymentPage })
  // Another site than 127.0.0.1, so Chrome runs the payment form in a process of its own.
  const paymentOrigin = payment.url.replace('127.0.0.1', 'localhost')
  const site = await servePages(t, { '/checkout': checkoutPage(paymentOrigin), '/order': orderPage })
  const { host } = await agentHost(t)
  const session = await openOn(host, { app: 'web', purpose: 'discovery', baseUrl: site.url })
  assertActed(await session.act({ kind: 'goto', url: '/checkout' }), 'opened the checkout page')
  const root = await lookAt(session)
  const order = only(root, 'Iframe', 'Order form')
  const pay = only(root, 'Iframe', 'Secure payment')
  const help = only(root, 'region', 'Help panel')
  for (const frame of [order, pay]) assert.equal(frame.unread, undefined, `${frame.name} was read: ${frame.unread ?? ''}`)
  const placeOrder = only(order, 'button', 'Place order')
  const payNow = only(pay, 'button', 'Pay now')
  const askForHelp = only(help, 'button', 'Ask for help')
  assert.deepEqual(order.children.map((node) => node.role), ['RootWebArea'], "the order frame holds its document's root")
  assert.deepEqual(pay.children.map((node) => node.role), ['RootWebArea'], "the payment frame holds its document's root")

  const ordered = await session.act({ kind: 'click', ref: refOf(placeOrder) })
  assertActed(ordered, 'clicked Place order in the frame of the same site')
  assert.deepEqual(ordered.locator, { by: 'role', role: 'button', name: 'Place order', pick: 0, frame: [{ by: 'css', selector: 'iframe, frame', pick: 0 }] })
  await awaitPosts(site, '/clicked/order', 1)
  const paid = await session.act({ kind: 'click', ref: refOf(payNow) })
  assertActed(paid, 'clicked Pay now in the frame of another site')
  assert.deepEqual(paid.locator, { by: 'role', role: 'button', name: 'Pay now', pick: 0, frame: [{ by: 'css', selector: 'iframe, frame', pick: 1 }] })
  await awaitPosts(payment, '/clicked/pay', 1)
  assertActed(await session.act({ kind: 'click', ref: refOf(askForHelp) }), 'clicked Ask for help in the open shadow root')
  await awaitPosts(site, '/clicked/help', 1)
})

test('regions hidden by aria-hidden, display: none and inert are not in the look', async (t) => {
  if (!looksOn(t)) return
  const site = await servePages(t, { '/hidden': hiddenPage })
  const { host } = await agentHost(t)
  const session = await openOn(host, { app: 'web', purpose: 'discovery', baseUrl: site.url })
  assertActed(await session.act({ kind: 'goto', url: '/hidden' }), 'opened the hidden page')
  const root = await lookAt(session)
  only(root, 'heading', 'Shown heading')
  only(root, 'button', 'Shown button')
  const written = JSON.stringify(root)
  for (const hidden of ['aria', 'display', 'inert']) {
    assert.equal(written.includes(`Hidden by ${hidden}`), false, `the button hidden by ${hidden} is not in the look`)
    assert.equal(written.includes(`Text hidden by ${hidden}`), false, `the text hidden by ${hidden} is not in the look`)
  }
})

test(`a page with more than ${treeNodeLimit} nodes is cut at ${treeNodeLimit}, and the look says so`, async (t) => {
  if (!looksOn(t)) return
  const site = await servePages(t, { '/rows': longPage })
  const { host } = await agentHost(t)
  const session = await openOn(host, { app: 'web', purpose: 'discovery', baseUrl: site.url })
  assertActed(await session.act({ kind: 'goto', url: '/rows' }), 'opened the long page')
  const observed = await session.observeTree()
  assert.ok(observed.ok, observed.ok ? '' : observed.failure.message)
  assert.equal(observed.tree.nodesTruncated, true)
  const nodes = nodesOf(observed.tree.root)
  assert.equal(nodes.length, treeNodeLimit)
  assert.ok(nodes.some((node) => node.role === 'StaticText' && node.name === 'Row 0'), 'the look keeps the page from its start')
})

test('a secret the host holds, shown on the page, comes back as its placeholder, hidden names it, and its button still takes a click by reference', async (t) => {
  if (!looksOn(t)) return
  const site = await servePages(t, { '/recovery': secretPage(TASK_APP_PASSWORD) })
  const { host } = await agentHost(t)
  const session = await openOn(host, { app: 'web', purpose: 'discovery', baseUrl: site.url })
  assertActed(await session.act({ kind: 'goto', url: '/recovery' }), 'opened the recovery page')
  const observed = await session.observeTree()
  assert.ok(observed.ok, observed.ok ? '' : observed.failure.message)
  const { root } = observed.tree
  const text = only(root, 'StaticText', 'Your recovery code is {{password}}')
  assert.deepEqual(text.hidden, ['name'])
  const copy = only(root, 'button', 'Copy {{password}}')
  assert.deepEqual(copy.hidden, ['name'])
  assert.equal(JSON.stringify(observed).includes(TASK_APP_PASSWORD), false, 'the answer never holds the secret')
  const clicked = await session.act({ kind: 'click', ref: refOf(copy) })
  assertActed(clicked, 'clicked the button whose name holds the secret')
  assert.deepEqual(clicked.locator, { by: 'role', role: 'button', pick: 0 }, 'its name never went to the page')
  await awaitPosts(site, '/clicked/copy', 1)
})

test('a reference becomes a recipe when its role and name find exactly that element, and is refused for two buttons named alike', async (t) => {
  if (!looksOn(t)) return
  const site = await servePages(t, { '/toolbar': toolbarPage })
  const { host } = await agentHost(t)
  const session = await openOn(host, { app: 'web', purpose: 'discovery', baseUrl: site.url })
  assertActed(await session.act({ kind: 'goto', url: '/toolbar' }), 'opened the toolbar')
  const root = await lookAt(session)
  const save = refOf(only(root, 'button', 'Save'))
  const deletes = nodesOf(root).filter((node) => node.role === 'button' && node.name === 'Delete')
  assert.equal(deletes.length, 2)
  const secondDelete = refOf(deletes[1] ?? root)
  const proven = await session.recipe(save, { by: 'role', role: 'button', name: 'Save' })
  assert.ok(proven.ok, proven.ok ? '' : proven.failure.message)
  assert.deepEqual(proven.locator, { by: 'role', role: 'button', name: 'Save' })
  const twins = await session.recipe(secondDelete, { by: 'role', role: 'button', name: 'Delete' })
  assert.ok(!twins.ok)
  assert.deepEqual([twins.failure.class, twins.failure.details?.['refused']], ['ambiguous', 'ambiguous'])
  const another = await session.recipe(secondDelete, { by: 'testId', value: 'delete-1' })
  assert.ok(!another.ok)
  assert.equal(another.failure.details?.['refused'], 'other-element')
  const own = await session.recipe(secondDelete, { by: 'testId', value: 'delete-2' })
  assert.ok(own.ok, own.ok ? '' : own.failure.message)
  const unreadable = await session.recipe(save, { by: 'css', selector: '::nope' })
  assert.ok(!unreadable.ok)
  assert.equal(unreadable.failure.class, 'usage')
  assert.match(unreadable.failure.message, /the page cannot read the CSS selector in locator\('::nope'\)/)
})

test('a reference inside a frame becomes a recipe that names its frames, of the same site, of another and three deep, and one naming other frames is refused', async (t) => {
  if (!looksOn(t)) return
  const payment = await servePages(t, { '/payment': paymentPage })
  // Another site than 127.0.0.1, so Chrome runs the payment form in a process of its own.
  const paymentOrigin = payment.url.replace('127.0.0.1', 'localhost')
  const site = await servePages(t, { '/checkout': checkoutPage(paymentOrigin), '/order': orderPage, '/nested': nestedPage, '/nest/1': nestPage(1), '/nest/2': nestPage(2), '/nest/3': nestPage(3), '/widget': widgetPage })
  const { host } = await agentHost(t)
  const session = await openOn(host, { app: 'web', purpose: 'discovery', baseUrl: site.url })
  assertActed(await session.act({ kind: 'goto', url: '/checkout' }), 'opened the checkout page')
  const root = await lookAt(session)
  const placeOrder = refOf(only(only(root, 'Iframe', 'Order form'), 'button', 'Place order'))
  const payNow = refOf(only(only(root, 'Iframe', 'Secure payment'), 'button', 'Pay now'))
  const orderFrame = { by: 'css', selector: 'iframe[title="Order form"]' } as const
  const paymentFrame = { by: 'css', selector: 'iframe[title="Secure payment"]' } as const

  const ordered = await session.recipe(placeOrder, { by: 'role', role: 'button', name: 'Place order', frame: [orderFrame] })
  assert.ok(ordered.ok, ordered.ok ? '' : ordered.failure.message)
  assert.equal(ordered.described, `frame(locator('iframe[title="Order form"]')).getByRole('button', { name: 'Place order' })`)
  const paid = await session.recipe(payNow, { by: 'role', role: 'button', name: 'Pay now', frame: [paymentFrame] })
  assert.ok(paid.ok, paid.ok ? '' : `the frame of another site: ${paid.failure.message}`)

  const unframed = await session.recipe(payNow, { by: 'role', role: 'button', name: 'Pay now' })
  assert.ok(!unframed.ok)
  assert.equal(unframed.failure.details?.['refused'], 'other-frames')
  const wrongFrame = await session.recipe(payNow, { by: 'role', role: 'button', name: 'Pay now', frame: [orderFrame] })
  assert.ok(!wrongFrame.ok)
  assert.equal(wrongFrame.failure.details?.['refused'], 'not-found', wrongFrame.failure.message)
  const placed = await session.recipe(payNow, { by: 'role', role: 'button', name: 'Pay now', frame: [{ by: 'css', selector: 'iframe', pick: 1 }] })
  assert.ok(!placed.ok)
  assert.equal(placed.failure.details?.['refused'], 'placed')

  assertActed(await session.act({ kind: 'goto', url: '/nested' }), 'opened the nested page')
  const deep = refOf(only(await lookAt(session), 'button', 'Deep button'))
  const levels = [1, 2, 3].map((level) => ({ by: 'css', selector: `iframe[title="Level ${level}"]` }) as const)
  const threeDeep = await session.recipe(deep, { by: 'role', role: 'button', name: 'Deep button', frame: levels })
  assert.ok(threeDeep.ok, threeDeep.ok ? '' : threeDeep.failure.message)
  const twoDeep = await session.recipe(deep, { by: 'role', role: 'button', name: 'Deep button', frame: levels.slice(0, 2) })
  assert.ok(!twoDeep.ok)
  assert.equal(twoDeep.failure.details?.['refused'], 'other-frames')
})

test('a recipe naming another frame that holds a button of the same name is refused as other-element, and one naming two frames at once as ambiguous', async (t) => {
  if (!looksOn(t)) return
  const site = await servePages(t, { '/slot': slotPage, '/pay-frame': payFramePage, '/ad': adPage })
  const { host } = await agentHost(t)
  const session = await openOn(host, { app: 'web', purpose: 'discovery', baseUrl: site.url })
  assertActed(await session.act({ kind: 'goto', url: '/slot' }), 'opened the slot page')
  assertActed(await session.act({ kind: 'click', locator: { by: 'role', role: 'button', name: 'Show an ad' } }), 'put the ad before the payment frame')
  await awaitPosts(site, '/loaded/ad', 1)
  const pay = refOf(only(only(await lookAt(session), 'Iframe', 'Payment'), 'button', 'Pay'))
  const button = { by: 'role', role: 'button', name: 'Pay' } as const
  const proven = await session.recipe(pay, { ...button, frame: [{ by: 'css', selector: 'iframe[title="Payment"]' }] })
  assert.ok(proven.ok, proven.ok ? '' : proven.failure.message)
  const ad = await session.recipe(pay, { ...button, frame: [{ by: 'css', selector: 'iframe[title="Ad"]' }] })
  assert.ok(!ad.ok)
  assert.equal(ad.failure.details?.['refused'], 'other-element', ad.failure.message)
  const both = await session.recipe(pay, { ...button, frame: [{ by: 'css', selector: 'iframe' }] })
  assert.ok(!both.ok)
  assert.equal(both.failure.class, 'ambiguous', both.failure.message)
})

test('a reference into a frame whose document changed since the look, to one of the same site or of another, is refused as new-document, and nothing is sent', async (t) => {
  if (!looksOn(t)) return
  const { host } = await agentHost(t)
  for (const elsewhere of [false, true]) {
    const two = await servePages(t, { '/step/two': stepPage('two') })
    // Another site than 127.0.0.1, so the frame's new document runs in a process of its own.
    const nextUrl = elsewhere ? `${two.url.replace('127.0.0.1', 'localhost')}/step/two` : '/step/two'
    const site = await servePages(t, { '/steps': stepsPage(nextUrl), '/step/one': stepPage('one'), '/step/two': stepPage('two') })
    const stepTwo = elsewhere ? two : site
    const session = await openOn(host, { app: 'web', purpose: 'discovery', baseUrl: site.url })
    assertActed(await session.act({ kind: 'goto', url: '/steps' }), 'opened the steps')
    await awaitPosts(site, '/loaded/one', 1)
    const next = refOf(only(only(await lookAt(session), 'Iframe', 'Steps'), 'button', 'Next'))
    assertActed(await session.act({ kind: 'click', locator: { by: 'role', role: 'button', name: 'Move the frame' } }), 'pointed the frame at step two')
    await awaitPosts(stepTwo, '/loaded/two', 1)
    const refused = await session.act({ kind: 'click', ref: next })
    const where = elsewhere ? 'of another site' : 'of the same site'
    assert.ok(!refused.result.ok, `the frame's new document ${where} took no click`)
    assert.equal(refused.input, 'not_sent')
    assert.equal(refused.result.failure.details?.['refused'], 'new-document', refused.result.failure.message)
    await sleep(300) // nothing was sent, so no event marks the end: a click that got through would have posted by now
    assert.deepEqual([site.posts('/clicked/one'), stepTwo.posts('/clicked/two')], [0, 0], `nothing was clicked, ${where}`)
    assert.ok((await session.end()).ok)
  }
})

test('an iframe put before the frame a reference is in does not move the action to it', async (t) => {
  if (!looksOn(t)) return
  const site = await servePages(t, { '/slot': slotPage, '/pay-frame': payFramePage, '/ad': adPage })
  const { host } = await agentHost(t)
  const session = await openOn(host, { app: 'web', purpose: 'discovery', baseUrl: site.url })
  assertActed(await session.act({ kind: 'goto', url: '/slot' }), 'opened the slot page')
  const pay = refOf(only(only(await lookAt(session), 'Iframe', 'Payment'), 'button', 'Pay'))
  assertActed(await session.act({ kind: 'click', locator: { by: 'role', role: 'button', name: 'Show an ad' } }), 'put the ad before the payment frame')
  await awaitPosts(site, '/loaded/ad', 1)
  const paid = await session.act({ kind: 'click', ref: pay })
  assertActed(paid, 'clicked Pay in the payment frame')
  assert.deepEqual(paid.locator?.frame, [{ by: 'css', selector: 'iframe, frame', pick: 1 }], 'the payment frame is the second frame now')
  await awaitPosts(site, '/clicked/pay', 1)
  await sleep(300) // nothing was sent, so no event marks the end: a click that got through would have posted by now
  assert.equal(site.posts('/clicked/ad-pay'), 0, "the ad's Pay took no click")
})

test('an element the page removed after the look is refused as changed, and nothing is sent', async (t) => {
  if (!looksOn(t)) return
  const site = await servePages(t, { '/removable': removablePage })
  const { host } = await agentHost(t)
  const session = await openOn(host, { app: 'web', purpose: 'discovery', baseUrl: site.url })
  assertActed(await session.act({ kind: 'goto', url: '/removable' }), 'opened the page')
  const deleteMe = refOf(only(await lookAt(session), 'button', 'Delete me'))
  assertActed(await session.act({ kind: 'click', locator: { by: 'role', role: 'button', name: 'Remove it' } }), 'removed the button')
  const refused = await session.act({ kind: 'click', ref: deleteMe })
  assert.ok(!refused.result.ok)
  assert.equal(refused.input, 'not_sent')
  assert.equal(refused.result.failure.details?.['refused'], 'changed', refused.result.failure.message)
  await sleep(300) // nothing was sent, so no event marks the end: a click that got through would have posted by now
  assert.equal(site.posts('/clicked/delete-me'), 0)
})

test('frames three deep, and a frame whose element has a role of its own, are each read once under their own elements, and take a click', async (t) => {
  if (!looksOn(t)) return
  const site = await servePages(t, { '/nested': nestedPage, '/nest/1': nestPage(1), '/nest/2': nestPage(2), '/nest/3': nestPage(3), '/widget': widgetPage })
  const { host } = await agentHost(t)
  const session = await openOn(host, { app: 'web', purpose: 'discovery', baseUrl: site.url })
  assertActed(await session.act({ kind: 'goto', url: '/nested' }), 'opened the nested page')
  const root = await lookAt(session)
  const third = only(only(only(root, 'Iframe', 'Level 1'), 'Iframe', 'Level 2'), 'Iframe', 'Level 3')
  // `only` holds each button to one node in the whole look, so a frame read twice would list its button twice.
  const deep = only(third, 'button', 'Deep button')
  only(root, 'button', 'Deep button')
  const widget = nodesOf(root).find((node) => node.name === 'Widget' && node.role !== 'RootWebArea')
  assert.ok(widget !== undefined, 'the frame with a role of its own has its node')
  assert.notEqual(widget.role, 'Iframe', 'its element has the role the page gave it')
  const widgetButton = only(widget, 'button', 'Widget button')
  only(root, 'button', 'Widget button')
  const clicked = await session.act({ kind: 'click', ref: refOf(deep) })
  assertActed(clicked, 'clicked the button three frames deep')
  assert.equal(clicked.locator?.frame?.length, 3)
  await awaitPosts(site, '/clicked/deep', 1)
  assertActed(await session.act({ kind: 'click', ref: refOf(widgetButton) }), 'clicked the button in the frame with a role')
  await awaitPosts(site, '/clicked/widget', 1)
})

test('a label around a password field, masked or shown, holds nothing of what the field holds', async (t) => {
  if (!looksOn(t)) return
  const site = await servePages(t, { '/wrapped': wrappedPasswordPage })
  const { host } = await agentHost(t)
  const session = await openOn(host, { app: 'web', purpose: 'discovery', baseUrl: site.url })
  assertActed(await session.act({ kind: 'goto', url: '/wrapped' }), 'opened the wrapped fields')
  assertActed(await session.act({ kind: 'fill', locator: { by: 'label', text: 'Password' }, value: 'tulip-orbit-42' }), 'typed into the masked field')
  assertActed(await session.act({ kind: 'fill', locator: { by: 'label', text: 'Code' }, value: 'cedar-lamp-77' }), 'typed into the field shown as text')
  const observed = await session.observeTree()
  assert.ok(observed.ok, observed.ok ? '' : observed.failure.message)
  const written = JSON.stringify(observed)
  for (const typed of ['tulip-orbit-42', 'cedar-lamp-77']) assert.equal(written.includes(typed), false, `${typed} is nowhere in the answer`)
  assert.equal(written.includes('•'), false, 'nor are the bullets that stand for it')
  const fields = nodesOf(observed.tree.root).filter((node) => node.password === true)
  assert.deepEqual(fields.map((node) => [node.name, node.value, node.children.length]), [['Password', undefined, 0], ['Code', undefined, 0]])
})

test('a frame Retest does not read says so, a long name is cut, an element in a closed shadow root is unlocated, and one with no getByRole role is clicked among every element', async (t) => {
  if (!looksOn(t)) return
  const site = await servePages(t, { '/odds': oddsPage, '/inner': innerPage })
  const { host } = await agentHost(t)
  const session = await openOn(host, { app: 'web', purpose: 'discovery', baseUrl: site.url })
  assertActed(await session.act({ kind: 'goto', url: '/odds' }), 'opened the odds page')
  const root = await lookAt(session)
  const unread = nodesOf(root).flatMap((node) => (node.unread === undefined ? [] : [node.unread]))
  assert.deepEqual(unread, ["Retest reads the documents of iframe and frame elements only, and this frame's element is object."])
  assert.equal(JSON.stringify(root).includes('Inside the object'), false)
  const long = nodesOf(root).find((node) => node.role === 'button' && node.cut !== undefined)
  assert.ok(long !== undefined, 'the button with a long name is cut')
  assert.deepEqual([long.cut, long.name.length], [['name'], treeTextLimit])

  const refused = await session.act({ kind: 'click', ref: refOf(only(root, 'button', 'Closed button')) })
  assert.ok(!refused.result.ok)
  assert.equal(refused.input, 'not_sent')
  assert.equal(refused.result.failure.details?.['refused'], 'unlocated', refused.result.failure.message)
  await sleep(300) // nothing was sent, so no event marks the end: a click that got through would have posted by now
  assert.equal(site.posts('/clicked/closed'), 0)

  const summary = only(root, 'DisclosureTriangle', 'More details')
  assert.equal(summary.expanded, false)
  const opened = await session.act({ kind: 'click', ref: refOf(summary) })
  assertActed(opened, 'clicked the summary')
  assert.deepEqual([opened.locator?.by, opened.locator?.by === 'css' ? opened.locator.selector : undefined], ['css', '*'], 'a role getByRole does not take is found among every element')
  const after = await lookAt(session)
  assert.equal(only(after, 'DisclosureTriangle', 'More details').expanded, true)
  only(after, 'StaticText', 'The details shown once opened')
})

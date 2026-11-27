import type { TestContext } from 'node:test'
import type { AgentTreeNode } from '../../src/agent/page-tree.ts'
import type { AgentObservedTree, AgentSession } from '../../src/agent/session.ts'
import type { WebEngine } from '../../src/browser/contract.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { checkoutPage, forgotPage, hiddenPage, longPage, orderPage, paymentPage, secretPage, signInPage, toolbarPage } from '../../fixtures/page-tree/pages.ts'
import { treeNodeLimit } from '../../src/protocol/page-tree.ts'
import { awaitPosts, servePages } from './browser-harness.ts'
import { agentHost, assertActed, engineName, openOn, TASK_APP_PASSWORD } from './agent-harness.ts'

// A look at the whole page on a real browser, the engine tests/integration/engines.ts names (Chrome unless a file of an
// engine of its own imports this one): the roles, names, values and states Chrome computes for the elements of a sign-in
// page, with the password field's value never in the answer; actions by reference, refused with nothing sent once the
// page has opened another document; the elements of a frame of the page's own site, of a frame of another site and of an
// open shadow root, each under its own parent and clicked by reference; hidden regions left out; the node cap; a secret
// the host holds shown as its placeholder; and recipes proven from references. Every case asserts which engines look at
// a whole page, so an engine that gains the look fails here, and an engine without it skips each case by name.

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
  await sleep(300)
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
})

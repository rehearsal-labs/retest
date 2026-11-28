import type { TestContext } from 'node:test'
import type { AgentHostOptions } from '../../src/agent/host.ts'
import type { ElementRef } from '../../src/agent/looks.ts'
import type { AgentTreeNode } from '../../src/agent/page-tree.ts'
import type { AgentSession } from '../../src/agent/session.ts'
import type { AgentFakeOptions, AgentFakePage, AgentTreePage, FakeElement } from './agent-fakes.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { AgentHost } from '../../src/agent/host.ts'
import { SessionLooks } from '../../src/agent/looks.ts'
import { nestedTree } from '../../src/agent/page-tree.ts'
import { otherFramesProblem, treeRecipeProblem } from '../../src/agent/recipes.ts'
import { SessionBudget } from '../../src/runner/sessions.ts'
import { agentFakeLauncher } from './agent-fakes.ts'

// An agent session's look at the whole page with a fake browser: a driver that cannot look at a whole page refuses by
// name and the page is not asked; the look hands out a reference for each element, which acts through the node the look
// listed, found again by its role and name and pinned to it; a reference from before the page opened another document,
// or to an element the page took away, is refused with nothing sent; a held secret comes back as its placeholder; and a
// reference becomes a recipe only when a read proves the recipe finds that one element.

type Opened<Page> = { session: AgentSession; page: Page }

async function openOn(t: TestContext, engine: 'chromium' | 'firefox', fake: AgentFakeOptions, host: Partial<AgentHostOptions> = {}): Promise<Opened<AgentFakePage>> {
  const { launch, browsers } = agentFakeLauncher(fake)
  const agents = new AgentHost({
    targets: { browser: { engine, executablePath: `/fake/${engine}` } },
    budget: new SessionBudget({ perOwner: 4, host: 8 }),
    logFolder: '/tmp/retest-agent-unit-logs',
    launchers: { [engine]: launch },
    timeouts: { setup: 2000, action: 1000, navigation: 1000, assertion: 300, cleanup: 300 },
    ...host,
  })
  t.after(() => agents.close())
  const opened = await agents.open({ owner: 'agent-1', app: 'owner', purpose: 'discovery', target: 'browser', engine, baseUrl: 'http://127.0.0.1:4173' })
  assert.ok(opened.ok, opened.ok ? '' : opened.failure.message)
  const page = browsers.at(-1)?.pages.at(-1)
  assert.ok(page !== undefined)
  return { session: opened.session, page }
}

async function openTree(t: TestContext, host: Partial<AgentHostOptions> = {}): Promise<Opened<AgentTreePage>> {
  const { session, page } = await openOn(t, 'chromium', { tree: true }, host)
  assert.ok(isTreePage(page), 'the fake page looks at the whole page')
  return { session, page }
}

function isTreePage(page: AgentFakePage): page is AgentTreePage {
  return 'placeTreeNode' in page
}

/** The elements of a look, in its order, as `role name` beside their references. */
async function lookAt(session: AgentSession): Promise<AgentTreeNode[]> {
  const observed = await session.observeTree()
  assert.ok(observed.ok, observed.ok ? '' : observed.failure.message)
  return [...observed.tree.root.children]
}

const toolbar: FakeElement[] = [
  { role: 'button', name: 'Save', testId: 'save', text: 'Save' },
  { role: 'button', name: 'Delete', testId: 'delete-1', text: 'Delete' },
  { role: 'button', name: 'Delete', testId: 'delete-2', text: 'Delete' },
]

describe('a look at the whole page', () => {
  test('a driver that cannot look at a whole page refuses by name, and the page is not asked', async (t) => {
    const { session, page } = await openOn(t, 'firefox', { identity: true })
    page.show(toolbar)
    const observed = await session.observeTree()
    assert.ok(!observed.ok)
    assert.equal(observed.failure.class, 'unsupported')
    assert.equal(observed.failure.message, 'The firefox driver cannot look at a whole page yet, so Retest read nothing.')
    assert.deepEqual(page.commands, [])
  })

  test("the look lists the page's root and every element in it, each with a reference of the session's look", async (t) => {
    const { session, page } = await openTree(t)
    page.show(toolbar)
    const observed = await session.observeTree()
    assert.ok(observed.ok, observed.ok ? '' : observed.failure.message)
    const { tree } = observed
    assert.equal(tree.sessionId, session.sessionId)
    assert.equal(tree.observationId, 'o1')
    assert.equal(tree.root.role, 'RootWebArea')
    assert.equal(tree.nodesTruncated, false)
    assert.deepEqual(tree.root.children.map((node) => [node.role, node.name, node.ref]), [
      ['button', 'Save', { sessionId: session.sessionId, observationId: 'o1', element: 0 }],
      ['button', 'Delete', { sessionId: session.sessionId, observationId: 'o1', element: 1 }],
      ['button', 'Delete', { sessionId: session.sessionId, observationId: 'o1', element: 2 }],
    ])
    assert.deepEqual(page.commands.map((command) => command.kind), ['observeTree'])
  })

  test('an action on a reference finds its node again by role and name, and goes to that node, of two that show the same', async (t) => {
    const { session, page } = await openTree(t)
    page.show([
      { role: 'textbox', name: 'Title', testId: 'f-1', text: '' },
      { role: 'textbox', name: 'Title', testId: 'f-2', text: '' },
    ])
    const [, second] = await lookAt(session)
    const ref = second?.ref
    assert.ok(ref !== undefined)
    const typed = await session.act({ kind: 'fill', ref, value: 'Draft' })
    assert.ok(typed.result.ok, typed.result.ok ? '' : typed.result.failure.message)
    assert.equal(typed.input, 'sent')
    assert.deepEqual(typed.locator, { by: 'role', role: 'textbox', name: 'Title', pick: 1 })
    assert.deepEqual(page.typed, [{ testId: 'f-2', value: 'Draft' }])
    assert.deepEqual(page.placings.map((placing) => placing.locators), [[{ by: 'role', role: 'textbox', name: 'Title' }]])
  })

  test('a reference from before the page opened another document is refused, and nothing is sent', async (t) => {
    const { session, page } = await openTree(t)
    page.show(toolbar)
    const [save] = await lookAt(session)
    const ref = save?.ref
    assert.ok(ref !== undefined)
    page.open('/other')
    const action = await session.act({ kind: 'click', ref })
    assert.ok(!action.result.ok)
    assert.equal(action.input, 'not_sent')
    assert.equal(action.result.failure.details?.['refused'], 'new-document')
    assert.deepEqual(page.placings, [])
    assert.deepEqual(page.commands.map((command) => command.kind), ['observeTree'])
  })

  test('an element the page took away is refused as stale, and nothing is sent', async (t) => {
    const { session, page } = await openTree(t)
    page.show(toolbar)
    const [save] = await lookAt(session)
    const ref = save?.ref
    assert.ok(ref !== undefined)
    page.show(toolbar.map((element) => ({ ...element })))
    const action = await session.act({ kind: 'click', ref })
    assert.ok(!action.result.ok)
    assert.equal(action.input, 'not_sent')
    assert.equal(action.result.failure.details?.['refused'], 'changed')
    assert.match(action.result.failure.message, /^o1\.e0 of [a-z0-9]{10}:owner is stale: the element o1 listed is no longer on the page\. Look again\.$/)
    assert.deepEqual(page.commands.map((command) => command.kind), ['observeTree'])
  })

  test('a reference whose frame, or page, opened another document is refused as new-document, and nothing is sent', async (t) => {
    const { session, page } = await openTree(t)
    page.show(toolbar)
    const [save] = await lookAt(session)
    const ref = save?.ref
    assert.ok(ref !== undefined)
    page.documentGone = true
    const action = await session.act({ kind: 'click', ref })
    assert.ok(!action.result.ok)
    assert.equal(action.input, 'not_sent')
    assert.equal(action.result.failure.details?.['refused'], 'new-document')
    assert.match(action.result.failure.message, /^o1\.e0 of [a-z0-9]{10}:owner is stale: the frame it is in, or the page, opened another document since o1 was taken\. Look again\.$/)
    assert.deepEqual(page.commands.map((command) => command.kind), ['observeTree'])
  })

  test('an element no locator finds is refused by name, and nothing is sent', async (t) => {
    const { session, page } = await openTree(t)
    page.show([{ role: 'DisclosureTriangle', name: 'Details', text: 'Details' }])
    const [details] = await lookAt(session)
    const ref = details?.ref
    assert.ok(ref !== undefined)
    const action = await session.act({ kind: 'click', ref })
    assert.ok(!action.result.ok)
    assert.equal(action.input, 'not_sent')
    assert.equal(action.result.failure.details?.['refused'], 'unlocated')
    assert.deepEqual(page.placings.map((placing) => placing.locators), [[{ by: 'css', selector: '*' }]], 'a role no role locator takes is found among every element')
  })

  test('a secret the host holds comes back as its placeholder, hidden names the part, and the element still acts by its role alone', async (t) => {
    const { session, page } = await openTree(t, { secrets: { values: { password: { value: 'correct horse battery staple' } } } })
    page.show([{ role: 'button', name: 'Copy correct horse battery staple', testId: 'copy', text: '' }])
    const observed = await session.observeTree()
    assert.ok(observed.ok, observed.ok ? '' : observed.failure.message)
    const [copy] = observed.tree.root.children
    assert.equal(copy?.name, 'Copy {{password}}')
    assert.deepEqual(copy?.hidden, ['name'])
    assert.equal(JSON.stringify(observed).includes('correct horse'), false)
    const ref = copy?.ref
    assert.ok(ref !== undefined)
    const clicked = await session.act({ kind: 'click', ref })
    assert.ok(clicked.result.ok, clicked.result.ok ? '' : clicked.result.failure.message)
    assert.deepEqual(clicked.locator, { by: 'role', role: 'button', pick: 0 }, 'a name that holds a secret never goes to the page')
  })
})

describe('a recipe from a reference of a look at the whole page', () => {
  test('is proven when its one match is the referenced node, and refused when it finds two or another', async (t) => {
    const { session, page } = await openTree(t)
    page.show(toolbar)
    const [save, , secondDelete] = await lookAt(session)
    const saveRef = save?.ref
    const deleteRef = secondDelete?.ref
    assert.ok(saveRef !== undefined && deleteRef !== undefined)
    const proven = await session.recipe(saveRef, { by: 'role', role: 'button', name: 'Save' })
    assert.ok(proven.ok, proven.ok ? '' : proven.failure.message)
    assert.equal(proven.described, "getByRole('button', { name: 'Save' })")
    const twins = await session.recipe(deleteRef, { by: 'role', role: 'button', name: 'Delete' })
    assert.ok(!twins.ok)
    assert.deepEqual([twins.failure.class, twins.failure.details?.['refused']], ['ambiguous', 'ambiguous'])
    const other = await session.recipe(deleteRef, { by: 'testId', value: 'delete-1' })
    assert.ok(!other.ok)
    assert.equal(other.failure.details?.['refused'], 'other-element')
    const own = await session.recipe(deleteRef, { by: 'testId', value: 'delete-2' })
    assert.ok(own.ok, own.ok ? '' : own.failure.message)
  })

  // Two frames, each with a Pay button, and a Back button in the page's own document.
  const framed: FakeElement[] = [
    { role: 'button', name: 'Pay', testId: 'pay', text: 'Pay', frame: 'payment' },
    { role: 'button', name: 'Pay', testId: 'ad-pay', text: 'Pay', frame: 'ad' },
    { role: 'button', name: 'Back', testId: 'back', text: 'Back' },
  ]
  const pay = { by: 'role', role: 'button', name: 'Pay' } as const
  const inPayment = [{ by: 'testId', value: 'payment' }] as const

  async function framedRefs(t: TestContext): Promise<{ session: AgentSession; page: AgentTreePage; payRef: ElementRef; backRef: ElementRef }> {
    const { session, page } = await openTree(t)
    page.show(framed)
    const [payNode, , backNode] = await lookAt(session)
    const payRef = payNode?.ref
    const backRef = backNode?.ref
    assert.ok(payRef !== undefined && backRef !== undefined)
    return { session, page, payRef, backRef }
  }

  test('of an element inside a frame is proven when it names that frame and its own steps find that element alone there', async (t) => {
    const { session, page, payRef } = await framedRefs(t)
    const proven = await session.recipe(payRef, { ...pay, frame: [...inPayment] })
    assert.ok(proven.ok, proven.ok ? '' : proven.failure.message)
    assert.deepEqual(proven.locator, { ...pay, frame: [{ by: 'testId', value: 'payment' }] })
    assert.equal(proven.described, "frame(getByTestId('payment')).getByRole('button', { name: 'Pay' })")
    assert.deepEqual(page.placings.map((placing) => placing.locators), [[pay]], "the node was found again with the recipe's own steps")
  })

  test('naming no frame for an element inside one, or a frame for an element of the page itself, is refused as other-frames', async (t) => {
    const { session, payRef, backRef } = await framedRefs(t)
    const unframed = await session.recipe(payRef, pay)
    assert.ok(!unframed.ok)
    assert.equal(unframed.failure.details?.['refused'], 'other-frames')
    assert.equal(unframed.failure.message, "o1.e0 is inside a frame, and getByRole('button', { name: 'Pay' }) names no frame. A recipe names each frame its element is inside, outermost first, by the element that holds it.")
    const overframed = await session.recipe(backRef, { by: 'role', role: 'button', name: 'Back', frame: [...inPayment] })
    assert.ok(!overframed.ok)
    assert.equal(overframed.failure.details?.['refused'], 'other-frames')
    assert.match(overframed.failure.message, /^o1\.e2 is in the page's own document, and frame\(getByTestId\('payment'\)\)\.getByRole\('button', \{ name: 'Back' \}\) names one frame\./)
  })

  test('naming another frame that holds an element like it is refused as other-element, and a frame the page lacks as not-found', async (t) => {
    const { session, payRef } = await framedRefs(t)
    const other = await session.recipe(payRef, { ...pay, frame: [{ by: 'testId', value: 'ad' }] })
    assert.ok(!other.ok)
    assert.equal(other.failure.details?.['refused'], 'other-element')
    assert.match(other.failure.message, /finds another element through the frames it names, and it is not the element o1\.e0 names/)
    const missing = await session.recipe(payRef, { ...pay, frame: [{ by: 'testId', value: 'nowhere' }] })
    assert.ok(!missing.ok)
    assert.deepEqual([missing.failure.class, missing.failure.details?.['refused']], ['not_found', 'not-found'])
    assert.match(missing.failure.message, /frame\(getByTestId\('nowhere'\)\) found no frame\.$/)
  })

  test('a frame kept by its place is no durable recipe, and is refused before the page is asked', async (t) => {
    const { session, page, payRef } = await framedRefs(t)
    const placed = await session.recipe(payRef, { ...pay, frame: [{ by: 'css', selector: 'iframe', pick: 0 }] })
    assert.ok(!placed.ok)
    assert.equal(placed.failure.details?.['refused'], 'placed')
    assert.deepEqual(page.placings, [])
  })

  test('a frame whose document is no longer the one the look read is refused as new-document, before the read and between the reads', async (t) => {
    const { session, page, payRef } = await framedRefs(t)
    page.documentGone = true
    const before = await session.recipe(payRef, { ...pay, frame: [...inPayment] })
    assert.ok(!before.ok)
    assert.equal(before.failure.details?.['refused'], 'new-document')
    page.documentGone = false
    page.afterRead = () => {
      page.documentGone = true
    }
    const between = await session.recipe(payRef, { ...pay, frame: [{ by: 'testId', value: 'ad' }] })
    assert.ok(!between.ok)
    assert.equal(between.failure.details?.['refused'], 'new-document', between.failure.message)
  })

  test('names as many frames as its element is inside, whatever it is told of them', () => {
    const problem = otherFramesProblem({ observationId: 'o2', element: 4, inside: 3, locator: { ...pay, frame: [...inPayment] } })
    assert.equal(problem.message, "o2.e4 is inside 3 frames, each in the one before, and frame(getByTestId('payment')).getByRole('button', { name: 'Pay' }) names one frame. A recipe names each frame its element is inside, outermost first, by the element that holds it.")
    assert.deepEqual(problem.details, { refused: 'other-frames', frames: 3 })
  })

  test('the proof reads the place of the node among the recipe’s matches', () => {
    const locator = { by: 'role', role: 'button', name: 'Delete' } as const
    assert.equal(treeRecipeProblem({ observationId: 'o2', element: 4, place: { place: 0, count: 1 }, locator }), undefined)
    assert.equal(treeRecipeProblem({ observationId: 'o2', element: 4, place: { place: 1, count: 2 }, locator })?.details?.['refused'], 'ambiguous')
    assert.equal(treeRecipeProblem({ observationId: 'o2', element: 4, place: { place: -1, count: 0 }, locator })?.details?.['refused'], 'not-found')
    assert.match(treeRecipeProblem({ observationId: 'o2', element: 4, place: { place: -1, count: 1 }, locator })?.message ?? '', /^getByRole\('button', \{ name: 'Delete' \}\) finds another element, and it is not the element o2\.e4 names\./)
  })
})

describe('the references of a look at the whole page', () => {
  const element = { node: '7', role: 'button', name: 'Save' }

  test('are good on the document the look read, for a place its list has, and are no locator look’s', () => {
    const looks = new SessionLooks('k3v9q0x2mb:owner')
    const tree = looks.serveTree([element], looks.generation)
    const ref = { sessionId: looks.sessionId, observationId: tree.observationId, element: 0 }
    assert.equal(looks.resolveTree(ref)?.ok, true)
    assert.equal(looks.resolveTree({ ...ref, element: 1 })?.ok, false)
    assert.equal(looks.resolve(ref).ok, false, 'a locator look resolves none of them')
    assert.equal(looks.resolveTree({ ...ref, sessionId: 'aaaaaaaaaa:owner' }), undefined, "another session's reference is resolve()'s to refuse")
    looks.nextDocument()
    const stale = looks.resolveTree(ref)
    assert.equal(stale?.ok === false ? stale.failure.details?.['refused'] : undefined, 'new-document')
  })

  test('nest as the page holds them, a frame’s document under its frame', () => {
    const root = nestedTree(
      [
        { depth: 0, role: 'RootWebArea', name: 'Shop' },
        { depth: 1, role: 'Iframe', name: 'Pay', element: 0 },
        { depth: 2, role: 'RootWebArea', name: 'Payment' },
        { depth: 3, role: 'button', name: 'Pay now', element: 1 },
        { depth: 1, role: 'link', name: 'Back', element: 2 },
      ],
      (place) => ({ sessionId: 's', observationId: 'o1', element: place }),
    )
    assert.deepEqual(root, {
      role: 'RootWebArea',
      name: 'Shop',
      children: [
        { role: 'Iframe', name: 'Pay', ref: { sessionId: 's', observationId: 'o1', element: 0 }, children: [{ role: 'RootWebArea', name: 'Payment', children: [{ role: 'button', name: 'Pay now', ref: { sessionId: 's', observationId: 'o1', element: 1 }, children: [] }] }] },
        { role: 'link', name: 'Back', ref: { sessionId: 's', observationId: 'o1', element: 2 }, children: [] },
      ],
    })
    assert.equal(nestedTree([{ depth: 0, role: 'RootWebArea', name: 'A' }, { depth: 0, role: 'RootWebArea', name: 'B' }], () => ({ sessionId: 's', observationId: 'o1', element: 0 })), undefined, 'two roots make no tree')
  })
})

import type { ChromeNode, DocumentNodes, FieldKind, FrameUnread } from '../../src/browser/page-tree.ts'
import type { TreeNode } from '../../src/protocol/page-tree.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { fieldCandidates, readTreeNodeHandle, shapeTree, wholePageUnread, writeTreeNodeHandle } from '../../src/browser/page-tree.ts'
import { fieldKindsFunction, frameOwnersFunction } from '../../src/browser/page-scripts.ts'
import { commandResultSchema, describeCommand, pageCommandSchema } from '../../src/protocol/commands.ts'
import { treeNodeLimit, treeTextLimit } from '../../src/protocol/page-tree.ts'
import { parse } from '../../src/protocol/schema.ts'
import { Redactor } from '../../src/runner/redactor.ts'
import { isRecord, protocolError, scriptedPage, value } from './browser-fixtures.ts'

// A look at the whole page from Chrome's accessibility tree, on its own: what Chrome marks ignored is left out and its
// children take its place, the boxes text is laid out in are left out and runs of text side by side are one node, joined
// as Chrome gives them, the page's order is kept however Chrome lists its nodes, states are read, a password field's
// value is never kept and the names around it are withheld, each frame's document is under its frame element's node,
// each element names the documents the look read on its way, the caps end the walk and say so, and a held secret comes
// back as its placeholder. Real pages are the integration tests'.

/** A node of a tree a test writes: Chrome's role, name, value and properties, its DOM node id, and its children. */
type Written = {
  role: string
  name?: string
  value?: string | number
  ignored?: boolean
  dom?: number
  properties?: Record<string, string | number | boolean>
  children?: Written[]
}

/** The tree as Chrome lists it: its root first, then breadth first, as `Accessibility.getFullAXTree` walks it. */
function chromeTree(root: Written): ChromeNode[] {
  const listed: ChromeNode[] = []
  const queue: { node: Written; id: string }[] = [{ node: root, id: '1' }]
  let next = 2
  // Read by place, not shifted off, so a tree of a hundred thousand nodes is listed in one pass.
  for (let place = 0, item = queue[0]; item !== undefined; place += 1, item = queue[place]) {
    const { node, id } = item
    const childIds = (node.children ?? []).map((child) => {
      const childId = String(next++)
      queue.push({ node: child, id: childId })
      return childId
    })
    const properties = Object.entries(node.properties ?? {}).map(([name, read]) => ({ name, value: { type: typeof read === 'boolean' ? 'boolean' : 'token', value: read } }))
    listed.push({
      nodeId: id,
      ignored: node.ignored === true,
      role: { type: 'role', value: node.role },
      ...(node.name === undefined ? {} : { name: { type: 'computedString', value: node.name } }),
      ...(node.value === undefined ? {} : { value: { type: 'string', value: node.value } }),
      ...(properties.length === 0 ? {} : { properties }),
      ...(childIds.length === 0 ? {} : { childIds }),
      ...(node.dom === undefined ? {} : { backendDOMNodeId: node.dom }),
    })
  }
  return listed
}

// Fields and frames by the DOM node id of their element, written as an object's keys, in the document of `token`.
function documentOf(root: Written, fields: Record<string, FieldKind> = {}, frames: Record<string, DocumentNodes | FrameUnread> = {}, token = 'page-token'): DocumentNodes {
  return {
    nodes: chromeTree(root),
    document: token,
    fields: new Map(Object.entries(fields).map(([id, kind]): [number, FieldKind] => [Number(id), kind])),
    frames: new Map(Object.entries(frames).map(([id, frame]): [number, DocumentNodes | FrameUnread] => [Number(id), frame])),
  }
}

/** Where a look's elements are found again, as the page wrote them. */
function handles(look: { elements: readonly string[] }): unknown[] {
  return look.elements.map(readTreeNodeHandle)
}

/** Each node as `depth role "name"`, to read a look's shape at a glance. */
function outline(nodes: readonly TreeNode[]): string[] {
  return nodes.map((node) => `${node.depth} ${node.role} ${JSON.stringify(node.name)}`)
}

const page = (children: Written[]): Written => ({ role: 'RootWebArea', name: 'Sign in', dom: 1, children })

describe('shaping Chrome’s tree', () => {
  test('ignored nodes are left out and their children take their place, in the page’s order', () => {
    const look = shapeTree(
      documentOf(
        page([
          { role: 'generic', ignored: true, dom: 2, children: [{ role: 'heading', name: 'Welcome', dom: 3, properties: { level: 1 } }, { role: 'none', ignored: true, children: [{ role: 'button', name: 'Go', dom: 4 }] }] },
          { role: 'link', name: 'Help', dom: 5 },
        ]),
      ),
    )
    assert.deepEqual(outline(look.nodes), ['0 RootWebArea "Sign in"', '1 heading "Welcome"', '1 button "Go"', '1 link "Help"'])
    assert.equal(look.nodes[1]?.level, 1)
    assert.equal(look.nodesTruncated, false)
  })

  test('the boxes text is laid out in are left out, and runs of text side by side are one node, joined as Chrome gives them', () => {
    const look = shapeTree(
      documentOf(
        page([
          {
            role: 'paragraph',
            dom: 2,
            children: [
              { role: 'StaticText', name: 'Hello ', dom: 3, children: [{ role: 'InlineTextBox', name: 'Hello ' }] },
              { role: 'generic', ignored: true, children: [{ role: 'StaticText', name: 'world', dom: 4 }] },
              { role: 'generic', ignored: true, children: [{ role: 'StaticText', name: 'again', dom: 5 }] },
            ],
          },
          { role: 'button', name: 'Save', dom: 6, children: [{ role: 'StaticText', name: 'Save', dom: 7 }] },
        ]),
      ),
    )
    assert.deepEqual(outline(look.nodes), ['0 RootWebArea "Sign in"', '1 paragraph ""', '2 StaticText "Hello worldagain"', '1 button "Save"', '2 StaticText "Save"'])
    assert.equal(look.nodes.some((node) => node.role === 'InlineTextBox'), false)
  })

  test('states are read as Chrome gives them, and a role is written as getByRole takes it', () => {
    const look = shapeTree(
      documentOf(
        page([
          { role: 'checkbox', name: 'Remember me', dom: 2, properties: { checked: 'mixed', required: true, invalid: 'true', focused: true } },
          { role: 'button', name: 'Menu', dom: 3, properties: { expanded: false, pressed: 'false', disabled: true } },
          { role: 'tab', name: 'Billing', dom: 4, properties: { selected: true, invalid: 'false' } },
          { role: 'image', name: 'Logo', dom: 5 },
        ]),
      ),
    )
    const [, remember, menu, billing, logo] = look.nodes
    assert.deepEqual(remember, { depth: 1, role: 'checkbox', name: 'Remember me', checked: 'mixed', required: true, invalid: true, focused: true, element: 0 })
    assert.deepEqual(menu, { depth: 1, role: 'button', name: 'Menu', expanded: false, pressed: false, disabled: true, element: 1 })
    assert.deepEqual(billing, { depth: 1, role: 'tab', name: 'Billing', selected: true, element: 2 })
    assert.deepEqual(logo, { depth: 1, role: 'img', name: 'Logo', element: 3 })
  })

  test('each element is numbered with where the page finds it; text, a list marker and the document are not elements', () => {
    const look = shapeTree(documentOf(page([{ role: 'listitem', dom: 2, children: [{ role: 'ListMarker', name: '1. ', dom: 3 }, { role: 'StaticText', name: 'First', dom: 4 }] }, { role: 'generic', name: 'No node' }])))
    assert.deepEqual(handles(look), [{ node: 2, frames: [], documents: ['page-token'] }])
    assert.deepEqual(look.nodes.map((node) => node.element), [undefined, 0, undefined, undefined, undefined])
  })

  test('the root comes first however Chrome lists the nodes', () => {
    const nodes = chromeTree(page([{ role: 'navigation', name: 'Main', dom: 2, children: [{ role: 'link', name: 'Home', dom: 3 }] }, { role: 'main', dom: 4, children: [{ role: 'heading', name: 'Tasks', dom: 5 }] }]))
    const [root, ...rest] = nodes
    assert.ok(root !== undefined)
    const look = shapeTree({ nodes: [root, ...rest.reverse()], document: 'page-token', fields: new Map(), frames: new Map() })
    assert.deepEqual(outline(look.nodes), ['0 RootWebArea "Sign in"', '1 navigation "Main"', '2 link "Home"', '1 main ""', '2 heading "Tasks"'])
  })
})

describe('fields and their values', () => {
  const form = page([
    { role: 'textbox', name: 'Email', value: 'ada@example.com', dom: 2, properties: { editable: 'plaintext' }, children: [{ role: 'generic', dom: 20, children: [{ role: 'StaticText', name: 'ada@example.com', dom: 21 }] }] },
    { role: 'textbox', name: 'Password', value: '•••••••', dom: 3, properties: { editable: 'plaintext' }, children: [{ role: 'generic', dom: 30, children: [{ role: 'StaticText', name: '•••••••', dom: 31 }] }] },
    { role: 'slider', name: 'Volume', value: 40, dom: 4 },
  ])

  test('a password field is marked, with no value and nothing inside it; what a field of plain text shows inside it is its value', () => {
    const look = shapeTree(documentOf(form, { 2: 'other', 3: 'password', 4: 'other' }))
    assert.deepEqual(look.nodes, [
      { depth: 0, role: 'RootWebArea', name: 'Sign in' },
      { depth: 1, role: 'textbox', name: 'Email', value: 'ada@example.com', element: 0 },
      { depth: 1, role: 'textbox', name: 'Password', password: true, element: 1 },
      { depth: 1, role: 'slider', name: 'Volume', value: '40', element: 2 },
    ])
    assert.equal(JSON.stringify(look).includes('•'), false)
  })

  test('a value is kept only for a field its document said is no password field', () => {
    const unchecked = shapeTree(documentOf(form))
    assert.equal(unchecked.nodes.some((node) => node.value !== undefined), false)
    const gone = shapeTree(documentOf(form, { 2: 'gone', 3: 'gone', 4: 'other' }))
    assert.deepEqual(gone.nodes.map((node) => [node.name, node.value, node.password]), [['Sign in', undefined, undefined], ['Email', undefined, undefined], ['Password', undefined, undefined], ['Volume', '40', undefined]])
  })

  test('every node around a password field but the root has its name withheld, since Chrome may make it from what the field holds', () => {
    const wrapped = page([
      {
        role: 'form',
        name: 'Sign in •••',
        dom: 2,
        children: [
          { role: 'LabelText', name: 'Password •••••••', dom: 3, children: [{ role: 'StaticText', name: 'Password ', dom: 4 }, { role: 'textbox', name: 'Password', value: '•••••••', dom: 5 }] },
          { role: 'button', name: 'Go', dom: 6 },
        ],
      },
    ])
    const look = shapeTree(documentOf(wrapped, { 5: 'password' }))
    assert.deepEqual(look.nodes, [
      { depth: 0, role: 'RootWebArea', name: 'Sign in' },
      { depth: 1, role: 'form', name: '', hidden: ['name'], element: 0 },
      { depth: 2, role: 'LabelText', name: '', hidden: ['name'], element: 1 },
      { depth: 3, role: 'StaticText', name: 'Password ' },
      { depth: 3, role: 'textbox', name: 'Password', password: true, element: 2 },
      { depth: 2, role: 'button', name: 'Go', element: 3 },
    ])
    assert.equal(JSON.stringify(look).includes('•'), false)
  })

  test('every field, and every node with a value, is asked about; an ignored one is not', () => {
    const nodes = chromeTree(page([...(form.children ?? []), { role: 'searchbox', name: 'Find', dom: 5 }, { role: 'textbox', ignored: true, dom: 6 }, { role: 'button', name: 'Go', dom: 7 }]))
    assert.deepEqual(fieldCandidates(nodes).sort((first, second) => first - second), [2, 3, 4, 5])
  })

  test('the page function that tells fields apart reads their type alone', () => {
    assert.match(fieldKindsFunction, /field\.type === 'password'/)
    assert.doesNotMatch(fieldKindsFunction, /\.value\b|textContent|innerText/)
  })
})

describe('frames', () => {
  test("a frame's document follows its element's node one level deeper, whatever its role, and its elements name the documents on their way", () => {
    const inner = documentOf({ role: 'RootWebArea', name: 'Payment', dom: 1, children: [{ role: 'button', name: 'Pay', dom: 2 }] }, {}, {}, 'payment-token')
    const widget = documentOf({ role: 'RootWebArea', name: 'Widget', dom: 1, children: [{ role: 'button', name: 'Spin', dom: 2 }] }, {}, {}, 'widget-token')
    const look = shapeTree(documentOf(page([{ role: 'Iframe', name: 'Checkout', dom: 9 }, { role: 'application', name: 'Spinner', dom: 12 }, { role: 'button', name: 'Back', dom: 10 }]), {}, { 9: inner, 12: widget }))
    assert.deepEqual(outline(look.nodes), ['0 RootWebArea "Sign in"', '1 Iframe "Checkout"', '2 RootWebArea "Payment"', '3 button "Pay"', '1 application "Spinner"', '2 RootWebArea "Widget"', '3 button "Spin"', '1 button "Back"'])
    assert.deepEqual(handles(look), [
      { node: 9, frames: [], documents: ['page-token'] },
      { node: 2, frames: [9], documents: ['page-token', 'payment-token'] },
      { node: 12, frames: [], documents: ['page-token'] },
      { node: 2, frames: [12], documents: ['page-token', 'widget-token'] },
      { node: 10, frames: [], documents: ['page-token'] },
    ])
  })

  test('what Chrome puts inside a frame element\'s node is never read: the frame comes from its own read, read once', () => {
    const inner = documentOf({ role: 'RootWebArea', name: 'Order', dom: 1, children: [{ role: 'button', name: 'Place order', dom: 2 }] }, {}, {}, 'order-token')
    const inlined = { role: 'RootWebArea', name: 'Order', dom: 1, children: [{ role: 'button', name: 'Place order', dom: 2 }] }
    const look = shapeTree(documentOf(page([{ role: 'Iframe', name: 'Order form', dom: 9, children: [inlined] }]), {}, { 9: inner }))
    assert.deepEqual(outline(look.nodes), ['0 RootWebArea "Sign in"', '1 Iframe "Order form"', '2 RootWebArea "Order"', '3 button "Place order"'])
    assert.deepEqual(handles(look).at(-1), { node: 2, frames: [9], documents: ['page-token', 'order-token'] })
  })

  test("a frame that could not be read says why on its own node, and what Chrome put inside the frame's node is not read", () => {
    const look = shapeTree(documentOf(page([{ role: 'Iframe', name: 'Ads', dom: 9, children: [{ role: 'button', name: 'Inside', dom: 99 }] }]), {}, { 9: { unread: 'Retest found no document in this frame.' } }))
    assert.deepEqual(look.nodes.at(-1), { depth: 1, role: 'Iframe', name: 'Ads', element: 0, unread: 'Retest found no document in this frame.' })
    assert.equal(look.nodes.some((node) => node.name === 'Inside'), false)
    const unlisted = shapeTree(documentOf(page([{ role: 'Iframe', name: 'Closed', dom: 9 }])))
    assert.equal(unlisted.nodes.at(-1)?.unread, 'Retest did not read the document of this frame.')
  })

  test('an element is written where only the page that wrote it reads it, and anything else is no element', () => {
    const handle = { node: 14, frames: [9], documents: ['page-token', 'frame-token'] }
    assert.deepEqual(readTreeNodeHandle(writeTreeNodeHandle(handle)), handle)
    for (const text of ['14', '{"node":14,"frames":[9],"documents":["page-token"]}', '{"node":"14","frames":[],"documents":["a"]}', 'not json']) assert.equal(readTreeNodeHandle(text), undefined, text)
  })

  test('the page function that finds frames finds them by their elements, whatever their role', () => {
    assert.match(frameOwnersFunction, /'iframe, frame, object, embed'/)
  })
})

describe('caps', () => {
  test(`past ${treeNodeLimit} nodes the look stops in the page's order and says it was cut`, () => {
    const rows: Written[] = Array.from({ length: treeNodeLimit }, (_, row) => ({ role: 'row', dom: 10 + row, children: [{ role: 'StaticText', name: `Row ${row}` }] }))
    const look = shapeTree(documentOf(page(rows)))
    assert.equal(look.nodes.length, treeNodeLimit)
    assert.equal(look.nodesTruncated, true)
    // The root, then each row and its text: the last node listed is the row whose text did not fit.
    assert.deepEqual(outline(look.nodes.slice(-2)), [`2 StaticText "Row ${treeNodeLimit / 2 - 2}"`, '1 row ""'])
  })

  test(`a look of exactly ${treeNodeLimit} nodes is whole`, () => {
    const look = shapeTree(documentOf(page(Array.from({ length: treeNodeLimit - 1 }, (_, item) => ({ role: 'listitem', dom: 10 + item })))))
    assert.equal(look.nodes.length, treeNodeLimit)
    assert.equal(look.nodesTruncated, false)
  })

  test(`a name or a value past ${treeTextLimit} code units is cut, and says which`, () => {
    const long = 'x'.repeat(treeTextLimit + 5)
    const look = shapeTree(documentOf(page([{ role: 'paragraph', dom: 2, children: [{ role: 'StaticText', name: long }] }, { role: 'textbox', name: 'Notes', value: long, dom: 3 }]), { 3: 'other' }))
    assert.deepEqual(look.nodes[2], { depth: 2, role: 'StaticText', name: 'x'.repeat(treeTextLimit), cut: ['name'] })
    assert.deepEqual(look.nodes[3], { depth: 1, role: 'textbox', name: 'Notes', value: 'x'.repeat(treeTextLimit), element: 1, cut: ['value'] })
  })

  test(`runs of text joined into one count toward the ${treeNodeLimit}, and a text past ${treeTextLimit} takes no more`, () => {
    const spans: Written[] = Array.from({ length: 100_000 }, () => ({ role: 'generic', ignored: true, children: [{ role: 'StaticText', name: 'ab' }] }))
    const look = shapeTree(documentOf(page([{ role: 'code', dom: 2, children: spans }])))
    assert.equal(look.nodesTruncated, true, 'the walk ends at the cap')
    assert.deepEqual(look.nodes.map((node) => [node.role, node.name.length, node.cut]), [['RootWebArea', 7, undefined], ['code', 0, undefined], ['StaticText', treeTextLimit, ['name']]])
  })
})

describe('redaction', () => {
  test('a held secret comes back as its placeholder, and hidden names the part that holds it', () => {
    const redactor = new Redactor()
    redactor.learn('password', 'hunter2-secret')
    const look = shapeTree(documentOf(page([{ role: 'StaticText', name: 'Your code is hunter2-secret' }, { role: 'textbox', name: 'Code', value: 'hunter2-secret', dom: 2 }]), { 2: 'other' }))
    const redacted = redactor.redactTree(look)
    assert.deepEqual(redacted.nodes.slice(1), [
      { depth: 1, role: 'StaticText', name: 'Your code is {{password}}', hidden: ['name'] },
      { depth: 1, role: 'textbox', name: 'Code', value: '{{password}}', element: 0, hidden: ['value'] },
    ])
    assert.equal(JSON.stringify(redacted).includes('hunter2'), false)
  })

  test('a secret the page shows split across runs of text is joined as shown, so it is found and hidden', () => {
    const redactor = new Redactor()
    redactor.learn('code', 'ABCD-EFGH')
    const look = shapeTree(documentOf(page([{ role: 'paragraph', dom: 2, children: [{ role: 'StaticText', name: 'Code ' }, { role: 'generic', ignored: true, children: [{ role: 'StaticText', name: 'ABCD' }] }, { role: 'StaticText', name: '-' }, { role: 'generic', ignored: true, children: [{ role: 'StaticText', name: 'EFGH' }] }] }])))
    assert.deepEqual(redactor.redactTree(look).nodes[2], { depth: 2, role: 'StaticText', name: 'Code {{code}}', hidden: ['name'] })
  })

  test('a name the look withheld stays hidden through redaction', () => {
    const redacted = new Redactor().redactTree({ nodes: [{ depth: 0, role: 'LabelText', name: '', hidden: ['name'] }], nodesTruncated: false, elements: [] })
    assert.deepEqual(redacted.nodes[0], { depth: 0, role: 'LabelText', name: '', hidden: ['name'] })
  })

  test('a name cut where a secret may begin keeps back that tail', () => {
    const redactor = new Redactor()
    redactor.learn('password', 'hunter2-secret')
    const redacted = redactor.redactTree({ nodes: [{ depth: 0, role: 'StaticText', name: 'Code: hunter', cut: ['name'] }], nodesTruncated: false, elements: [] })
    assert.deepEqual(redacted.nodes[0], { depth: 0, role: 'StaticText', name: 'Code: ', cut: ['name'] })
  })

  test('a command result of the look is redacted as the look is', () => {
    const redactor = new Redactor()
    redactor.learn('password', 'hunter2-secret')
    const result = redactor.redactCommandResult({ ok: true, kind: 'observeTree', observation: { nodes: [{ depth: 0, role: 'RootWebArea', name: 'Hi hunter2-secret' }], nodesTruncated: false, elements: [] } })
    assert.deepEqual(result.ok && result.kind === 'observeTree' ? result.observation.nodes[0] : undefined, { depth: 0, role: 'RootWebArea', name: 'Hi {{password}}', hidden: ['name'] })
  })
})

describe('the command', () => {
  test('a look at the whole page and its answer read back through their schemas', () => {
    assert.equal(parse(pageCommandSchema, { kind: 'observeTree' }).ok, true)
    assert.equal(parse(pageCommandSchema, { kind: 'observeTree', locator: { by: 'testId', value: 'x' } }).ok, false, 'it takes no locator')
    const answer = { ok: true, kind: 'observeTree', observation: { nodes: [{ depth: 0, role: 'RootWebArea', name: '' }, { depth: 1, role: 'textbox', name: 'Password', password: true, element: 0 }], nodesTruncated: false, elements: ['the driver\'s own'] }, changes: 2 }
    assert.equal(parse(commandResultSchema, answer).ok, true)
    assert.equal(parse(commandResultSchema, { ...answer, observation: { ...answer.observation, elements: [{ node: 4 }] } }).ok, false, 'an element is the driver\'s writing, not its numbering')
    assert.equal(describeCommand({ kind: 'observeTree' }), 'a look at the whole page')
  })

  test('a driver with no look at the whole page refuses it by name', () => {
    assert.deepEqual(wholePageUnread('Firefox'), { class: 'unsupported', message: 'The Firefox driver cannot look at a whole page yet, so Retest read nothing.', details: { inputSent: false } })
  })
})

describe("a Chromium page's look at the whole page", () => {
  // The page's own tree: an email field, a password field, a button, and a frame whose document goes during the read.
  const tree = chromeTree(
    page([
      { role: 'textbox', name: 'Email', value: 'ada@example.com', dom: 11 },
      { role: 'textbox', name: 'Password', value: 'tulip-orbit-42', dom: 12 },
      { role: 'button', name: 'Sign in', dom: 13 },
      { role: 'Iframe', name: 'Help', dom: 14 },
    ]),
  )

  test('asks the page which fields are password fields before it keeps a value, finds frames by their elements, and says a frame that went', async () => {
    const asked: unknown[] = []
    const { page: chromium, sent } = scriptedPage({
      call: (functionDeclaration, params) => {
        if (functionDeclaration === frameOwnersFunction) return Promise.resolve({ result: { type: 'object', objectId: 'owners' } })
        if (functionDeclaration !== fieldKindsFunction) return Promise.reject(new Error('unexpected call'))
        asked.push(params['arguments'])
        return value({ document: 'page-token', kinds: ['other', 'password'] })
      },
      other: (method, params) => {
        const frameId = isRecord(params) ? params['frameId'] : undefined
        if (method === 'Accessibility.getFullAXTree') return frameId === undefined ? Promise.resolve({ nodes: tree }) : Promise.reject(protocolError(method, 'No frame for given id found'))
        if (method === 'DOM.resolveNode' && isRecord(params)) return Promise.resolve({ object: { objectId: `node-${String(params['backendNodeId'])}` } })
        if (method === 'Runtime.getProperties') return Promise.resolve({ result: [{ name: '0', value: { type: 'object', objectId: 'owner-0' } }, { name: 'length', value: { type: 'number', value: 1 } }] })
        if (method === 'DOM.describeNode') return Promise.resolve({ node: { nodeName: 'IFRAME', localName: 'iframe', backendNodeId: 14, frameId: 'F2' } })
        if (method === 'Target.setAutoAttach' || method === 'Runtime.releaseObjectGroup') return Promise.resolve({})
        return Promise.reject(new Error(`unexpected ${method}`))
      },
    })
    const result = await chromium.execute({ kind: 'observeTree' }, 2000)
    assert.ok(result.ok && result.kind === 'observeTree', JSON.stringify(result))
    assert.deepEqual(result.observation.nodes, [
      { depth: 0, role: 'RootWebArea', name: 'Sign in' },
      { depth: 1, role: 'textbox', name: 'Email', value: 'ada@example.com', element: 0 },
      { depth: 1, role: 'textbox', name: 'Password', password: true, element: 1 },
      { depth: 1, role: 'button', name: 'Sign in', element: 2 },
      { depth: 1, role: 'Iframe', name: 'Help', element: 3, unread: 'The frame went away, or opened another document, while Retest read it.' },
    ])
    assert.deepEqual(handles(result.observation).at(0), { node: 11, frames: [], documents: ['page-token'] })
    assert.deepEqual(result.page, { url: 'http://app.test/start' })
    assert.equal(JSON.stringify(result).includes('tulip-orbit-42'), false, 'the password field holds nothing in the answer')
    assert.deepEqual(asked, [[{ objectId: 'node-11' }, { objectId: 'node-12' }]], 'only the fields were asked about, by their nodes')
    assert.deepEqual(sent.filter(({ method }) => method === 'DOM.describeNode').map(({ params }) => params), [{ objectId: 'owner-0' }])
    const worlds = sent.filter(({ method }) => method === 'Page.createIsolatedWorld').map(({ params }) => (isRecord(params) ? params['frameId'] : undefined))
    assert.deepEqual(worlds, ['F1', 'F2'], 'a world is made in each document before its tree is read, and the frame that went is not looked for again')
  })
})

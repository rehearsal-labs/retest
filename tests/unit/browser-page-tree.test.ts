import type { ChromeNode, DocumentNodes, FieldKind, FrameUnread } from '../../src/browser/page-tree.ts'
import type { TreeNode } from '../../src/protocol/page-tree.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { fieldCandidates, frameElements, shapeTree, wholePageUnread } from '../../src/browser/page-tree.ts'
import { fieldKindsFunction } from '../../src/browser/page-scripts.ts'
import { commandResultSchema, describeCommand, pageCommandSchema } from '../../src/protocol/commands.ts'
import { treeNodeLimit, treeTextLimit } from '../../src/protocol/page-tree.ts'
import { parse } from '../../src/protocol/schema.ts'
import { Redactor } from '../../src/runner/redactor.ts'
import { isRecord, scriptedPage, value } from './browser-fixtures.ts'

// A look at the whole page from Chrome's accessibility tree, on its own: what Chrome marks ignored is left out and its
// children take its place, the boxes text is laid out in are left out and runs of text side by side are one node, the
// page's order is kept however Chrome lists its nodes, states are read, a password field's value is never kept, each
// frame's document is under the frame's own node, the caps cut the look and say so, and a held secret comes back as its
// placeholder. Real pages are the integration tests'.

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
  for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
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

// Fields and frames by the DOM node id of their element, written as an object's keys.
function documentOf(root: Written, fields: Record<string, FieldKind> = {}, frames: Record<string, DocumentNodes | FrameUnread> = {}): DocumentNodes {
  return {
    nodes: chromeTree(root),
    fields: new Map(Object.entries(fields).map(([id, kind]): [number, FieldKind] => [Number(id), kind])),
    frames: new Map(Object.entries(frames).map(([id, frame]): [number, DocumentNodes | FrameUnread] => [Number(id), frame])),
  }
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

  test('the boxes text is laid out in are left out, and runs of text side by side are one node, as a reader reads them', () => {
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
    assert.deepEqual(outline(look.nodes), ['0 RootWebArea "Sign in"', '1 paragraph ""', '2 StaticText "Hello world again"', '1 button "Save"', '2 StaticText "Save"'])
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
    assert.deepEqual(look.elements, [{ node: 2, frames: [] }])
    assert.deepEqual(look.nodes.map((node) => node.element), [undefined, 0, undefined, undefined, undefined])
  })

  test('the root comes first however Chrome lists the nodes', () => {
    const nodes = chromeTree(page([{ role: 'navigation', name: 'Main', dom: 2, children: [{ role: 'link', name: 'Home', dom: 3 }] }, { role: 'main', dom: 4, children: [{ role: 'heading', name: 'Tasks', dom: 5 }] }]))
    const [root, ...rest] = nodes
    assert.ok(root !== undefined)
    const look = shapeTree({ nodes: [root, ...rest.reverse()], fields: new Map(), frames: new Map() })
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
  test("a frame's document follows the frame's node one level deeper, and its elements name the frame", () => {
    const inner = documentOf({ role: 'RootWebArea', name: 'Payment', dom: 1, children: [{ role: 'button', name: 'Pay', dom: 2 }] })
    const look = shapeTree(documentOf(page([{ role: 'Iframe', name: 'Checkout', dom: 9 }, { role: 'button', name: 'Back', dom: 10 }]), {}, { 9: inner }))
    assert.deepEqual(outline(look.nodes), ['0 RootWebArea "Sign in"', '1 Iframe "Checkout"', '2 RootWebArea "Payment"', '3 button "Pay"', '1 button "Back"'])
    assert.deepEqual(look.elements, [{ node: 9, frames: [] }, { node: 2, frames: [9] }, { node: 10, frames: [] }])
    assert.deepEqual(frameElements(chromeTree(page([{ role: 'Iframe', dom: 9 }, { role: 'Iframe', ignored: true, dom: 11 }]))), [9])
  })

  test("a frame that could not be read says why on its own node, and what Chrome put inside the frame's node is not read", () => {
    const look = shapeTree(documentOf(page([{ role: 'Iframe', name: 'Ads', dom: 9, children: [{ role: 'button', name: 'Inside', dom: 99 }] }]), {}, { 9: { unread: 'Retest found no document in this frame.' } }))
    assert.deepEqual(look.nodes.at(-1), { depth: 1, role: 'Iframe', name: 'Ads', element: 0, unread: 'Retest found no document in this frame.' })
    assert.equal(look.nodes.some((node) => node.name === 'Inside'), false)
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
    const answer = { ok: true, kind: 'observeTree', observation: { nodes: [{ depth: 0, role: 'RootWebArea', name: '' }, { depth: 1, role: 'textbox', name: 'Password', password: true, element: 0 }], nodesTruncated: false, elements: [{ node: 4, frames: [] }] }, changes: 2 }
    assert.equal(parse(commandResultSchema, answer).ok, true)
    assert.equal(describeCommand({ kind: 'observeTree' }), 'a look at the whole page')
  })

  test('a driver with no look at the whole page refuses it by name', () => {
    assert.deepEqual(wholePageUnread('Firefox'), { class: 'unsupported', message: 'The Firefox driver cannot look at a whole page yet, so Retest read nothing.', details: { inputSent: false } })
  })
})

describe("a Chromium page's look at the whole page", () => {
  // The page's own tree: an email field, a password field, a button, and a frame whose element holds no document.
  const tree = chromeTree(
    page([
      { role: 'textbox', name: 'Email', value: 'ada@example.com', dom: 11 },
      { role: 'textbox', name: 'Password', value: 'tulip-orbit-42', dom: 12 },
      { role: 'button', name: 'Sign in', dom: 13 },
      { role: 'Iframe', name: 'Help', dom: 14 },
    ]),
  )

  test('asks the page which fields are password fields before it keeps a value, and says a frame it could not read', async () => {
    const asked: unknown[] = []
    const { page: chromium, sent } = scriptedPage({
      call: (functionDeclaration, params) => {
        if (functionDeclaration !== fieldKindsFunction) return Promise.reject(new Error('unexpected call'))
        asked.push(params['arguments'])
        return value(['other', 'password'])
      },
      other: (method, params) => {
        if (method === 'Accessibility.getFullAXTree') return Promise.resolve({ nodes: tree })
        if (method === 'DOM.resolveNode' && isRecord(params)) return Promise.resolve({ object: { objectId: `node-${String(params['backendNodeId'])}` } })
        if (method === 'DOM.describeNode') return Promise.resolve({ node: { nodeName: 'IFRAME' } })
        if (method === 'Runtime.releaseObjectGroup') return Promise.resolve({})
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
      { depth: 1, role: 'Iframe', name: 'Help', element: 3, unread: 'Retest found no document in this frame.' },
    ])
    assert.deepEqual(result.page, { url: 'http://app.test/start' })
    assert.equal(JSON.stringify(result).includes('tulip-orbit-42'), false, 'the password field holds nothing in the answer')
    assert.deepEqual(asked, [[{ objectId: 'node-11' }, { objectId: 'node-12' }]], 'only the fields were asked about, by their nodes')
    assert.deepEqual(sent.filter(({ method }) => method === 'DOM.describeNode').map(({ params }) => params), [{ backendNodeId: 14 }])
  })
})

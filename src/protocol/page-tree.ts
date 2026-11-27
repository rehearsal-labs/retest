import { s, type Schema } from './schema.ts'

// A look at the whole page as the page answers it: the nodes of Chrome's accessibility tree a person can perceive or
// use, in the page's order, each naming its depth, so a page of any shape is one flat list with a schema. The agent
// session builds the tree from it and gives each element a reference; nothing here is text written for a reader.

/**
 * How many nodes a look at the whole page lists at most. A table of a few hundred rows, or a feed of a hundred items,
 * fits: each row, cell and run of text is one node.
 */
export const treeNodeLimit = 5000

/** How many UTF-16 code units of a node's name or value a look at the whole page keeps at most: a long paragraph fits. */
export const treeTextLimit = 1000

/** A part of a node that a look at the whole page reads as text: its name, or its value. */
export type TreeNodePart = 'name' | 'value'

/**
 * One node of a look at the whole page, `depth` levels below the page's root, which is at 0. The nodes after it that
 * are deeper, up to the next one that is not, are inside it, in the page's order.
 *
 * `role` is the role Chrome computes, written as `getByRole` takes it wherever a role locator finds the node by it
 * (`img` for Chrome's `image`), and otherwise as Chrome names it, such as `StaticText` for text a person reads,
 * `Iframe` for a frame or `RootWebArea` for a document. `name` is the accessible name Chrome computes; for text, the
 * text itself, runs of text side by side joined into one. `value` is what a field holds, a select's choice or a
 * slider's number, when there is one. What a password field holds is never read: `password` marks such a field, which
 * has no value and nothing inside it.
 *
 * The states are those Chrome gives, each only where it gives it: `disabled`, `required`, `invalid` and `focused`
 * when true; `checked` and `pressed` as true, false or `mixed`; `selected` and `expanded` as true or false; `level`,
 * the level of a heading or of an item in a tree. `element` numbers a node that is an element, as the place in the
 * look's `elements` that says where the page finds it again. `unread`, on a frame's node, says why its document could
 * not be read; a frame that was read has its document's root inside it. `cut` names each part the page held more of than
 * `treeTextLimit`, and `hidden`, which only the parent sets, each part that holds the placeholder of a secret it hid.
 */
export type TreeNode = {
  depth: number
  role: string
  name: string
  value?: string
  password?: true
  disabled?: true
  required?: true
  invalid?: true
  focused?: true
  checked?: boolean | 'mixed'
  pressed?: boolean | 'mixed'
  selected?: boolean
  expanded?: boolean
  level?: number
  element?: number
  unread?: string
  cut?: TreeNodePart[]
  hidden?: TreeNodePart[]
}

/**
 * Where the page finds an element of a look at the whole page again: Chrome's id for its DOM node, and the ids of the
 * frame elements it is inside, outermost first, each in the document around that frame. An id names a node of one
 * renderer only, so a node is the two together.
 */
export type TreeNodeHandle = { node: number; frames: number[] }

/**
 * What `observeTree` saw: its nodes from the page's root, in the page's order and at most `treeNodeLimit` of them, with
 * `nodesTruncated` when the page had more, and `elements`, where the page finds each element again, by the number its
 * node's `element` gives it. A frame's nodes follow its own node, one level deeper.
 */
export type TreeObservation = { nodes: TreeNode[]; nodesTruncated: boolean; elements: TreeNodeHandle[] }

const treeNodePartSchema: Schema<TreeNodePart> = s.enum(['name', 'value'])
const tristate = s.optional(s.union([s.boolean(), s.literal('mixed')]))
const flag = s.optional(s.literal(true))

export const treeNodeSchema: Schema<TreeNode> = s.object({
  depth: s.number({ integer: true, min: 0 }),
  role: s.string(),
  name: s.string(),
  value: s.optional(s.string()),
  password: flag,
  disabled: flag,
  required: flag,
  invalid: flag,
  focused: flag,
  checked: tristate,
  pressed: tristate,
  selected: s.optional(s.boolean()),
  expanded: s.optional(s.boolean()),
  level: s.optional(s.number({ integer: true, min: 1 })),
  element: s.optional(s.number({ integer: true, min: 0 })),
  unread: s.optional(s.string()),
  cut: s.optional(s.array(treeNodePartSchema)),
  hidden: s.optional(s.array(treeNodePartSchema)),
})

export const treeNodeHandleSchema: Schema<TreeNodeHandle> = s.object({ node: s.number({ integer: true }), frames: s.array(s.number({ integer: true })) })

export const treeObservationSchema: Schema<TreeObservation> = s.object({
  nodes: s.array(treeNodeSchema),
  nodesTruncated: s.boolean(),
  elements: s.array(treeNodeHandleSchema),
})

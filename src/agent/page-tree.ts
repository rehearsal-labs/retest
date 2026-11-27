import type { TreeNode, TreeObservation } from '../protocol/page-tree.ts'
import type { ElementRef, TreeElement } from './looks.ts'

// A look at the whole page as an agent session hands it out: the page's flat list made a tree again, each element's
// number made a reference of the session's look. The nodes are the page's, as the parent redacted them.

/**
 * One node of a look at the whole page as an agent session gives it: what the page said of it, redacted, a reference
 * when it is an element, and the nodes inside it in the page's order, a frame's document under the frame's own node.
 * See `TreeNode` for each part.
 */
export type AgentTreeNode = Omit<TreeNode, 'depth' | 'element'> & { readonly ref?: ElementRef; readonly children: readonly AgentTreeNode[] }

/**
 * The tree a look's flat list makes, from its root, each element's number turned into a reference by `refOf`; undefined
 * when the list holds no root, or more than one.
 *
 * @example nestedTree([{ depth: 0, role: 'RootWebArea', name: 'Sign in' }, { depth: 1, role: 'button', name: 'Go', element: 0 }], refOf)?.children[0]?.ref
 */
export function nestedTree(nodes: readonly TreeNode[], refOf: (element: number) => ElementRef): AgentTreeNode | undefined {
  const open: { readonly depth: number; readonly children: AgentTreeNode[] }[] = []
  let root: AgentTreeNode | undefined
  for (const { depth, element, ...shown } of nodes) {
    const children: AgentTreeNode[] = []
    const node: AgentTreeNode = { ...shown, ...(element === undefined ? {} : { ref: refOf(element) }), children }
    while ((open.at(-1)?.depth ?? -1) >= depth) open.pop()
    const parent = open.at(-1)
    if (parent !== undefined) parent.children.push(node)
    else if (root === undefined) root = node
    else return undefined
    open.push({ depth, children })
  }
  return root
}

/**
 * What a session keeps of each element a look at the whole page listed, by its number: where the page finds it, as the
 * driver wrote it, its role, and its name when the look kept it whole and did not withhold it. Undefined when the look numbers an element it does not list, or lists
 * an element it does not number.
 *
 * @example treeElements({ nodes: [{ depth: 0, role: 'button', name: 'Go', element: 0 }], nodesTruncated: false, elements: ['31'] })?.[0]?.name // 'Go'
 */
export function treeElements(observation: TreeObservation): TreeElement[] | undefined {
  const listed = new Map<number, TreeNode>()
  for (const node of observation.nodes) if (node.element !== undefined) listed.set(node.element, node)
  if (listed.size !== observation.elements.length) return undefined
  const elements: TreeElement[] = []
  for (const [element, handle] of observation.elements.entries()) {
    const node = listed.get(element)
    if (node === undefined) return undefined
    const whole = node.cut?.includes('name') !== true && node.hidden?.includes('name') !== true
    elements.push(whole ? { node: handle, role: node.role, name: node.name } : { node: handle, role: node.role })
  }
  return elements
}

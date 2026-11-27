import type { WorldArgument, WorldScope } from './isolated-world.ts'
import type { AriaRole } from '../protocol/aria-role.ts'
import type { Deadline } from '../protocol/deadline.ts'
import type { TextMatch } from '../protocol/locator.ts'
import { ariaRoles } from '../protocol/aria-role.ts'
import { s } from '../protocol/schema.ts'
import { CdpProtocolError } from './cdp/errors.ts'
import { request, sendOptions } from './cdp-results.ts'
import { matchesText } from './text-match.ts'

/** Which elements to ask Chrome's accessibility tree for: any of `roles`, with an accessible name that matches, if given. */
export type RoleQuery = { roles: readonly string[]; name?: TextMatch; exact: boolean }

/** The roles of the form controls a label names. */
export const labelledRoles: readonly AriaRole[] = [
  'textbox',
  'searchbox',
  'combobox',
  'listbox',
  'checkbox',
  'radio',
  'switch',
  'slider',
  'spinbutton',
]

// Chrome's tree names these roles its own way; every other role keeps its WAI-ARIA name.
const chromeRoles: Partial<Record<AriaRole, readonly string[]>> = {
  img: ['image'],
  math: ['math', 'MathMLMath'],
}

// A node that went away since the tree was read, or that belongs to another document, such as a frame's.
const goneNodeMessages = new Set(['No node with given id found', 'Node with given id does not belong to the document'])

// Resolving waits on the page, so a query with many matches sends its requests in batches.
const resolveBatch = 100

const documentSchema = s.object({ result: s.object({ objectId: s.string() }) })
const nameSchema = s.optional(s.object({ value: s.optional(s.string()) }))
const treeSchema = s.object({
  nodes: s.array(s.object({ ignored: s.boolean(), name: nameSchema, backendDOMNodeId: s.optional(s.number({ integer: true })) })),
})
const resolvedSchema = s.object({ object: s.object({ objectId: s.optional(s.string()) }) })
const fullTreeSchema = s.object({
  nodes: s.array(
    s.object({ ignored: s.boolean(), role: s.optional(s.object({ value: s.optional(s.string()) })), name: nameSchema, backendDOMNodeId: s.optional(s.number({ integer: true })) }),
  ),
})

/**
 * The names to ask Chrome's tree for a WAI-ARIA role by.
 *
 * @example chromeRolesFor('img') // ['image']
 */
export function chromeRolesFor(role: AriaRole): readonly string[] {
  return chromeRoles[role] ?? [role]
}

// Chrome's own names for roles, each with the WAI-ARIA role a role locator finds it by.
const ariaSpellings: ReadonlyMap<string, AriaRole> = new Map(ariaRoles.flatMap((role) => (chromeRoles[role] ?? []).map((name): [string, AriaRole] => [name, role])))

/**
 * A role as Chrome's tree names it, written as `getByRole` takes it when Chrome names it its own way, so that a role
 * locator by the role written finds the node; every other role is written as Chrome names it.
 *
 * @example ariaSpelling('image') // 'img'
 */
export function ariaSpelling(chromeRole: string): string {
  return ariaSpellings.get(chromeRole) ?? chromeRole
}

/**
 * Asks Chrome's accessibility tree of the scope's document for the elements a query names, and makes each one an
 * object in the scope's world. Chrome computes every role and name. Nodes it marks as ignored are left out, such
 * as elements under `aria-hidden="true"`; elements that are not rendered or are inert are not in its tree at all.
 */
export async function elementsByRole(scope: WorldScope, query: RoleQuery, deadline: Deadline): Promise<WorldArgument[]> {
  if (scope.frame !== undefined) return frameElementsByRole(scope, scope.frame, query, deadline)
  const { session, context, objectGroup } = scope
  const evaluate = { expression: 'document', contextId: context, objectGroup }
  const document = await request(session, 'Runtime.evaluate', evaluate, documentSchema, sendOptions(deadline))
  const trees = await Promise.all(
    query.roles.map((role) => {
      const params = { objectId: document.result.objectId, role }
      return request(session, 'Accessibility.queryAXTree', params, treeSchema, sendOptions(deadline))
    }),
  )
  const found = new Set<number>()
  for (const node of trees.flatMap((tree) => tree.nodes)) {
    if (node.ignored || node.backendDOMNodeId === undefined) continue
    if (query.name === undefined || matchesText(node.name?.value ?? '', query.name, query.exact)) found.add(node.backendDOMNodeId)
  }
  return resolveAll(scope, [...found], deadline)
}

// A frame of another site that is out of view is never drawn, and Chrome does not answer a query of its tree that waits
// for it to be (`Accessibility.queryAXTree`). So a frame's whole tree is read at once, as Chrome computes it then, and the
// query is answered from it by the same roles and names.
async function frameElementsByRole(scope: WorldScope, frameId: string, query: RoleQuery, deadline: Deadline): Promise<WorldArgument[]> {
  const { nodes } = await request(scope.session, 'Accessibility.getFullAXTree', { frameId }, fullTreeSchema, sendOptions(deadline))
  const found = new Set<number>()
  for (const node of nodes) {
    if (node.ignored || node.backendDOMNodeId === undefined || !query.roles.includes(node.role?.value ?? '')) continue
    if (query.name === undefined || matchesText(node.name?.value ?? '', query.name, query.exact)) found.add(node.backendDOMNodeId)
  }
  return resolveAll(scope, [...found], deadline)
}

async function resolveAll(scope: WorldScope, ids: readonly number[], deadline: Deadline): Promise<WorldArgument[]> {
  return (await resolveNodes(scope, ids, deadline)).flatMap((objectId) => (objectId === undefined ? [] : [{ objectId }]))
}

/**
 * Makes each node Chrome's id names an object in the scope's world, in the order the ids come, or undefined for one
 * that went away since it was read, or belongs to another document.
 *
 * @example await resolveNodes(scope, [311, 312], deadline) // ['object-1', undefined]
 */
export async function resolveNodes(scope: WorldScope, ids: readonly number[], deadline: Deadline): Promise<(string | undefined)[]> {
  const objectIds: (string | undefined)[] = []
  for (let start = 0; start < ids.length; start += resolveBatch) {
    objectIds.push(...(await Promise.all(ids.slice(start, start + resolveBatch).map((id) => resolve(scope, id, deadline)))))
  }
  return objectIds
}

async function resolve({ session, context, objectGroup }: WorldScope, backendNodeId: number, deadline: Deadline): Promise<string | undefined> {
  const params = { backendNodeId, executionContextId: context, objectGroup }
  try {
    const { object } = await request(session, 'DOM.resolveNode', params, resolvedSchema, sendOptions(deadline))
    return object.objectId
  } catch (error) {
    if (error instanceof CdpProtocolError && goneNodeMessages.has(error.protocolMessage)) return undefined
    throw error
  }
}

import type { EventOfType } from './run-record.ts'
import { describeRouteSummary } from '../protocol/routes.ts'
import { plural, printable } from './format.ts'

/**
 * A change to an app's routes as reports name it: the call as the test wrote it, with what an added route answers, or
 * how many routes a removal took away; or a request a route could not answer because the browser refused its answer. A
 * route of the page's browser context is named as `context.route()`.
 *
 * @example describeRouteChange({ operation: 'add', pattern: '/tasks/i', answer: { status: 200, bodyBytes: 2 } }) // 'page.route(/tasks/i) answers 200, 2 bytes'
 */
export function describeRouteChange(event: Pick<EventOfType<'route'>, 'operation' | 'pattern' | 'answer' | 'removed' | 'url' | 'scope'>): string {
  const owner = event.scope === 'context' ? 'context' : 'page'
  const pattern = printable(event.pattern)
  const removed = event.removed === undefined ? '' : ` removed ${plural(event.removed, 'route')}`
  if (event.operation === 'remove') return `${owner}.unroute(${pattern})${removed}`
  if (event.operation === 'removeAll') return `${owner}.unrouteAll()${removed}`
  if (event.operation === 'answer') return `${owner}.route(${pattern}) could not answer ${printable(event.url ?? 'a request')}, which Retest failed`
  const answer = event.answer === undefined ? '' : ` ${'abort' in event.answer ? '' : 'answers '}${describeRouteSummary(event.answer)}`
  return `${owner}.route(${pattern})${answer}`
}

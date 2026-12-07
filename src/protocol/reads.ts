import type { Failure } from './failures.ts'
import type { LocatorRecipe } from './locator.ts'
import type { ElementBox } from './look-facts.ts'
import type { RoutePattern } from './routes.ts'
import { failureSchema } from './failures.ts'
import { describeLocator, locatorRecipeSchema, patternProblem, stringLiteral } from './locator.ts'
import { elementBoxSchema } from './look-facts.ts'
import { describeRoutePattern, routePatternSchema } from './routes.ts'
import { s, type Schema } from './schema.ts'
import { maxTimeout } from './timeouts.ts'

// Lane D6 (C-066 to C-070b): what a test reads of its page and of an element, and what it waits for, as data the test
// file's process sends the runner. The runner looks itself, through the looks it serves and records (R6), holds every
// look while a document is on its way (C-054), keeps the read inside the test's time, and answers with the value alone,
// redacted as page text is. No function of the test's crosses: a predicate is refused before anything is sent.

/** A document's load states, as Playwright names them, in the order a document reaches them. */
export const loadStates = ['commit', 'domcontentloaded', 'load', 'networkidle'] as const

/**
 * A load state a navigation can wait for with `waitUntil`: the document's commit, its `DOMContentLoaded`, its `load`,
 * and Playwright's `networkidle`, no request for half a second.
 */
export type LoadState = (typeof loadStates)[number]

/** A load state `page.waitForLoadState()` waits for: every one but the commit, as Playwright's takes them. */
export type PageLoadState = Exclude<LoadState, 'commit'>

/** The states `locator.waitFor()` waits for, as Playwright names them. */
export const elementStates = ['attached', 'detached', 'visible', 'hidden'] as const

/** What `locator.waitFor()` waits for: one element there, none, one shown, or none shown. */
export type ElementState = (typeof elementStates)[number]

/** The reads of a locator's elements, by the method a test calls. */
export const elementReadMethods = ['textContent', 'innerText', 'inputValue', 'getAttribute', 'boundingBox', 'count', 'isVisible', 'isHidden', 'isEnabled', 'isDisabled', 'isEditable', 'isChecked', 'allTextContents', 'allInnerTexts'] as const

/** A read of a locator's elements, by the method a test calls. */
export type ElementReadMethod = (typeof elementReadMethods)[number]

/** What a test reads of a locator's elements: the method it called, and for `getAttribute` the attribute's name. */
export type ElementRead = { method: Exclude<ElementReadMethod, 'getAttribute'> } | { method: 'getAttribute'; name: string }

/**
 * A read or a wait the test file's process asks the runner for: a read of a locator's elements; a wait for a locator's
 * elements to reach a state; a wait for the page's address to match a pattern and for its document to reach a load
 * state; a wait for a load state alone; and a pause of `ms` milliseconds.
 */
export type ReadRequest =
  | { kind: 'element'; locator: LocatorRecipe; read: ElementRead }
  | { kind: 'waitFor'; locator: LocatorRecipe; state: ElementState }
  | { kind: 'waitForURL'; url: RoutePattern; waitUntil: LoadState }
  | { kind: 'waitForLoadState'; state: PageLoadState }
  | { kind: 'waitForTimeout'; ms: number }

/**
 * What a read gives the test: text, none, a number, a yes or no, a box, or a list of texts. A wait gives none.
 */
export type ReadValue = string | number | boolean | null | ElementBox | string[]

/** How the runner answers a read or a wait: its value, or the runner's own failure. */
export type ReadAnswer = { ok: true; value: ReadValue } | { ok: false; failure: Failure }

const elementReadSchema: Schema<ElementRead> = s.union([
  s.object({ method: s.enum(['textContent', 'innerText', 'inputValue', 'boundingBox', 'count', 'isVisible', 'isHidden', 'isEnabled', 'isDisabled', 'isEditable', 'isChecked', 'allTextContents', 'allInnerTexts']) }),
  s.object({ method: s.literal('getAttribute'), name: s.string() }),
])

export const readRequestSchema: Schema<ReadRequest> = s.discriminatedUnion('kind', [
  s.object({ kind: s.literal('element'), locator: locatorRecipeSchema, read: elementReadSchema }),
  s.object({ kind: s.literal('waitFor'), locator: locatorRecipeSchema, state: s.enum(elementStates) }),
  s.object({ kind: s.literal('waitForURL'), url: routePatternSchema, waitUntil: s.enum(loadStates) }),
  s.object({ kind: s.literal('waitForLoadState'), state: s.enum(['domcontentloaded', 'load', 'networkidle']) }),
  s.object({ kind: s.literal('waitForTimeout'), ms: s.number({ integer: true, min: 0 }) }),
])

export const readValueSchema: Schema<ReadValue> = s.nullable(s.union([s.string(), s.number(), s.boolean(), elementBoxSchema, s.array(s.string())]))

export const readAnswerSchema: Schema<ReadAnswer> = s.union([s.object({ ok: s.literal(true), value: readValueSchema }), s.object({ ok: s.literal(false), failure: failureSchema })])

/**
 * Names a read or a wait as the test wrote it.
 *
 * @example describeRead({ kind: 'element', locator: { by: 'testId', value: 'status' }, read: { method: 'textContent' } }) // "getByTestId('status').textContent()"
 */
export function describeRead(request: ReadRequest): string {
  switch (request.kind) {
    case 'element': {
      const { read } = request
      const argument = read.method === 'getAttribute' ? stringLiteral(read.name) : ''
      return `${describeLocator(request.locator)}.${read.method}(${argument})`
    }
    case 'waitFor':
      return `${describeLocator(request.locator)}.waitFor(${request.state === 'visible' ? '' : `{ state: ${stringLiteral(request.state)} }`})`
    case 'waitForURL':
      return `page.waitForURL(${describeRoutePattern(request.url)}${request.waitUntil === 'load' ? '' : `, { waitUntil: ${stringLiteral(request.waitUntil)} }`})`
    case 'waitForLoadState':
      return `page.waitForLoadState(${request.state === 'load' ? '' : stringLiteral(request.state)})`
    case 'waitForTimeout':
      return `page.waitForTimeout(${request.ms})`
  }
}

/**
 * What the test process and the runner both refuse, as `usage`, in a read the schema lets through: an attribute with no
 * name, a pause longer than any time Retest gives, and a regular expression JavaScript cannot read.
 *
 * @example readRequestProblem({ kind: 'element', locator, read: { method: 'getAttribute', name: '' } }) // 'getAttribute() takes the name of an attribute, such as getAttribute(\'href\').'
 */
export function readRequestProblem(request: ReadRequest): string | undefined {
  if (request.kind === 'element' && request.read.method === 'getAttribute' && request.read.name === '') return "getAttribute() takes the name of an attribute, such as getAttribute('href')."
  if (request.kind === 'waitForTimeout' && request.ms > maxTimeout) return `page.waitForTimeout() takes a whole number of milliseconds from 0 to ${maxTimeout}, received ${request.ms}.`
  if (request.kind !== 'waitForURL' || typeof request.url === 'string' || 'urlPattern' in request.url) return undefined
  const problem = patternProblem(request.url)
  return problem === undefined ? undefined : `page.waitForURL() takes a regular expression JavaScript can read: ${problem}`
}

/** Whether a read waits for exactly one element first, as Playwright's do, rather than reading the page as it is now. */
export function readWaitsForOne(read: ElementRead): boolean {
  return !['count', 'isVisible', 'isHidden', 'allTextContents', 'allInnerTexts'].includes(read.method)
}

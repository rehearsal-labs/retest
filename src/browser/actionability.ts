import type { ActionIntent, Check, DocumentAction, OutsideView, Prepared, Readiness, SelectPlan, ViewArea } from './element-queries.ts'
import type { Point } from './input.ts'
import type { Guard } from './input-guard.ts'
import type { PageWorld } from './isolated-world.ts'
import type { Deadline } from '../protocol/deadline.ts'
import type { Failure } from '../protocol/failures.ts'
import type { LocatorRecipe } from '../protocol/locator.ts'
import type { PageFacts } from '../protocol/page-facts.ts'
import { waitBeforeRead } from '../assertions/wait-before-read.ts'
import { describeEmptyStep, describeLocator, describeStep, locatorSteps } from '../protocol/locator.ts'
import { describeOptionChoice } from '../protocol/option-choices.ts'
import { secretPlaceholder } from '../protocol/secret.ts'
import { CdpTimeoutError } from './cdp/errors.ts'
import { pageFactsOf } from './document-facts.ts'
import { armDocument, armPoint, describeAction, prepare, pressAt } from './element-queries.ts'
import { engineShortOfShadowRoots } from './locate.ts'
import { originRefusal } from './origin-refusal.ts'
import { originAndPath } from './page-url.ts'

/**
 * An element, or the document, that passed every check. `point` is where to act, or null for a key, which goes to
 * the focus. `context` is the document the look ran in, which holds the guard the look armed with `token`, or none
 * for a `select`'s look. `via` is `'label'` when a hidden control is acted on through its label, `scale` the visual
 * viewport's, `page` the page the look read, and `plan` the keys that make a select's choice. An element in a frame
 * has, in `around`, the guards its look armed in the documents around the frame.
 */
export type ReadyTarget = {
  point: Point | null
  context: number
  token: number | null
  around?: readonly Guard[]
  via: 'label' | undefined
  scale: number
  page: PageFacts
  plan: SelectPlan | null
}

/**
 * Where to act, or a `check` or `select` already as asked, which needs no input, in the document `context` names, or
 * why the action cannot go.
 */
export type ActionTarget =
  | ({ ok: true; kind: 'ready' } & ReadyTarget)
  | { ok: true; kind: 'unchanged'; page: PageFacts; context: number }
  | { ok: false; failure: Failure }

/** A navigation the browser has begun in the main frame. Its document replaces the current one when it commits. */
export type PendingNavigation = { url: string }

export type ActionabilityOptions = {
  world: PageWorld
  /** The element to act on, or undefined for input the document takes, which only waits out a navigation. */
  locator: LocatorRecipe | undefined
  intent: ActionIntent
  deadline: Deadline
  /** The navigation the browser is on, if any. While there is one, the page is not looked at. */
  pendingNavigation: () => PendingNavigation | undefined
}

type Unready =
  | Extract<Readiness, { status: 'missing' | 'blocked' }>
  | { status: 'option'; problem: 'missing' | 'disabled'; choice: number }
  | { status: 'navigating'; url: string }
  | { status: 'timeout'; error: CdpTimeoutError }
type Look = { kind: 'settled'; target: ActionTarget } | { kind: 'unready'; unready: Unready }

const firstPauseMs = 20
const maxPauseMs = 200

const fieldTypes = 'a textarea, or an input of type text, search, email, url, tel, password or number'
const checkableKinds = 'a checkbox, a radio button, or an element whose role is checkbox, radio, switch, menuitemcheckbox or menuitemradio'

const becauseOf: Record<Check, string> = {
  attached: 'it was removed from the page while Retest checked it',
  visible: 'it is not visible',
  enabled: 'it is disabled',
  editable: 'it is read-only',
  stable: 'it kept moving',
  'in-view': 'it stays outside the viewport after scrolling',
  'hit-target': 'no element is at its centre',
  focused: 'it did not keep the keyboard focus',
}

/**
 * Resolves the locator again and again until one element passes every check, then returns where to act. More
 * than one match, an element the action cannot use, a choice that names several options, or an origin a fill may
 * not type into fails at once; anything else waits for the deadline. While the browser is opening another
 * document in the frame, the page is not looked at: the element is looked for in the document that arrives. Input
 * the document takes, a key for the page's keyboard, the wheel for the page or a press at a point, has no element, and
 * is ready once no such navigation is under way; a press at a point outside what the viewport shows fails at once.
 *
 * @example const target = await waitUntilActionable({ world, locator, intent, deadline, pendingNavigation })
 */
export async function waitUntilActionable(options: ActionabilityOptions): Promise<ActionTarget> {
  const { deadline } = options
  let last: Unready | undefined
  for (let attempt = 0; ; attempt += 1) {
    const finalRead = deadline.reached
    const looked = await look(options, last)
    if (looked.kind === 'settled') return looked.target
    last = looked.unready
    if (finalRead) return failed(unready(last, options.locator, options.intent, deadline))
    await waitBeforeRead(deadline, Math.min(firstPauseMs * 2 ** attempt, maxPauseMs))
  }
}

async function look({ world, locator, intent, deadline, pendingNavigation }: ActionabilityOptions, last: Unready | undefined): Promise<Look> {
  const pending = pendingNavigation()
  if (pending !== undefined) return { kind: 'unready', unready: { status: 'navigating', url: pending.url } }
  let seen: Prepared
  try {
    const looked = await lookAt(world, locator, intent, deadline)
    if ('outside' in looked) return { kind: 'settled', target: failed(outsideView(looked.outside, intent)) }
    seen = looked
  } catch (error) {
    // A timed-out look keeps the previous readiness reason and retries through the exact deadline.
    if (error instanceof CdpTimeoutError) return { kind: 'unready', unready: last ?? { status: 'timeout', error } }
    throw error
  }
  return lookedAt(seen, locator, intent)
}

// The element's look, or, for input with no element, the document's: a key, the wheel, or a press at a point.
function lookAt(world: PageWorld, locator: LocatorRecipe | undefined, intent: ActionIntent, deadline: Deadline): Promise<Prepared | OutsideView> {
  if (locator !== undefined) return prepare(world, locator, intent, deadline)
  const press = pressAt(intent)
  return press === undefined ? armDocument(world, documentAction(intent), strokesOf(intent), deadline) : armPoint(world, press, deadline)
}

// A point outside what the viewport shows is no point of the page a person could press, in any document.
function outsideView(view: ViewArea, intent: ActionIntent): Failure {
  const span = (from: number, to: number): string => `${cssPixels(from)} to ${cssPixels(to)}`
  return {
    class: 'usage',
    message: `Could not ${describeAction(intent, undefined)}: the point is outside the viewport, which shows x from ${span(view.left, view.right)} and y from ${span(view.top, view.bottom)} CSS pixels. Retest sent nothing.`,
    details: { inputSent: false },
  }
}

// A viewport's edge as a message names it, to a hundredth of a pixel.
function cssPixels(value: number): string {
  return String(Math.round(value * 100) / 100)
}

function lookedAt({ value: readiness, context, around }: Prepared, locator: LocatorRecipe | undefined, intent: ActionIntent): Look {
  switch (readiness.status) {
    case 'ready':
      return { kind: 'settled', target: readyTarget(readiness, context, around) }
    case 'unchanged':
      return { kind: 'settled', target: { ok: true, kind: 'unchanged', page: pageFactsOf(readiness.page), context } }
    case 'missing':
    case 'blocked':
      return { kind: 'unready', unready: readiness }
    default:
      return settledFailure(readiness, elementOf(locator), intent)
  }
}

/**
 * A look that settles the action as a failure, at once, or a choice that waits: one that matched no option yet, or
 * a disabled one.
 */
function settledFailure(
  readiness: Extract<Readiness, { status: 'ambiguous' | 'moved' | 'unsupported' | 'refused' | 'option' | 'invalid' | 'shadow' | 'unreachable' }>,
  locator: LocatorRecipe,
  intent: ActionIntent,
): Look {
  switch (readiness.status) {
    case 'ambiguous':
      return { kind: 'settled', target: failed(ambiguous(readiness.count, locator, intent)) }
    case 'moved':
      return { kind: 'settled', target: failed(moved(locator, intent)) }
    case 'invalid':
      return { kind: 'settled', target: failed(invalidSelector(readiness, locator, intent)) }
    case 'shadow':
      return { kind: 'settled', target: failed(shadowRefused(readiness.host, locator, intent)) }
    case 'unreachable':
      return { kind: 'settled', target: failed(unreachable(readiness.element, locator, intent)) }
    case 'unsupported':
      return { kind: 'settled', target: failed(unsupported(readiness, locator, intent)) }
    case 'refused':
      return { kind: 'settled', target: failed(originRefusal(readiness, intent, locator)) }
    case 'option': {
      const { problem, choice, count } = readiness
      if (problem !== 'ambiguous') return { kind: 'unready', unready: { status: 'option', problem, choice } }
      return { kind: 'settled', target: failed(ambiguousOption(choice, count, locator, intent)) }
    }
  }
}

function readyTarget(readiness: Extract<Readiness, { status: 'ready' }>, context: number, around: readonly Guard[] | undefined): ActionTarget {
  const { point, token, via, scale, page, plan } = readiness
  const through = around === undefined || around.length === 0 ? {} : { around }
  return { ok: true, kind: 'ready', point, context, token, ...through, via: via ?? undefined, scale, page: pageFactsOf(page), plan }
}

// Only an action on an element can meet an element that does not suit it.
function elementOf(locator: LocatorRecipe | undefined): LocatorRecipe {
  if (locator === undefined) throw new Error("Retest's page script judged an element for input the document takes")
  return locator
}

function documentAction({ action }: ActionIntent): DocumentAction {
  if (action === 'press' || action === 'scroll') return action
  throw new Error(`Retest cannot ${action} without an element`)
}

// A key holds its modifiers and is pressed, each released once; the wheel turns once.
function strokesOf(intent: ActionIntent): number {
  return intent.action === 'press' ? intent.strokes : 1
}

/**
 * The failure for a CSS selector the page could not read. It fails at once: the selector is wrong in every document.
 *
 * @example invalidSelector({ step: 0, message: "'::nope' is not a valid selector." }, { by: 'css', selector: '::nope' }, { action: 'click', multiline: false })
 */
export function invalidSelector({ step, message }: { step: number; message: string }, locator: LocatorRecipe, intent: ActionIntent | undefined): Failure {
  const named = locatorSteps(locator)[step]
  const selector = named === undefined ? describeLocator(locator) : describeStep(named, locator.dialect)
  const action = intent === undefined ? `read ${describeLocator(locator)}` : describeAction(intent, locator)
  return { class: 'usage', message: `Could not ${action}: the page cannot read the CSS selector in ${selector}. ${message}`, details: { selector } }
}

/**
 * The failure for a role or label lookup whose search holds an open shadow root, on an engine whose accessibility tree,
 * as Retest reads it, does not look inside one. Chrome's does, so the lookup fails at once rather than find less.
 *
 * @example shadowRefused('<todo-list>', { by: 'role', role: 'button' }, undefined).class // 'unsupported'
 */
export function shadowRefused(host: string, locator: LocatorRecipe, intent: ActionIntent | undefined): Failure {
  const action = intent === undefined ? `read ${describeLocator(locator)}` : describeAction(intent, locator)
  const engine = engineShortOfShadowRoots() ?? 'this browser'
  return {
    class: 'unsupported',
    message: `Could not ${action}: on ${engine}, Retest finds by role or label outside shadow roots only, and the open shadow root of ${host} could hold a match. Find the element by test id, text or CSS.`,
    details: { host },
  }
}

function unreachable(element: string, locator: LocatorRecipe, intent: ActionIntent): Failure {
  return {
    class: 'unsupported',
    message: `Could not ${describeAction(intent, locator)}: it is ${element}, and no key a person can press there reaches what was asked, such as an option with no label to type or a hidden option. Retest typed nothing.`,
    details: { element },
  }
}

function failed(failure: Failure): ActionTarget {
  return { ok: false, failure }
}

function ambiguous(count: number, locator: LocatorRecipe, intent: ActionIntent): Failure {
  return {
    class: 'ambiguous',
    message: `Could not ${describeAction(intent, locator)}: it matches ${count} elements, and a locator must match exactly one. Retest did not ${intent.action} any of them.`,
    details: { count },
  }
}

// An action pinned to one node whose locator found another in its place. Waiting cannot bring the node back to that
// place in any way Retest could tell from another taking it, so it fails at once.
function moved(locator: LocatorRecipe, intent: ActionIntent): Failure {
  return {
    class: 'not_actionable',
    message: `Could not ${describeAction(intent, locator)}: it finds another element than the one Retest was asked to act on, which the page moved or replaced, and Retest sent nothing to it.`,
    details: { refused: 'moved', inputSent: false },
  }
}

function ambiguousOption(choice: number, count: number, locator: LocatorRecipe, intent: ActionIntent): Failure {
  const named = choiceOf(intent, choice)
  return {
    class: 'ambiguous',
    message: `Could not ${describeAction(intent, locator)}: ${count} options match ${named}, and each choice must match exactly one. Retest selected nothing.`,
    details: { choice: named, count },
  }
}

function unsupported(readiness: Extract<Readiness, { status: 'unsupported' }>, locator: LocatorRecipe, intent: ActionIntent): Failure {
  const { element } = readiness
  const action = describeAction(intent, locator)
  switch (readiness.reason) {
    case 'multiline': {
      const value = intent.secret === undefined ? 'a line break' : `${secretPlaceholder(intent.secret)}, which has a line break`
      return {
        class: 'unsupported',
        message: `Could not fill ${describeLocator(locator)} with ${value}: it is ${element}, which holds one line. Use a textarea for text with \\n or \\r.`,
        details: { field: element },
      }
    }
    case 'field':
      return { class: 'unsupported', message: `Could not ${action}: it is ${element}, and fill supports ${fieldTypes}.`, details: { field: element } }
    case 'password': {
      const text = intent.secret === undefined ? 'the text' : secretPlaceholder(intent.secret)
      const message = `Could not fill ${describeLocator(locator)} with ${text}: it is ${element}, and ${text} may be typed only into an <input type="password">. Retest typed nothing.`
      return { class: 'unsupported', message, details: { field: element, refused: 'not-password', inputSent: false } }
    }
    case 'checkable':
      return { class: 'unsupported', message: `Could not ${action}: it is ${element}, and ${intent.action}() works on ${checkableKinds}.`, details: { element } }
    case 'radio':
      return {
        class: 'unsupported',
        message: `Could not ${action}: it is a radio button, ${element}. A person unchecks a radio button by choosing another one, so check that one instead.`,
        details: { element },
      }
    case 'select':
      return {
        class: 'unsupported',
        message: `Could not ${action}: it is ${element}, and select() chooses from a <select> element. Choose from a list the page draws itself with click().`,
        details: { element },
      }
    case 'multiple':
      return {
        class: 'usage',
        message: `Could not ${action}: it is ${element}, which takes one option, and select() was given a list. Pass one option, not a list.`,
        details: { element },
      }
    case 'toggle': {
      // Only an intent that carries the engine's reason asks the page to refuse a toggle.
      if (intent.action !== 'select' || intent.toggleRefusal === undefined) throw new Error("Retest's page script refused a toggle its engine sends")
      return { class: 'unsupported', message: `Could not ${action}: ${intent.toggleRefusal} Retest sent no input.`, details: { inputSent: false } }
    }
  }
}

function unready(last: Unready, locator: LocatorRecipe | undefined, intent: ActionIntent, deadline: Deadline): Failure {
  const action = describeAction(intent, locator)
  const waitedMs = deadline.budgetMs
  switch (last.status) {
    case 'timeout':
      throw last.error
    case 'missing': {
      const step = locator === undefined || last.empty === null ? undefined : describeEmptyStep(locator, last.empty)
      return { class: 'not_found', message: `Could not ${action}: no element matched within ${waitedMs} ms.${step === undefined ? '' : ` ${step}`}`, details: { waitedMs } }
    }
    case 'navigating': {
      const opening = describeAddress(last.url)
      return {
        class: 'not_actionable',
        message: `Could not ${action} within ${waitedMs} ms: the page was still opening ${opening}, and Retest does not ${intent.action} in a document about to be replaced.`,
        details: { check: 'navigation', url: opening, waitedMs },
      }
    }
    case 'option':
      return optionUnready(last, action, intent, waitedMs)
    case 'blocked': {
      const covering = last.check === 'hit-target' ? last.detail : null
      const reason = covering === null ? becauseOf[last.check] : `another element, ${covering}, covers its centre`
      return {
        class: 'not_actionable',
        message: `Could not ${action} within ${waitedMs} ms: ${reason}.`,
        details: { check: last.check, covering, waitedMs },
      }
    }
  }
}

// Options often arrive late, so a choice that matched none, or only a disabled one, is waited for.
function optionUnready({ problem, choice }: Extract<Unready, { status: 'option' }>, action: string, intent: ActionIntent, waitedMs: number): Failure {
  const named = choiceOf(intent, choice)
  if (problem === 'missing') {
    return { class: 'not_found', message: `Could not ${action}: no option matched ${named} within ${waitedMs} ms.`, details: { choice: named, waitedMs } }
  }
  return {
    class: 'not_actionable',
    message: `Could not ${action} within ${waitedMs} ms: the option ${named} is disabled.`,
    details: { check: 'enabled', choice: named, waitedMs },
  }
}

function choiceOf(intent: ActionIntent, index: number): string {
  const choice = intent.action === 'select' ? intent.choices[index] : undefined
  if (choice === undefined) throw new Error("Retest's page script named a choice the select was not given")
  return describeOptionChoice(choice)
}

// An address is recorded as its origin and path, since a query can carry what a page was given.
function describeAddress(url: string): string {
  const parsed = URL.parse(url)
  return parsed === null ? url : originAndPath(parsed)
}

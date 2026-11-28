import type { ActionIntent, Pointer, Selection } from './element-queries.ts'
import type { PageWorld } from './isolated-world.ts'
import type { Failure } from '../protocol/failures.ts'
import type { LocatorRecipe } from '../protocol/locator.ts'
import { setTimeout as sleep } from 'node:timers/promises'
import { Deadline } from '../protocol/deadline.ts'
import { describeLocator } from '../protocol/locator.ts'
import { s } from '../protocol/schema.ts'
import { secretPlaceholder } from '../protocol/secret.ts'
import { shorten } from '../protocol/text.ts'
import { describePoint } from '../protocol/viewport-point.ts'
import { CdpAbortedError, CdpTimeoutError } from './cdp/errors.ts'
import { describeAction, pageSelectionSchema, selectionOf } from './element-queries.ts'
import { isGoneContext } from './isolated-world.ts'
import { originRefusal } from './origin-refusal.ts'
import { disarmFunction, registrationFunction, strayFunction, verdictFunction } from './page-scripts.ts'

const guardedEvents = [
  'pointerdown',
  'touchstart',
  'mousedown',
  'pointerup',
  'touchend',
  'mouseup',
  'click',
  'dblclick',
  'keydown',
  'keypress',
  'beforeinput',
  'input',
  'keyup',
  'wheel',
  'pointerover',
  'pointermove',
  'mouseover',
  'mousemove',
] as const

export type GuardedEvent = (typeof guardedEvents)[number]

/**
 * The input guard an element armed when it passed its checks: the document it is in, and which arming. An element in
 * a frame has, in `around`, the guards its action armed in the documents around the frame, outermost first, each for
 * the element of the frame the input goes through.
 */
export type Guard = { context: number; token: number; around?: readonly Guard[] }

/**
 * What the guard saw of an action's input. `reached` lists the events that went to the element, `intercepted`
 * the first one another element took, which the guard stopped, and `landed` the element at the press point, or
 * the one with the keyboard focus, when the guard was done. `leaving` is the origin a fill bound to origins saw
 * the page set off to open before the text arrived; the guard cancelled that navigation and stopped the typing.
 * `unregistered` means the document went before its verdict request was acknowledged, and no input was sent.
 * `selection`, for a key typed to a select, is what the select held when its own input or change event arrived, or
 * when the key was released if neither did. `unfit` is the element a fill bound to a password field had become when its
 * text arrived, which the guard stopped. `replaced` means the page moved to a new document before the guard was done, and `stopped` that the new
 * document's own guard stopped typing that arrived there, meant for the document it replaced.
 */
export type GuardVerdict =
  | { kind: 'seen'; reached: GuardedEvent[]; intercepted: Interception | null; landed: string | null; leaving: string | null; selection?: Selection; unfit?: string }
  | { kind: 'unregistered' }
  | { kind: 'replaced' }
  | { kind: 'stopped'; event: GuardedEvent; by: string; origin: string }

type Interception = { event: GuardedEvent; by: string }

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown }

/** An action the guard watches: every one, a `select` through each key it types. */
export type GuardedIntent = ActionIntent

// The events that start each input: a press, a touch, a key, text, the wheel, or the mouse arriving.
const firstEvents: Record<Pointer | 'fill' | 'press' | 'scroll' | 'hover', GuardedEvent[]> = {
  click: ['pointerdown'],
  tap: ['pointerdown', 'touchstart'],
  fill: ['keydown', 'beforeinput'],
  press: ['keydown'],
  scroll: ['wheel'],
  hover: ['pointerover', 'pointermove'],
}

// Which part of a pointer's input each guarded event belongs to. A tap's own events all go to the element it
// touched first, and the click it makes afterwards is hit-tested again.
const pointerStages: Record<Pointer, Partial<Record<GuardedEvent, 'press' | 'release' | 'click'>>> = {
  click: { pointerdown: 'press', mousedown: 'press', pointerup: 'release', mouseup: 'release', click: 'click' },
  tap: { pointerdown: 'press', touchstart: 'press', pointerup: 'release', touchend: 'release', mousedown: 'click', mouseup: 'click', click: 'click' },
}

const pointerWords: Record<Pointer, { noun: string; done: string; doneAt: string }> = {
  click: { noun: 'press', done: 'pressed', doneAt: 'pressed at' },
  tap: { noun: 'touch', done: 'touched it', doneAt: 'touched' },
}

const eventSchema = s.enum(guardedEvents)

const seenSchema = s.object({
  reached: s.array(eventSchema),
  intercepted: s.nullable(s.object({ event: eventSchema, by: s.string() })),
  landed: s.nullable(s.string()),
  leaving: s.nullable(s.string()),
  selection: s.optional(pageSelectionSchema),
  unfit: s.optional(s.string()),
})

const straySchema = s.nullable(s.object({ event: eventSchema, by: s.string(), origin: s.string() }))

const letGoMs = 1000

/**
 * Sends an action's input while the guard its element armed watches, then ends the guard and returns what it saw.
 * An event meant for the element that reaches another one is stopped before any listener of the page hears it.
 * When the document has gone by the time the guard would answer, the document that replaced it is asked whether
 * it stopped typing that arrived there.
 *
 * @example const verdict = await guardInput(world, target.guard, deadline, () => clickAt(session, point, deadline, dispatch))
 */
export async function guardInput(
  world: PageWorld,
  guard: Guard,
  deadline: Deadline,
  input: () => Promise<void>,
): Promise<GuardVerdict> {
  const { around = [], ...own } = guard
  if (around.length > 0) return guardThroughFrames(world, { own, around }, deadline, input)
  // Request order does not prove the browser entered this function before processing input in another domain.
  // The matching guard must acknowledge the request before input can replace its document.
  const verdict = settled(world.callIn(guard.context, verdictFunction, [guard.token], seenSchema, deadline))
  try {
    await waitForGuardRegistration(world, guard, deadline)
  } catch (error) {
    if (!isGoneContext(error)) throw error
    return { kind: 'unregistered' }
  }
  // When the input itself fails, that failure is the answer, and the guard's verdict is never read.
  await input()
  await disarmGuard(world, guard, deadline)
  const answer = await verdict
  if (answer.ok) {
    const { selection, ...seen } = answer.value
    return selection === undefined ? { kind: 'seen', ...seen } : { kind: 'seen', ...seen, selection: selectionOf(selection) }
  }
  if (!isGoneContext(answer.error)) throw answer.error
  const stray = await world.call(strayFunction, [], straySchema, deadline)
  return stray === null ? { kind: 'replaced' } : { kind: 'stopped', ...stray }
}

// A press for an element in a frame reaches a document around the frame only when another of its elements takes it
// there, and that document's guard stops it before any listener hears it. Each of those guards is asked for its verdict
// before any input goes, as the frame's own is, and one that saw another element take the press answers for the action:
// the frame's own guard heard nothing of it.
async function guardThroughFrames(world: PageWorld, { own, around }: { own: Guard; around: readonly Guard[] }, deadline: Deadline, input: () => Promise<void>): Promise<GuardVerdict> {
  const verdicts = around.map((guard) => settled(world.callIn(guard.context, verdictFunction, [guard.token], seenSchema, deadline)))
  let heard: GuardVerdict
  try {
    heard = (await allRegistered(world, around, deadline)) ? await guardInput(world, own, deadline, input) : { kind: 'unregistered' }
  } catch (error) {
    await letGo(world, [own, ...around])
    throw error
  }
  // A document around the frame that went took its arming with it; the frame's own guard is ended here when no input went.
  if (heard.kind === 'unregistered') await disarmGuard(world, own, deadline)
  for (const guard of [...around].reverse()) await disarmGuard(world, guard, deadline)
  for (const verdict of verdicts) {
    const answer = await verdict
    if (!answer.ok || answer.value.intercepted === null) continue
    const { reached, intercepted, landed, leaving } = answer.value
    return { kind: 'seen', reached, intercepted, landed, leaving }
  }
  return heard
}

// Whether the guard of each document took its verdict's request: false once one of those documents went.
async function allRegistered(world: PageWorld, guards: readonly Guard[], deadline: Deadline): Promise<boolean> {
  for (const guard of guards) {
    try {
      await waitForGuardRegistration(world, guard, deadline)
    } catch (error) {
      if (!isGoneContext(error)) throw error
      return false
    }
  }
  return true
}

/**
 * Ends armings once the action that made them stopped early, as when its time ran out, with a short budget of their
 * own, so a document keeps no guard armed for input that never comes. A guard that cannot be reached is left to the
 * next action in its document, whose arming ends it.
 *
 * @example await letGo(world, [guard])
 */
export async function letGo(world: PageWorld, guards: readonly Guard[]): Promise<void> {
  await Promise.allSettled(guards.map((guard) => disarmGuard(world, guard, new Deadline(letGoMs))))
}

// A marker belongs to one arming in one document, and a read can run before the pending verdict request does.
async function waitForGuardRegistration(world: PageWorld, guard: Guard, deadline: Deadline): Promise<void> {
  const command = { method: 'Runtime.callFunctionOn', sessionId: undefined }
  for (;;) {
    if (deadline.signal?.aborted === true) throw new CdpAbortedError(command, { written: false })
    if (deadline.expired) throw new CdpTimeoutError(command, { timeoutMs: deadline.budgetMs, written: true })
    const ready = await world.callIn(guard.context, registrationFunction, [guard.token], s.boolean(), deadline)
    if (deadline.signal?.aborted) throw new CdpAbortedError(command, { written: false })
    if (deadline.expired) throw new CdpTimeoutError(command, { timeoutMs: deadline.budgetMs, written: true })
    if (ready) return
    try {
      await sleep(Math.min(10, deadline.remainingMs), undefined, { signal: deadline.signal })
    } catch (error) {
      if (deadline.signal?.aborted) throw new CdpAbortedError(command, { written: false })
      throw error
    }
  }
}

/**
 * Ends an arming in the guard's own document. A document that has gone took the arming with it.
 *
 * @example await disarmGuard(world, target.guard, deadline)
 */
export async function disarmGuard(world: PageWorld, guard: Guard, deadline: Deadline): Promise<void> {
  for (const { context, token } of [guard, ...[...(guard.around ?? [])].reverse()]) {
    try {
      await world.callIn(context, disarmFunction, [token], s.boolean(), deadline)
    } catch (error) {
      if (!isGoneContext(error)) throw error
    }
  }
}

/**
 * The failure for input that did not reach its element, or undefined when it did. Input that another element
 * took was stopped, so the element is not actionable, and so was typing held back from a page that set off for
 * another document, or stopped by the document that replaced it. Input that never reached the element's
 * document, or that a new document replaced without a trace, may have done anything, so its outcome is unknown.
 * A `check` or `uncheck` is judged as the click or tap that made it. A press at a point has no element, so whatever
 * took it passed, and only a document that replaced the one it was armed in leaves its outcome unknown.
 *
 * @example guardFailure({ kind: 'replaced' }, { action: 'click', multiline: false }, { by: 'testId', value: 'save' })
 */
export function guardFailure(verdict: GuardVerdict, intent: GuardedIntent, locator: LocatorRecipe | undefined): Failure | undefined {
  if (verdict.kind === 'unregistered') return beforeInputFailure(describeAction(intent, locator))
  switch (intent.action) {
    case 'press':
      return keyFailure(verdict, intent.key, locator)
    case 'select':
      return selectKeyFailure(verdict, intent, elementOf(locator))
    case 'hover':
      return hoverFailure(verdict, elementOf(locator))
    case 'scroll':
      return wheelFailure(verdict, locator)
    case 'fill':
      return typingFailure(verdict, intent, elementOf(locator))
    case 'check':
    case 'uncheck':
      return pointerFailure(verdict, { verb: intent.action, pointer: intent.pointer }, elementOf(locator))
    default: {
      const verb = intent.clicks === 2 ? 'double-click' : intent.action
      if (locator === undefined) return verdict.kind === 'seen' ? undefined : movedAway(verb, intent.at === undefined ? 'the page' : `at ${describePoint(intent.at)}`)
      if (intent.clicks !== 2 || verdict.kind !== 'seen') return pointerFailure(verdict, { verb, pointer: intent.action }, locator)
      if (verdict.intercepted !== null) return doubleClickTaken(describeLocator(locator), verdict.reached, verdict.intercepted)
      return pointerFailure(verdict, { verb, pointer: intent.action }, locator) ?? doubleClickUnfinished(describeLocator(locator), verdict)
    }
  }
}

// A click or a tap, and the action it makes, which names it in messages: itself, or a check or an uncheck.
type PointerInput = { verb: string; pointer: Pointer }

function pointerFailure(verdict: GuardVerdict, { verb, pointer }: PointerInput, locator: LocatorRecipe): Failure | undefined {
  const target = describeLocator(locator)
  if (verdict.kind !== 'seen') return movedAway(verb, target)
  const { reached, intercepted, landed } = verdict
  if (intercepted !== null) return pointerTaken({ verb, pointer }, target, intercepted)
  if (reached.some((event) => firstEvents[pointer].includes(event))) return undefined
  const { noun, doneAt } = pointerWords[pointer]
  return {
    class: 'outcome_unknown',
    message: `Retest ${doneAt} the centre of ${target}, but the ${noun} never reached the element's document, and ${landed ?? 'no element'} is at that point. Retest cannot tell what received the ${pointer}.`,
    details: { landed },
  }
}

function typingFailure(verdict: GuardVerdict, intent: ActionIntent, locator: LocatorRecipe): Failure | undefined {
  const target = describeLocator(locator)
  if (verdict.kind === 'stopped') return typingStopped(verdict.origin, intent, locator)
  if (verdict.kind !== 'seen') return movedAway('fill', target)
  const { reached, intercepted, landed, leaving, unfit } = verdict
  if (leaving !== null) return originRefusal({ origin: leaving, leaving: true }, intent, locator)
  if (unfit !== undefined) return passwordFieldLost(unfit, reached, intent, locator)
  if (intercepted !== null) return typingTaken(target, intercepted)
  if (reached.some((event) => firstEvents.fill.includes(event))) return undefined
  return {
    class: 'outcome_unknown',
    message: `Retest typed into ${target}, but the text never reached the element's document, and the keyboard focus is on ${landed ?? 'no element'}. Retest cannot tell what received the text.`,
    details: { focus: landed },
  }
}

/**
 * The failure for the wheel turned at the centre of an element, or of the viewport for the page, or undefined when
 * its wheel event reached the element, or the page's document. A wheel another element took was stopped before
 * the page heard it, and nothing scrolled. A wheel that never reached the document, as over a frame, may have
 * scrolled anything.
 *
 * @example wheelFailure({ kind: 'replaced' }, undefined)
 */
export function wheelFailure(verdict: GuardVerdict, locator: LocatorRecipe | undefined): Failure | undefined {
  if (verdict.kind === 'unregistered') return beforeInputFailure(`scroll ${locator === undefined ? 'the page' : describeLocator(locator)}`)
  const target = locator === undefined ? 'the page' : describeLocator(locator)
  if (verdict.kind !== 'seen') return movedAway('scroll', target)
  const { reached, intercepted, landed } = verdict
  if (intercepted !== null) {
    return {
      class: 'not_actionable',
      message: `Could not scroll ${target}: another element, ${intercepted.by}, took the wheel. Retest stopped it before the page received it, and nothing scrolled.`,
      details: { check: 'hit-target', interceptedBy: intercepted.by, event: intercepted.event },
    }
  }
  if (reached.some((event) => firstEvents.scroll.includes(event))) return undefined
  const where = locator === undefined ? 'the viewport' : target
  const destination = locator === undefined ? "the page's document" : "the element's document"
  return {
    class: 'outcome_unknown',
    message: `Retest turned the wheel at the centre of ${where}, but it never reached ${destination}, and ${landed ?? 'no element'} is at that point. Retest cannot tell what received it.`,
    details: { landed },
  }
}

/**
 * The failure for a key, pressed on an element or, with no locator, on the page's keyboard, or undefined when
 * its keydown reached the element, or the page's document. The rest of the keystroke belongs to the page. A
 * keydown another element took was stopped before the page heard it. A key that never reached the document, as
 * when the focus is inside a frame, or whose document was replaced first, may have done anything.
 *
 * @example keyFailure({ kind: 'replaced' }, 'Enter', undefined)
 */
export function keyFailure(verdict: GuardVerdict, key: string, locator: LocatorRecipe | undefined): Failure | undefined {
  const target = locator === undefined ? '' : ` on ${describeLocator(locator)}`
  const pressed = `${shorten(key)}${target}`
  if (verdict.kind === 'unregistered') return beforeInputFailure(`press ${pressed}`)
  if (verdict.kind !== 'seen') {
    return {
      class: 'outcome_unknown',
      message: `The page moved to a new document while Retest pressed ${pressed}, so Retest cannot tell whether the key took effect.`,
      details: { reason: 'the page moved to a new document' },
    }
  }
  const { reached, intercepted, landed } = verdict
  if (intercepted !== null) {
    return {
      class: 'not_actionable',
      message: `Could not press ${pressed}: the keyboard focus moved to another element, ${intercepted.by}, before the key arrived. Retest stopped the key before the page received it.`,
      details: { check: 'focused', focus: intercepted.by, event: intercepted.event },
    }
  }
  if (reached.some((event) => firstEvents.press.includes(event))) return undefined
  const destination = locator === undefined ? "the page's document" : "the element's document"
  return {
    class: 'outcome_unknown',
    message: `Retest pressed ${pressed}, but the key never reached ${destination}, and the keyboard focus is on ${landed ?? 'no element'}. Retest cannot tell what received the key.`,
    details: { focus: landed },
  }
}

/**
 * The failure for the mouse moved to the centre of an element, or undefined when its first event there reached the
 * element. An over or move event another element took was stopped before the page's listeners heard it, but the
 * browser's own hover styles may already show on that element. Input that never reached the element's document may
 * have gone anywhere.
 *
 * @example hoverFailure({ kind: 'replaced' }, { by: 'testId', value: 'menu' })
 */
export function hoverFailure(verdict: GuardVerdict, locator: LocatorRecipe): Failure | undefined {
  const target = describeLocator(locator)
  if (verdict.kind === 'unregistered') return beforeInputFailure(`hover ${target}`)
  if (verdict.kind !== 'seen') return movedAway('hover', target)
  const { reached, intercepted, landed } = verdict
  if (intercepted !== null) {
    return {
      class: 'not_actionable',
      message: `Could not hover ${target}: another element, ${intercepted.by}, was at its centre when the mouse arrived. Retest stopped the mouse events before the page's listeners heard them.`,
      details: { check: 'hit-target', interceptedBy: intercepted.by, event: intercepted.event },
    }
  }
  if (reached.some((event) => firstEvents.hover.includes(event))) return undefined
  return {
    class: 'outcome_unknown',
    message: `Retest moved the mouse to the centre of ${target}, but it never reached the element's document, and ${landed ?? 'no element'} is at that point. Retest cannot tell what received it.`,
    details: { landed },
  }
}

/**
 * The failure for one key a `select` typed into its element, or undefined when its keydown reached the element. As
 * for a press, the rest of the keystroke belongs to the page, a keydown another element took was stopped before the
 * page heard it, and a key whose document was replaced, or that never reached it, may have done anything.
 *
 * @example selectKeyFailure({ kind: 'replaced' }, { action: 'select', choices: [{ label: 'Canada' }], multiple: false, multiline: false }, locator)
 */
export function selectKeyFailure(verdict: GuardVerdict, intent: Extract<ActionIntent, { action: 'select' }>, locator: LocatorRecipe): Failure | undefined {
  const action = describeAction(intent, locator)
  if (verdict.kind === 'unregistered') return beforeInputFailure(action)
  if (verdict.kind !== 'seen') {
    return {
      class: 'outcome_unknown',
      message: `The page moved to a new document while Retest typed to ${action}, so Retest cannot tell what the select chose.`,
      details: { reason: 'the page moved to a new document' },
    }
  }
  const { reached, intercepted, landed } = verdict
  if (intercepted !== null) {
    return {
      class: 'not_actionable',
      message: `Could not ${action}: the keyboard focus moved to another element, ${intercepted.by}, before a key arrived. Retest stopped the key before the page received it.`,
      details: { check: 'focused', focus: intercepted.by, event: intercepted.event },
    }
  }
  if (reached.some((event) => firstEvents.press.includes(event))) return undefined
  return {
    class: 'outcome_unknown',
    message: `Retest typed to ${action}, but the key never reached the element's document, and the keyboard focus is on ${landed ?? 'no element'}. Retest cannot tell what received it.`,
    details: { focus: landed },
  }
}

function pointerTaken({ verb, pointer }: PointerInput, target: string, { event, by }: Interception): Failure {
  const details = { check: 'hit-target', interceptedBy: by, event }
  const failure = (reason: string): Failure => ({ class: 'not_actionable', message: `Could not ${verb} ${target}: ${reason}`, details })
  const { noun, done } = pointerWords[pointer]
  switch (pointerStages[pointer][event]) {
    case 'press':
      return failure(`another element, ${by}, was on top of it when Retest ${done}. Retest stopped the ${pointer} before the page received it.`)
    case 'release':
      return failure(`it took the ${noun}, but another element, ${by}, took the release. Retest stopped the release and the click before the page received them.`)
    default:
      return pointer === 'click'
        ? failure(`it took the press and the release, but the click went to another element, ${by}. Retest stopped the click before the page received it.`)
        : failure(`it took the touch, but the click that follows a tap went to another element, ${by}. Retest stopped the click before the page received it.`)
  }
}

// The guard watches both presses of a double click and the dblclick they make. What another element took on the way
// was stopped before the page heard it; what reached the element before then stays with the page.
function doubleClickTaken(target: string, reached: readonly GuardedEvent[], { event, by }: Interception): Failure {
  const where = reached.includes('click') ? `its first click reached it, then another element, ${by}, took the ${event} event of the second` : `another element, ${by}, took the ${event} event before its first click was done`
  return {
    class: 'not_actionable',
    message: `Could not double-click ${target}: ${where}. Retest stopped what that element took before the page received it.`,
    details: { check: 'hit-target', interceptedBy: by, event },
  }
}

// A double click passed only once the guard heard its dblclick reach the element. One whose first press reached the
// element but whose dblclick never did sent its second press where the guard of the element's document hears nothing,
// as into a frame or an overlay of another document the first click showed there.
function doubleClickUnfinished(target: string, { reached, landed }: Extract<GuardVerdict, { kind: 'seen' }>): Failure | undefined {
  if (reached.includes('dblclick')) return undefined
  const first = reached.includes('click') ? 'its first click' : 'its first press'
  return {
    class: 'not_actionable',
    message: `Could not double-click ${target}: ${first} reached it, and the double click did not. ${landed ?? 'No element'} is at its centre now, and Retest cannot tell what received the second press.`,
    details: { check: 'hit-target', landed, inputSent: true },
  }
}

function beforeInputFailure(action: string): Failure {
  return {
    class: 'not_actionable',
    message: `Could not ${action}: the page moved to a new document before Retest sent input.`,
    details: { reason: 'the page moved to a new document', inputSent: false },
  }
}

function movedAway(verb: string, target: string): Failure {
  return {
    class: 'outcome_unknown',
    message: `The page moved to a new document while Retest tried to ${verb} ${target}, so Retest cannot tell whether the ${verb} took effect.`,
    details: { reason: 'the page moved to a new document' },
  }
}

// Only an action on an element can be judged against one.
function elementOf(locator: LocatorRecipe | undefined): LocatorRecipe {
  if (locator === undefined) throw new Error('Retest judged input on an element without one')
  return locator
}

function typingTaken(target: string, { event, by }: Interception): Failure {
  return {
    class: 'not_actionable',
    message: `Could not fill ${target}: the keyboard focus moved to another element, ${by}, before Retest typed. Retest stopped the typing before the page received it.`,
    details: { check: 'focused', focus: by, event },
  }
}

// A page's script can turn a password field into another kind of field between its checks and the text, or as the text
// arrives. Text whose events the page heard reached it: keys typed one at a time before the change, as Firefox types
// them, which stay in the field, or text the page's own `beforeinput` listener saw before the guard cancelled it.
function passwordFieldLost(field: string, reached: readonly GuardedEvent[], intent: ActionIntent, locator: LocatorRecipe): Failure {
  const text = intent.secret === undefined ? 'the text' : secretPlaceholder(intent.secret)
  const refused = `Could not fill ${describeLocator(locator)} with ${text}`
  const rule = `${text} may be typed only into an <input type="password">`
  if (reached.some((event) => event === 'beforeinput' || event === 'input')) {
    return {
      class: 'not_actionable',
      message: `${refused}: the field became ${field} as the text arrived, and ${rule}. The page had heard part or all of it before the field changed; Retest typed no more of it.`,
      details: { check: 'password-field', field, received: true, inputSent: true },
    }
  }
  return {
    class: 'not_actionable',
    message: `${refused}: the field was ${field} when the text arrived, and ${rule}. Retest stopped the typing before the page received it.`,
    // The text went to the browser, which the guard then stopped, so the input counts as sent.
    details: { check: 'password-field', field, inputSent: true },
  }
}

// An opaque origin, such as `about:blank`'s, arrives as `'null'`.
function typingStopped(origin: string, intent: ActionIntent, locator: LocatorRecipe): Failure {
  const text = intent.secret === undefined ? 'the text' : secretPlaceholder(intent.secret)
  const opaque = origin === 'null'
  const where = opaque ? 'a page with no web origin' : origin
  return {
    class: 'not_actionable',
    message: `Could not fill ${describeLocator(locator)} with ${text}: the page moved to ${where} before the text arrived. Retest stopped the typing before that document received it, and typed nothing.`,
    details: { origin: opaque ? null : origin, moved: true },
  }
}

function settled<T>(promise: Promise<T>): Promise<Settled<T>> {
  return promise.then(
    (value): Settled<T> => ({ ok: true, value }),
    (error: unknown): Settled<T> => ({ ok: false, error }),
  )
}

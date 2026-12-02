import type { BrowserCommand, ResolvedFill } from '../contract.ts'
import type { CommandResult } from '../../protocol/commands.ts'
import type { Failure } from '../../protocol/failures.ts'
import type { LocatorRecipe } from '../../protocol/locator.ts'
import type { PageFacts } from '../../protocol/page-facts.ts'
import type { Schema } from '../../protocol/schema.ts'
import type { Check } from './actions-failures.ts'
import type { ActionRead, ReadinessAsk } from './actions-world.ts'
import type { CallLimits, InputReadingOf } from './call.ts'
import type { BrowserContext, Locator } from './library.ts'
import type { Between, GuardRecord, GuardTarget, HeardInput } from './guard.ts'
import type { Located } from './locators.ts'
import type { ModifierName } from '../../protocol/keys.ts'
import type { ElementPoint } from '../../protocol/pointer.ts'
import type { PageSession } from './session.ts'
import { randomUUID } from 'node:crypto'
import { pageFactsOf } from './document-facts.ts'
import { describeLocator, frameLocator } from '../../protocol/locator.ts'
import { pointerOptionsOf, pointerOptionsProblem } from '../../protocol/pointer.ts'
import { s } from '../../protocol/schema.ts'
import { reachAdviceFor } from '../../protocol/real-input.ts'
import { ruleRefusal } from '../../protocol/rules.ts'
import { centreFailure, lastFailedCheck, notReady, unfit, type CentreRead, type Where } from './actions-failures.ts'
import { labelOf, readInPlaywrightWorld } from './actions-world.ts'
import { Call, DeadlineReached } from './call.ts'
import { connectionEnded, failureFromPlaywright, isTimeout, Refusal } from './errors.ts'
import { heldKeys, inputActionOf, sendPointer, type PointerCall } from './actions-pointer.ts'
import { scriptedTypes, setByScript } from './actions-script.ts'
import { untakenText } from './actions-text-held.ts'
import { frameScope, readLook } from './finders.ts'
import { lookEngineName, pinnedAnywherePart } from './finders-engine.ts'
import { isPinGone, pinnedKey } from './finders-identity.ts'
import { guardedInput } from './guard.ts'
import { ownPartIn } from './joined-selector.ts'
import { callLog, InputMayHaveGone } from './input-state.ts'
import { buildSteps, locate, locateIn } from './locators.ts'
import { notSupported } from '../capabilities.ts'
import { playwrightCapabilities } from './capabilities.ts'
import { pageTitle } from './page-title.ts'

// Lane B2, actions: every input a test sends to an element. This file holds the check at the hand-over that the
// runner's element is still the one, the hand-over to Playwright, and the pointer actions and fill; keys and select are in actions-keys.ts, scroll in
// actions-scroll.ts, drag in actions-drag.ts and files in actions-files.ts.
//
// How an action runs (V5): the runner looks before the action, again until its time runs out, until the locator matches
// exactly one element, and words every refusal of that look (lane C2, src/runner/before-action.ts). The driver looks once
// more at the hand-over, only to answer `stale` when the page changed since. What the action asks of the element
// that Playwright does not check, Retest checks itself, apart from the page's scripts (actions-world.ts): that fill
// gets a field a person could type into and that nothing covers it (R7), that press gets an element that keeps the focus
// (R7; the runner judged it visible and enabled), and the kind of element check and select take. Then it hands the action to
// Playwright with no `force`, the time that is left as Playwright's `timeout`, and a signal that fires when the runner
// stops the command or the page is lost, and Playwright's own wait for the element runs inside that time. Every input
// goes through `guardedInput`, lane B6's guard on input (guard.ts), a drag included (actions-drag.ts), but two the
// guard does not take: the turn of a wheel, whose move onto the element goes through the guard first
// (actions-scroll.ts), and files given to an input (actions-files.ts). How far input got is read from Playwright's call
// log (input-state.ts, R4). No action is ever sent by a script in the page: no `dispatchEvent`, no `evaluate` that
// clicks or sets a value, and never Playwright's `check()`, which clicks again on its own (decision D47).

const firstPauseMs = 20
const longestPauseMs = 200

// How long a read that only explains a failure may take once the action's own time is up.
const explainingMs = 250

/**
 * `click`: one click of the element the locator finds, as the browser's own input. On a touch screen the runner sends a
 * tap in its place (R7, lane C2), so a click is always the mouse's.
 */
export async function click(session: PageSession, command: Extract<BrowserCommand, { kind: 'click' }>, call: Call): Promise<CommandResult> {
  // Lane D3: the pointer options and a double click go with it (actions-pointer.ts).
  const pointer = { action: 'click', options: pointerOptionsOf(command), method: command.method } as const
  const problem = pointerOptionsProblem(command.method ?? 'click', pointer.options)
  if (problem !== undefined) return { ok: false, failure: problem }
  const found = await findOne(session, command.locator, call)
  if (!found.ok) return found
  const hidden = await awaitShownInFrames(session, command.locator, `${command.method ?? 'click'} ${describeLocator(command.locator)}`, call)
  if (hidden !== undefined) return { ok: false, failure: hidden }
  const described = command.method === 'dblclick' ? { described: `dblclick ${describeLocator(command.locator)}` } : {}
  const failure = await pointerInput(session, call, { action: 'click', locator: found.locator, recipe: command.locator, pointer, ...described })
  return failure === undefined ? { ok: true, kind: 'click', page: found.page } : { ok: false, failure }
}

/** `tap`: one tap of the element, on a page that emulates a touch screen. */
export async function tap(session: PageSession, command: Extract<BrowserCommand, { kind: 'tap' }>, call: Call): Promise<CommandResult> {
  if (!(await touchScreen(session, call))) {
    return { ok: false, failure: notSupported(playwrightCapabilities(session.engine), { capability: 'tap', cannot: `tap ${describeLocator(command.locator)} on a page that does not emulate a touch screen`, instead: 'Give this target a screen with touch true, or use click().' }) }
  }
  const found = await findOne(session, command.locator, call)
  if (!found.ok) return found
  const hidden = await awaitShownInFrames(session, command.locator, `tap ${describeLocator(command.locator)}`, call)
  if (hidden !== undefined) return { ok: false, failure: hidden }
  const failure = await pointerInput(session, call, { action: 'tap', locator: found.locator, recipe: command.locator, pointer: { action: 'tap', options: pointerOptionsOf(command) } })
  return failure === undefined ? { ok: true, kind: 'tap', page: found.page } : { ok: false, failure }
}

/** `hover`: the mouse moved onto the element, which may be disabled. */
export async function hover(session: PageSession, command: Extract<BrowserCommand, { kind: 'hover' }>, call: Call): Promise<CommandResult> {
  const found = await findOne(session, command.locator, call)
  if (!found.ok) return found
  const hidden = await awaitShownInFrames(session, command.locator, `hover ${describeLocator(command.locator)}`, call)
  if (hidden !== undefined) return { ok: false, failure: hidden }
  const failure = await pointerInput(session, call, { action: 'hover', locator: found.locator, recipe: command.locator, pointer: { action: 'hover', options: pointerOptionsOf(command) } })
  return failure === undefined ? { ok: true, kind: 'hover', page: found.page } : { ok: false, failure }
}

const unfitSchema = s.object({
  status: s.literal('unsupported'),
  reason: s.enum(['field', 'checkable', 'radio', 'select', 'multiple', 'unreachable']),
  element: s.string(),
})
const fitFillSchema = s.union([s.object({ status: s.literal('ok') }), s.object({ status: s.literal('script'), type: s.enum(scriptedTypes) }), unfitSchema])

const selectTextSchema = s.object({ selected: s.boolean(), focus: s.optional(s.nullable(s.string())) })

// The failure of a fill whose field no longer held the keyboard focus when its text was to go: nothing was typed.
function focusLost(action: string, focus: string | null): Failure {
  const moved = focus === null ? 'the field lost the keyboard focus' : `the keyboard focus moved to another element, ${focus},`
  return ruleRefusal('R7', { class: 'not_actionable', happened: `Could not ${action}: ${moved} before Retest typed. Retest typed nothing.`, todo: reachAdviceFor('focused'), details: { check: 'focused', focus } })
}

/**
 * `fill` of plain text: the field's text replaced with the value, put in at once by the browser's own input, as
 * Playwright's fill puts it in. The field must be one a person could type into: a textarea, an element the page lets
 * a person type into, or an input of a text kind, holding one line, and visible, enabled, editable and uncovered (R7);
 * Playwright's own fill checks no cover. Retest focuses it, and once the page's own listeners of that focus have run,
 * checks that it kept the focus and selects its whole text, so the text replaces it whatever the page did to the caret.
 * Then the text goes in through Playwright's keyboard, or Delete for an empty value. A line break in a one-line field
 * goes in as the browser takes it. The guard reads the field at its input event, before the page's own listeners: a
 * field that changed then took the text, and any other is read back and done only when it holds the text
 * (actions-text-held.ts). A date, time, range or colour field is set by script (actions-script.ts).
 */
export async function fill(session: PageSession, command: ResolvedFill, call: Call): Promise<CommandResult> {
  const found = await findOneAndRead(session, command.locator, call, { read: 'fit-fill' }, fitFillSchema)
  if (!found.ok) return found
  const action = `fill ${describeLocator(command.locator)}`
  const fit = found.read
  if (fit.status === 'unsupported') return { ok: false, failure: unfit(action, 'fill', fit, playwrightCapabilities(session.engine)) }
  // Lane D3 (C-014): R7's named exception, set by script and read back.
  if (fit.status === 'script') return setByScript(session, command, { located: found.locator, type: fit.type, page: found.page }, call)
  const ready = await awaitReady(session, found.locator, action, { enabled: true, editable: true, hit: true, focus: true }, call, { recipe: command.locator })
  if (!ready.ok) return ready
  // The field is selected whole just before the text goes. A field that gave the keyboard focus up once Retest focused
  // it, as one that blurs itself or moves the focus elsewhere does, fails its focus check here, and nothing is typed.
  const selected = await readAnswered(found.locator, { read: 'select-text' }, selectTextSchema, call)
  if (selected === undefined) return { ok: false, failure: notReady(action, 'attached', null, call.deadline.budgetMs) }
  if (!selected.selected) return { ok: false, failure: focusLost(action, selected.focus ?? null) }
  const keyboard = session.page.keyboard
  const target: GuardTarget = { recipe: command.locator, locator: found.locator, action: 'fill' }
  const sent = await deliver(session, call, target, undefined, () => call.within(command.value === '' ? keyboard.press('Delete') : keyboard.insertText(command.value)))
  const failure = await sentFailure(session, call, sent, { action, located: found.locator })
  if (failure !== undefined) return { ok: false, failure }
  if (!sent.ok) throw new Error('Retest answered a fill whose input failed as sent')
  const untaken = await untakenText(session, call, { recipe: command.locator, located: found.locator, value: command.value, kind: { bound: false }, guard: sent.guard, fieldInput: sent.fieldInput })
  return untaken === undefined ? { ok: true, kind: 'fill', page: found.page } : { ok: false, failure: untaken }
}

const fitCheckSchema = s.union([s.object({ status: s.literal('ok'), via: s.optional(s.literal('label')) }), s.object({ status: s.literal('unchanged') }), unfitSchema])
const checkedSchema = s.object({ checked: s.nullable(s.boolean()) })

/**
 * `check` and `uncheck`: one click of the control, or of its one visible label when the control is a hidden native
 * one, and then the control read until it is as asked or the time runs out. Retest never clicks again (C-018), and
 * never hands the control to Playwright's `check()`, which clicks again by itself when the page replaces the box
 * (decision D47). A control already as asked gets no input. On a touch screen the runner tells it to tap (R7).
 */
export async function check(session: PageSession, command: Extract<BrowserCommand, { kind: 'check' | 'uncheck' }>, call: Call): Promise<CommandResult> {
  const { kind } = command
  const wanted = kind === 'check'
  const found = await findOneAndRead(session, command.locator, call, { read: 'fit-check', checked: wanted }, fitCheckSchema)
  if (!found.ok) return found
  const action = `${kind} ${describeLocator(command.locator)}`
  const fit = found.read
  if (fit.status === 'unsupported') return { ok: false, failure: unfit(action, kind, fit, playwrightCapabilities(session.engine)) }
  if (fit.status === 'unchanged') return { ok: true, kind, changed: false, page: found.page }
  const via = fit.via
  if (via === undefined) {
    const hidden = await awaitShownInFrames(session, command.locator, action, call)
    if (hidden !== undefined) return { ok: false, failure: hidden }
  }
  // R7: the runner tells a tick on a touch screen to tap (lane C2).
  const touch = command.tap === true
  const clicked = via === 'label' ? labelOf(found.locator) : found.locator
  // Lane D3: a point of the control; a hidden control is clicked through its label, where that point means nothing.
  if (via === 'label' && command.position !== undefined) return { ok: false, failure: notSupported(playwrightCapabilities(session.engine), { capability: 'clickAt', cannot: `${action} at a point: it is a hidden control, which Retest clicks through its label`, instead: 'Leave out position, or click the label at a point of its own.' }) }
  const pointed = { action: touch ? 'tap' : 'click', options: pointerOptionsOf(command) } as const
  const failure = await pointerInput(session, call, { action: touch ? 'tap' : 'click', locator: clicked, recipe: command.locator, described: action, pointer: pointed })
  if (failure !== undefined) return { ok: false, failure }
  // The state is read from the box the click went to while it is there, else through the test's own locator as it finds
  // the box then (`afterInput`): a page that draws the box again as it changes shows the tick in the box now in its place.
  // Retest never clicks again, whatever it reads.
  const after = await awaitChecked(() => afterInput(session, command.locator, found.locator, call), wanted, call)
  const verb = touch ? 'tap' : 'click'
  const done = touch ? 'tapped' : 'clicked'
  if (after.kind === 'unanswered') {
    const message = `Could not ${action}: Retest ${done} it once, and the page did not answer whether the control it ${done} is still there before the time ran out, so it cannot tell whether it is ${kind === 'check' ? 'checked' : 'unchecked'}. Retest does not ${verb} again.`
    return { ok: false, failure: { class: 'outcome_unknown', message, details: { check: 'state', inputSent: true } } }
  }
  if (after.kind === 'stayed') {
    const said = wanted ? 'unchecked' : 'checked'
    return { ok: false, failure: { class: 'not_actionable', message: `Could not ${action}: Retest ${done} it once, and it stayed ${said}. Retest does not ${verb} again.`, details: { check: 'state', inputSent: true } } }
  }
  if (after.kind === 'unread') return { ok: false, failure: stateUnread({ action, done, verb, recipe: command.locator, count: after.count, wanted: kind === 'check' ? 'checked' : 'unchecked' }) }
  return { ok: true, kind, changed: true, ...(via === undefined ? {} : { via }), page: found.page }
}

/**
 * What reading a control after its one click found: as asked, still not as asked, no one control to read, or no answer
 * from the page whether the control it clicked is still there.
 */
type CheckedAfter = { readonly kind: 'as-asked' } | { readonly kind: 'stayed' } | { readonly kind: 'unread'; readonly count: number | undefined } | { readonly kind: 'unanswered' }

// Reads the control until it is as asked, or the time runs out, through `target`, asked again at each read (`afterInput`).
// A read the page answers with no single control, as while it draws the box again, waits for the next, and so does a
// round where the page gave no answer whether the clicked control is still there. Once the time is up, a control read as
// not asked stayed so; a locator that then finds none or several, or one Retest could not read, leaves the state unknown,
// with the count; and a page that never answered leaves it unknown too, never done.
async function awaitChecked(target: () => Promise<AfterInput>, wanted: boolean, call: Call): Promise<CheckedAfter> {
  let last: { readonly checked: boolean | null } | undefined
  for (let attempt = 0; ; attempt += 1) {
    const finalRead = call.deadline.reached
    const at = await target()
    if (!('locator' in at)) {
      if (finalRead) return { kind: 'unanswered' }
      await call.pause(Math.min(firstPauseMs * 2 ** attempt, longestPauseMs))
      continue
    }
    const { locator } = at
    const read = await readOrNothing(locator, { read: 'checked' }, checkedSchema, call)
    if (read?.checked === wanted) return { kind: 'as-asked' }
    if (finalRead) {
      const count = read === undefined ? await countAfter(locator) : 1
      return count === 1 && (read ?? last) !== undefined ? { kind: 'stayed' } : { kind: 'unread', count }
    }
    if (read !== undefined) last = read
    await call.pause(Math.min(firstPauseMs * 2 ** attempt, longestPauseMs))
  }
}

// The failure for a control Retest clicked once and could then read no single one of: input went, and whether it took
// is unknown (R4). It names how many the test's locator matched, and Retest never clicks again.
function stateUnread({ action, done, verb, recipe, count, wanted }: { readonly action: string; readonly done: string; readonly verb: string; readonly recipe: LocatorRecipe; readonly count: number | undefined; readonly wanted: string }): Failure {
  const found = count === undefined || count === 1 ? `Retest could not read the control ${describeLocator(recipe)} matched` : `${describeLocator(recipe)} matched ${count === 0 ? 'no element' : `${count} elements`}, not one`
  return { class: 'outcome_unknown', message: `Could not ${action}: Retest ${done} it once, and then ${found}, so it cannot tell whether it is ${wanted}. Retest does not ${verb} again.`, details: { check: 'state', count: count ?? null, inputSent: true } }
}

/** Where a read after input goes at one read: an element's locator, or no answer yet whether the acted-on one is there. */
export type AfterInput = { readonly locator: Locator } | { readonly unanswered: true }

/**
 * Where a read after input goes, asked at each read. The pin holds the input to the element the runner judged, not the
 * read after it. While that element is still in the document, wherever the page moved it, the read goes to it: it is the
 * one the input changed, and an element now at its place says nothing of the input. Only once the page has answered that
 * it is in no document, as one that draws a list again on each change does, the read goes through the test's own locator
 * as it resolves then, which finds the element now in its place. A page that gives no answer within a short wait is
 * busy, not rid of the element: the round reads nothing, and the caller asks again within the action's time (review 3,
 * finding 1). `pinned` stands in only for a recipe that builds no locator, which the input's own found. Outside a pinned
 * command it is the test's own locator.
 *
 * @example const now = await afterInput(session, command.locator, found.locator, call)
 */
export async function afterInput(session: PageSession, recipe: LocatorRecipe, pinned: Locator, call: Call): Promise<AfterInput> {
  const key = pinnedKey(recipe)
  const framed = key === undefined ? undefined : frameScope<Locator>(session.page, recipe)
  if (key !== undefined && framed?.ok === true) {
    const there = ownPartIn(framed.scope, lookEngineName, pinnedAnywherePart(key))
    const count = await countNow(there, call)
    if (count === undefined) return { unanswered: true }
    if (count > 0) return { locator: there }
  }
  const located = locateIn(session.page, recipe)
  return { locator: located.ok ? located.locator : pinned }
}

/**
 * `afterInput`, asked again after a pause while the page gives no answer, within the call's time: a busy page is waited
 * for, never taken as rid of the element (review 3, finding 1). Unanswered only once the time is up with no answer.
 *
 * @example const at = await afterInputAnswered(session, command.locator, found.locator, call)
 */
export async function afterInputAnswered(session: PageSession, recipe: LocatorRecipe, pinned: Locator, call: Call): Promise<AfterInput> {
  for (let attempt = 0; ; attempt += 1) {
    const finalRead = call.deadline.reached
    const at = await afterInput(session, recipe, pinned, call)
    if ('locator' in at || finalRead) return at
    await call.pause(Math.min(firstPauseMs * 2 ** attempt, longestPauseMs))
  }
}

/**
 * How many elements a locator matches, within a short wait of the call's time as `readOrNothing` waits, or, at the read
 * made once that time is up, within a short time of its own as `countAfter` reads; undefined when the page gave no
 * answer in it.
 *
 * @example await countNow(locator, call) // 1
 */
export async function countNow(locator: Locator, call: Call): Promise<number | undefined> {
  const timeoutMs = call.deadline.reached ? explainingMs : Math.min(call.deadline.commandTimeoutMs, longestPauseMs)
  try {
    return await new Call({ timeoutMs, signal: call.signal }).within(locator.count())
  } catch {
    return undefined
  }
}

// How many elements a locator matches, read once the call's time is up, with a short time of its own; undefined when
// the page did not answer.
async function countAfter(locator: Locator): Promise<number | undefined> {
  try {
    return await new Call({ timeoutMs: explainingMs }).within(locator.count())
  } catch {
    return undefined
  }
}

/** One element the locator found, its Playwright locator, and the page the look read. */
export type FoundOne = { readonly ok: true; readonly locator: Locator; readonly page: PageFacts }

/**
 * Builds the locator of the element the runner's look found, and checks once that it is still the one element (lane
 * C2): the found element, or `stale`, having sent nothing.
 */
export async function findOne(session: PageSession, recipe: LocatorRecipe, call: Call): Promise<FoundOne | { readonly ok: false; readonly failure: Failure }> {
  const located = locate(session.page, recipe)
  if (!located.ok) return located
  const target = await stillOneMatch(session, located, recipe, call)
  if (!target.ok) return target
  return { ok: true, locator: located.locator, page: target.page }
}

/**
 * `findOne`, with one read of the element the action needs at once, sent beside the look rather than after it, which
 * saves a round trip to the page on every check and fill. A read that came before the element did is sent again.
 */
export async function findOneAndRead<T>(session: PageSession, recipe: LocatorRecipe, call: Call, request: ActionRead, schema: Schema<T>): Promise<(FoundOne & { readonly read: T }) | { readonly ok: false; readonly failure: Failure }> {
  const located = locate(session.page, recipe)
  if (!located.ok) return located
  const [target, early] = await Promise.all([stillOneMatch(session, located, recipe, call), readOrNothing(located.locator, request, schema, call)])
  if (!target.ok) return target
  const read = early ?? (await readOnce(located.locator, request, schema, call))
  return { ok: true, locator: located.locator, page: target.page, read }
}

/**
 * Looks once, at the hand-over, whether the locator still matches exactly one element, as the runner's look before the
 * action found (lane C2, SURFACE part 5): the runner looked, held the locator to one match and waited for it, so the
 * driver neither waits for an element nor picks one of several nor refuses several. One match answers with the page
 * the look read. None or several is the page changing since the runner's look, and answers `stale` with what this look
 * saw and nothing sent; the runner looks again within the action's time and words what it finds.
 */
export async function stillOneMatch(session: PageSession, located: Extract<Located, { ok: true }>, recipe: LocatorRecipe, call: Call): Promise<{ readonly ok: true; readonly page: PageFacts } | { readonly ok: false; readonly failure: Failure }> {
  const read = await readLook(session, located, recipe, call)
  // A frame on the way that matches several elements now matched one at the runner's look, so the page changed since.
  if (!read.ok && read.failure.class === 'ambiguous') return { ok: false, failure: staleFrame(recipe, read.failure) }
  if (!read.ok) return read
  const { count } = read.look.observation
  if (count === 1) return { ok: true, page: read.look.page }
  return { ok: false, failure: staleMatch(recipe, count) }
}

/**
 * Inside a pinned command, whether its element is still the one its locator finds, asked while a wait of Retest's own
 * before input finds no element at the pinned place and time is left. Another element in its place throws the pinned
 * command's refusal as moved, as `readLook` throws it; none or several answer `stale`; either way nothing was sent.
 * Undefined while it is still the one, for a command that is not pinned, and for a look the time or the page cut short,
 * which says nothing of the pin, so the wait goes on and ends with what it read.
 *
 * @example const gone = await pinnedGone(session, command.locator, call) // undefined, or `stale` with nothing sent
 */
export async function pinnedGone(session: PageSession, recipe: LocatorRecipe, call: Call): Promise<Failure | undefined> {
  if (pinnedKey(recipe) === undefined || call.deadline.reached) return undefined
  const located = locate(session.page, recipe)
  if (!located.ok) return undefined
  let still: Awaited<ReturnType<typeof stillOneMatch>>
  try {
    still = await stillOneMatch(session, located, recipe, call)
  } catch (error) {
    if (error instanceof Refusal) throw error
    return undefined
  }
  return still.ok || still.failure.details?.['stale'] !== true ? undefined : still.failure
}

/**
 * `pinnedGone` once Playwright's own wait gave up, having sent nothing, with a short time of its own: the pinned
 * command's refusal as moved, or `stale`, answered as the command's; undefined while the element is still the one.
 */
async function pinnedGoneAfter(session: PageSession, recipe: LocatorRecipe, action: string): Promise<Failure | undefined> {
  if (pinnedKey(recipe) === undefined) return undefined
  const call = new Call({ timeoutMs: explainingMs })
  try {
    return await pinnedGone(session, recipe, call)
  } catch (error) {
    if (!(error instanceof Refusal)) return undefined
    return error.failureFor({ command: action, timeoutMs: call.deadline.budgetMs, inputSent: false })
  }
}

/**
 * The answer for an element that is no longer the one the runner's look found: `stale`, with how many the locator
 * matched at the hand-over and, for a drag, which end. Nothing was sent.
 *
 * @example staleMatch({ by: 'testId', value: 'save' }, 2).details // { stale: true, count: 2, inputSent: false }
 */
export function staleMatch(recipe: LocatorRecipe, count: number, end?: 'source' | 'target'): Failure {
  const message = `${describeLocator(recipe)} matched ${count === 1 ? 'one element' : `${count} elements`} as Retest came to act, not the one element the look before it found, so Retest sent nothing.`
  return { class: 'not_actionable', message, details: { stale: true, count, ...(end === undefined ? {} : { element: end }), inputSent: false } }
}

/**
 * An answer that the element changed since the runner's look (`stale`, or an action pinned to an element its locator no
 * longer finds), given after Retest focused the element for a key or a fill (review finding 7): nothing was typed, but
 * the page heard the focus, so the answer says so and carries `focusSent`, and the runner does not look and send again,
 * which would focus the element a second time. Any other answer is given back as it is.
 *
 * @example heardFocus({ ok: false, failure: staleMatch(recipe, 2) }, call).failure.details // { stale: true, count: 2, inputSent: false, focusSent: true } once the call focused
 */
export function heardFocus(result: CommandResult, call: Call): CommandResult {
  if (result.ok || !call.focusSent) return result
  const { failure } = result
  const details = failure.details
  if (details === undefined || details['inputSent'] !== false || (details['stale'] !== true && details['refused'] !== 'moved')) return result
  return { ok: false, failure: { ...failure, message: `${failure.message} The page heard Retest focus the element once.`, details: { ...details, focusSent: true } } }
}

// `stale` for a frame on the way to the element that matched several elements at the hand-over, with the frame's place.
function staleFrame(recipe: LocatorRecipe, ambiguous: Failure): Failure {
  const message = `A frame on the way to ${describeLocator(recipe)} matched more than one element as Retest came to act, not the one the look before it found, so Retest sent nothing.`
  return { class: 'not_actionable', message, details: { stale: true, frame: ambiguous.details?.['frame'] ?? null, count: ambiguous.details?.['count'] ?? null, inputSent: false } }
}

/**
 * Waits, within the call's time, until a look reads the element as shown, for an element inside a frame, and gives the
 * failure of one still hidden once the time is up, having sent nothing. A frame the page hides hides what is inside it,
 * which the frame's own document cannot tell Playwright's wait; the look knows the frames on its way (lane B1). An
 * element of the page's own document goes on at once, to Playwright's own wait.
 */
async function awaitShownInFrames(session: PageSession, recipe: LocatorRecipe, action: string, call: Call): Promise<Failure | undefined> {
  if ((recipe.frame ?? []).length === 0) return undefined
  const located = locate(session.page, recipe)
  if (!located.ok) return located.failure
  let seenHidden = false
  for (let attempt = 0; ; attempt += 1) {
    const finalLook = call.deadline.reached
    let read: Awaited<ReturnType<typeof readLook>>
    try {
      read = await readLook(session, located, recipe, call)
    } catch (error) {
      if (error instanceof DeadlineReached) return notReady(action, 'visible', null, call.deadline.budgetMs)
      throw error
    }
    // A look the time cut short, after looks that saw the element hidden, keeps what they saw, as the runner's own look
    // before an action does: the look at the end of the time has a millisecond, which a busy machine does not answer in.
    if (!read.ok && read.failure.class === 'timeout' && seenHidden) return notReady(action, 'visible', null, call.deadline.budgetMs)
    if (!read.ok) return read.failure
    if (read.look.observation.visible !== false) return undefined
    seenHidden = true
    if (finalLook) return notReady(action, 'visible', null, call.deadline.budgetMs)
    await call.pause(Math.min(firstPauseMs * 2 ** attempt, longestPauseMs))
  }
}

/** A pointer input: the Playwright action, the element it goes to, and how the failure names the command. */
type PointerInput = {
  readonly action: 'click' | 'tap' | 'hover'
  readonly locator: Locator
  readonly recipe: LocatorRecipe
  /** The command as failures name it, when it is not the action itself, as "check getByLabel('Agree')". */
  readonly described?: string
  /** Lane D3: the pointer options the action goes with, and a double click written as `dblclick()`. */
  readonly pointer?: PointerCall
}

/**
 * Sends one click, tap or hover through the guard to Playwright, and gives the failure, or undefined when it went. The
 * guard tries a press another element took again itself, inside the call's time (lane B6), so nothing here does.
 */
export async function pointerInput(session: PageSession, call: Call, { action, locator, recipe, described, pointer }: PointerInput): Promise<Failure | undefined> {
  const own = `${action} ${describeLocator(recipe)}`
  const named = described ?? own
  if (action === 'tap' && session.engine === 'webkit') {
    const view = await readPageView(session, call).catch(() => undefined)
    if (view !== undefined && Math.abs(view.scale - 1) >= 0.01) return zoomedTap(session, call, { locator, recipe, named, pointer })
  }
  const renamed: readonly (readonly [string, string])[] = named === own ? [] : [[own, named]]
  const sending: PointerCall = pointer ?? { action, options: {} }
  const held = heldKeys(sending.options)
  const target = held.length === 0 ? { recipe, locator, action } : { recipe, locator, action, heldKeys: held }
  const sent = await deliver(session, call, target, inputActionOf(sending), (limits) => sendPointer(locator, sending, limits))
  const failure = await sentFailure(session, call, sent, { action: named, located: locator, renamed, at: sending.options.position })
  if (failure === undefined) return undefined
  // Inside a pinned command, Playwright's own wait that gave up having sent nothing may have waited for an element the
  // page moved or replaced meanwhile: the answer then says so, never a reason read before the move.
  if (!call.inputSent) {
    const moved = await pinnedGoneAfter(session, recipe, named)
    if (moved !== undefined) return moved
  }
  return mayStillHold(await coverOverFrame(session, recipe, named, failure), sending.options.modifiers ?? [])
}

// How long the read that names why a pointer action's time ran out may take, past the action's own time.
const reasonReadMs = 1000

type PointerCommand = Extract<BrowserCommand, { kind: 'click' | 'tap' | 'hover' | 'check' | 'uncheck' }>

function isPointerCommand(command: BrowserCommand): command is PointerCommand {
  return command.kind === 'click' || command.kind === 'tap' || command.kind === 'hover' || command.kind === 'check' || command.kind === 'uncheck'
}

/**
 * A pointer action that ran out of time having sent nothing says why when it can. Its time can run out in Retest's own
 * reads before the hand-over, or in Playwright's wait before its log named the check the element failed, as on a busy
 * machine (conformance A12 on macOS: a covered checkbox answered as a bare timeout). The element is then read once, on a
 * short time of its own, as Retest's own checks read it, and the check it fails is named. One that passes every check,
 * or a box or radio that is hidden, which Retest ticks through its label, leaves the timeout as it was.
 *
 * @example await reasonForTimeout(session, { kind: 'check', locator }, timedOut(…), "check getByTestId('covered')", 500) // not_actionable, hit-target
 */
export async function reasonForTimeout(session: PageSession, command: BrowserCommand, failure: Failure, described: string, budgetMs: number): Promise<Failure> {
  if (failure.class !== 'timeout' || failure.details?.['inputSent'] !== false || session.lost() !== undefined || !isPointerCommand(command)) return failure
  const located = locate(session.page, command.locator)
  if (!located.ok) return failure
  // An element in a frame the page hides is shown to its own document, so the look, which knows the frames on its way,
  // reads that first, as the wait for a frame's element does (driver-playwright-finders-frames-firefox on Linux arm64).
  if ((command.locator.frame ?? []).length > 0 && (await hiddenByItsFrames(session, located, command.locator))) return notReady(described, 'visible', null, budgetMs)
  const at = command.position
  const ask: ReadinessAsk = { enabled: command.kind !== 'hover', editable: false, hit: true, focus: false, ...(at === undefined ? {} : { at }) }
  const read = await readOrNothing(located.locator, { read: 'ready', ask }, readinessSchema, new Call({ timeoutMs: reasonReadMs }))
  if (read === undefined || read.ok) return failure
  if ((command.kind === 'check' || command.kind === 'uncheck') && read.check === 'visible') return failure
  return notReady(described, read.check, read.covering, budgetMs, at === undefined ? {} : { at })
}

// Whether a look, on a short time of its own, reads the element hidden: in a frame, by a frame on its way as well.
async function hiddenByItsFrames(session: PageSession, located: Extract<Located, { ok: true }>, recipe: LocatorRecipe): Promise<boolean> {
  try {
    const read = await readLook(session, located, recipe, new Call({ timeoutMs: reasonReadMs }))
    return read.ok && read.look.observation.count === 1 && read.look.observation.visible === false
  } catch {
    return false
  }
}

// Playwright's WebKit touches the screen at the element's place on the page as if it were not zoomed, so on a page zoomed
// out to fit a phone's screen, as one with no viewport tag is, its touch lands elsewhere and its wait runs out (measured
// on 1.65.1). There the tap is Retest's own: the checks Playwright's tap makes (shown, enabled, at the top of its point,
// in view), then one touch at that point on the screen, from the visual viewport's corner and with the zoom applied,
// through the guard on input, which stops a touch that lands on anything else (R7). Keys held for it are not supported
// there, since a touch on the screen holds none.
async function zoomedTap(session: PageSession, call: Call, { locator, recipe, named, pointer }: { readonly locator: Locator; readonly recipe: LocatorRecipe; readonly named: string; readonly pointer: PointerCall | undefined }): Promise<Failure | undefined> {
  const options = pointer?.options ?? {}
  if ((recipe.frame ?? []).length > 0) {
    return notSupported(playwrightCapabilities(session.engine), {
      capability: 'tap',
      cannot: `${named} in a frame of a page zoomed to fit a phone's screen, where Playwright's WebKit touches the element's place unzoomed`,
      instead: 'Give the page a viewport tag with width=device-width, give this WebKit target a screen with isMobile false, or run it on Chromium.',
    })
  }
  if ((options.modifiers ?? []).length > 0) {
    return notSupported(playwrightCapabilities(session.engine), {
      capability: 'tap',
      cannot: `${named} with keys held on a page zoomed to fit a phone's screen, which Retest touches on the screen itself`,
      instead: 'Give the page a viewport tag with width=device-width, or tap with no keys held.',
    })
  }
  const at = options.position
  const ready = await awaitReady(session, locator, named, { enabled: true, editable: false, hit: true, focus: false, ...(at === undefined ? {} : { at }) }, call, { recipe, ...(at === undefined ? {} : { at }) })
  if (!ready.ok) return ready.failure
  if (ready.point === null) throw new Error('A readiness read that checked the point answered none')
  const screen = { x: (ready.point.x - ready.view.left) * ready.scale, y: (ready.point.y - ready.view.top) * ready.scale }
  const sent = await deliver(session, call, { recipe, locator, action: 'tap' }, undefined, () => call.within(session.page.touchscreen.tap(screen.x, screen.y)))
  return sentFailure(session, call, sent, { action: named, located: locator, ...(at === undefined ? {} : { at }) })
}

// A cover the page puts over a frame is no element of the frame's own document, where Playwright's wait and the read
// that names a cover both look, so a failure in a frame that found no cover asks again at the frame's element in the
// page, and names the page's element on top of it.
async function coverOverFrame(session: PageSession, recipe: LocatorRecipe, action: string, failure: Failure): Promise<Failure> {
  const [outer] = recipe.frame ?? []
  const waitedMs = failure.details?.['waitedMs']
  if (outer === undefined || failure.details?.['check'] !== 'hit-target' || failure.details['covering'] !== null || typeof waitedMs !== 'number') return failure
  const centre = await readCentre(buildSteps(session.page, frameLocator(outer, recipe)).locator)
  return centre.kind === 'covered' ? notReady(action, 'hit-target', centre.by, waitedMs) : failure
}

// Lane D3: Playwright presses a click's modifiers before its press and lets them go after it. A call cut once input may
// have gone, an unknown outcome or a time that ran out after the hand-over, may have been cut between the two, leaving
// the keys down on Playwright's keyboard for the page's next action. Retest sends no release, which would be more input;
// the failure names the keys.
function mayStillHold(failure: Failure, modifiers: readonly ModifierName[]): Failure {
  const cut = failure.class === 'outcome_unknown' || (failure.class === 'timeout' && failure.details?.['inputSent'] === true)
  if (!cut || modifiers.length === 0) return failure
  const keys = modifiers.length === 1 ? (modifiers[0] ?? '') : `${modifiers.slice(0, -1).join(', ')} and ${modifiers.at(-1) ?? ''}`
  return { ...failure, message: `${failure.message} ${keys} may still be held down on the page's keyboard.`, details: { ...failure.details, mayBeHeld: modifiers.join(' ') } }
}

/** How one input went: done, refused by the guard with the command's failure, or thrown by Playwright. */
export type Delivered<T> = ({ readonly ok: true; readonly value: T; readonly guard?: GuardRecord } & HeardInput) | { readonly ok: false; readonly failure: Failure } | { readonly ok: false; readonly error: unknown }

/**
 * Hands one input to Playwright through the guard on input (`guardedInput`, lane B6): within the time left, with a
 * signal that fires when the runner stops the command or the page is lost, and inside `delivering`, so a navigation it
 * starts is the command's. `action` is the Playwright action whose call log tells how far input got (R4); without one,
 * input handed over counts as unknown. What the guard did is noted on the call, which hands it out with the command's
 * result (`guardRecordOf`).
 */
export async function deliver<T>(session: PageSession, call: Call, target: GuardTarget, action: InputReadingOf | undefined, send: (limits: CallLimits, between: Between) => Promise<T>): Promise<Delivered<T>> {
  const loss = watchLoss(session)
  try {
    const sent = await guardedInput(session, call, target, (between) => call.handOver((limits) => session.navigation.delivering(call.commandToken, () => loss.sending((given) => send(given, between), limits)), action))
    if (!sent.ok) return { ok: false, failure: sent.failure }
    call.noteGuard(sent.guard)
    return { ok: true, value: sent.value, guard: sent.guard, ...(sent.fieldInput === undefined ? {} : { fieldInput: sent.fieldInput }) }
  } catch (error) {
    return { ok: false, error }
  } finally {
    loss.stop()
  }
}

/**
 * Hands input that goes through no guard to Playwright, as `deliver` does: files given to an input.
 */
export async function deliverUnguarded<T>(session: PageSession, call: Call, action: InputReadingOf | undefined, send: (limits: CallLimits) => Promise<T>): Promise<{ readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown }> {
  const loss = watchLoss(session)
  try {
    return { ok: true, value: await call.handOver((limits) => session.navigation.delivering(call.commandToken, () => loss.sending(send, limits)), action) }
  } catch (error) {
    return { ok: false, error }
  } finally {
    loss.stop()
  }
}

/**
 * Stops the running Playwright call when the page crashes or closes, its context closes or its browser goes. On WebKit
 * Playwright otherwise waits out its whole time, or reports a hover or a tap as done (probe A2, decision D47). A call
 * Retest stopped so, whose answer came without its call log, may have sent its input already, so its error becomes an
 * `InputMayHaveGone`; a page lost before the call began sent it nothing.
 */
function watchLoss(session: PageSession): { sending<T>(send: (limits: CallLimits) => Promise<T>, limits: CallLimits): Promise<T>; stop(): void } {
  const controller = new AbortController()
  const lostBefore = session.lost() !== undefined
  const lose = (): void => controller.abort(new Error('Retest lost the page while it acted.'))
  const browser = session.context.browser()
  session.page.on('crash', lose)
  session.page.on('close', lose)
  session.context.on('close', lose)
  browser?.on('disconnected', lose)
  if (session.lost() !== undefined) lose()
  const limitsOf = ({ timeout, signal }: CallLimits): CallLimits => ({ timeout, signal: signal === undefined ? controller.signal : AbortSignal.any([signal, controller.signal]) })
  return {
    async sending<T>(send: (limits: CallLimits) => Promise<T>, limits: CallLimits): Promise<T> {
      try {
        return await send(limitsOf(limits))
      } catch (error) {
        if (controller.signal.aborted && !lostBefore && callLog(error).length === 0) throw new InputMayHaveGone('Retest lost the page while it acted.', { cause: error })
        throw error
      }
    },
    stop: () => {
      session.page.off('crash', lose)
      session.page.off('close', lose)
      session.context.off('close', lose)
      browser?.off('disconnected', lose)
    },
  }
}

/**
 * How a failure names what went: the command as failures name it, and the element it went to. `renamed` holds each
 * phrase the guard names the command by, with the command's own, as "the key on X" and "Enter on X".
 */
export type Sending = { readonly action: string; readonly located: Locator | undefined; readonly renamed?: readonly (readonly [string, string])[]; readonly at?: ElementPoint | undefined }

/**
 * The failure of one input, or undefined when it went: the guard's refusal, in the command's own words, then a lost
 * page, then a check Playwright's wait gave up on before any input, named as Retest names it, then whatever else
 * Playwright said.
 */
export async function sentFailure<T>(session: PageSession, call: Call, sent: Delivered<T>, { action, located, renamed, at }: Sending): Promise<Failure | undefined> {
  if (sent.ok) return undefined
  if ('failure' in sent) return renamed === undefined ? sent.failure : { ...sent.failure, message: renamed.reduce((message, [said, own]) => message.replaceAll(said, own), sent.failure.message) }
  return thrownFailure(session, call, sent.error, action, located, { at })
}

/**
 * The failure for what a Playwright action threw. A page lost meanwhile ends the command as lost. A check Playwright's
 * wait gave up on before any input fails naming the check, and the element at its centre when another covers it.
 */
export async function thrownFailure(session: PageSession, call: Call, error: unknown, action: string, located: Locator | undefined, where: Where = {}): Promise<Failure> {
  const lost = session.lost()
  if (lost !== undefined) return connectionEnded(action, call.inputSent, lost)
  const timeoutMs = call.deadline.budgetMs
  if (isTimeout(error) && !call.inputSent && call.signal?.aborted !== true) {
    const failed = lastFailedCheck(callLog(error))
    if (failed !== undefined) {
      if (failed === 'hit-target' && located !== undefined) return centreFailure(action, await readCentre(located, where.at), timeoutMs, where)
      return notReady(action, failed, null, timeoutMs, where)
    }
  }
  return failureFromPlaywright(error, { command: action, timeoutMs, inputSent: call.inputSent, lost, signal: call.signal })
}

const readinessSchema = s.union([
  s.object({ ok: s.literal(true), point: s.nullable(s.object({ x: s.number(), y: s.number() })), scale: s.number(), view: s.object({ left: s.number(), top: s.number() }) }),
  s.object({ ok: s.literal(false), check: s.enum(['attached', 'visible', 'enabled', 'editable', 'stable', 'inert', 'in-view', 'hit-target', 'focused']), covering: s.nullable(s.string()) }),
])

/** How an element stands for input, as a readiness read answers. */
type ReadinessAnswer = { readonly ok: true; readonly point: { readonly x: number; readonly y: number } | null; readonly scale: number; readonly view: ViewOffset } | { readonly ok: false; readonly check: Check; readonly covering: string | null }

/** Where the visual viewport is in the layout viewport, in CSS pixels: what a page zoomed in shows from its top left. */
type ViewOffset = { readonly left: number; readonly top: number }

/**
 * Reads until the element passes every check `ask` names, or the time runs out, and fails then with the check it last
 * failed. These are Retest's own checks, for what Playwright's wait does not check before this action. `where` says
 * which end of a drag the element is, and whether the input is a key or the focus (R7).
 */
export async function awaitReady(session: PageSession, locator: Locator, action: string, ask: ReadinessAsk, call: Call, where: Where = {}): Promise<{ readonly ok: true; readonly point: { readonly x: number; readonly y: number } | null; readonly scale: number; readonly view: ViewOffset } | { readonly ok: false; readonly failure: Failure }> {
  let last: ReadinessAnswer | undefined
  for (let attempt = 0; ; attempt += 1) {
    const finalRead = call.deadline.reached
    if (session.navigation.opening() === undefined) {
      const read = await readOrNothing(locator, { read: 'ready', ask }, readinessSchema, call)
      // A read that came as far as the focus focused the element, and the page heard it, whether it kept the focus or not.
      if (ask.focus && read !== undefined && (read.ok || read.check === 'focused')) call.noteFocus()
      if (read?.ok === true) return read
      if (read !== undefined) last = read
      else if (where.recipe !== undefined) {
        // A pinned element the read no longer finds at its place may have been moved or replaced: the wait ends at once,
        // as moved or stale, never with a reason read before the move.
        const gone = await pinnedGone(session, where.recipe, call)
        if (gone !== undefined) return { ok: false, failure: gone }
      }
    }
    if (finalRead) {
      const check = last === undefined || last.ok ? 'attached' : last.check
      const covering = last === undefined || last.ok ? null : last.covering
      return { ok: false, failure: notReady(action, check, covering, call.deadline.budgetMs, where) }
    }
    await call.pause(Math.min(firstPauseMs * 2 ** attempt, longestPauseMs))
  }
}

/**
 * What is at the centre of an element one of Playwright's waits found covered, or at the point of it the test named
 * (lane D3), read once its time is up, with a short time of its own. A look that gets no answer in that time says so,
 * as `unread`, never that nothing is there; one whose element is gone says the element went.
 *
 * @example await readCentre(locator) // { kind: 'covered', by: '<div id="cookies">' }
 */
export async function readCentre(locator: Locator, at?: ElementPoint): Promise<CentreRead> {
  try {
    const ask = { enabled: false, editable: false, hit: true, focus: false, ...(at === undefined ? {} : { at }) }
    const read = await readInPlaywrightWorld({ locator }, { read: 'ready', ask }, readinessSchema, explainingMs)
    if (read.ok) return { kind: 'clear' }
    if (read.check !== 'hit-target') return { kind: 'failed', check: read.check }
    return read.covering === null ? { kind: 'nothing' } : { kind: 'covered', by: read.covering }
  } catch (error) {
    return isGoneOrMany(error) ? { kind: 'failed', check: 'attached' } : { kind: 'unread' }
  }
}

/** A read of the one element `locator` finds, within the call's time, which fails as the read fails. */
export function readOnce<T>(locator: Locator, request: ActionRead, schema: Schema<T>, call: Call): Promise<T> {
  return call.within(readInPlaywrightWorld({ locator }, request, schema, call.deadline.commandTimeoutMs))
}

/**
 * A read of the one element `locator` finds, or undefined when there is not exactly one right now, or its document went
 * as it read. Bounded by a short wait of its own within the call's time, so a looking loop goes on.
 */
export async function readOrNothing<T>(locator: Locator, request: ActionRead, schema: Schema<T>, call: Call): Promise<T | undefined> {
  const timeoutMs = Math.min(call.deadline.commandTimeoutMs, longestPauseMs)
  try {
    return await call.within(readInPlaywrightWorld({ locator }, request, schema, timeoutMs))
  } catch (error) {
    if (call.signal?.aborted === true) throw error
    if (error instanceof DeadlineReached || isTimeout(error) || isGoneOrMany(error)) return undefined
    throw error
  }
}

/**
 * A read of the one element `locator` finds, read again after a pause while the page gives no answer, as when its
 * document's world is made anew as it reads, until the time runs out. Undefined once the time is up with no answer.
 */
export async function readAnswered<T>(locator: Locator, request: ActionRead, schema: Schema<T>, call: Call): Promise<T | undefined> {
  for (let attempt = 0; ; attempt += 1) {
    const finalRead = call.deadline.reached
    const read = await readOrNothing(locator, request, schema, call)
    if (read !== undefined || finalRead) return read
    await call.pause(nextPause(attempt))
  }
}

// A read that found several elements where it had found one, or whose element or document went as it read, the pinned
// element among them.
function isGoneOrMany(error: unknown): boolean {
  if (isPinGone(error)) return true
  const first = (error instanceof Error ? error.message : String(error)).split('\n')[0] ?? ''
  return /strict mode violation|Element is not attached|Execution context was destroyed|Frame was detached|because of a navigation/.test(first)
}

/** What a watch answers. */
export const watchedSchema: Schema<{ known: boolean; dragStarted: boolean; changes: { name: string; size: number; type?: string }[][]; selections: string[][]; changed: number }> = s.object({
  known: s.boolean(),
  dragStarted: s.boolean(),
  changes: s.array(s.array(s.object({ name: s.string(), size: s.number({ integer: true, min: 0 }), type: s.optional(s.string()) }))),
  selections: s.array(s.array(s.string())),
  changed: s.number({ integer: true, min: 0 }),
})

/**
 * What a watch heard: whether an HTML drag began, the files its input held at each of its own changes, and for a
 * select the options it held at each of its own inputs and changes, and how many changes.
 */
export type Watched = {
  readonly known: boolean
  readonly dragStarted: boolean
  readonly changes: readonly (readonly { readonly name: string; readonly size: number; readonly type?: string }[])[]
  readonly selections: readonly (readonly string[])[]
  readonly changed: number
}

/**
 * Starts a watch on the one element `locator` finds, which listens apart from the page's scripts and stops nothing,
 * and gives the token that reads it. A watch that could not start reads as one that heard nothing.
 */
export async function startWatch(locator: Locator, call: Call): Promise<string> {
  const token = randomUUID()
  await readOrNothing(locator, { read: 'watch', token }, s.object({ armed: s.boolean() }), call)
  return token
}

/** Reads what the watch `token` heard, and ends it. A page that went, or a read out of time, heard nothing. */
export async function endWatch(session: PageSession, token: string): Promise<Watched> {
  try {
    return await readInPlaywrightWorld({ page: session.page }, { read: 'watched', token }, watchedSchema, explainingMs)
  } catch {
    return { known: false, dragStarted: false, changes: [], selections: [], changed: 0 }
  }
}

// How long a key waits, at most, for a navigation it set off to begin, as Enter in a form sets one off a moment after
// the key, so the navigation is the key's.
const settleMs = 50

/**
 * Waits, within the call's time, until the page begins to open another document or `settleMs` pass, whichever comes
 * first: what Playwright's own actions do for the navigations they schedule, for input sent through its keyboard.
 */
export async function settleAfterInput(session: PageSession, call: Call): Promise<void> {
  const until = performance.now() + settleMs
  while (session.navigation.opening() === undefined && performance.now() < until && !call.deadline.reached) await call.pause(10)
}

const pageViewSchema = s.object({
  centre: s.object({ x: s.number(), y: s.number() }),
  scale: s.number(),
  touch: s.boolean(),
  frameFocus: s.nullable(s.string()),
})

/** The page as the actions read it, apart from its scripts: the visual viewport's centre and scale, touch, the focus. */
export type PageView = { readonly centre: { readonly x: number; readonly y: number }; readonly scale: number; readonly touch: boolean; readonly frameFocus: string | null }

/**
 * The page's address and title as the page has them now, for input that goes to no element; the address alone while
 * another document is on its way.
 */
export async function pageFactsNow(session: PageSession, call: Call): Promise<PageFacts> {
  const href = session.page.url()
  const title = session.navigation.opening() === undefined ? await call.within(pageTitle(session.page)) : ''
  return pageFactsOf({ href, title })
}

/** Reads the page's view, within the call's time. */
export function readPageView(session: PageSession, call: Call): Promise<PageView> {
  return call.within(readInPlaywrightWorld({ page: session.page }, { read: 'page' }, pageViewSchema, call.deadline.commandTimeoutMs))
}

// Whether each page emulates a touch screen, read once, since a page keeps its emulation for its life.
const touchOfPage = new WeakMap<object, boolean>()

/**
 * Whether the page emulates a touch screen: what Retest opened its context with. Playwright's Firefox and WebKit report
 * no touch points to a page even when its context has a touch screen, so what the page reports cannot tell. Only when
 * Playwright no longer keeps the options it was given is the page asked.
 */
export async function touchScreen(session: PageSession, call: Call): Promise<boolean> {
  const known = touchOfPage.get(session.page)
  if (known !== undefined) return known
  const touch = openedWithTouch(session.context) ?? (await readPageView(session, call)).touch
  touchOfPage.set(session.page, touch)
  return touch
}

/**
 * Whether Retest opened a browser context with a touch screen, from the options Playwright keeps on the context as it
 * was given them (`_options`, as Playwright 1.65.1 keeps them; `tests/integration/driver-playwright-actions-touch` pins
 * it on every engine). Undefined when Playwright keeps no such options.
 */
export function openedWithTouch(context: BrowserContext): boolean | undefined {
  const options: unknown = Reflect.get(context, '_options')
  if (typeof options !== 'object' || options === null) return undefined
  const touch: unknown = Reflect.get(options, 'hasTouch')
  if (touch === undefined) return false
  return typeof touch === 'boolean' ? touch : undefined
}

/** The pause before the next look, as every looking loop of this lane pauses. */
export function nextPause(attempt: number): number {
  return Math.min(firstPauseMs * 2 ** attempt, longestPauseMs)
}

import type { BrowserCommand, DispatchedCommand, ElementIdentity, InputDispatch, OwnedPage, WebSession } from '../driver/contract.ts'
import type { CommandResult, Observation, PageCommand } from '../protocol/commands.ts'
import type { Failure } from '../protocol/failures.ts'
import type { LocatorRecipe } from '../protocol/locator.ts'
import { setTimeout as sleep } from 'node:timers/promises'
import { Deadline } from '../protocol/deadline.ts'
import { describeEmptyStep, describeLocator } from '../protocol/locator.ts'
import { describeOptionChoice, describeOptionChoices } from '../protocol/option-choices.ts'
import { unreachedFailure, unreachedReasons } from '../protocol/real-input.ts'
import { shorten } from '../protocol/text.ts'
import { notFoundNearDetails } from '../shared/near-match.ts'
import { wordedAnswer } from './rule-facts.ts'
import { tapOf } from './touch-pointer.ts'

// Lane C2: what the runner does before every action, once for every driver that leaves it the look (SURFACE part 5,
// "Who does what"). It looks through the driver's own look, the one a check uses, until each element the action names
// matches exactly one element: several fail at once as `ambiguous`, none fails as `not_found` once the time is up, and
// nothing is sent meanwhile. While a document is on its way, it does not look (C-054). It judges, from the same look,
// what R7 asks of the element before input: a key needs an element a person could reach. Then the action goes to the
// driver with what is left of its time, and Playwright's own wait runs inside it (V5). Every refusal here is worded
// here, once; the words are those the drivers gave before the look moved up, so a test reads the same failure. On a page
// that offers element identity, the look at the action's own element is keyed and the action is pinned to that key, so
// the input reaches the element the runner judged or nothing (review finding 7).

/**
 * What the runner needs of a page to look before an action: its look, whether a document is on its way, whether it
 * leaves the look to the runner, and, where the page offers element identity, its keyed look and its pinned dispatch.
 */
export type LookingPage = Pick<OwnedPage, 'execute' | 'openingDocument' | 'runnerLooks' | 'emulatesTouch' | 'lookToAct'> & Partial<Pick<ElementIdentity, 'dispatchTo'>>

/** One action to look before: the page, the command, its time, the signal that stops it, and whether its page emulates a touch screen. */
export type ActionLook = {
  readonly page: LookingPage
  readonly command: PageCommand
  readonly deadline: Deadline
  readonly signal: AbortSignal
  readonly touch: boolean
}

/**
 * The look before an action passed, whether the runner looked at all, and the key of the element the action is for when
 * the look was keyed; or why the action was refused, with nothing sent.
 */
export type ActionLooked = { readonly ok: true; readonly looked: boolean; readonly key?: string } | { readonly ok: false; readonly failure: Failure }

const firstPauseMs = 20
const longestPauseMs = 200

/**
 * Looks before the action until every element it names matches exactly one element and R7 allows the input, within the
 * action's time, on a page whose driver leaves the look to the runner (`runnerLooks`). Any other page, and any action
 * that names no element, passes at once: the phone and Mac drivers look for themselves this round. A look the page fails, as one whose time ran out while a document was on its way, fails the action with the
 * look's own failure, and nothing is sent.
 *
 * @example const looked = await lookBeforeAction({ page, command: { kind: 'click', locator }, deadline, signal, touch: false })
 */
export async function lookBeforeAction({ page, command, deadline, signal, touch }: ActionLook): Promise<ActionLooked> {
  if (page.runnerLooks !== true) return { ok: true, looked: false }
  const held = heldElements(command)
  if (held.length === 0) return { ok: true, looked: false }
  const phrase = actionPhrase(command, touch)
  let waiting: Failure | undefined
  for (let attempt = 0; ; attempt += 1) {
    await awaitDocument(page, deadline, signal)
    const finalLook = deadline.reached
    const observations: Observation[] = []
    let key: string | undefined
    for (const [index, { recipe }] of held.entries()) {
      // The action's own element is looked at keyed where the page can, so the action can be pinned to it; a drag's
      // target is not pinned, and is looked at as before.
      const keyed = index === 0 ? await page.lookToAct?.(recipe, deadline.commandTimeoutMs, signal) : undefined
      const answer = keyed?.result ?? (await page.execute({ kind: 'observe', locator: recipe }, deadline.commandTimeoutMs, signal))
      // A look the time cut short, after looks that saw something, keeps what they saw, as the drivers' own looks did. A
      // look is handed what is left of the time, so its own time running out is the end of the action's, though on a
      // machine with coarse timers, as Windows, it can answer a moment before the action's time is up: the rest is waited.
      if (!answer.ok && waiting !== undefined && answer.failure.class === 'timeout') {
        while (!deadline.reached && !signal.aborted) await pause(deadline.waitToEndMs, deadline, signal)
        return { ok: false, failure: waiting }
      }
      if (!answer.ok) return { ok: false, failure: stillOpening(answer.failure, { command, phrase, touch, waitedMs: deadline.budgetMs }) ?? asActionFailure(answer.failure, recipe, phrase) }
      if (answer.kind !== 'observe') return { ok: false, failure: { class: 'outcome_unknown', message: `Retest looked for ${describeLocator(recipe)} before it went to ${phrase.described}, and the driver answered with ${answer.kind}.` } }
      observations.push(answer.observation)
      if (keyed !== undefined && answer.observation.count === 1) key = keyed.keys[0]
    }
    const judged = judgeLook({ command, phrase, held, observations, waitedMs: deadline.budgetMs })
    if (judged.kind === 'ready') return { ok: true, looked: true, ...(key === undefined ? {} : { key }) }
    if (judged.kind === 'refused') return { ok: false, failure: judged.failure }
    waiting = judged.failure
    if (finalLook || signal.aborted) return { ok: false, failure: waiting }
    await pause(Math.min(firstPauseMs * 2 ** attempt, longestPauseMs), deadline, signal)
  }
}

/**
 * Sends one action to a page as the runner does: the look before it, on a page whose driver leaves the look to the
 * runner, then the action with what is left of its time, or its whole time when the runner did not look. For a caller
 * that holds a page with no running test, as the integration suites do.
 *
 * @example const result = await sendAction(page, { kind: 'click', locator }, 5000)
 */
export async function sendAction(page: LookingPage, command: BrowserCommand, timeoutMs: number, options: SendOptions = {}): Promise<CommandResult> {
  return lookThenSend(page, command, timeoutMs, options, async (told, handedMs, key) => {
    if (key === undefined || page.dispatchTo === undefined) return page.execute(told, handedMs, options.signal, options.commandToken)
    return (await page.dispatchTo(told, key, handedMs, options.signal, options.commandToken)).result
  })
}

/**
 * How an action is sent outside a running test: the signal that stops it, and its token. Whether its page emulates a
 * touch screen is asked of the page, every time (review finding 2), so a caller such as the door's session passes
 * nothing for it; `touch` only says so for a page that cannot.
 */
export type SendOptions = { readonly signal?: AbortSignal; readonly commandToken?: number; readonly touch?: boolean }

/**
 * `sendAction` for a caller that keeps how far the page's input got, as an agent session does: the page's own
 * `dispatch`, or its pinned dispatch where the look was keyed, after the runner's look. An action the look refused sent
 * nothing.
 *
 * @example const { result, input } = await dispatchAction(page, { kind: 'click', locator }, 5000, { signal })
 */
export async function dispatchAction(page: LookingPage & Pick<WebSession, 'dispatch'>, command: BrowserCommand, timeoutMs: number, options: SendOptions = {}): Promise<DispatchedCommand> {
  let input: InputDispatch = 'not_sent'
  const result = await lookThenSend(page, command, timeoutMs, options, async (told, handedMs, key) => {
    const dispatched = key === undefined || page.dispatchTo === undefined ? await page.dispatch(told, handedMs, options.signal, options.commandToken) : await page.dispatchTo(told, key, handedMs, options.signal, options.commandToken)
    input = dispatched.input
    return dispatched.result
  })
  return { result, input }
}

// The look before an action, then the action through `send` with the time left, pinned to the key of the element the
// look found where it was keyed, again after each `stale` answer.
async function lookThenSend(page: LookingPage, command: BrowserCommand, timeoutMs: number, options: SendOptions, send: (told: BrowserCommand, handedMs: number, key: string | undefined) => Promise<CommandResult>): Promise<CommandResult> {
  const deadline = new Deadline(timeoutMs)
  const signal = options.signal ?? new AbortController().signal
  const touch = options.touch === true || (await page.emulatesTouch?.(Math.max(1, deadline.commandTimeoutMs))) === true
  const looked = await lookBeforeAction({ page, command, deadline, signal, touch })
  if (!looked.ok) return { ok: false, failure: looked.failure }
  const told = toldInput(page, command, touch)
  // A refusal the driver answered as facts is worded in its rule's form, as a run words it (lane C4).
  const worded = async (handedMs: number, key: string | undefined): Promise<CommandResult> => wordedAnswer(told, await send(told, handedMs, key))
  if (!looked.looked) return worded(timeoutMs, undefined)
  return sendLooked({ page, command, deadline, signal, touch, ...(looked.key === undefined ? {} : { key: looked.key }) }, worded)
}

/**
 * The action as the runner tells the page to send it (R7, lane C2): on a page whose driver leaves the look to the
 * runner, a click on an app whose target emulates a touch screen is a tap, and a check or an uncheck taps. Any other
 * page or action goes as it is.
 *
 * @example toldInput(page, { kind: 'click', locator }, true) // { kind: 'tap', locator }
 */
export function toldInput(page: Pick<OwnedPage, 'runnerLooks'>, command: BrowserCommand, touch: boolean): BrowserCommand {
  if (page.runnerLooks !== true || !touch) return command
  // Lane D3: the tap keeps the click's point and the keys it holds (touch-pointer.ts).
  if (command.kind === 'click') return tapOf(command)
  if (command.kind === 'check' || command.kind === 'uncheck') return { ...command, tap: true }
  return command
}

/**
 * Sends an action the runner looked before, `send` handing the page what is left of the action's time and the key of the
 * element the look found, when it was keyed, and while the page answers that the element changed since the runner's look
 * (`stale`, nothing sent; SURFACE part 5), looks again and sends again within that time, pinned to what that look found.
 * The page's answer names the action's whole time. Once the time is up after a stale answer, the runner's own last look
 * says what it found: several elements, none, or one that kept changing.
 *
 * @example const result = await sendLooked({ page, command, deadline, signal, touch: false, key }, (ms, key) => page.execute(command, ms))
 */
export async function sendLooked({ page, command, deadline, signal, touch, key }: ActionLook & { readonly key?: string }, send: (handedMs: number, key: string | undefined) => Promise<CommandResult>): Promise<CommandResult> {
  let pinned = key
  for (let attempt = 0; ; attempt += 1) {
    const handedMs = deadline.commandTimeoutMs
    const result = inWholeTime(await send(handedMs, pinned), handedMs, deadline.budgetMs)
    // The page waits out the time it was handed, what was left cut down to a whole millisecond, so up to a millisecond
    // less than the action's own: the rest is waited here, so an action out of time, or refused once its time ran out
    // (as one whose element stayed hidden, which says how long it waited), never answers before its time.
    if (!result.ok && (result.failure.class === 'timeout' || typeof result.failure.details?.['waitedMs'] === 'number')) {
      while (!deadline.reached && !signal.aborted) await pause(deadline.waitToEndMs, deadline, signal)
    }
    if (!isStale(result) || signal.aborted) return result
    // A page still changing gets a moment before the next look, as a look that found nothing does.
    await pause(Math.min(firstPauseMs * 2 ** attempt, longestPauseMs), deadline, signal)
    const again = await lookBeforeAction({ page, command, deadline, signal, touch })
    if (!again.ok) return { ok: false, failure: again.failure }
    if (deadline.reached) return { ok: false, failure: keptChanging(actionPhrase(command, touch), deadline.budgetMs) }
    pinned = again.key
  }
}

/**
 * Whether a page's answer says the element changed since the runner's look, with nothing sent, so the runner may look
 * and send again: `stale` (part 5), or an action pinned to the element the look found that now finds another
 * (`refused: 'moved'`). An answer given after the page heard Retest focus the element (`focusSent`) is final, so a
 * second try never focuses it again (review finding 7).
 *
 * @example isStale({ ok: false, failure: { class: 'not_actionable', message: '…', details: { stale: true, inputSent: false } } }) // true
 */
export function isStale(result: CommandResult): boolean {
  if (result.ok) return false
  const details = result.failure.details
  if (details === undefined || details['inputSent'] !== false || details['focusSent'] === true) return false
  return details['stale'] === true || details['refused'] === 'moved'
}

// The failure for an action whose element changed after each of the runner's looks until the time ran out: nothing went.
function keptChanging(phrase: ActionPhrase, waitedMs: number): Failure {
  return { class: 'timeout', message: `Could not ${phrase.described} within ${waitedMs} ms: the element changed each time Retest came to act, so Retest sent nothing.`, details: { inputSent: false, waitedMs } }
}

/**
 * A page's answer to an action the runner looked before, with the action's whole time where the page named the time it
 * was handed: the page says how long it waited as "within N ms" and in `details.waitedMs`, counting from the hand-over,
 * and the test asked for the action's whole time. Any other answer is given back as it is.
 *
 * @example inWholeTime({ ok: false, failure: { class: 'not_actionable', message: "Could not press a within 296 ms: …", details: { waitedMs: 296 } } }, 296, 300).failure.message // "Could not press a within 300 ms: …"
 */
export function inWholeTime(result: CommandResult, handedMs: number, wholeMs: number): CommandResult {
  if (result.ok || handedMs === wholeMs) return result
  const { failure } = result
  const message = failure.message.replaceAll(`within ${handedMs} ms`, `within ${wholeMs} ms`)
  const waited = failure.details?.['waitedMs'] === handedMs ? { details: { ...failure.details, waitedMs: wholeMs } } : {}
  return message === failure.message && !('details' in waited) ? result : { ok: false, failure: { ...failure, message, ...waited } }
}

/**
 * Waits, within `deadline`, while the page says its main frame is on its way to another document: from the moment the
 * page asks for it until it commits or the browser gives it up (C-054, D97). The runner holds every look so, a check's,
 * an action's and a host check's, on every page that tells it; a page that does not, as a native app's, is looked at as
 * before. A look sent once the time is up while the page is still opening fails in the page's
 * own words, which name the address it was opening. True when it waited at all.
 *
 * @example await awaitDocument(page, deadline, signal)
 */
export async function awaitDocument(page: Pick<OwnedPage, 'openingDocument'>, deadline: Deadline, signal: AbortSignal | undefined): Promise<boolean> {
  let waited = false
  for (let attempt = 0; page.openingDocument?.() === true && !deadline.reached && signal?.aborted !== true; attempt += 1) {
    waited = true
    await pause(Math.min(firstPauseMs * 2 ** attempt, longestPauseMs), deadline, signal)
  }
  return waited
}

/** An element an action names, and for a drag which end of it the element is. */
export type HeldElement = { readonly recipe: LocatorRecipe; readonly role?: 'source' | 'target' }

/**
 * The elements an action names, each of which must match exactly one element before the action goes: none for an
 * action on the page itself, as `goto`, a key for the page's keyboard or a wheel at the viewport's centre, and a drag's
 * source and target.
 *
 * @example heldElements({ kind: 'dragTo', locator: card, target: column }) // [{ recipe: card, role: 'source' }, { recipe: column, role: 'target' }]
 */
export function heldElements(command: PageCommand): HeldElement[] {
  switch (command.kind) {
    case 'click':
    case 'tap':
    case 'hover':
    case 'fill':
    case 'check':
    case 'uncheck':
    case 'select':
    case 'setInputFiles':
    case 'clear':
    case 'focus':
    case 'blur':
    case 'scrollIntoView':
      return [{ recipe: command.locator }]
    case 'press':
    case 'scroll':
      return command.locator === undefined ? [] : [{ recipe: command.locator }]
    case 'dragTo':
      return [
        { recipe: command.locator, role: 'source' },
        { recipe: command.target, role: 'target' },
      ]
    default:
      return []
  }
}

/**
 * How a refusal before an action names it: `verb`, the action as "Retest did not … any of them" says it, and
 * `described`, the verb with the element, as "Could not …" says it. A click on a page that emulates a touch screen is a
 * tap (R7), and is named as one.
 */
export type ActionPhrase = { readonly verb: string; readonly described: string }

/**
 * The phrase of an action for its refusals, in the words the drivers used before the look moved into the runner.
 *
 * @example actionPhrase({ kind: 'press', locator: { by: 'testId', value: 'field' }, key: 'Enter' }, false).described // "press Enter on getByTestId('field')"
 */
export function actionPhrase(command: PageCommand, touch: boolean): ActionPhrase {
  const on = (verb: string, recipe: LocatorRecipe): ActionPhrase => ({ verb, described: `${verb} ${describeLocator(recipe)}` })
  switch (command.kind) {
    case 'click':
      return on(touch ? 'tap' : 'click', command.locator)
    case 'tap':
    case 'hover':
    case 'fill':
    case 'check':
    case 'uncheck':
    case 'scroll':
      return command.locator === undefined ? { verb: command.kind, described: `${command.kind} the page` } : on(command.kind, command.locator)
    case 'press': {
      // Lane D3: text typed on the page's keyboard is named by its length, never by its text (C-023).
      const verb = command.typed !== undefined ? `type ${[...command.key].length} characters` : command.stroke === 'down' ? `hold ${shorten(command.key)} down` : command.stroke === 'up' ? `let ${shorten(command.key)} up` : `press ${shorten(command.key)}`
      return command.locator === undefined ? { verb, described: verb } : on(`${verb} on`, command.locator)
    }
    case 'select': {
      const method = command.method ?? 'select'
      const choices = command.multiple === true ? `[${command.choices.map((choice) => describeOptionChoice(choice, method)).join(', ')}]` : describeOptionChoices(command.choices, method)
      return on(`select ${choices} in`, command.locator)
    }
    case 'setInputFiles':
      return on('set the files of', command.locator)
    case 'clear':
    case 'focus':
    case 'blur':
      return on(command.kind, command.locator)
    case 'scrollIntoView':
      return on('scroll into view', command.locator)
    case 'dragTo':
      return { verb: 'drag', described: `drag ${describeLocator(command.locator)} to ${describeLocator(command.target)}` }
    default:
      return { verb: command.kind, described: command.kind }
  }
}

/** What one look before an action decided: the action may go, it is refused at once, or it waits for the next look. */
export type LookJudgement = { readonly kind: 'ready' } | { readonly kind: 'refused'; readonly failure: Failure } | { readonly kind: 'waiting'; readonly failure: Failure }

/** One look to judge: the action, its phrase, the elements it names, what the look saw of each, and the action's whole time. */
export type JudgedLook = {
  readonly command: PageCommand
  readonly phrase: ActionPhrase
  readonly held: readonly HeldElement[]
  readonly observations: readonly Observation[]
  readonly waitedMs: number
}

/**
 * Judges one look before an action, a pure function of what the look saw. Several matches refuse the action at once.
 * No match waits for the next look, and so does the element of a key or of `focus()` that is not visible or is disabled
 * (R7: a key and the focus need an element a person could reach); each waiting judgement carries the failure the action
 * ends with when the time runs out.
 *
 * @example judgeLook({ command, phrase, held, observations: [{ count: 2, … }], waitedMs: 500 }).kind // 'refused'
 */
export function judgeLook({ command, phrase, held, observations, waitedMs }: JudgedLook): LookJudgement {
  const drag = command.kind === 'dragTo'
  for (const [index, element] of held.entries()) {
    const count = observations[index]?.count ?? 0
    if (count <= 1) continue
    if (drag) return { kind: 'refused', failure: { class: 'ambiguous', message: `Could not ${phrase.described}: ${describeLocator(element.recipe)} matches ${count} elements, and a locator must match exactly one. Retest did not drag.`, details: { element: element.role ?? 'source', count } } }
    return { kind: 'refused', failure: { class: 'ambiguous', message: `Could not ${phrase.described}: it matches ${count} elements, and a locator must match exactly one. Retest did not ${phrase.verb} any of them.`, details: { count } } }
  }
  const missing = held.findIndex((_element, index) => (observations[index]?.count ?? 0) === 0)
  if (missing !== -1) return { kind: 'waiting', failure: notFound({ phrase, element: held[missing], observation: observations[missing], drag, waitedMs }) }
  const [first] = observations
  // R7: the focus goes, as a key does, only to an element a person could reach (lane D6, C-070b).
  if ((command.kind === 'press' || command.kind === 'focus') && first !== undefined) {
    const unreachable = first.visible !== true ? 'visible' : first.enabled !== true ? 'enabled' : undefined
    if (unreachable !== undefined) return { kind: 'waiting', failure: keyUnreachable(phrase, unreachable, waitedMs) }
  }
  return { kind: 'ready' }
}

function notFound({ phrase, element, observation, drag, waitedMs }: { readonly phrase: ActionPhrase; readonly element: HeldElement | undefined; readonly observation: Observation | undefined; readonly drag: boolean; readonly waitedMs: number }): Failure {
  const near = element === undefined ? {} : notFoundNearDetails(element.recipe, observation)
  if (drag && element !== undefined) {
    return { class: 'not_found', message: `Could not ${phrase.described}: no element matched ${describeLocator(element.recipe)} within ${waitedMs} ms.`, details: { element: element.role ?? 'source', waitedMs, ...(element.role === 'target' ? {} : near) } }
  }
  const empty = element === undefined || observation?.emptyStep === undefined ? undefined : describeEmptyStep(element.recipe, observation.emptyStep)
  return { class: 'not_found', message: `Could not ${phrase.described}: no element matched within ${waitedMs} ms.${empty === undefined ? '' : ` ${empty}`}`, details: { waitedMs, ...near } }
}

// R7: a key goes only to an element a person could reach, in the words and form every web driver shares (lane C4).
function keyUnreachable(phrase: ActionPhrase, check: 'visible' | 'enabled', waitedMs: number): Failure {
  return unreachedFailure({ action: phrase.described, check, said: unreachedReasons[check], covered: false, key: true, waitedMs, details: { check, covering: null, waitedMs } })
}

/**
 * A look's failure as the action's: the page names a look as "read" and its locator, as in "Retest could not read
 * getByTestId('save'): the confirm dialog the test was given still holds the page", and the action it stood for is named
 * in its place, as the page named the action before the runner looked first. Anything else is kept as it is.
 *
 * @example asActionFailure({ class: 'not_actionable', message: "Retest could not read getByTestId('save'): …" }, save, phrase).message // "Retest could not click getByTestId('save'): …"
 */
export function asActionFailure(failure: Failure, recipe: LocatorRecipe, phrase: ActionPhrase): Failure {
  const looked = `read ${describeLocator(recipe)}`
  return failure.message.includes(looked) ? { ...failure, message: failure.message.replace(looked, phrase.described) } : failure
}

/**
 * The failure for an action whose look the page held while it opened another document until the action's time ran
 * out: nothing was sent, in the words every driver gave an action in that case, with the action's whole time. Undefined
 * for any other failure of the look.
 *
 * @example stillOpening(look, { command: { kind: 'fill', locator }, phrase, touch: false, waitedMs: 1000 })?.message // "Could not fill … within 1000 ms: the page was still opening http://…/, and Retest does not fill in a document about to be replaced."
 */
export function stillOpening(failure: Failure, action: { readonly command: PageCommand; readonly phrase: ActionPhrase; readonly touch: boolean; readonly waitedMs: number }): Failure | undefined {
  const url = failure.details?.['url']
  if (failure.details?.['check'] !== 'navigation' || typeof url !== 'string') return undefined
  const { command, phrase, touch, waitedMs } = action
  const refused = command.kind === 'setInputFiles' ? 'gives no files in' : `does not ${openingVerb(command, touch)} in`
  return {
    class: 'not_actionable',
    message: `Could not ${phrase.described} within ${waitedMs} ms: the page was still opening ${url}, and Retest ${refused} a document about to be replaced.`,
    details: { check: 'navigation', url, waitedMs },
  }
}

// The verb an action held for a document is refused with.
function openingVerb(command: PageCommand, touch: boolean): string {
  if (command.kind === 'click') return touch ? 'tap' : 'click'
  if (command.kind === 'dragTo') return 'drag'
  return command.kind
}

// A pause before the next look, never past the deadline, which wakes when the signal fires.
async function pause(pauseMs: number, deadline: Deadline, signal: AbortSignal | undefined): Promise<void> {
  const wait = Math.min(pauseMs, deadline.waitToEndMs)
  if (wait <= 0) return
  try {
    await sleep(wait, undefined, signal === undefined ? {} : { signal })
  } catch {
    // The signal fired: the caller reads it next.
  }
}

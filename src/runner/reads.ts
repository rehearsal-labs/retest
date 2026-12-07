import type { RunTime } from '../api/run-time.ts'
import type { DriverDeclaration } from '../driver/capabilities.ts'
import type { CommandResult, Observation, PageCommand } from '../protocol/commands.ts'
import type { Failure } from '../protocol/failures.ts'
import type { LocatorRecipe } from '../protocol/locator.ts'
import type { LookFacts, ObservedFacts } from '../protocol/look-facts.ts'
import type { ElementRead, ElementState, ReadAnswer, ReadRequest } from '../protocol/reads.ts'
import { notSupported } from '../driver/capabilities.ts'
import { playwrightRouteMatches } from '../driver/playwright/network-patterns.ts'
import { Deadline } from '../protocol/deadline.ts'
import { describeEmptyStep, describeLocator } from '../protocol/locator.ts'
import { describeRead, readWaitsForOne } from '../protocol/reads.ts'
import { ruleRefusal } from '../protocol/rules.ts'

// Lane D6 (C-065 to C-069): the runner's side of a read or a wait the test asked for. The runner looks itself, through
// looks it serves and records (R6), each held while a document is on its way (C-054) and kept inside the read's time,
// which is already cut to the test's. A read that waits for one element looks until exactly one matches: several fail
// at once as `ambiguous`, none as `not_found` once the time is up, as before an action. What it gives the test is read
// from the look in Playwright's own world, redacted as page text is; a password field's value, and the value of a field
// a secret was typed into, are never read (R1). A wait for the page's address matches the address as the test may see
// it, redacted, by Playwright's own rules for a glob, a regular expression or a URL pattern.

/** One look the runner sends for a read, as it sends a check's: answered to the read alone, within `timeoutMs`. */
export type ReadLook = (command: PageCommand, timeoutMs: number) => Promise<CommandResult>

/** What a read needs: the runner's look, and the clock and waits it keeps time with. */
export type ReadContext = { readonly look: ReadLook; readonly time: RunTime }

const firstPauseMs = 20
const longestPauseMs = 200

/**
 * The refusal of a read or a wait a page's driver cannot serve, as the one error for the capability it needs, or
 * undefined when it can: a read of an element and `locator.waitFor()` need `elementReads`, and a wait for the page's
 * address or load state needs `loadStates`. `page.waitForTimeout()` needs nothing of a driver.
 *
 * @example readRefusal({ kind: 'waitForLoadState', state: 'load' }, retestChromiumCapabilities)?.details?.['capability'] // 'loadStates'
 */
export function readRefusal(request: ReadRequest, declaration: DriverDeclaration): Failure | undefined {
  const needed = request.kind === 'element' || request.kind === 'waitFor' ? 'elementReads' : request.kind === 'waitForTimeout' ? undefined : 'loadStates'
  if (needed === undefined || declaration.capabilities.has(needed)) return undefined
  if (needed === 'elementReads') return notSupported(declaration, { capability: needed })
  const cannot = request.kind === 'waitForURL' ? "wait for the page's address with page.waitForURL()" : 'wait for a load state with page.waitForLoadState()'
  return notSupported(declaration, { capability: needed, cannot })
}

/**
 * Runs a read or a wait within `timeoutMs` and answers it: the value the test asked for, none for a wait, or the
 * runner's own failure.
 *
 * @example const answer = await runRead({ kind: 'element', locator, read: { method: 'textContent' } }, 5000, { look, time })
 */
export async function runRead(request: ReadRequest, timeoutMs: number, context: ReadContext): Promise<ReadAnswer> {
  const deadline = new Deadline(timeoutMs, { startedAt: context.time.now(), clock: context.time.now })
  switch (request.kind) {
    case 'element':
      return readWaitsForOne(request.read) ? readOne(request, request.read, deadline, context) : readNow(request, request.read, deadline, context)
    case 'waitFor':
      return waitForState(request, deadline, context)
    case 'waitForURL':
      return waitForAddress(request, deadline, context)
    case 'waitForLoadState':
      return loadState(request, request.state, deadline, context)
    case 'waitForTimeout':
      await context.time.sleep(Math.min(request.ms, deadline.waitToEndMs))
      return { ok: true, value: null }
  }
}

/**
 * The facts a read's look must read besides what every look reads, by the method the test called: none for `count`,
 * `isVisible`, `isHidden`, `isEnabled`, `isDisabled` and `isChecked`, which every look reads.
 *
 * @example readFacts({ method: 'getAttribute', name: 'href' }) // { attribute: 'href' }
 */
export function readFacts(read: ElementRead): LookFacts | undefined {
  switch (read.method) {
    case 'textContent':
      return { textContent: true }
    case 'innerText':
      return { innerText: true }
    case 'inputValue':
      return { inputValue: true }
    case 'getAttribute':
      return { attribute: read.name }
    case 'boundingBox':
      return { box: true }
    case 'allTextContents':
      return { texts: true }
    case 'allInnerTexts':
      return { texts: 'inner' }
    case 'isEditable':
      return { editable: true }
    default:
      return undefined
  }
}

// A read that waits for exactly one element, as Playwright's do: looks until one matches, then reads it from that look.
async function readOne(request: Extract<ReadRequest, { kind: 'element' }>, read: ElementRead, deadline: Deadline, context: ReadContext): Promise<ReadAnswer> {
  let last: Observation | undefined
  for (let attempt = 0; ; attempt += 1) {
    const finalLook = deadline.reached
    const looked = await lookAt(request.locator, readFacts(read), deadline, context)
    // A look the time cut short keeps what the looks before it saw, as the look before an action does.
    if (!looked.ok && last !== undefined && cutShort(looked.failure, deadline)) return { ok: false, failure: notFound(request, last, deadline.budgetMs) }
    if (!looked.ok) return looked
    const { observation } = looked
    last = observation
    if (observation.count > 1) return { ok: false, failure: ambiguous(request, observation.count) }
    if (observation.count === 1) {
      const value = valueOf(request, read, observation)
      if (value !== 'look again') return value
    }
    if (finalLook) return { ok: false, failure: notFound(request, observation, deadline.budgetMs) }
    await pause(attempt, deadline, context)
  }
}

// A read of the page as it is now: how many elements match, whether the one there is shown, or every match's text.
async function readNow(request: Extract<ReadRequest, { kind: 'element' }>, read: ElementRead, deadline: Deadline, context: ReadContext): Promise<ReadAnswer> {
  const looked = await lookAt(request.locator, readFacts(read), deadline, context)
  if (!looked.ok) return looked
  const { observation } = looked
  if (read.method === 'count') return { ok: true, value: observation.count }
  if (read.method === 'allTextContents' || read.method === 'allInnerTexts') {
    const texts = observation.facts?.texts
    if (observation.facts?.withheld !== undefined) return { ok: false, failure: withheld(request, observation.facts.withheld) }
    if (observation.facts?.innerText === null) return { ok: false, failure: unfit(request, noInnerText) }
    return texts === undefined ? { ok: false, failure: unread(request) } : { ok: true, value: texts }
  }
  if (observation.count > 1) return { ok: false, failure: ambiguous(request, observation.count) }
  const visible = observation.count === 1 && observation.visible === true
  return { ok: true, value: read.method === 'isHidden' ? !visible : visible }
}

// The value a look with exactly one match gives a read, a failure the element itself gives, or, for a box the page took
// away between the look and its measure, another look.
function valueOf(request: Extract<ReadRequest, { kind: 'element' }>, read: ElementRead, observation: Observation): ReadAnswer | 'look again' {
  const facts: ObservedFacts = observation.facts ?? {}
  if (facts.withheld !== undefined) return { ok: false, failure: withheld(request, facts.withheld) }
  switch (read.method) {
    case 'textContent':
      return facts.textContent === undefined ? { ok: false, failure: unread(request) } : { ok: true, value: facts.textContent }
    case 'innerText':
      if (facts.innerText === undefined) return { ok: false, failure: unread(request) }
      return facts.innerText === null ? { ok: false, failure: unfit(request, noInnerText) } : { ok: true, value: facts.innerText }
    case 'inputValue':
      if (facts.inputValue === undefined) return { ok: false, failure: unread(request) }
      return facts.inputValue === null ? { ok: false, failure: unfit(request, 'is not an <input>, a <textarea> or a <select>, nor the label of one') } : { ok: true, value: facts.inputValue }
    case 'getAttribute':
      return facts.attribute === undefined ? { ok: false, failure: unread(request) } : { ok: true, value: facts.attribute }
    case 'boundingBox':
      return facts.box === undefined ? 'look again' : { ok: true, value: facts.box }
    case 'isEnabled':
    case 'isDisabled':
      return { ok: true, value: (observation.enabled === true) === (read.method === 'isEnabled') }
    case 'isEditable':
      if (facts.editable === undefined) return { ok: false, failure: unread(request) }
      return facts.editable === null ? { ok: false, failure: unfit(request, 'is not an <input>, a <textarea>, a <select> or an editable element') } : { ok: true, value: facts.editable === 'editable' }
    case 'isChecked':
      return observation.checked === null ? { ok: false, failure: unfit(request, 'is not a checkbox, a radio button or an element with a checkable role') } : { ok: true, value: observation.checked }
    default:
      return { ok: false, failure: unread(request) }
  }
}

// `locator.waitFor()`: looks until the locator's elements are in the state the test asked for. Several matches fail at
// once, as Playwright's strict waits do.
async function waitForState(request: Extract<ReadRequest, { kind: 'waitFor' }>, deadline: Deadline, context: ReadContext): Promise<ReadAnswer> {
  let last: Observation | undefined
  for (let attempt = 0; ; attempt += 1) {
    const finalLook = deadline.reached
    const looked = await lookAt(request.locator, undefined, deadline, context)
    if (!looked.ok && last !== undefined && cutShort(looked.failure, deadline)) return { ok: false, failure: stateTimedOut(request, last, deadline) }
    if (!looked.ok) return looked
    const { observation } = looked
    last = observation
    if (observation.count > 1) return { ok: false, failure: ambiguous(request, observation.count) }
    if (inState(request.state, observation)) return { ok: true, value: null }
    if (finalLook) return { ok: false, failure: stateTimedOut(request, observation, deadline) }
    await pause(attempt, deadline, context)
  }
}

function stateTimedOut(request: Extract<ReadRequest, { kind: 'waitFor' }>, observation: Observation, deadline: Deadline): Failure {
  return { class: 'timeout', message: `${describeRead(request)} ran out of its ${deadline.budgetMs} ms: ${stateNow(request.state, observation)}.`, details: { state: request.state, waitedMs: deadline.budgetMs } }
}

// A look that failed as out of time once the read's own time was up: the time cut it short, not the page.
function cutShort(failure: Failure, deadline: Deadline): boolean {
  return failure.class === 'timeout' && deadline.reached
}

/**
 * Whether a look with at most one match shows the state `locator.waitFor()` waits for.
 *
 * @example inState('hidden', { count: 0, … }) // true
 */
export function inState(state: ElementState, observation: Pick<Observation, 'count' | 'visible'>): boolean {
  switch (state) {
    case 'attached':
      return observation.count === 1
    case 'detached':
      return observation.count === 0
    case 'visible':
      return observation.count === 1 && observation.visible === true
    case 'hidden':
      return observation.count === 0 || observation.visible !== true
  }
}

function stateNow(state: ElementState, observation: Pick<Observation, 'count' | 'visible'>): string {
  if (state === 'detached') return 'its element is still there'
  if (state === 'hidden') return 'its element is still visible'
  return observation.count === 0 ? 'no element matched' : 'its element is there and hidden'
}

// `page.waitForURL()`: looks at the page until its address, as the test may see it, matches, then waits for the load
// state the test named in the document that has it.
async function waitForAddress(request: Extract<ReadRequest, { kind: 'waitForURL' }>, deadline: Deadline, context: ReadContext): Promise<ReadAnswer> {
  let last: string | null | undefined
  for (let attempt = 0; ; attempt += 1) {
    const finalLook = deadline.reached
    const answer = await context.look({ kind: 'observePage' }, deadline.commandTimeoutMs)
    if (!answer.ok && last !== undefined && cutShort(answer.failure, deadline)) return { ok: false, failure: addressTimedOut(request, last, deadline) }
    if (!answer.ok) return answer
    if (answer.kind !== 'observePage') return { ok: false, failure: answeredWith(request, answer.kind) }
    const { url } = answer.observation
    last = url
    if (url !== null && playwrightRouteMatches(request.url, url, answer.baseUrl)) return loadState(request, request.waitUntil, deadline, context)
    if (finalLook) return { ok: false, failure: addressTimedOut(request, url, deadline) }
    await pause(attempt, deadline, context)
  }
}

function addressTimedOut(request: Extract<ReadRequest, { kind: 'waitForURL' }>, url: string | null, deadline: Deadline): Failure {
  const at = url === null ? 'the page has no address yet' : `the page is at ${JSON.stringify(url)}`
  return { class: 'timeout', message: `${describeRead(request)} ran out of its ${deadline.budgetMs} ms: ${at}.`, details: { waitedMs: deadline.budgetMs } }
}

// A wait for a load state of the page's document, which the driver keeps, once no other document is on its way.
async function loadState(request: ReadRequest, state: Extract<PageCommand, { kind: 'observeLoadState' }>['state'], deadline: Deadline, context: ReadContext): Promise<ReadAnswer> {
  const answer = await context.look({ kind: 'observeLoadState', state }, deadline.commandTimeoutMs)
  if (!answer.ok) return answer
  return answer.kind === 'observeLoadState' ? { ok: true, value: null } : { ok: false, failure: answeredWith(request, answer.kind) }
}

type Looked = { readonly ok: true; readonly observation: Observation } | { readonly ok: false; readonly failure: Failure }

async function lookAt(locator: LocatorRecipe, facts: LookFacts | undefined, deadline: Deadline, context: ReadContext): Promise<Looked> {
  const answer = await context.look({ kind: 'observe', locator, ...(facts === undefined ? {} : { facts }) }, deadline.commandTimeoutMs)
  if (!answer.ok) return answer
  if (answer.kind !== 'observe') return { ok: false, failure: { class: 'outcome_unknown', message: `Retest looked at ${describeLocator(locator)} for a read, and the driver answered with ${answer.kind}.` } }
  return { ok: true, observation: answer.observation }
}

function ambiguous(request: Extract<ReadRequest, { kind: 'element' | 'waitFor' }>, count: number): Failure {
  return { class: 'ambiguous', message: `${describeRead(request)} needs exactly one element, and ${describeLocator(request.locator)} matches ${count}. Retest read none of them.`, details: { count } }
}

function notFound(request: Extract<ReadRequest, { kind: 'element' }>, observation: Observation, waitedMs: number): Failure {
  const empty = observation.emptyStep === undefined ? undefined : describeEmptyStep(request.locator, observation.emptyStep)
  return { class: 'not_found', message: `${describeRead(request)} found no element within ${waitedMs} ms.${empty === undefined ? '' : ` ${empty}`}`, details: { waitedMs } }
}

const noInnerText = 'is not an HTML element, so it has no innerText'

// A read of every match names one of them, which may be any.
function unfit(request: Extract<ReadRequest, { kind: 'element' }>, why: string): Failure {
  const element = request.read.method === 'allInnerTexts' ? 'a matched element' : 'its element'
  return { class: 'usage', message: `${describeRead(request)} cannot read ${describeLocator(request.locator)}: ${element} ${why}.` }
}

// R1: a password field's value, and what a field a secret was typed into holds, never leave the page; refused in the
// rule's form (lane C4).
function withheld(request: Extract<ReadRequest, { kind: 'element' }>, why: 'password' | 'secret'): Failure {
  const field = why === 'password' ? 'a password field, which may hold a secret' : 'a field Retest typed a secret into'
  return ruleRefusal('R1', { class: 'usage', happened: `${describeRead(request)} does not read ${field}.`, todo: 'Check what the page shows instead, such as a message beside the field.', details: { withheld: why } })
}

// A look on a page that reads facts always answers the facts it was asked for, so one without them is Retest's own fault.
function unread(request: ReadRequest): Failure {
  return { class: 'outcome_unknown', message: `Retest could not run ${describeRead(request)}: the look answered without what it was asked to read.` }
}

function answeredWith(request: ReadRequest, kind: string): Failure {
  return { class: 'outcome_unknown', message: `Retest could not run ${describeRead(request)}: the driver answered its look with ${kind}.` }
}

// A pause before the next look, longer each time up to a limit, never past the deadline.
async function pause(attempt: number, deadline: Deadline, context: ReadContext): Promise<void> {
  const wait = Math.min(firstPauseMs * 2 ** attempt, longestPauseMs, deadline.waitToEndMs)
  if (wait > 0) await context.time.sleep(wait)
}

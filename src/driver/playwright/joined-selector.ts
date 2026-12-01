import type { Failure } from '../../protocol/failures.ts'
import { playwrightParts } from '../../protocol/locator.ts'
import { Refusal } from './errors.ts'

// What Playwright will read of a selector Retest built, checked where it is built, before anything is sent (third
// review, finding 2). Playwright's client joins each step to the selector before it with ` >> ` and keeps the result on
// the locator (`_selector`, and a frame locator's `_frameSelector`, which a step inside joins after
// `internal:control=enter-frame`). Retest splits that string the way Playwright's `parseSelectorString` does
// (`playwrightParts`, a port of it) and holds it to what it built: the selector it built on, part for part, then
// exactly the parts the step asked for, each read by the engine Retest meant. A selector Playwright would read
// otherwise, as one where a step's text opened a quote that took the next steps inside it, fails as Retest's own fault
// and is never sent.

// The engine Playwright's splitter reads a part with: a name before its first `=` when the name is an engine's, its text
// engine for a quoted part, XPath for one that starts with `//` after any `(` or with `..`, and CSS otherwise. A `*` in
// front marks the part Playwright captures, and is no part of the name.
const engineName = /^[a-zA-Z_0-9-+:*]+$/

/**
 * The engine Playwright's splitter reads `part` with.
 *
 * @example partEngine('internal:role=button[name="Save"i]') // 'internal:role'
 * @example partEngine('li.done') // 'css'
 */
export function partEngine(part: string): string {
  const equals = part.indexOf('=')
  const named = equals === -1 ? undefined : part.substring(0, equals).trim()
  if (named !== undefined && engineName.test(named)) return named.startsWith('*') ? named.slice(1) : named
  if (part.length > 1 && (part.startsWith('"') || part.startsWith("'")) && part.endsWith(part.charAt(0))) return 'text'
  if (/^\(*\/\//.test(part) || part.startsWith('..')) return 'xpath'
  return 'css'
}

/** The engine of the part a step inside a frame locator begins with. */
export const enterFrameEngine = 'internal:control'

/**
 * The parts Playwright reads of the selector `value` carries: a locator's own, a frame locator's with the part that
 * enters the frame, and undefined for a value that carries no selector string, a page or a frame, or a test's stand-in.
 *
 * @example joinedParts(page.getByRole('list').getByText('Milk')) // ['internal:role=list', 'internal:text="Milk"s']
 */
export function joinedParts(value: unknown): readonly string[] | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const selector: unknown = Reflect.get(value, '_selector')
  if (typeof selector === 'string') return playwrightParts(selector)
  const frameSelector: unknown = Reflect.get(value, '_frameSelector')
  if (typeof frameSelector === 'string') return [...playwrightParts(frameSelector), `${enterFrameEngine}=enter-frame`]
  return undefined
}

/**
 * Checks that `built` is `base` with exactly the parts `engines` names after it, as Playwright's splitter reads them;
 * throws a refusal, Retest's own fault, otherwise. A base with no selector, a page or a frame, has no parts before the
 * step's, and a built value with no selector string, a test's stand-in, is not checked.
 *
 * @example checkJoined(page.getByRole('list'), page.getByRole('list').nth(1), ['nth'])
 */
export function checkJoined(base: unknown, built: unknown, engines: readonly string[]): void {
  const after = joinedParts(built)
  if (after === undefined) return
  checkParts(joinedParts(base) ?? [], after, engines)
}

/**
 * Checks that Playwright reads `selector`, sent on its own as an element handle's query is, as exactly the parts
 * `engines` names; throws a refusal, Retest's own fault, otherwise.
 *
 * @example checkSelector('retest-files-3f9c…=read:1', ['retest-files-3f9c…'])
 */
export function checkSelector(selector: string, engines: readonly string[]): void {
  checkParts([], playwrightParts(selector), engines)
}

function checkParts(before: readonly string[], after: readonly string[], engines: readonly string[]): void {
  const tail = after.slice(before.length)
  const kept = before.every((part, index) => after[index] === part)
  if (kept && tail.length === engines.length && tail.every((part, index) => partEngine(part) === engines[index])) return
  const read = tail.map(partEngine)
  throw retestFault(`Retest built a selector that Playwright would read as ${read.length} ${read.length === 1 ? 'part' : 'parts'} (${read.join(', ') || 'none'}) where it joined ${engines.length} (${engines.join(', ') || 'none'}), so it sent nothing.`)
}

function retestFault(problem: string): Refusal {
  return new Refusal('A selector Playwright would read otherwise than Retest built it', ({ command }): Failure => ({
    class: 'test_error',
    message: `Could not ${command}: ${problem} This is a fault of Retest, not of the test or the app.`,
    details: { inputSent: false, retestFault: true },
  }))
}

// What Playwright's splitter reads inside a part's body: a quote, a double quote or a backtick opens a run that takes in
// the parts after it, `>>` ends the part, and a backslash hides the character after it. It trims each part, so white
// space at either end of a body is lost.
const splitterCharacter = /['"`\\]|>>/

/**
 * One part of Retest's own selector engine `engine`, its body as it is written. Every part Retest writes that is not a
 * test's locator is made here, so whatever comes before or after it Playwright reads it as one part of that engine.
 * Each engine's body is written with no character Playwright's splitter reads (base64url, or JSON percent-encoded with
 * its quotes too); one that holds a quote, a double quote, a backtick, a backslash or `>>`, or white space at either end,
 * is refused as Retest's own fault and never sent.
 *
 * @example ownPart('retest-look-3f9c…', 'p:0f3a-2') // 'retest-look-3f9c…=p:0f3a-2'
 */
export function ownPart(engine: string, body: string): string {
  if (!engineName.test(engine) || engine.startsWith('*')) throw retestFault(`Retest named one of its own selector engines ${JSON.stringify(engine)}, which is no name Playwright reads, so it sent nothing.`)
  if (splitterCharacter.test(body) || body.trim() !== body) throw retestFault(`Retest wrote a part of its own selector holding a character Playwright's splitter reads, so it sent nothing.`)
  return `${engine}=${body}`
}

/** What a Retest part can join: a page, a frame, a frame locator or a locator. */
export type PartScope<L> = { locator(selector: string): L }

/**
 * `scope.locator(part)`, held to what Retest joined: the scope's own parts, then `part` alone, read by `engine`.
 *
 * @example ownPartIn(page, lookEngineName, changesPart).textContent()
 */
export function ownPartIn<L>(scope: PartScope<L>, engine: string, part: string): L {
  const joined = scope.locator(part)
  checkJoined(scope, joined, [engine])
  return joined
}

/**
 * `left.or(right)`, held to what Retest joined: the left's own parts, then one `or` part that holds the right's.
 *
 * @example orIn(answer, collector).textContent()
 */
export function orIn<L extends { or(other: L): L }>(left: L, right: L): L {
  const joined = left.or(right)
  checkJoined(left, joined, ['internal:or'])
  return joined
}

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
  const before = joinedParts(base) ?? []
  const tail = after.slice(before.length)
  const kept = before.every((part, index) => after[index] === part)
  if (kept && tail.length === engines.length && tail.every((part, index) => partEngine(part) === engines[index])) return
  const read = tail.map(partEngine)
  throw new Refusal('A selector Playwright would read otherwise than Retest built it', ({ command }): Failure => ({
    class: 'test_error',
    message: `Could not ${command}: Retest built a selector that Playwright would read as ${read.length} ${read.length === 1 ? 'part' : 'parts'} (${read.join(', ') || 'none'}) where it joined ${engines.length} (${engines.join(', ') || 'none'}), so it sent nothing. This is a fault of Retest, not of the test or the app.`,
    details: { inputSent: false, retestFault: true },
  }))
}

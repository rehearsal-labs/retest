import type { Observation } from '../protocol/commands.ts'
import type { FailureDetail, TruncatedText } from '../protocol/failures.ts'
import type { LocatorRecipe } from '../protocol/locator.ts'
import { suggest } from '../cli/suggest.ts'
import { defaultTestIdAttribute } from '../protocol/locator.ts'
import { checkText, quoteText } from '../protocol/text.ts'

/** Near-match request for a plain single-step locator: test ids or a longer text. */
export type NearRequest = { readonly attr: string } | { readonly text: string }
type Target = { readonly kind: 'testId' | 'text'; readonly sought: string; readonly request: NearRequest }
const secretMarker = /\{\{[^{}]+\}\}/

function targetOf(recipe: LocatorRecipe): Target | undefined {
  if ((recipe.within?.length ?? 0) > 0 || (recipe.frame?.length ?? 0) > 0 || recipe.pick !== undefined) return undefined
  if (recipe.by === 'testId' && typeof recipe.value === 'string') return { kind: 'testId', sought: recipe.value, request: { attr: recipe.attribute ?? defaultTestIdAttribute } }
  if (recipe.by !== 'text' || typeof recipe.text !== 'string') return undefined
  const exact = recipe.dialect === 'playwright' ? recipe.exact === true : recipe.exact !== false
  return exact ? { kind: 'text', sought: recipe.text, request: { text: recipe.text } } : undefined
}
/** Candidates to gather after a plain single-step locator finds nothing. */
export const nearRequestFor = (recipe: LocatorRecipe): NearRequest | undefined => targetOf(recipe)?.request
/** Picks a test id typo (`near`) or a longer visible text (`longerText`), dropping placeholders and exact repeats. */
export function notFoundNearDetails(recipe: LocatorRecipe, observation: Observation | undefined): Record<string, string> {
  const target = observation?.emptyStep === undefined && (observation?.near?.length ?? 0) > 0 ? targetOf(recipe) : undefined
  if (target === undefined || observation?.near === undefined) return {}
  const candidates = observation.near.filter((each) => !secretMarker.test(each))
  if (target.kind === 'text') {
    const sought = checkText(target.sought)
    const lower = sought.toLowerCase()
    const pick = (fold: boolean): string | undefined => {
      if (sought === '') return undefined
      return candidates.find((each) => {
        const text = checkText(each)
        return text.length > sought.length && (fold ? text.toLowerCase().includes(lower) : text.includes(sought))
      })
    }
    const longer = pick(false) ?? pick(true)
    return longer === undefined ? {} : { longerText: longer }
  }
  const guess = suggest(target.sought, candidates.filter((each) => each !== target.sought))
  return guess === undefined || guess === target.sought ? {} : { near: guess }
}
/** Formats a plain single-step not-found failure with its test id typo or longer text, or undefined to keep the original. */
export function describeNotFoundNear(recipe: LocatorRecipe | undefined, details: Readonly<Record<string, FailureDetail>> | undefined): string | undefined {
  const target = recipe === undefined || details === undefined ? undefined : targetOf(recipe)
  if (target === undefined || details === undefined) return undefined
  const longerText = details['longerText']
  if (target.kind === 'text' && typeof longerText === 'string' && !secretMarker.test(longerText)) return `No element has the whole text ${quoteText(target.sought)}. A longer text holds the words: ${quoteText(longerText)}.`
  const near = details['near']
  if (target.kind !== 'testId' || typeof near !== 'string' || near === target.sought || secretMarker.test(near)) return undefined
  return `No element has the test id ${quoteText(target.sought)}. Did you mean ${quoteText(near)}?`
}
/** States when a whole-text `toHaveText` received text holds the expected text inside a longer text. */
export function wholeTextHint(expected: string, actual: string, comparison: string | undefined): string | undefined {
  if (comparison === undefined || !comparison.startsWith('whole text')) return undefined
  const fold = (value: string): string => (comparison.includes('in any case') ? checkText(value).toLowerCase() : checkText(value))
  const wanted = fold(expected)
  const received = fold(actual)
  return wanted !== '' && received.length > wanted.length && received.includes(wanted) ? 'The received text holds the expected text inside a longer text.' : undefined
}
/** States, when a failed check's expected and received texts are the same once secrets are written as names, that the page holds a secret and what a test checks for instead. */
export function secretHint(matcher: string, expected: TruncatedText, actual: TruncatedText): string | undefined {
  const name = /\{\{([^{}]+)\}\}/.exec(expected.text)?.[1]
  if (name === undefined || matcher.startsWith('not.') || expected.truncated || expected.text !== actual.text) return undefined
  return `The ${matcher === 'toHaveValue' ? 'field' : 'text'} holds the secret ${quoteText(name)}, which a test reads as {{${name}}}. Check for '${expected.text}'.`
}

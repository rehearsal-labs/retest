import type { Observation } from '../protocol/commands.ts'
import type { FailureDetail } from '../protocol/failures.ts'
import type { LocatorRecipe } from '../protocol/locator.ts'
import { suggest } from '../cli/suggest.ts'
import { defaultTestIdAttribute } from '../protocol/locator.ts'
import { checkText, quoteText } from '../protocol/text.ts'

export type NearRequest = { readonly attr: string } | { readonly by: 'text' | 'label'; readonly text: string } | { readonly by: 'role'; readonly role: string; readonly text: string }

type Target = { subject: string; kind: string; sought: string; wholeText?: string; request: NearRequest }

function targetOf(recipe: LocatorRecipe): Target | undefined {
  const whole = (exact: boolean | undefined): boolean => (recipe.dialect === 'playwright' ? exact === true : exact !== false)
  const by = (kind: string, finder: string, request: NearRequest, sought: string, exact: boolean | undefined): Target => ({ subject: 'element', kind, sought, ...(whole(exact) ? { wholeText: finder } : {}), request })
  if (recipe.by === 'testId' && typeof recipe.value === 'string') return { subject: 'element', kind: 'test id', sought: recipe.value, request: { attr: recipe.attribute ?? defaultTestIdAttribute } }
  if (recipe.by === 'role' && typeof recipe.name === 'string') return { subject: recipe.role, kind: 'name', sought: recipe.name, ...(whole(recipe.exact) ? { wholeText: 'getByRole' } : {}), request: { by: 'role', role: recipe.role, text: recipe.name } }
  if (recipe.by === 'text' && typeof recipe.text === 'string') return by('text', 'getByText', { by: 'text', text: recipe.text }, recipe.text, recipe.exact)
  if (recipe.by === 'label' && typeof recipe.text === 'string') return by('label', 'getByLabel', { by: 'label', text: recipe.text }, recipe.text, recipe.exact)
  if (recipe.by === 'placeholder' && typeof recipe.text === 'string') return by('placeholder', 'getByPlaceholder', { attr: 'placeholder' }, recipe.text, recipe.exact)
  if (recipe.by === 'altText' && typeof recipe.text === 'string') return by('alt text', 'getByAltText', { attr: 'alt' }, recipe.text, recipe.exact)
  if (recipe.by === 'title' && typeof recipe.text === 'string') return by('title', 'getByTitle', { attr: 'title' }, recipe.text, recipe.exact)
  return undefined
}

export function nearRequestFor(recipe: LocatorRecipe): NearRequest | undefined {
  return targetOf(recipe)?.request
}

export function notFoundNearDetails(recipe: LocatorRecipe, observation: Observation | undefined): Record<string, string> {
  if (observation === undefined || observation.emptyStep !== undefined || observation.near === undefined || observation.near.length === 0) return {}
  const target = targetOf(recipe)
  if (target === undefined) return {}
  if (target.wholeText !== undefined) {
    const sought = checkText(target.sought)
    const lower = sought.toLowerCase()
    const find = (fold: boolean): string | undefined =>
      sought === '' ? undefined : observation.near?.find((each) => { const text = checkText(each); return text.length > sought.length && (fold ? text.toLowerCase().includes(lower) : text.includes(sought)) })
    const longer = find(false) ?? find(true)
    if (longer !== undefined) return { longerText: longer }
  }
  const guess = suggest(target.sought, observation.near)
  return guess === undefined ? {} : { near: guess }
}

export function describeNotFoundNear(recipe: LocatorRecipe | undefined, details: Readonly<Record<string, FailureDetail>> | undefined): { readonly message: string; readonly hint?: string } | undefined {
  const target = recipe === undefined || details === undefined ? undefined : targetOf(recipe)
  if (target === undefined || details === undefined) return undefined
  if (typeof details['longerText'] === 'string' && target.wholeText !== undefined) {
    return {
      message: `No ${target.subject} has the whole ${target.kind} ${quoteText(target.sought)}. A longer ${target.kind} holds it: ${quoteText(details['longerText'])}.`,
      hint: `${target.wholeText} matches whole text (R9). Pass { exact: false } or a RegExp to match a part.`,
    }
  }
  return typeof details['near'] === 'string' ? { message: `No ${target.subject} has the ${target.kind} ${quoteText(target.sought)}. Did you mean ${quoteText(details['near'])}?` } : undefined
}

export function wholeTextHint(expected: string, actual: string, comparison: string | undefined): string | undefined {
  if (comparison === undefined || !comparison.startsWith('whole text') || actual.includes('[withheld]')) return undefined
  const fold = (value: string): string => (comparison.includes('in any case') ? checkText(value).toLowerCase() : checkText(value))
  const wanted = fold(expected), received = fold(actual)
  if (wanted === '' || received.length <= wanted.length || !received.includes(wanted)) return undefined
  return 'The received text holds these words inside a longer text. toHaveText matches whole text (R9). Use toContainText() or a RegExp to match a part.'
}

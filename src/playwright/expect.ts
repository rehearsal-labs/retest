import type { AlignEdge } from '../protocol/layout-checks.ts'
import type { UrlPatternObject } from '../protocol/routes.ts'
import { asymmetricMatchers, expect as retestExpect } from '../assertions/expect.ts'
import { misaligned } from '../protocol/layout-checks.ts'
import { imageLoaded } from '../protocol/locator-checks.ts'
import { notYet, unguarded } from './not-yet.ts'

/**
 * Playwright's `expect`, as far as Retest runs it: Retest's own matchers under the same names, each taking the options
 * Retest's takes. A matcher Retest does not have fails by name where it is used, and so does an option Retest leaves
 * out.
 */
export interface PlaywrightExpect {
  (actual: unknown): PlaywrightMatchers
  soft(actual: unknown): PlaywrightMatchers
  poll(read: () => unknown, options?: { timeout?: number; intervals?: number[] }): PlaywrightMatchers
}

/** Options Playwright's locator and page matchers take that Retest takes too. */
export type PlaywrightMatcherOptions = { timeout?: number }

/** Retest's matchers under Playwright's names. Which of them a value has depends on the value, as in Retest. */
export interface PlaywrightMatchers {
  toBeVisible(options?: PlaywrightMatcherOptions & { visible?: boolean }): Promise<void>
  toBeHidden(options?: PlaywrightMatcherOptions): Promise<void>
  toBeChecked(options?: PlaywrightMatcherOptions & { checked?: boolean }): Promise<void>
  toBeEnabled(options?: PlaywrightMatcherOptions & { enabled?: boolean }): Promise<void>
  toBeDisabled(options?: PlaywrightMatcherOptions): Promise<void>
  toBeEditable(options?: PlaywrightMatcherOptions & { editable?: boolean }): Promise<void>
  toBeEmpty(options?: PlaywrightMatcherOptions): Promise<void>
  toBeFocused(options?: PlaywrightMatcherOptions): Promise<void>
  toBeAttached(options?: PlaywrightMatcherOptions & { attached?: boolean }): Promise<void>
  toBeInViewport(options?: PlaywrightMatcherOptions & { ratio?: number }): Promise<void>
  toHaveText(text: string | RegExp | readonly (string | RegExp)[], options?: PlaywrightMatcherOptions & { ignoreCase?: boolean }): Promise<void>
  toContainText(text: string | RegExp | readonly (string | RegExp)[], options?: PlaywrightMatcherOptions & { ignoreCase?: boolean }): Promise<void>
  toHaveCount(count: number, options?: PlaywrightMatcherOptions): Promise<void>
  toHaveValue(value: string | RegExp, options?: PlaywrightMatcherOptions): Promise<void>
  toHaveAttribute(name: string, value?: string | RegExp | PlaywrightMatcherOptions, options?: PlaywrightMatcherOptions & { ignoreCase?: boolean }): Promise<void>
  toHaveClass(expected: string | RegExp | readonly (string | RegExp)[], options?: PlaywrightMatcherOptions): Promise<void>
  toHaveCSS(name: string, value: string | RegExp, options?: PlaywrightMatcherOptions): Promise<void>
  toHaveId(id: string | RegExp, options?: PlaywrightMatcherOptions): Promise<void>
  /** Retest's own check that an image loaded, which Playwright does not have (`imageLoaded`). */
  [imageLoaded](options?: PlaywrightMatcherOptions): Promise<void>
  /** Retest's own layout check that elements are out of line, which Playwright does not have (`misaligned`). */
  [misaligned](edge: AlignEdge, options?: PlaywrightMatcherOptions & { with?: unknown }): Promise<void>
  toHaveURL(url: string | RegExp | UrlPatternObject, options?: PlaywrightMatcherOptions & { ignoreCase?: boolean }): Promise<void>
  toHaveTitle(title: string | RegExp, options?: PlaywrightMatcherOptions): Promise<void>
  /** Retest's: the tree, or a baseline's name, first. The whole tree must match. */
  toMatchAriaSnapshot(snapshot: string, options?: PlaywrightMatcherOptions): Promise<void>
  toBe(expected: unknown): void
  toEqual(expected: unknown): void
  toStrictEqual(expected: unknown): void
  toContain(item: unknown): void
  toContainEqual(item: unknown): void
  toMatch(pattern: RegExp | string): void
  toMatchObject(expected: object): void
  toHaveLength(length: number): void
  toHaveProperty(path: string | readonly (string | number)[], value?: unknown): void
  toBeTruthy(): void
  toBeFalsy(): void
  toBeNull(): void
  toBeUndefined(): void
  toBeDefined(): void
  toBeNaN(): void
  toBeGreaterThan(expected: number | bigint): void
  toBeGreaterThanOrEqual(expected: number | bigint): void
  toBeLessThan(expected: number | bigint): void
  toBeLessThanOrEqual(expected: number | bigint): void
  toBeCloseTo(expected: number, digits?: number): void
  toBeInstanceOf(expected: abstract new (...args: never[]) => unknown): void
  toThrow(expected?: string | RegExp | Error | (abstract new (...args: never[]) => Error)): void
  toThrowError(expected?: string | RegExp | Error | (abstract new (...args: never[]) => Error)): void
  /** The same matchers, each passing only on what shows the opposite. */
  readonly not: PlaywrightMatchers
}

const leftOutOfRetest: ReadonlySet<string> = new Set(asymmetricMatchers)

// Retest's own matchers read their arguments and options, and refuse by name an option Retest leaves out; a member
// Retest does not have at all fails here, by name, where it is read.
function matchersOf(matchers: unknown): PlaywrightMatchers {
  if (typeof matchers !== 'object' || matchers === null) throw new TypeError('expect() returned no matchers.')
  const shell: PlaywrightMatchers = Object.create(null)
  return new Proxy(shell, {
    get(_target, property) {
      if (typeof property === 'symbol' || property === 'then') return undefined
      if (property === 'not') return matchersOf(Reflect.get(matchers, 'not', matchers))
      const matcher: unknown = property in matchers ? Reflect.get(matchers, property, matchers) : undefined
      if (typeof matcher !== 'function') throw notYet(`expect().${property}`)
      return (...args: unknown[]): unknown => {
        if (args.length > matcher.length) throw notYet(`expect().${property}(…, options)`)
        return Reflect.apply(matcher, matchers, args.map(unguarded))
      }
    },
  })
}


function check(actual: unknown, ...rest: unknown[]): PlaywrightMatchers {
  if (rest.length > 0) throw notYet('expect(value, message)')
  return matchersOf(Reflect.apply(retestExpect, undefined, [unguarded(actual)]))
}

function soft(actual: unknown, ...rest: unknown[]): PlaywrightMatchers {
  if (rest.length > 0) throw notYet('expect.soft(value, message)')
  return matchersOf(Reflect.apply(retestExpect.soft, undefined, [unguarded(actual)]))
}

function poll(read: () => unknown, options?: { timeout?: number; intervals?: number[] }): PlaywrightMatchers {
  return matchersOf(Reflect.apply(retestExpect.poll, undefined, options === undefined ? [read] : [read, options]))
}

/**
 * `expect` as a Playwright test file imports it from `@playwright/test`.
 *
 * @example await expect(page.getByTestId('saved-task')).toHaveText('Release checklist')
 */
export const expect: PlaywrightExpect = new Proxy(Object.assign(check, { soft, poll }), {
  get(object, property) {
    if (typeof property === 'symbol' || property in object) return Reflect.get(object, property, object)
    // An asymmetric matcher, or `expect.not`, is refused by Retest's own expect, with what to write instead.
    if (leftOutOfRetest.has(property)) return Reflect.get(retestExpect, property, retestExpect)
    throw notYet(`expect.${property}`)
  },
})

// The joining of Playwright 1.65.1's client locators, ported from its `coreBundle.js` (the client `Locator` and
// `FrameLocator` classes, and `packages/isomorphic/locatorUtils.ts` for the getBy… selectors,
// https://github.com/microsoft/playwright). Copyright (c) Microsoft Corporation. Licensed under the Apache License,
// Version 2.0.
//
// A test needs the selector string Playwright's client joins for a recipe without a browser, as Retest's driver builds
// it. These stand-ins join each step to the one before with ` >> ` and keep the result as the client keeps it
// (`_selector`, and a frame locator's `_frameSelector`), so the driver's own check (`joined-selector.ts`) reads them as
// it reads Playwright's. Text and patterns go through Playwright's own escaping, `escapeForTextSelector` and
// `escapeForAttributeSelector`, read from the release package.json pins. The integration test
// `driver-playwright-joined-selectors` holds these strings to the ones Playwright's own client joins on a real page.

import type { AriaRole } from '../../src/protocol/aria-role.ts'
import type { FilterOptions, FinderScope, Matches, RoleFinderOptions } from '../../src/driver/playwright/locators.ts'
import { createRequire } from 'node:module'

type Escape = (value: string | RegExp, exact: boolean) => string
type TextOptions = { exact?: boolean }

function playwrightHelper(name: string): (...args: unknown[]) => unknown {
  const required: unknown = createRequire(import.meta.url)('playwright-core/lib/coreBundle')
  const helpers = typeof required === 'object' && required !== null && 'iso' in required ? required.iso : undefined
  const found: unknown = typeof helpers === 'object' && helpers !== null && name in helpers ? Reflect.get(helpers, name) : undefined
  if (typeof found !== 'function') throw new Error(`Playwright's bundle has no ${name} among its isomorphic helpers`)
  return (...args) => Reflect.apply(found, undefined, args)
}

function escapeWith(name: string): Escape {
  const helper = playwrightHelper(name)
  return (value, exact) => {
    const written = helper(value, exact)
    if (typeof written !== 'string') throw new Error(`Playwright's ${name} gave no text`)
    return written
  }
}

const escapeForTextSelector = escapeWith('escapeForTextSelector')
const escapeForAttributeSelector = escapeWith('escapeForAttributeSelector')

/** Playwright's own `parseSelector`, from the release package.json pins, read as a function of unknown result. */
export const parseSelector: (selector: string) => unknown = playwrightHelper('parseSelector')

// `locatorUtils.ts`.
const byAttribute = (attribute: string, text: string | RegExp, options?: TextOptions): string => `internal:attr=[${attribute}=${escapeForAttributeSelector(text, options?.exact ?? false)}]`
const byTestId = (testId: string | RegExp): string => `internal:testid=[data-testid=${escapeForAttributeSelector(testId, true)}]`
const byLabel = (text: string | RegExp, options?: TextOptions): string => `internal:label=${escapeForTextSelector(text, options?.exact === true)}`
const byText = (text: string | RegExp, options?: TextOptions): string => `internal:text=${escapeForTextSelector(text, options?.exact === true)}`

function byRole(role: AriaRole, options: RoleFinderOptions = {}): string {
  const props: [string, string][] = []
  if (options.checked !== undefined) props.push(['checked', String(options.checked)])
  if (options.disabled !== undefined) props.push(['disabled', String(options.disabled)])
  if (options.selected !== undefined) props.push(['selected', String(options.selected)])
  if (options.expanded !== undefined) props.push(['expanded', String(options.expanded)])
  if (options.includeHidden !== undefined) props.push(['include-hidden', String(options.includeHidden)])
  if (options.level !== undefined) props.push(['level', String(options.level)])
  if (options.name !== undefined) props.push(['name', escapeForAttributeSelector(options.name, options.exact === true)])
  if (options.description !== undefined) props.push(['description', escapeForAttributeSelector(options.description, options.exact === true)])
  if (options.pressed !== undefined) props.push(['pressed', String(options.pressed)])
  return `internal:role=${role}${props.map(([name, value]) => `[${name}=${value}]`).join('')}`
}

/** The finders a page, a frame locator and a locator share, each joining its selector to `join`'s. */
abstract class JoinedFinders implements FinderScope<JoinedLocator> {
  abstract locator(selector: string): JoinedLocator

  getByRole(role: AriaRole, options?: RoleFinderOptions): JoinedLocator {
    return this.locator(byRole(role, options))
  }

  getByTestId(testId: string | RegExp): JoinedLocator {
    return this.locator(byTestId(testId))
  }

  getByText(text: string | RegExp, options?: TextOptions): JoinedLocator {
    return this.locator(byText(text, options))
  }

  getByLabel(text: string | RegExp, options?: TextOptions): JoinedLocator {
    return this.locator(byLabel(text, options))
  }

  getByPlaceholder(text: string | RegExp, options?: TextOptions): JoinedLocator {
    return this.locator(byAttribute('placeholder', text, options))
  }

  getByAltText(text: string | RegExp, options?: TextOptions): JoinedLocator {
    return this.locator(byAttribute('alt', text, options))
  }

  getByTitle(text: string | RegExp, options?: TextOptions): JoinedLocator {
    return this.locator(byAttribute('title', text, options))
  }
}

/** A page: its locators begin a selector. */
export class JoinedPage extends JoinedFinders {
  locator(selector: string): JoinedLocator {
    return new JoinedLocator(selector)
  }
}

/** A frame locator: a step inside it joins after the part that enters the frame. */
export class JoinedFrame extends JoinedFinders {
  readonly _frameSelector: string

  constructor(selector: string) {
    super()
    this._frameSelector = selector
  }

  locator(selector: string): JoinedLocator {
    return new JoinedLocator(`${this._frameSelector} >> internal:control=enter-frame >> ${selector}`)
  }
}

/** A locator, which joins its options as the client's constructor does: hasText, hasNotText, has, hasNot. */
export class JoinedLocator extends JoinedFinders implements Matches<JoinedLocator> {
  readonly _selector: string

  constructor(selector: string, options?: FilterOptions<JoinedLocator>) {
    super()
    let joined = selector
    if (options?.hasText) joined += ` >> internal:has-text=${escapeForTextSelector(options.hasText, false)}`
    if (options?.hasNotText) joined += ` >> internal:has-not-text=${escapeForTextSelector(options.hasNotText, false)}`
    if (options?.has) joined += ` >> internal:has=${JSON.stringify(options.has._selector)}`
    if (options?.hasNot) joined += ` >> internal:has-not=${JSON.stringify(options.hasNot._selector)}`
    this._selector = joined
  }

  locator(selector: string): JoinedLocator {
    return new JoinedLocator(`${this._selector} >> ${selector}`)
  }

  first(): JoinedLocator {
    return new JoinedLocator(`${this._selector} >> nth=0`)
  }

  last(): JoinedLocator {
    return new JoinedLocator(`${this._selector} >> nth=-1`)
  }

  nth(index: number): JoinedLocator {
    return new JoinedLocator(`${this._selector} >> nth=${index}`)
  }

  filter(options: FilterOptions<JoinedLocator>): JoinedLocator {
    return new JoinedLocator(this._selector, options)
  }

  and(locator: JoinedLocator): JoinedLocator {
    return new JoinedLocator(`${this._selector} >> internal:and=${JSON.stringify(locator._selector)}`)
  }

  or(locator: JoinedLocator): JoinedLocator {
    return new JoinedLocator(`${this._selector} >> internal:or=${JSON.stringify(locator._selector)}`)
  }

  contentFrame(): JoinedFrame {
    return new JoinedFrame(this._selector)
  }
}

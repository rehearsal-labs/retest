import type { CallOptions } from '../api/call-options.ts'
import type { KeyArgument } from '../api/key-argument.ts'
import type { ApiRequest, ClickOptions, Clock, DblclickOptions, Locator as RetestLocator, Mouse, Page as RetestPage, PointOptions, PositionOptions, PressOptions, RoleOptions, TextOptions as RetestTextOptions } from '../api/page.ts'
import type { AriaRole } from '../protocol/aria-role.ts'

/**
 * What a Playwright call answers where Retest's answers nothing: the response of a navigation. The call resolves to a
 * value that fails by name as soon as anything reads it.
 */
export type Unanswered = unknown

/** An option of a `<select>` as Retest's compatibility takes it: by its label, or by its `value` attribute. */
export type SelectOptionChoice = { readonly label: string } | { readonly value: string }

/**
 * The options `getByRole` takes for `Role`: the same for every role. A table row takes a name, found by its cells' text
 * as Playwright finds it.
 */
export type RoleOptionsFor<Role extends AriaRole> = Role extends AriaRole ? Omit<RoleOptions, 'ignoreCase'> : never

/** Playwright's text options: `exact` alone, since a Playwright test file keeps Playwright's matching. */
type TextOptions = Omit<RetestTextOptions, 'ignoreCase'>

/**
 * The finders a Playwright test file uses, on a page and on a locator. On a locator, each finds elements inside those
 * the locator keeps. Text and names match any part, in any case, unless `exact` is true, as Playwright's do.
 */
export interface Finders {
  /**
   * Finds the elements whose test id equals `testId` exactly, or holds a match of a `RegExp`. It is read from
   * `data-testid`, or from the attribute the config's `testIdAttribute` names.
   *
   * @example await page.getByTestId('save-task').click()
   */
  getByTestId(testId: string | RegExp): Locator
  /**
   * Finds elements by ARIA role and accessible name. The Playwright driver finds a table row by name from its cells'
   * text, as Playwright does; Retest's own drivers refuse a row by name.
   *
   * @example await page.getByRole('button', { name: 'Save' }).click()
   */
  getByRole<const Role extends AriaRole>(role: Role, options?: RoleOptionsFor<Role>): Locator
  /**
   * Finds form fields by their label, and any element its `aria-label` or `aria-labelledby` names.
   *
   * @example await page.getByLabel('Email').fill('qa@tasks.example')
   */
  getByLabel(text: string | RegExp, options?: TextOptions): Locator
  /**
   * Finds the innermost elements whose text holds this text, or matches this `RegExp`.
   *
   * @example await expect(page.getByText('Saved')).toBeVisible()
   */
  getByText(text: string | RegExp, options?: TextOptions): Locator
  /**
   * Finds the elements whose `placeholder` holds this text, or matches this `RegExp`.
   *
   * @example await page.getByPlaceholder('Search tasks').fill('release')
   */
  getByPlaceholder(text: string | RegExp, options?: TextOptions): Locator
  /**
   * Finds the elements whose `alt` text holds this text, or matches this `RegExp`.
   *
   * @example await expect(page.getByAltText('Company logo')).toBeVisible()
   */
  getByAltText(text: string | RegExp, options?: TextOptions): Locator
  /**
   * Finds the elements whose `title` attribute holds this text, or matches this `RegExp`.
   *
   * @example await expect(page.getByTitle('Close panel')).toBeVisible()
   */
  getByTitle(text: string | RegExp, options?: TextOptions): Locator
  /**
   * Finds the elements a CSS selector or an XPath expression matches, keeping those `options` keep, as `filter()` does.
   * Playwright's selector engines, such as `text=`, and `>>` are refused.
   *
   * @example await page.locator('.task-list li').first().click()
   */
  locator(selector: string, options?: LocatorOptions): Locator
}

/**
 * What `locator(selector, options)` keeps of its matches: those holding an element `has` finds, those holding none
 * `hasNot` finds, and those whose text holds `hasText` and does not hold `hasNotText`, in any case, as Playwright's do:
 * a Playwright file keeps Playwright's rules for text. A `RegExp` is searched for in the text instead.
 */
export type LocatorOptions = {
  readonly has?: Locator | undefined
  readonly hasNot?: Locator | undefined
  readonly hasText?: string | RegExp | undefined
  readonly hasNotText?: string | RegExp | undefined
}

/** What `filter()` keeps: what `LocatorOptions` keep, and the shown matches with `visible: true` or hidden with `false`. */
export type FilterOptions = LocatorOptions & { readonly visible?: boolean | undefined }

/** A locator as a Playwright test file uses it. Every member here runs on Retest; any other fails by name. */
export interface Locator extends Finders, Pick<RetestLocator, 'isHidden' | 'isDisabled' | 'isEditable' | 'allInnerTexts'> {
  /** Keeps the first match. */
  first(): Locator
  /** Keeps the last match. */
  last(): Locator
  /** Keeps the match at `index`, counted from 0, and from the end when negative. */
  nth(index: number): Locator
  /** Keeps the matches `options` keep. */
  filter(options: FilterOptions): Locator
  /** Keeps the matches `locator` finds too. */
  and(locator: Locator): Locator
  /** Adds the matches `locator` finds, in the order the page shows them. */
  or(locator: Locator): Locator
  /** Replaces the field's value by typing it. */
  fill(value: string, options?: CallOptions): Promise<void>
  /**
   * Clicks the element's centre, or the point `position` names, once it is visible, stable, enabled and not covered,
   * with Playwright's `button`, `modifiers`, `clickCount` and `delay` on the Playwright driver.
   */
  click(options?: ClickOptions): Promise<void>
  /** Clicks the element twice in a row, which the page hears as a double click. */
  dblclick(options?: DblclickOptions): Promise<void>
  /** Moves the mouse to the element's centre, or the point `position` names, once it is visible, stable and not covered. */
  hover(options?: PointOptions): Promise<void>
  /** Focuses the element and presses a key on it, held `delay` milliseconds. */
  press<const K extends string>(key: KeyArgument<K>, options?: PressOptions): Promise<void>
  /** Types the text key by key at the caret once the element is visible, enabled and keeps the focus. */
  pressSequentially(text: string, options?: PressOptions): Promise<void>
  /** Ticks a checkbox or radio button by clicking it once, unless it is ticked already. */
  check(options?: PositionOptions): Promise<void>
  /** Unticks a checkbox by clicking it once, unless it is unticked already. */
  uncheck(options?: PositionOptions): Promise<void>
  /** Ticks the control when `checked` is true and unticks it when false, as `check()` and `uncheck()` do. */
  setChecked(checked: boolean, options?: PositionOptions): Promise<void>
  /**
   * Chooses one option of a `<select>`, named by its label or by its value. When the test runs, a bare string, a list
   * and `{ index }` reach Retest's own `selectOption` too, and the call resolves with the values chosen.
   *
   * @example await page.getByLabel('Priority').selectOption({ label: 'High' })
   */
  selectOption(option: SelectOptionChoice, options?: CallOptions): Promise<Unanswered>
}

/** The keyboard of a Playwright test file's page. It presses keys on whatever holds the focus. */
export interface Keyboard {
  /** Presses a key and releases it, held `delay` milliseconds. */
  press<const K extends string>(key: KeyArgument<K>, options?: { readonly delay?: number }): Promise<void>
  /** Holds one key down until `up()` lets it go. */
  down<const K extends string>(key: KeyArgument<K>): Promise<void>
  /** Lets go of a key `down()` held. */
  up<const K extends string>(key: KeyArgument<K>): Promise<void>
  /** Types text key by key, each key held `delay` milliseconds. */
  type(text: string, options?: { readonly delay?: number }): Promise<void>
  /** Puts text in at once, with no key events. */
  insertText(text: string): Promise<void>
}

/** The page a Playwright test file is handed. Every member here runs on Retest; any other fails by name. */
export interface Page extends Finders, Pick<RetestPage, 'getAttribute' | 'textContent' | 'innerText' | 'inputValue' | 'isVisible' | 'isHidden' | 'isEnabled' | 'isDisabled' | 'isEditable' | 'isChecked'> {
  /** Opens a URL, relative to the base URL, and waits for the page to load. */
  goto(url: string, options?: CallOptions): Promise<Unanswered>
  /** Reloads the page and waits for it to load. */
  reload(options?: CallOptions): Promise<Unanswered>
  /** Goes back one entry in the page's history. A page with no earlier entry stays where it is, and the call passes. */
  goBack(options?: CallOptions): Promise<Unanswered>
  /** Goes forward one entry in the page's history. A page with no later entry stays where it is, and the call passes. */
  goForward(options?: CallOptions): Promise<Unanswered>
  /** Sets the time of every later call on this page that gives no timeout of its own, inside the test's time. */
  setDefaultTimeout(timeout: number): void
  /** Sets the time of every later goto, reload, goBack and goForward on this page that gives no timeout of its own. */
  setDefaultNavigationTimeout(timeout: number): void
  /** Reads the page's title. */
  title(): Promise<string>
  readonly keyboard: Keyboard
  /** Moves and presses Playwright's mouse at points of the viewport. Retest refuses a press on a frame. */
  readonly mouse: Mouse
  /** Fakes the page's clock, as Playwright's `page.clock` does. */
  readonly clock: Clock
  /** Sends requests from the page's browser context, with its cookies. A relative address goes to the base URL. */
  readonly request: ApiRequest
}

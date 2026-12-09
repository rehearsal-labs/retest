import type { PageObservation } from '../protocol/commands.ts'
import type { ElementBox } from '../protocol/look-facts.ts'
import type { SourceLocation } from '../protocol/failures.ts'
import type { FrameRecipe, LocatorDialect, LocatorRecipe } from '../protocol/locator.ts'
import type { AppDialog } from './dialog.ts'
import type { InboxLink } from './inbox.ts'
import type { PlaywrightPage } from './raw-page.ts'
import type { BuiltRecipe, HeldLocator } from './locator-recipes.ts'
import type { Alert, ApiRequest, BrowserContext, Clock, Download, FileChooser, Frame, Locator, Mouse, NativeKeyboard, NativeLocatorStep, Page, SwipeDirection, WebStorage } from './page.ts'
import type { PointerOptions } from '../protocol/pointer.ts'
import type { PointerOptionName } from './action-options.ts'
import type { ActionCommand, TestRun } from './test-run.ts'
import type { ReadCallOptions } from './call-options.ts'
import type { KeyStroke, TypedAs } from '../protocol/commands.ts'
import { Deadline } from '../protocol/deadline.ts'
import { failure, withLocation } from '../protocol/failures.ts'
import { pressProblem, readPressKey } from '../protocol/press-keys.ts'
import { framePathOf, innerStepsOf, sameFramePath } from '../protocol/locator.ts'
import { titleReadLimit } from '../protocol/page-facts.ts'
import { rawAccessHas, rawTestSecret } from '../protocol/raw-access.ts'
import { maxTimeout } from '../protocol/timeouts.ts'
import { isPlainObject } from '../protocol/schema.ts'
import { ruleRefusal } from '../protocol/rules.ts'
import { listWords } from '../shared/list-words.ts'
import { readScrollArgument, readSelectArgument, readSelectOptionArgument } from './action-arguments.ts'
import { readActionOptions } from './action-options.ts'
import { readOpening, waitForDialog } from './dialog.ts'
import { asBox, asCount, asText, asTextOrNone, asTexts, asYesNo, navigationOptions, readElement, waitForElement, waitForLoadState, waitForTimeout, waitForURL } from './reads.ts'
import { readDragOptions } from './drag.ts'
import { download, fileChooser, setInputFiles } from './files.ts'
import { formatValue } from './format-value.ts'
import { inboxCodeReference, inboxLinkReference } from './inbox.ts'
import { leftOutForm, leftOutOptionIn, refuseLeftOut } from './left-out.ts'
import { filterStep, pickedRecipe, roleRecipe, scopedRecipe, selectorRecipe, testIdRecipe, textRecipe, withStep } from './locator-recipes.ts'
import { misuse } from './misuse.ts'
import { pageClock, pageMouse, pageRequest, pageStorage, setStorageState, storageCall, storageState } from './page-calls.ts'
import { route, unroute, unrouteAll } from './route.ts'
import { Secret } from './secret.ts'
import { waitForEvent } from './wait-for-event.ts'

/** The test, app and recipe behind a locator, for assertions. */
export type LocatorTarget = { readonly run: TestRun; readonly app: string; readonly recipe: LocatorRecipe }

/** The test and app behind a page, for page assertions. */
export type PageTarget = { readonly run: TestRun; readonly app: string }

/**
 * Where a key or the wheel goes: a locator's element, or, without a recipe, the app's page: whatever holds the focus
 * for a key, and the viewport's centre for the wheel.
 */
type InputTarget = Omit<LocatorTarget, 'recipe'> & { readonly recipe?: LocatorRecipe }

let readTarget: ((locator: AppLocator) => LocatorTarget) | undefined
let readPageTarget: ((page: AppPage) => PageTarget) | undefined
let readContextTarget: ((context: AppContext) => PageTarget) | undefined
let pageByPlaywrightRules: ((page: AppPage) => AppPage) | undefined

// While another document is on its way the page's title is unknown; `title()` looks again this often until it is known.
const titlePauseMs = 50

const swipeDirections: ReadonlySet<unknown> = new Set<SwipeDirection>(['up', 'down', 'left', 'right'])

// Types decide which apps offer `tap()`, and a native app's `swipe()`, keyboard controls, alerts and locator steps; at
// run time every page has them all, and the parent refuses what the app's page cannot do.

/** An app's page as a test drives it: every command it sends names the app. */
export class AppPage implements Page<true> {
  readonly keyboard: AppKeyboard
  readonly alert: AppAlert
  readonly mouse: Mouse
  readonly clock: Clock
  readonly request: ApiRequest
  readonly localStorage: WebStorage
  readonly sessionStorage: WebStorage
  readonly #run: TestRun
  readonly #app: string
  readonly #dialect: LocatorDialect | undefined

  static {
    readPageTarget = (page) => ({ run: page.#run, app: page.#app })
    pageByPlaywrightRules = (page) => new AppPage(page.#run, page.#app, 'playwright')
  }

  constructor(run: TestRun, app: string, dialect?: LocatorDialect) {
    this.#run = run
    this.#app = app
    this.#dialect = dialect
    this.keyboard = new AppKeyboard({ run, app })
    this.alert = new AppAlert({ run, app })
    this.mouse = pageMouse({ run, app })
    this.clock = pageClock({ run, app })
    this.request = pageRequest({ run, app })
    this.localStorage = pageStorage({ run, app }, 'localStorage')
    this.sessionStorage = pageStorage({ run, app }, 'sessionStorage')
  }

  // `waitUntil` and `referer` go with the command; the rest is the action's own options.
  goto(url: string | InboxLink, options?: unknown): Promise<void> {
    const location = this.#run.location()
    const { command, call } = navigationOptions(this.#run, 'goto', options)
    const link = inboxLinkReference(url)
    // A link from an inbox can carry a token, and a test with raw access could read it from the page's address.
    if (link !== undefined && this.#run.raw) throw this.#run.fail(withLocation(rawTestSecret('goto() of a link from an inbox'), location))
    if (link !== undefined) return this.#run.action(this.#app, { kind: 'goto', url: link, ...command }, location, call)
    if (typeof url !== 'string') throw misuse(`goto() takes a URL string, received ${formatValue(url)}.`, this.#run)
    return this.#run.action(this.#app, { kind: 'goto', url, ...command }, location, call)
  }

  getByTestId(id: string | RegExp): AppLocator {
    return this.#locator(testIdRecipe(id))
  }

  getByRole(role: string, options?: unknown): AppLocator {
    return this.#locator(roleRecipe(role, options))
  }

  getByLabel(text: string | RegExp, options?: unknown): AppLocator {
    return this.#locator(textRecipe('label', text, options))
  }

  getByText(text: string | RegExp, options?: unknown): AppLocator {
    return this.#locator(textRecipe('text', text, options))
  }

  getByPlaceholder(text: string | RegExp, options?: unknown): AppLocator {
    return this.#locator(textRecipe('placeholder', text, options))
  }

  getByAltText(text: string | RegExp, options?: unknown): AppLocator {
    return this.#locator(textRecipe('altText', text, options))
  }

  getByTitle(text: string | RegExp, options?: unknown): AppLocator {
    return this.#locator(textRecipe('title', text, options))
  }

  locator(selector: string | NativeLocatorStep<'android'>, options?: unknown): AppLocator {
    return withOptions(this.#locator(locatorArgumentRecipe(selector)), options)
  }

  // Playwright's page reads by selector: each is the same read of page.locator(selector).
  readonly getAttribute = (selector: string, name: string, options?: unknown): Promise<string | null> => this.locator(selector).getAttribute(name, options)
  readonly textContent = (selector: string, options?: unknown): Promise<string> => this.locator(selector).textContent(options)
  readonly innerText = (selector: string, options?: unknown): Promise<string> => this.locator(selector).innerText(options)
  readonly inputValue = (selector: string, options?: unknown): Promise<string> => this.locator(selector).inputValue(options)
  readonly isVisible = (selector: string, options?: unknown): Promise<boolean> => this.locator(selector).isVisible(options)
  readonly isHidden = (selector: string, options?: unknown): Promise<boolean> => this.locator(selector).isHidden(options)
  readonly isEnabled = (selector: string, options?: unknown): Promise<boolean> => this.locator(selector).isEnabled(options)
  readonly isDisabled = (selector: string, options?: unknown): Promise<boolean> => this.locator(selector).isDisabled(options)
  readonly isEditable = (selector: string, options?: unknown): Promise<boolean> => this.locator(selector).isEditable(options)
  readonly isChecked = (selector: string, options?: unknown): Promise<boolean> => this.locator(selector).isChecked(options)

  frameLocator(selector: string): AppFrame {
    return this.frame(this.#locator(selectorRecipe(selector)))
  }

  reload(options?: unknown): Promise<void> {
    return this.#history('reload', options)
  }

  goBack(options?: unknown): Promise<void> {
    return this.#history('goBack', options)
  }

  goForward(options?: unknown): Promise<void> {
    return this.#history('goForward', options)
  }

  #history(kind: 'reload' | 'goBack' | 'goForward', options: unknown): Promise<void> {
    const location = this.#run.location()
    const { command, call } = navigationOptions(this.#run, kind, options)
    return this.#run.action(this.#app, { kind, ...(command.waitUntil === undefined ? {} : { waitUntil: command.waitUntil }) }, location, call)
  }

  waitForURL(url: unknown, options?: unknown): Promise<void> {
    return waitForURL({ run: this.#run, app: this.#app }, url, options)
  }

  waitForLoadState(state?: unknown, options?: unknown): Promise<void> {
    return waitForLoadState({ run: this.#run, app: this.#app }, state, options)
  }

  waitForTimeout(timeout: unknown): Promise<void> {
    return waitForTimeout({ run: this.#run, app: this.#app }, timeout)
  }

  setDefaultTimeout(timeout: number): void {
    this.#run.setDefaultTime(this.#app, 'all', this.#defaultTime('setDefaultTimeout', timeout))
  }

  setDefaultNavigationTimeout(timeout: number): void {
    this.#run.setDefaultTime(this.#app, 'navigation', this.#defaultTime('setDefaultNavigationTimeout', timeout))
  }

  // A default time is a whole number of milliseconds Retest takes as a call's own. Playwright's zero, no limit at all,
  // has no place where every call stays inside the test's time.
  #defaultTime(method: string, timeout: unknown): number {
    if (typeof timeout === 'number' && Number.isInteger(timeout) && timeout >= 1 && timeout <= maxTimeout) return timeout
    throw misuse(`page.${method}() takes a whole number of milliseconds from 1 to ${maxTimeout}, received ${formatValue(timeout)}. Every call stays inside the test's time.`, this.#run)
  }

  // The whole address, at once, as Playwright's page.url() gives it, from what the runner last said the page
  // committed, with every value Retest knows as a secret hidden. Only a web page has an address.
  url(): string {
    const told = this.#run.address(this.#app)
    if (told !== undefined) return told
    throw this.#run.fail(withLocation({ class: 'unsupported', message: "page.url() reads a web page's address, and this app's page has none." }, this.#run.location()))
  }

  // The frame's element is found from this page, so its locator must be one of this page's own.
  frame(locator: unknown): AppFrame {
    return openFrame({ run: this.#run, app: this.#app, path: undefined, dialect: this.#dialect }, locator)
  }

  // The whole title, as the page has it.
  title(): Promise<string> {
    const location = this.#run.location()
    return this.#run.read(this.#app, 'page.title()', location, () => this.#title(location))
  }

  scroll(delta: unknown, options?: unknown): Promise<void> {
    return scroll({ run: this.#run, app: this.#app }, delta, options)
  }

  fileChooser(action: unknown, options?: unknown): Promise<FileChooser> {
    return fileChooser({ run: this.#run, app: this.#app }, action, options)
  }

  download(action: unknown, options?: unknown): Promise<Download> {
    return download({ run: this.#run, app: this.#app }, action, options)
  }

  dialog(action: unknown, options?: unknown): Promise<AppDialog> {
    return waitForDialog({ run: this.#run, app: this.#app }, action, options)
  }

  // A popup is an app's page of its own, by the name the parent gave it, and finds by the rules this page finds by.
  popup(action: unknown, options?: unknown): Promise<AppPage> {
    const location = this.#run.location()
    const read = readOpening('popup', this.#run, action, options)
    const wait = { app: this.#app, label: 'page.popup()', location, timeoutMs: read.timeoutMs, action: read.action }
    return this.#run.waitForPopup(wait, (popup) => new AppPage(this.#run, popup.app, this.#dialect))
  }

  close(options?: unknown): Promise<void> {
    const leftOut = leftOutOptionIn('page.close', options)
    if (leftOut !== undefined) throw leftOut
    return this.#run.action(this.#app, { kind: 'close' }, this.#run.location(), options)
  }

  setViewportSize(size: unknown, options?: unknown): Promise<void> {
    const location = this.#run.location()
    const { width, height } = readViewportSize(size, this.#run)
    return this.#run.action(this.#app, { kind: 'setViewportSize', width, height }, location, options)
  }

  route(pattern: unknown, answer: unknown, options?: unknown): Promise<void> {
    return route({ run: this.#run, app: this.#app, scope: 'page' }, pattern, answer, options)
  }

  unroute(pattern: unknown): Promise<void> {
    return unroute({ run: this.#run, app: this.#app, scope: 'page' }, pattern)
  }

  unrouteAll(options?: unknown): Promise<void> {
    return unrouteAll({ run: this.#run, app: this.#app, scope: 'page' }, options)
  }

  // The context is the browser context this page shares with the pages it and its popups open, reached through this
  // app's page, whose routes the parent finds it by.
  context(): AppContext {
    return new AppContext(this.#run, this.#app)
  }

  waitForEvent(event: 'dialog', options?: unknown): Promise<AppDialog>
  waitForEvent(event: 'popup', options?: unknown): Promise<AppPage>
  waitForEvent(event: 'filechooser', options?: unknown): Promise<FileChooser>
  waitForEvent(event: 'download', options?: unknown): Promise<Download>
  // A popup it gives is an app's page of its own, by the name the parent gave it, and finds by the rules this page finds by.
  waitForEvent(event: unknown, options?: unknown): Promise<AppDialog | AppPage | FileChooser | Download> {
    const target = { run: this.#run, app: this.#app, popupPage: (app: string) => new AppPage(this.#run, app, this.#dialect) }
    return waitForEvent(target, event, options)
  }

  on(): never {
    throw listenerRefused('page.on()', this.#run)
  }

  once(): never {
    throw listenerRefused('page.once()', this.#run)
  }

  off(): never {
    throw listenerRefused('page.off()', this.#run)
  }

  swipe(direction: unknown, options?: unknown): Promise<void> {
    return swipe({ run: this.#run, app: this.#app }, direction, options)
  }

  // Playwright's own page for this app's page, which the test's process joins; refused by name in a test that
  // did not ask for raw access.
  raw(): Promise<PlaywrightPage> {
    return this.#run.rawPage(this.#app, this.#run.location())
  }

  #locator(built: BuiltRecipe): AppLocator {
    if ('problem' in built) throw misuse(built.problem, this.#run)
    const recipe = this.#dialect === undefined ? built.recipe : { ...built.recipe, dialect: this.#dialect }
    return new AppLocator({ run: this.#run, app: this.#app, recipe })
  }

  // A read waits no longer than an action may, within the test's time.
  #readBudget(): number {
    return this.#run.assertionBudget(this.#run.timeouts.action)
  }

  async #look(location: SourceLocation | undefined, timeoutMs: number): Promise<PageObservation> {
    const result = await this.#run.readPage(this.#app, timeoutMs, location)
    if (!result.ok) throw this.#run.fail(withLocation(result.failure, location))
    if (result.kind !== 'observePage') throw new Error(`Retest answered a look at the page with ${result.kind}`)
    return result.observation
  }

  async #title(location: SourceLocation | undefined): Promise<string> {
    const { now, sleep } = this.#run.time
    const deadline = new Deadline(this.#readBudget(), { startedAt: now(), clock: now })
    for (;;) {
      const { title, cut } = await this.#look(location, deadline.commandTimeoutMs)
      if (title !== null && cut?.includes('title') === true) {
        const message = `page.title() reads a title of up to ${titleReadLimit} code units, and this page's title is longer. Check its start with expect(page).toHaveTitle(/^…/) instead.`
        throw this.#run.fail({ class: 'unsupported', message, ...(location === undefined ? {} : { location }) })
      }
      if (title !== null) return title
      if (deadline.expired) {
        const message = `page.title() could not read the title within ${deadline.budgetMs} ms: the page was still opening another document.`
        throw this.#run.fail({ class: 'timeout', message, ...(location === undefined ? {} : { location }) })
      }
      await sleep(Math.min(titlePauseMs, deadline.remainingMs))
    }
  }
}

/**
 * The browser context of an app's page: the page and every page it and its popups open, whose routes answer all of
 * them. It is reached through the app's page, and the parent finds the context by that page.
 */
export class AppContext implements BrowserContext {
  readonly request: ApiRequest
  readonly #run: TestRun
  readonly #app: string

  static {
    readContextTarget = (context) => ({ run: context.#run, app: context.#app })
  }

  constructor(run: TestRun, app: string) {
    this.#run = run
    this.#app = app
    this.request = pageRequest({ run, app })
  }

  readonly cookies: BrowserContext['cookies'] = (urls) => storageCall({ run: this.#run, app: this.#app }, 'cookies', urls)
  readonly addCookies: BrowserContext['addCookies'] = (cookies) => storageCall({ run: this.#run, app: this.#app }, 'addCookies', cookies)
  readonly clearCookies: BrowserContext['clearCookies'] = (options) => storageCall({ run: this.#run, app: this.#app }, 'clearCookies', options)
  readonly storageState: BrowserContext['storageState'] = (options) => storageState({ run: this.#run, app: this.#app }, options)
  readonly setStorageState: BrowserContext['setStorageState'] = (state) => setStorageState({ run: this.#run, app: this.#app }, state)

  route(pattern: unknown, answer: unknown, options?: unknown): Promise<void> {
    return route({ run: this.#run, app: this.#app, scope: 'context' }, pattern, answer, options)
  }

  unroute(pattern: unknown): Promise<void> {
    return unroute({ run: this.#run, app: this.#app, scope: 'context' }, pattern)
  }

  unrouteAll(options?: unknown): Promise<void> {
    return unrouteAll({ run: this.#run, app: this.#app, scope: 'context' }, options)
  }
}

// A listener in the test's process could answer a dialog or a file picker with no failure, so the page's events come
// with raw Playwright access only (R8); one of them is waited for with `page.waitForEvent()`.
function listenerRefused(call: string, run: TestRun): Error {
  const happened = `${call} is refused, since a listener in the test's process could answer a dialog or a file picker with no failure.`
  return run.fail(ruleRefusal('R8', { class: 'unsupported', happened, todo: `Wait for one event with page.waitForEvent() instead. ${rawAccessHas(call)}`, location: run.location() }))
}

/** Where a frame is opened from: the test and app, the frames already on the way to it, and the rules it finds by. */
type FrameOwner = { readonly run: TestRun; readonly app: string; readonly path: FrameRecipe[] | undefined; readonly dialect: LocatorDialect | undefined }

/**
 * A frame of one app's page, by the path of frames that leads to it from the page. Its locators carry that path, so
 * every command finds the frame again on its way to the element, and find by the rules the page finds by.
 */
export class AppFrame implements Frame<true> {
  readonly #owner: FrameOwner & { readonly path: FrameRecipe[] }

  constructor(owner: FrameOwner & { readonly path: FrameRecipe[] }) {
    this.#owner = owner
  }

  getByTestId(id: string | RegExp): AppLocator {
    return this.#locator(testIdRecipe(id))
  }

  getByRole(role: string, options?: unknown): AppLocator {
    return this.#locator(roleRecipe(role, options))
  }

  getByLabel(text: string | RegExp, options?: unknown): AppLocator {
    return this.#locator(textRecipe('label', text, options))
  }

  getByText(text: string | RegExp, options?: unknown): AppLocator {
    return this.#locator(textRecipe('text', text, options))
  }

  getByPlaceholder(text: string | RegExp, options?: unknown): AppLocator {
    return this.#locator(textRecipe('placeholder', text, options))
  }

  getByAltText(text: string | RegExp, options?: unknown): AppLocator {
    return this.#locator(textRecipe('altText', text, options))
  }

  getByTitle(text: string | RegExp, options?: unknown): AppLocator {
    return this.#locator(textRecipe('title', text, options))
  }

  locator(selector: string, options?: unknown): AppLocator {
    return withOptions(this.#locator(selectorRecipe(selector)), options)
  }

  frame(locator: unknown): AppFrame {
    return openFrame(this.#owner, locator)
  }

  frameLocator(selector: string): AppFrame {
    return openFrame(this.#owner, this.#locator(selectorRecipe(selector)))
  }

  #locator(built: BuiltRecipe): AppLocator {
    const { run, app, path, dialect } = this.#owner
    if ('problem' in built) throw misuse(built.problem, run)
    return new AppLocator({ run, app, recipe: { ...built.recipe, ...(dialect === undefined ? {} : { dialect }), frame: path } })
  }
}

/** A locator on one app's page. */
export class AppLocator implements Locator<true> {
  readonly #target: LocatorTarget

  static {
    readTarget = (locator) => locator.#target
  }

  constructor(target: LocatorTarget) {
    this.#target = target
  }

  fill(value: string | Secret, options?: unknown): Promise<void> {
    const { run, app, recipe } = this.#target
    const location = run.location()
    // A code from an inbox is a secret too, so it is told apart first.
    const code = inboxCodeReference(value)
    // A test with raw access holds Playwright's page and could read the field, so it is typed no secret (R1).
    if (code !== undefined && run.raw) throw run.fail(withLocation(rawTestSecret("fill() of an inbox message's code"), location))
    if (code !== undefined) return run.action(app, { kind: 'fill', locator: recipe, value: code }, location, options)
    if (value instanceof Secret && run.raw) throw run.fail(withLocation(rawTestSecret(`fill() of secret(${JSON.stringify(value.name)})`), location))
    if (value instanceof Secret) return run.action(app, { kind: 'fill', locator: recipe, value: { secret: value.name } }, location, options)
    if (typeof value !== 'string') throw misuse(`fill() takes a string, received ${formatValue(value)}.`, run)
    return run.action(app, { kind: 'fill', locator: recipe, value }, location, options)
  }

  click(options?: unknown): Promise<void> {
    const { recipe } = this.#target
    return this.#pointer('click', clickOptions, options, (pointer) => ({ kind: 'click', locator: recipe, ...pointer }))
  }

  // Two fast clicks a page hears as a double click, sent as a click of two presses.
  dblclick(options?: unknown): Promise<void> {
    const { recipe } = this.#target
    return this.#pointer('dblclick', dblclickOptions, options, (pointer) => ({ kind: 'click', locator: recipe, method: 'dblclick', ...pointer, clickCount: 2 }))
  }

  hover(options?: unknown): Promise<void> {
    const { recipe } = this.#target
    return this.#pointer('hover', pointOptions, options, (pointer) => ({ kind: 'hover', locator: recipe, ...pointer }))
  }

  getByTestId(id: string | RegExp): AppLocator {
    return this.#inside(testIdRecipe(id))
  }

  getByRole(role: string, options?: unknown): AppLocator {
    return this.#inside(roleRecipe(role, options))
  }

  getByLabel(text: string | RegExp, options?: unknown): AppLocator {
    return this.#inside(textRecipe('label', text, options))
  }

  getByText(text: string | RegExp, options?: unknown): AppLocator {
    return this.#inside(textRecipe('text', text, options))
  }

  getByPlaceholder(text: string | RegExp, options?: unknown): AppLocator {
    return this.#inside(textRecipe('placeholder', text, options))
  }

  getByAltText(text: string | RegExp, options?: unknown): AppLocator {
    return this.#inside(textRecipe('altText', text, options))
  }

  getByTitle(text: string | RegExp, options?: unknown): AppLocator {
    return this.#inside(textRecipe('title', text, options))
  }

  locator(selector: string | NativeLocatorStep<'android'>, options?: unknown): AppLocator {
    return withOptions(this.#inside(locatorArgumentRecipe(selector)), options)
  }

  // The frame's element is found inside this locator's elements, in the frame this locator is in.
  frameLocator(selector: string): AppFrame {
    const { run, app, recipe } = this.#target
    return openFrame({ run, app, path: recipe.frame, dialect: recipe.dialect }, this.#inside(selectorRecipe(selector)))
  }

  filter(options: unknown): AppLocator {
    return filtered(this.#target, 'filter', options)
  }

  and(locator: unknown): AppLocator {
    return this.#joined('and', locator)
  }

  or(locator: unknown): AppLocator {
    return this.#joined('or', locator)
  }

  first(): AppLocator {
    return this.#choose(pickedRecipe(this.#target.recipe, 'first()'))
  }

  last(): AppLocator {
    return this.#choose(pickedRecipe(this.#target.recipe, 'last()'))
  }

  nth(index: number): AppLocator {
    return this.#choose(pickedRecipe(this.#target.recipe, 'nth(index)', index))
  }

  press(key: unknown, options?: unknown): Promise<void> {
    return press(this.#target, key, options)
  }

  select(choice: unknown, options?: unknown): Promise<void> {
    const { run, app, recipe } = this.#target
    const location = run.location()
    const read = readSelectArgument(choice)
    if (!read.ok) throw run.fail(withLocation(read.failure, location))
    return run.action(app, { kind: 'select', locator: recipe, ...read.value }, location, options)
  }

  // Chooses options as Playwright's selectOption names them, with keys as select() does, and resolves with the values of
  // the options chosen.
  selectOption(values: unknown, options?: unknown): Promise<string[]> {
    const { run, app, recipe } = this.#target
    const location = run.location()
    const read = readSelectOptionArgument(values)
    if (!read.ok) throw run.fail(withLocation(read.failure, location))
    const listed = read.value.multiple === true ? { multiple: true as const } : {}
    const command = { kind: 'select' as const, locator: recipe, choices: read.value.choices, ...listed, method: 'selectOption' as const }
    const chosen = (result: { readonly kind: string; readonly values?: readonly string[] }): string[] => (result.kind === 'select' && result.values !== undefined ? [...result.values] : [])
    return run.actionAnswered(app, command, { location, read: timeOf(readActionOptions('selectOption', options, [])) }, chosen)
  }

  // Types the value key by key at the caret, as Playwright's pressSequentially types it. A secret, or an inbox's
  // code, is typed through the same checks as fill()'s (R1), and never through Playwright's own typing.
  pressSequentially(value: unknown, options?: unknown): Promise<void> {
    const { run, app, recipe } = this.#target
    const location = run.location()
    const code = inboxCodeReference(value)
    if (code !== undefined && run.raw) throw run.fail(withLocation(rawTestSecret("pressSequentially() of an inbox message's code"), location))
    if (value instanceof Secret && run.raw) throw run.fail(withLocation(rawTestSecret(`pressSequentially() of secret(${JSON.stringify(value.name)})`), location))
    const typed = code ?? (value instanceof Secret ? { secret: value.name } : typeof value === 'string' ? value : undefined)
    if (typed === undefined) throw misuse(`pressSequentially() takes a string or a secret(), received ${formatValue(value)}.`, run)
    const read = readActionOptions('pressSequentially', options, ['delay'])
    const delay = read.ok && read.pointer.delay !== undefined ? { delay: read.pointer.delay } : {}
    return run.actionRead(app, { kind: 'fill', locator: recipe, value: typed, sequentially: true, ...delay }, location, timeOf(read))
  }

  check(options?: unknown): Promise<void> {
    const { recipe } = this.#target
    return this.#pointer('check', positionOnly, options, (pointer) => ({ kind: 'check', locator: recipe, ...pointer }))
  }

  // Ticks or unticks the control by `checked`, as check() or uncheck() does, with their options.
  setChecked(checked: unknown, options?: unknown): Promise<void> {
    const { run, recipe } = this.#target
    if (typeof checked !== 'boolean') throw misuse(`setChecked() takes true or false, received ${formatValue(checked)}.`, run)
    return this.#pointer('setChecked', positionOnly, options, (pointer) => (checked ? { kind: 'check', locator: recipe, ...pointer, method: 'setChecked' } : { kind: 'uncheck', locator: recipe, ...pointer, method: 'setChecked' }))
  }

  uncheck(options?: unknown): Promise<void> {
    const { recipe } = this.#target
    return this.#pointer('uncheck', positionOnly, options, (pointer) => ({ kind: 'uncheck', locator: recipe, ...pointer }))
  }

  scroll(delta: unknown, options?: unknown): Promise<void> {
    return scroll(this.#target, delta, options)
  }

  // The target is another locator of the same test's same app, whose recipe goes with the source's in one command.
  dragTo(target: unknown, options?: unknown): Promise<void> {
    const { run, app, recipe } = this.#target
    const location = run.location()
    const into = locatorTarget(target)
    if (into === undefined) throw misuse(`dragTo() takes the locator of the element to drop on, such as page.getByTestId('done'), received ${formatValue(target)}.`, run)
    if (into.run !== run || into.app !== app) throw misuse(`dragTo() drops on an element of the same page. The target is a locator of ${into.app === app ? 'another test' : `the app ${into.app}`}.`, run)
    const leftOut = leftOutOptionIn('locator.dragTo', options)
    if (leftOut !== undefined) throw leftOut
    const read = readDragOptions(options)
    if (!read.ok && read.rule !== undefined) throw run.fail({ ...failure('usage', read.problem, location), details: { rule: read.rule } })
    if (!read.ok) throw misuse(read.problem, run)
    return run.action(app, { kind: 'dragTo', locator: recipe, target: into.recipe, ...read.steps }, location, read.call)
  }

  setInputFiles(files: unknown, options?: unknown): Promise<void> {
    return setInputFiles(this.#target, files, options)
  }

  // Each read is a look the runner serves and records, and gives the value alone, redacted as page text is.
  textContent(options?: unknown): Promise<string> {
    return readElement(this.#target, { method: 'textContent' }, options, asText)
  }

  innerText(options?: unknown): Promise<string> {
    return readElement(this.#target, { method: 'innerText' }, options, asText)
  }

  inputValue(options?: unknown): Promise<string> {
    return readElement(this.#target, { method: 'inputValue' }, options, asText)
  }

  getAttribute(name: unknown, options?: unknown): Promise<string | null> {
    if (typeof name !== 'string') throw misuse(`getAttribute() takes the name of an attribute, such as getAttribute('href'), received ${formatValue(name)}.`, this.#target.run)
    return readElement(this.#target, { method: 'getAttribute', name }, options, asTextOrNone)
  }

  count(): Promise<number> {
    return readElement(this.#target, { method: 'count' }, undefined, asCount)
  }

  isVisible(options?: unknown): Promise<boolean> {
    return readElement(this.#target, { method: 'isVisible' }, options, asYesNo)
  }

  isEnabled(options?: unknown): Promise<boolean> {
    return readElement(this.#target, { method: 'isEnabled' }, options, asYesNo)
  }

  isHidden(options?: unknown): Promise<boolean> {
    return readElement(this.#target, { method: 'isHidden' }, options, asYesNo)
  }

  isDisabled(options?: unknown): Promise<boolean> {
    return readElement(this.#target, { method: 'isDisabled' }, options, asYesNo)
  }

  isEditable(options?: unknown): Promise<boolean> {
    return readElement(this.#target, { method: 'isEditable' }, options, asYesNo)
  }

  allInnerTexts(): Promise<string[]> {
    return readElement(this.#target, { method: 'allInnerTexts' }, undefined, asTexts)
  }

  isChecked(options?: unknown): Promise<boolean> {
    return readElement(this.#target, { method: 'isChecked' }, options, asYesNo)
  }

  boundingBox(options?: unknown): Promise<ElementBox | null> {
    return readElement(this.#target, { method: 'boundingBox' }, options, asBox)
  }

  allTextContents(): Promise<string[]> {
    return readElement(this.#target, { method: 'allTextContents' }, undefined, asTexts)
  }

  // As Playwright's: a locator for each element matched now, by its place, each found again when it is used.
  all(): Promise<AppLocator[]> {
    return readElement(this.#target, { method: 'count' }, undefined, (value) => Array.from({ length: asCount(value) }, (_, index) => this.nth(index)))
  }

  waitFor(options?: unknown): Promise<void> {
    return waitForElement(this.#target, options)
  }

  // clear() is fill(''), through the same guard.
  clear(options?: unknown): Promise<void> {
    const { run, app, recipe } = this.#target
    return run.action(app, { kind: 'clear', locator: recipe }, run.location(), options)
  }

  // focus() only on an element a person could reach (R7); blur() takes the focus off the element.
  focus(options?: unknown): Promise<void> {
    const { run, app, recipe } = this.#target
    return run.action(app, { kind: 'focus', locator: recipe }, run.location(), options)
  }

  blur(options?: unknown): Promise<void> {
    const { run, app, recipe } = this.#target
    return run.action(app, { kind: 'blur', locator: recipe }, run.location(), options)
  }

  scrollIntoViewIfNeeded(options?: unknown): Promise<void> {
    const { run, app, recipe } = this.#target
    return run.action(app, { kind: 'scrollIntoView', locator: recipe }, run.location(), options)
  }

  tap(options?: unknown): Promise<void> {
    const { recipe } = this.#target
    return this.#pointer('tap', pointOptions, options, (pointer) => ({ kind: 'tap', locator: recipe, ...pointer }))
  }

  // A pointer action, with the options its method takes beside its time.
  #pointer(method: string, allowed: readonly PointerOptionName[], options: unknown, command: (pointer: PointerOptions) => ActionCommand): Promise<void> {
    const { run, app } = this.#target
    const read = readActionOptions(method, options, allowed)
    return run.actionRead(app, command(read.ok ? read.pointer : {}), run.location(), timeOf(read))
  }

  swipe(direction: unknown, options?: unknown): Promise<void> {
    return swipe(this.#target, direction, options)
  }

  // A finder on a locator looks inside the elements it keeps.
  #inside(built: BuiltRecipe): AppLocator {
    if ('problem' in built) throw misuse(built.problem, this.#target.run)
    return new AppLocator({ ...this.#target, recipe: scopedRecipe(this.#target.recipe, built.recipe) })
  }

  #choose(built: BuiltRecipe): AppLocator {
    if ('problem' in built) throw misuse(built.problem, this.#target.run)
    return new AppLocator({ ...this.#target, recipe: built.recipe })
  }

  // The other locator's steps follow this one's as a step of their own, read in the document this locator finds in.
  #joined(by: 'and' | 'or', value: unknown): AppLocator {
    const held = heldLocator(this.#target, value, `${by}()`)
    if ('problem' in held) throw misuse(held.problem, this.#target.run)
    return new AppLocator({ ...this.#target, recipe: withStep(this.#target.recipe, { by, locator: held.steps }) })
  }
}

// The pointer options each method takes, as Playwright's own method takes them.
const clickOptions: readonly PointerOptionName[] = ['button', 'modifiers', 'position', 'clickCount', 'delay']
const dblclickOptions: readonly PointerOptionName[] = ['button', 'modifiers', 'position', 'delay']
const pointOptions: readonly PointerOptionName[] = ['modifiers', 'position']
const positionOnly: readonly PointerOptionName[] = ['position']

/**
 * An app's keyboard, which presses keys on whatever holds the focus in its page, and on an iOS app waits for and
 * dismisses the software keyboard.
 */
export class AppKeyboard implements NativeKeyboard<'ios-simulator'> {
  readonly #target: InputTarget

  constructor(target: InputTarget) {
    this.#target = target
  }

  press(key: unknown, options?: unknown): Promise<void> {
    return press(this.#target, key, options)
  }

  // Holds one key down until up() lets it go, as Playwright's keyboard.down does. Keys held stay held across
  // actions: a click while Shift is down is a Shift-click.
  down(key: unknown, options?: unknown): Promise<void> {
    return stroke(this.#target, 'down', key, options)
  }

  up(key: unknown, options?: unknown): Promise<void> {
    return stroke(this.#target, 'up', key, options)
  }

  // Types text key by key on whatever holds the focus, as Playwright's keyboard.type does.
  type(text: unknown, options?: unknown): Promise<void> {
    return typeText(this.#target, 'keys', text, options)
  }

  // Puts text in at once where the focus is, with no key events, as Playwright's keyboard.insertText does.
  insertText(text: unknown, options?: unknown): Promise<void> {
    return typeText(this.#target, 'text', text, options)
  }

  wait(options?: unknown): Promise<void> {
    return this.#native('wait', options)
  }

  dismiss(options?: unknown): Promise<void> {
    return this.#native('dismiss', options)
  }

  dismissFirstRunCard(options?: unknown): Promise<void> {
    return this.#native('dismissFirstRunCard', options)
  }

  #native(operation: 'wait' | 'dismiss' | 'dismissFirstRunCard', options: unknown): Promise<void> {
    const { run, app } = this.#target
    return run.action(app, { kind: 'nativeKeyboard', operation }, run.location(), options)
  }
}

/** The alert in front of a native app's page, answered by pressing one button it names exactly. */
export class AppAlert implements Alert {
  readonly #target: InputTarget

  constructor(target: InputTarget) {
    this.#target = target
  }

  accept(button: unknown, options?: unknown): Promise<void> {
    return this.#answer('accept', button, options)
  }

  dismiss(button: unknown, options?: unknown): Promise<void> {
    return this.#answer('dismiss', button, options)
  }

  // A label with nothing but spaces names no button, so it is refused at the call rather than sent to look for one.
  #answer(operation: 'accept' | 'dismiss', button: unknown, options: unknown): Promise<void> {
    const { run, app } = this.#target
    const location = run.location()
    if (typeof button !== 'string' || button.trim() === '') {
      throw misuse(`alert.${operation}() takes the label of the button to press, word for word, received ${formatValue(button)}.`, run)
    }
    return run.action(app, { kind: 'nativeAlert', operation, button }, location, options)
  }
}

/** The test, app and recipe behind a value, when it is a locator. */
export function locatorTarget(value: unknown): LocatorTarget | undefined {
  return value instanceof AppLocator ? readTarget?.(value) : undefined
}

/** The test and app behind a value, when it is an app's page. */
export function pageTarget(value: unknown): PageTarget | undefined {
  return value instanceof AppPage ? readPageTarget?.(value) : undefined
}

/** The test and app behind a value, when it is the browser context of an app's page. */
export function contextTarget(value: unknown): PageTarget | undefined {
  return value instanceof AppContext ? readContextTarget?.(value) : undefined
}

/**
 * The page as Retest's Playwright compatibility hands it to a test file: the same app's page, whose locators find by
 * Playwright's rules where Retest's own differ and Retest can follow. Anything else is handed back as it is.
 *
 * @example const page = withPlaywrightRules(context.page)
 */
export function withPlaywrightRules(value: object): object {
  return value instanceof AppPage ? (pageByPlaywrightRules?.(value) ?? value) : value
}

// `locator(selector, options)` keeps of its matches what `filter(options)` keeps; no options keep them all.
function withOptions(located: AppLocator, options: unknown): AppLocator {
  const target = locatorTarget(located)
  if (options === undefined || target === undefined) return located
  return filtered(target, 'locator', options)
}

// A filter with nothing to keep by keeps every match, so it adds no step.
function filtered(target: LocatorTarget, member: 'filter' | 'locator', options: unknown): AppLocator {
  const built = filterStep(member, options, (value, option) => heldLocator(target, value, `${member}({ ${option} })`))
  if ('problem' in built) throw misuse(built.problem, target.run)
  if (built.step === undefined) return new AppLocator(target)
  return new AppLocator({ ...target, recipe: withStep(target.recipe, built.step) })
}

// A locator given to another, by `has`, `hasNot`, `and()` or `or()`: of the same test, app and frame, as Playwright
// asks, and holding no locator of its own, since a recipe nests locators one level deep.
function heldLocator(owner: LocatorTarget, value: unknown, member: string): HeldLocator {
  const held = locatorTarget(value)
  const { run, app, recipe } = owner
  if (held === undefined) return { problem: `${member} takes a locator, such as page.getByRole('button'), received ${formatValue(value)}.` }
  if (held.run !== run || held.app !== app) return { problem: `${member} takes a locator of the same page, and this one is of ${held.run === run ? `the app ${JSON.stringify(held.app)}` : 'another test'}.` }
  if (!sameFramePath(held.recipe.frame, recipe.frame)) return { problem: `${member} takes a locator of the same frame as the locator it is called on.` }
  const steps = innerStepsOf(held.recipe)
  if (steps === undefined) {
    return { problem: `${member} takes a locator that holds no has, hasNot, and() or or() of its own: Retest nests locators one level deep. Chain the locators instead, each finding inside the one before, as in filter({ has: page.getByRole('cell').getByRole('button') }). ${rawAccessHas('locators nested deeper')}` }
  }
  return { steps }
}

// A frame is opened by the locator of its element, made on the page or frame `frame()` is called on, of the same app.
function openFrame(owner: FrameOwner, value: unknown): AppFrame {
  // Playwright's page.frame(name) and page.frame({ name, url }) stay out, refused by name.
  const leftOut = typeof value === 'string' ? leftOutForm('page.frame(name)') : leftOutOptionIn('page.frame', value)
  if (leftOut !== undefined) throw leftOut
  const target = locatorTarget(value)
  const { run, app } = owner
  if (target === undefined) throw misuse(`frame() takes the locator of an <iframe> or a <frame>, such as page.locator('iframe#payment'), received ${formatValue(value)}.`, run)
  if (target.run !== run || target.app !== app) throw misuse(`frame() takes a locator of the page it is called on, and this one is of the app ${JSON.stringify(target.app)}.`, run)
  if (!sameFramePath(target.recipe.frame, owner.path)) throw misuse('frame() takes a locator made on the page or frame it is called on, and this one was made on another frame.', run)
  return new AppFrame({ run, app, path: framePathOf(target.recipe), dialect: owner.dialect })
}

// A key `readPressKey` refuses is never sent. The parent reads the key again, since it trusts nothing the test process
// checked. A press takes `delay` beside its time.
function press({ run, app, recipe }: InputTarget, key: unknown, options: unknown): Promise<void> {
  const location = run.location()
  if (typeof key !== 'string') throw misuse(`press() takes a key as text, such as 'Enter', received ${formatValue(key)}.`, run)
  const parsed = readPressKey(key)
  if (!parsed.ok) throw run.fail(withLocation(parsed.failure, location))
  const on = recipe === undefined ? {} : { locator: recipe }
  const read = readActionOptions(recipe === undefined ? 'keyboard.press' : 'press', options, ['delay'])
  const delay = read.ok && read.pointer.delay !== undefined ? { delay: read.pointer.delay } : {}
  return run.actionRead(app, { kind: 'press', ...on, key, ...delay }, location, timeOf(read))
}

// The call's own time from options read with `readActionOptions`, or the refusal it gave, for `actionRead`.
function timeOf(read: ReturnType<typeof readActionOptions>): ReadCallOptions {
  if (!read.ok) return read
  return read.timeoutMs === undefined ? { ok: true } : { ok: true, timeoutMs: read.timeoutMs }
}

// keyboard.down() and keyboard.up(): one key of a US keyboard, held or let go on the page's keyboard.
function stroke({ run, app }: InputTarget, stroke: KeyStroke, key: unknown, options: unknown): Promise<void> {
  const location = run.location()
  if (typeof key !== 'string') throw misuse(`keyboard.${stroke}() takes a key as text, such as 'Shift', received ${formatValue(key)}.`, run)
  const problem = pressProblem({ key, stroke })
  if (problem !== undefined) throw run.fail(withLocation(problem, location))
  return run.action(app, { kind: 'press', key, stroke }, location, options)
}

// keyboard.type() and keyboard.insertText(): text on the page's keyboard, which names no field, so it is never a secret
// or an inbox's code (R1).
function typeText({ run, app }: InputTarget, typed: TypedAs, text: unknown, options: unknown): Promise<void> {
  const location = run.location()
  const method = `keyboard.${typed === 'keys' ? 'type' : 'insertText'}`
  if (text instanceof Secret || inboxCodeReference(text) !== undefined) {
    const happened = `${method}() names no field, so Retest never types a secret with it.`
    throw run.fail(ruleRefusal('R1', { class: 'usage', happened, todo: 'Use fill() or pressSequentially() on the field.', location }))
  }
  if (typeof text !== 'string') throw misuse(`${method}() takes text, received ${formatValue(text)}.`, run)
  if (typed === 'text') return run.action(app, { kind: 'press', key: text, typed }, location, options)
  const read = readActionOptions(method, options, ['delay'])
  const delay = read.ok && read.pointer.delay !== undefined ? { delay: read.pointer.delay } : {}
  return run.actionRead(app, { kind: 'press', key: text, typed, ...delay }, location, timeOf(read))
}

function scroll({ run, app, recipe }: InputTarget, delta: unknown, options: unknown): Promise<void> {
  const location = run.location()
  const read = readScrollArgument(delta)
  if (!read.ok) throw run.fail(withLocation(read.failure, location))
  return run.action(app, { kind: 'scroll', ...(recipe === undefined ? {} : { locator: recipe }), ...read.value }, location, options)
}

function swipe({ run, app, recipe }: InputTarget, direction: unknown, options: unknown): Promise<void> {
  const location = run.location()
  if (!isSwipeDirection(direction)) throw misuse(`swipe() takes 'up', 'down', 'left' or 'right', received ${formatValue(direction)}.`, run)
  return run.action(app, { kind: 'swipe', ...(recipe === undefined ? {} : { locator: recipe }), direction }, location, options)
}

function isSwipeDirection(value: unknown): value is SwipeDirection {
  return swipeDirections.has(value)
}

// A string is a CSS or XPath selector. An object is a native step written as data, read by the rules of the finder it
// names and of the pick it carries, so it finds what that finder finds. Anything else goes to the selector reader, which
// refuses it.
function locatorArgumentRecipe(selector: unknown): BuiltRecipe {
  if (typeof selector === 'string' || !isPlainObject(selector)) return selectorRecipe(selector)
  const { pick, ...step } = selector
  const built = stepRecipe(step, selector)
  if ('problem' in built || pick === undefined) return built
  if (pick === 'first') return pickedRecipe(built.recipe, 'first()')
  if (pick === 'last') return pickedRecipe(built.recipe, 'last()')
  if (typeof pick === 'number') return pickedRecipe(built.recipe, 'nth(index)', pick)
  return { problem: `A locator step's pick is 'first', 'last' or an index from 0, received ${formatValue(pick)}.` }
}

function stepRecipe(step: Record<string, unknown>, written: Record<string, unknown>): BuiltRecipe {
  const { by, ...rest } = step
  const unknownKey = (allowed: readonly string[]): BuiltRecipe | undefined => {
    if (Object.keys(rest).every((key) => allowed.includes(key))) return undefined
    return { problem: `A locator step by ${String(by)} takes only ${listWords([...allowed, 'pick'], 'and')}, received ${formatValue(written)}.` }
  }
  switch (by) {
    case 'testId':
      return unknownKey(['value']) ?? testIdRecipe(rest['value'])
    case 'role':
      return unknownKey(['role', 'name', 'exact', 'ignoreCase']) ?? roleRecipe(rest['role'], definedOptions({ name: rest['name'], exact: rest['exact'], ignoreCase: rest['ignoreCase'] }))
    case 'label':
    case 'text':
    case 'placeholder':
      return unknownKey(['text', 'exact', 'ignoreCase']) ?? textRecipe(by, rest['text'], definedOptions({ exact: rest['exact'], ignoreCase: rest['ignoreCase'] }))
    default:
      return { problem: `locator() takes a CSS selector, or on a native app a step by testId, role, label, text or placeholder, received ${formatValue(written)}.` }
  }
}

// A finder's options say only what the step gave, as a test would write them.
function definedOptions(options: Record<string, unknown>): Record<string, unknown> | undefined {
  const given = Object.entries(options).filter(([, value]) => value !== undefined)
  return given.length === 0 ? undefined : Object.fromEntries(given)
}

// What a test may change on an open page: its width and height alone. A pixel ratio, a touch screen and a phone's
// layout belong to the page as it opens, so each is refused by its own name.
const openingOnly: Readonly<Record<string, string>> = { deviceScaleFactor: 'a pixel ratio', isMobile: "a phone's layout", hasTouch: 'a touch screen' }

function readViewportSize(size: unknown, run: TestRun): { width: number; height: number } {
  if (!isPlainObject(size)) throw misuse(`setViewportSize() takes { width, height } in CSS pixels, received ${formatValue(size)}.`, run)
  for (const key of Object.keys(size)) {
    const named = Object.hasOwn(openingOnly, key) ? openingOnly[key] : undefined
    if (named !== undefined) throw misuse(`setViewportSize() changes the width and height alone, and ${key} sets ${named}, which a page takes as it opens. Set emulate on the target instead.`, run)
    if (key !== 'width' && key !== 'height') throw misuse(`setViewportSize() takes { width, height } alone, received the key ${JSON.stringify(key)}.`, run)
  }
  const { width, height } = size
  if (!isPixels(width) || !isPixels(height)) throw misuse(`setViewportSize() takes a width and a height in whole CSS pixels from 1, received ${formatValue(size)}.`, run)
  return { width, height }
}

function isPixels(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
}

// Playwright's members Retest leaves out fail by name where they are used, and stay out of the types (left-out.ts).
refuseLeftOut(AppPage.prototype, 'page')
refuseLeftOut(AppLocator.prototype, 'locator')
refuseLeftOut(AppFrame.prototype, 'frameLocator')
refuseLeftOut(AppContext.prototype, 'context')

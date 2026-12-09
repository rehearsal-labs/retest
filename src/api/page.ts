import type { RetestTypeError, TestIdValue } from '../config/register.ts'
import type { NativePlatform } from '../config/types.ts'
import type { AriaRole } from '../protocol/aria-role.ts'
import type { DialogType } from '../protocol/dialogs.ts'
import type { ElementBox } from '../protocol/look-facts.ts'
import type { RawAccessHas } from '../protocol/raw-access.ts'
import type { PageLoadState } from '../protocol/reads.ts'
import type { AbortReason, UrlPatternObject } from '../protocol/routes.ts'
import type { ModifierName } from '../protocol/keys.ts'
import type { MouseButton } from '../protocol/pointer.ts'
import type { CallOptions } from './call-options.ts'
import type { DragOptions } from './drag.ts'
import type { InboxLink } from './inbox.ts'
import type { KeyArgument } from './key-argument.ts'
import type { PlaywrightPage } from './raw-page.ts'
import type { GotoOptions, HistoryOptions, ReadOptions, WaitForOptions, WaitForURLOptions } from './reads.ts'
import type { Secret } from './secret.ts'
import type { APIResponse, BrowserContext as PlaywrightContext, Clock, Mouse, WebStorage } from 'playwright'

export type { Clock, Mouse, WebStorage }

/**
 * What `getByRole` asks of an element besides its role. The accessible name and description match whole and in the
 * same case. `exact: false` matches a part, and `ignoreCase: true` any case. A `RegExp` is searched for with its own
 * flags and takes neither. The states match what the element's ARIA attributes or native state say: `checked`,
 * `disabled`, `expanded`, `pressed` and `selected` true or false, and `level` the heading, list item, row or tree item
 * level. `includeHidden` finds elements the accessibility tree leaves out too. Every option but `name`, `exact` and
 * `ignoreCase` needs the Playwright driver.
 */
export type RoleOptions = {
  readonly name?: string | RegExp | undefined
  readonly description?: string | RegExp | undefined
  readonly exact?: boolean | undefined
  readonly ignoreCase?: boolean | undefined
  readonly checked?: boolean | undefined
  readonly disabled?: boolean | undefined
  readonly expanded?: boolean | undefined
  readonly includeHidden?: boolean | undefined
  readonly level?: number | undefined
  readonly pressed?: boolean | undefined
  readonly selected?: boolean | undefined
}

/** How a native app's `getByRole` reads the accessible name, as `TextOptions` read text. */
export type NativeRoleOptions = { readonly name?: string | RegExp | undefined } & TextOptions

/**
 * Text matches whole and in the same case. `exact: false` matches a part, and `ignoreCase: true` any case. A `RegExp`
 * takes neither.
 */
export type TextOptions = { readonly exact?: boolean | undefined; readonly ignoreCase?: boolean | undefined }

/**
 * What `filter()` and `locator(selector, options)` keep of their matches. `has` keeps those that hold an element its
 * locator finds inside them, and `hasNot` those that hold none; each takes a locator of the same page and frame, whose
 * steps look inside each match, and which holds no `has`, `hasNot`, `and()` or `or()` of its own. `hasText` keeps those
 * whose whole text is this text, case and all, and `hasNotText` those whose whole text is not; `ignoreCase: true`
 * compares both in any case. A `RegExp` is searched for in the text instead. Needs the Playwright driver.
 */
export type LocatorOptions<Touch extends boolean = boolean> = {
  readonly has?: Locator<Touch> | undefined
  readonly hasNot?: Locator<Touch> | undefined
  readonly hasText?: string | RegExp | undefined
  readonly hasNotText?: string | RegExp | undefined
  readonly ignoreCase?: boolean | undefined
}

/**
 * What `filter()` keeps: what `LocatorOptions` keep, and with `visible: true` the matches that are shown, or with
 * `false` those that are hidden, judged as `toBeVisible()` judges an element. Needs the Playwright driver.
 */
export type FilterOptions<Touch extends boolean = boolean> = LocatorOptions<Touch> & {
  readonly visible?: boolean | undefined
}

/**
 * The ways a page and a locator find elements. On a locator, each finds elements inside those the locator keeps,
 * never those elements themselves.
 */
export interface Finders<Touch extends boolean = boolean> {
  /**
   * Finds the element whose test id equals `id` exactly, case and all, or, for a `RegExp`, holds a match of it. The test
   * id is read from `data-testid`, or from the attribute the config's `testIdAttribute` names. A `RegExp` and another
   * attribute need the Playwright driver.
   *
   * @example await page.getByTestId('save-task').click()
   * @example await expect(page.getByTestId(/^task-/)).toHaveCount(3)
   */
  getByTestId(id: TestIdValue | RegExp): Locator<Touch>
  /**
   * Finds the element with this ARIA role and, when given, this accessible name.
   *
   * @example await page.getByRole('button', { name: 'Save' }).click()
   */
  getByRole(role: AriaRole, options?: RoleOptions): Locator<Touch>
  /**
   * Finds the form field whose accessible name is this label, or matches this `RegExp`.
   *
   * @example await page.getByLabel('Email').fill('qa@tasks.example')
   */
  getByLabel(text: string | RegExp, options?: TextOptions): Locator<Touch>
  /**
   * Finds the innermost element whose whole text is this text, or matches this `RegExp`.
   *
   * @example await expect(page.getByText('Saved')).toBeVisible()
   */
  getByText(text: string | RegExp, options?: TextOptions): Locator<Touch>
  /**
   * Finds the element whose `placeholder` is this text, or matches this `RegExp`.
   *
   * @example await page.getByPlaceholder('Search tasks').fill('release')
   */
  getByPlaceholder(text: string | RegExp, options?: TextOptions): Locator<Touch>
  /**
   * Finds the element whose `alt` text is this text, or matches this `RegExp`, such as an image. Needs the Playwright
   * driver.
   *
   * @example await expect(page.getByAltText('Company logo')).toBeVisible()
   */
  getByAltText(text: string | RegExp, options?: TextOptions): Locator<Touch>
  /**
   * Finds the element whose `title` attribute is this text, or matches this `RegExp`. Needs the Playwright driver.
   *
   * @example await expect(page.getByTitle('Close panel')).toBeVisible()
   */
  getByTitle(text: string | RegExp, options?: TextOptions): Locator<Touch>
  /**
   * Finds the elements a CSS selector matches, as `querySelectorAll` matches it, or an XPath expression that starts
   * with `//`, `..` or `xpath=`, which needs the Playwright driver and does not look into shadow roots. `options` keep
   * some of the matches, as `filter()` does. Playwright's selector engines, such as `text=`, `>>` and its text
   * pseudo-classes, such as `:has-text()`, are refused.
   *
   * @example await page.locator('.task-list li').first().click()
   * @example await expect(page.locator('//ul[@aria-label="Tasks"]/li')).toHaveCount(3)
   */
  locator(selector: string, options?: LocatorOptions<Touch>): Locator<Touch>
  /**
   * The frame shown by the `<iframe>` or `<frame>` element the selector finds here, as `frame(locator(selector))` gives
   * it.
   *
   * @example await page.frameLocator('iframe[title="Card"]').getByLabel('Card number').fill('4242 4242 4242 4242')
   */
  frameLocator(selector: string): Frame<Touch>
}

/**
 * An app's page in a test. Every method sends one command to it; await each one, because an app takes one
 * command at a time. `Touch` says whether every target of the app has a touch screen, which gives its
 * locators `tap()`. `goto` and every action take `{ timeout }` in milliseconds, which sets the time of that call,
 * shorter or longer than the navigation or action budget, inside the test's time.
 */
export interface Page<Touch extends boolean = boolean> extends Finders<Touch> {
  /**
   * Opens a URL and waits for the page to load, or for the load state `waitUntil` names. A relative URL resolves against
   * the app's base URL. `referer` sends that `Referer`. A link from an inbox's message is opened by the process that runs
   * Retest, which never hands its address to the test. It gives no response: the navigation's event records its status.
   * `waitUntil` other than `load`, and `referer`, need the Playwright driver.
   *
   * @example await page.goto('/', { waitUntil: 'domcontentloaded' })
   */
  goto(url: string | InboxLink, options?: GotoOptions): Promise<void>
  /**
   * Reloads the page and waits for it to load, or for the load state `waitUntil` names.
   *
   * @example await page.reload()
   */
  reload(options?: HistoryOptions): Promise<void>
  /**
   * Goes back one entry in the page's history and waits for that page, as the browser's back button does. A page with
   * no earlier entry stays where it is and the call passes, as Playwright's does, and the step records that it stayed.
   *
   * @example await page.goBack()
   */
  goBack(options?: HistoryOptions): Promise<void>
  /**
   * Goes forward one entry in the page's history and waits for that page. A page with no later entry stays where it is.
   *
   * @example await page.goForward()
   */
  goForward(options?: HistoryOptions): Promise<void>
  /**
   * Sets the time, in milliseconds, of every later call on this page that gives no `{ timeout }` of its own: each
   * action, each wait such as `page.dialog()` or `page.fileChooser()`, and `goto`, `reload`, `goBack` and `goForward`
   * unless `setDefaultNavigationTimeout` set theirs. Shorter or longer than the config's budgets, and always inside the
   * test's time. Checks keep the assertion budget, or their own `{ timeout }`.
   *
   * @example page.setDefaultTimeout(20_000)
   */
  setDefaultTimeout(timeout: number): void
  /**
   * Sets the time, in milliseconds, of every later `goto`, `reload`, `goBack` and `goForward` on this page that gives no
   * `{ timeout }` of its own, ahead of `setDefaultTimeout`. Shorter or longer than the navigation budget, and always
   * inside the test's time.
   *
   * @example page.setDefaultNavigationTimeout(45_000)
   */
  setDefaultNavigationTimeout(timeout: number): void
  /**
   * The page's whole address, at once, as Playwright's `page.url()` gives it: the address the page last committed, query
   * and fragment included, with every value Retest knows as a secret hidden as `{{name}}`. A token in the address that
   * no secret or inbox declares is readable by the test. It is a value of the test's own: to check the address, use
   * `expect(page).toHaveURL()`.
   *
   * @example expect(page.url()).toContain('/tasks')
   */
  url(): string
  /**
   * Reads the page's whole title, with every value Retest knows as a secret hidden, waiting for a document on its way to
   * arrive. It is empty for a page with no title. Records keep their cut of 300 code units.
   *
   * @example const title = await page.title()
   */
  title(): Promise<string>
  /**
   * Waits until the page's address matches `url`, a glob, a `RegExp` or a `URLPattern`, as Playwright matches it, and its
   * document has reached `waitUntil`, `load` unless given. The address it matches has every value Retest knows as a
   * secret hidden. It takes no function. The navigation budget, or its own `{ timeout }`. The Playwright driver's.
   *
   * @example await page.waitForURL('**\/tasks/*')
   */
  waitForURL(url: string | RegExp | URLPattern, options?: WaitForURLOptions): Promise<void>
  /**
   * Waits until the page's document has reached `state`, `load` unless given, once no other document is on its way. The
   * navigation budget, or its own `{ timeout }`. The Playwright driver's.
   *
   * @example await page.waitForLoadState('networkidle')
   */
  waitForLoadState(state?: PageLoadState, options?: ReadOptions): Promise<void>
  /**
   * Waits `timeout` milliseconds, inside the test's time. A check that looks again until it passes waits better; this is
   * for what a page does on a timer.
   *
   * @example await page.waitForTimeout(500)
   */
  waitForTimeout(timeout: number): Promise<void>
  /**
   * Reads by selector, as Playwright's page does. Each read is the same as the read of `page.locator(selector)`. Several
   * matches fail, where Playwright reads the first.
   *
   * @example expect(await page.textContent('h1')).toBe('Tasks')
   */
  getAttribute(selector: string, name: string, options?: ReadOptions): Promise<string | null>
  textContent(selector: string, options?: ReadOptions): Promise<string>
  innerText(selector: string, options?: ReadOptions): Promise<string>
  inputValue(selector: string, options?: ReadOptions): Promise<string>
  isVisible(selector: string, options?: ReadOptions): Promise<boolean>
  isHidden(selector: string, options?: ReadOptions): Promise<boolean>
  isEnabled(selector: string, options?: ReadOptions): Promise<boolean>
  isDisabled(selector: string, options?: ReadOptions): Promise<boolean>
  isEditable(selector: string, options?: ReadOptions): Promise<boolean>
  isChecked(selector: string, options?: ReadOptions): Promise<boolean>
  /**
   * The frame shown by the `<iframe>` or `<frame>` element `locator` finds on this page, a frame of another site
   * included. The element is found again for every use, so a frame that is removed and added again is found again. Its
   * finders find elements inside the frame's document.
   *
   * @example const payment = page.frame(page.locator('iframe[title="Secure payment"]'))
   */
  frame(locator: Locator<Touch>): Frame<Touch>
  /** The keyboard of this app's page. It presses keys on whatever holds the keyboard focus. */
  readonly keyboard: Keyboard
  /**
   * Moves and presses Playwright's mouse at points of the viewport, in CSS pixels. Retest refuses a point outside the
   * viewport, and a press on a frame. A press goes through the guard on input, which checks only that the page heard it.
   * A move, a release and a wheel go unguarded, and their steps say so.
   *
   * @example await page.mouse.click(120, 80)
   */
  readonly mouse: Mouse
  /**
   * Fakes the page's clock, as Playwright's `page.clock` does. Install the clock before the page's scripts run. Then set
   * the time, or run the clock forward.
   *
   * @example await page.clock.install({ time: new Date('2026-01-01T09:00:00') })
   */
  readonly clock: Clock
  /**
   * Sends requests from the page's browser context, with the context's cookies, as Playwright does. A relative address
   * goes to the app's base URL. Retest reads the whole body of each response as text.
   *
   * @example const response = await page.request.post('/api/tasks', { data: { title: 'Milk' } })
   */
  readonly request: ApiRequest
  /** The page's `localStorage` for its current origin, as Playwright's. A step names each item, never its value. */
  readonly localStorage: WebStorage
  /** The page's `sessionStorage` for its current origin, as Playwright's. A step names each item, never its value. */
  readonly sessionStorage: WebStorage
  /**
   * Turns the mouse wheel once at the centre of the viewport, by `x` and `y` CSS pixels. It passes once the page
   * received the wheel, and does not wait for the page to finish moving.
   *
   * @example await page.scroll({ y: 600 })
   */
  scroll(delta: ScrollDelta, options?: CallOptions): Promise<void>
  /**
   * Runs `action` and gives the JavaScript dialog it opens, as soon as it opens: an alert, a confirm, a prompt or a
   * `beforeunload` confirmation. The page is armed before the action runs. A dialog holds the page, so the action is
   * still waiting when this resolves, and finishes once the test answers the dialog: await this, then await
   * `dialog.accept()` or `dialog.dismiss()`, which resolves once the action is over too. The wait lasts the action budget,
   * or its own `{ timeout }`. A dialog nothing waited for fails the action that opened it, and Retest dismisses it.
   *
   * @example
   * const dialog = await page.dialog(() => page.getByRole('button', { name: 'Delete' }).click())
   * await dialog.accept()
   */
  dialog(action: () => Promise<unknown>, options?: CallOptions): Promise<Dialog>
  /**
   * Runs `action` and gives the page it opens, by `window.open`, a link with a target or a form, as a page of its own:
   * its commands, checks and failure screenshot are its own, and it closes when the test ends. The page is armed before
   * the action runs, and this resolves once the new page has opened its first document and the action is over. The wait
   * lasts the action budget, or its own `{ timeout }`. A page opened while nothing waited runs on unwatched.
   *
   * @example const terms = await page.popup(() => page.getByRole('link', { name: 'Terms' }).click())
   */
  popup(action: () => Promise<unknown>, options?: CallOptions): Promise<Page<Touch>>
  /**
   * Closes a page the app opened, which `page.popup()` gave, and waits for it to go. Its `beforeunload` handlers run
   * first; answer their dialog with `page.dialog()`. The test's own pages close when the test ends.
   *
   * @example await terms.close()
   */
  close(options?: CallOptions): Promise<void>
  /**
   * Changes the size of the page's viewport, in CSS pixels, and keeps the page open, as Playwright's
   * `page.setViewportSize` does. Only the width and height change: a pixel ratio, a touch screen or a phone's layout
   * stays as the page opened with, and needs a target that sets `emulate`. The Playwright driver can; Retest's own
   * drivers refuse it by name.
   *
   * @example await page.setViewportSize({ width: 390, height: 844 })
   */
  setViewportSize(size: { readonly width: number; readonly height: number }, options?: CallOptions): Promise<void>
  /**
   * Runs `action` and gives the file picker it opens, which is never shown, so its input can be given files. The wait
   * for the picker starts before the action, and lasts the action budget or its own `{ timeout }`. A picker the test
   * did not wait for fails the action that opened it.
   *
   * @example const chooser = await page.fileChooser(() => page.getByRole('button', { name: 'Upload' }).click())
   */
  fileChooser(action: () => Promise<unknown>, options?: CallOptions): Promise<FileChooser>
  /**
   * Runs `action` and gives the download it starts. The wait for it starts before the action, and lasts the action
   * budget or its own `{ timeout }`. The run folder keeps every download a page makes, under the name the page
   * suggested, whether or not a test waits for it.
   *
   * @example const download = await page.download(() => page.getByRole('link', { name: 'Export CSV' }).click())
   */
  download(action: () => Promise<unknown>, options?: CallOptions): Promise<Download>
  /**
   * Answers every request of the page whose address `pattern` matches with `answer`, in the network's place, from now
   * on: a response, or a refusal. A later route answers before an earlier one, and a route of the page before a route
   * of its context. It resolves once the page holds the route, so the next `goto` meets it. A glob follows Playwright's
   * rules, `/api/tasks` is read against the app's base URL, and a `URLPattern` is taken too; a popup has routes of its
   * own, and `page.context().route()` answers popups.
   *
   * @example await page.route('/api/tasks', { contentType: 'application/json', body: JSON.stringify([{ title: 'Stubbed' }]) })
   */
  route(pattern: RoutePattern, answer: RouteAnswer, options?: RouteOptions): Promise<void>
  /**
   * Removes every route of the page added with `pattern`, written as it was added. A pattern that matches no route fails.
   *
   * @example await page.unroute(/\/api\/tasks$/)
   */
  unroute(pattern: RoutePattern): Promise<void>
  /**
   * Removes every route of the page. With none, it takes nothing away and passes. The Playwright driver's.
   *
   * @example await page.unrouteAll()
   */
  unrouteAll(options?: UnrouteAllOptions): Promise<void>
  /**
   * The page's browser context, which it shares with every page it and its popups open. Its routes answer all of them.
   * The Playwright driver's.
   *
   * @example await page.context().route('/api/tasks', { body: '[]' })
   */
  context(): BrowserContext
  /**
   * Playwright's own page for this page, in a test with raw Playwright access: the page Retest drives, typed with
   * Playwright's own declarations. Ask for it with `{ raw: true }` in the test's options. The test gets a browser of its
   * own and is typed no secret, and its result says raw access was used. The Playwright driver's; refused in an Electron
   * app.
   *
   * @example
   * test('reads the cart total', { raw: true }, async ({ page }) => {
   *   await page.goto('/cart')
   *   const playwrightPage = await page.raw()
   *   const total = await playwrightPage.evaluate(() => document.querySelector('#total')?.textContent)
   *   expect(total).toBe('$42.00')
   * })
   */
  raw(): Promise<PlaywrightPage>
  /**
   * Starts waiting for the next dialog the page opens, before the action that opens it, as Playwright's
   * `page.waitForEvent('dialog')` does. Start the action, await this, and answer the dialog; `dialog.accept()` and
   * `dialog.dismiss()` resolve once the action that was running is over too. A dialog nothing waited for still fails the
   * action that opened it. The wait lasts the action budget, or a shorter `{ timeout }`, from now. It takes no
   * predicate: a check on the page decides the test. The Playwright driver's; `page.dialog(action)` works everywhere.
   *
   * @example
   * const dialogShown = page.waitForEvent('dialog')
   * const deleting = page.getByRole('button', { name: 'Delete' }).click()
   * await (await dialogShown).accept()
   * await deleting
   */
  waitForEvent(event: 'dialog', options?: CallOptions): Promise<Dialog>
  /**
   * Starts waiting for the next page this page opens, before the action that opens it, and gives it as a page of its own
   * once its first document has come, as `page.popup(action)` does.
   *
   * @example
   * const opened = page.waitForEvent('popup')
   * await page.getByRole('link', { name: 'Terms' }).click()
   * const terms = await opened
   */
  waitForEvent(event: 'popup', options?: CallOptions): Promise<Page<Touch>>
  /**
   * Starts waiting for the next file picker the page opens, before the action that opens it, as `page.fileChooser()` does.
   *
   * @example
   * const picking = page.waitForEvent('filechooser')
   * await page.getByRole('button', { name: 'Upload' }).click()
   * await (await picking).setFiles('./fixtures/report.pdf')
   */
  waitForEvent(event: 'filechooser', options?: CallOptions): Promise<FileChooser>
  /**
   * Starts waiting for the next download the page begins, before the action that starts it, as `page.download()` does.
   *
   * @example
   * const downloading = page.waitForEvent('download')
   * await page.getByRole('link', { name: 'Export CSV' }).click()
   * const csv = await downloading
   */
  waitForEvent(event: 'download', options?: CallOptions): Promise<Download>
  /**
   * Refused: a listener in the test's process could answer a dialog or a file picker with no failure (R8). Wait for one
   * event with `page.waitForEvent()`. Raw Playwright access has it: give the test `{ raw: true }` and call `page.raw()`.
   */
  on(event: RetestTypeError<`page.on() is refused under R8. Wait for one event with page.waitForEvent(). ${RawAccessHas<'page.on()'>}`>, ...rest: readonly unknown[]): void
  /** Refused, as `page.on()` is. */
  once(event: RetestTypeError<`page.once() is refused under R8. Wait for one event with page.waitForEvent(). ${RawAccessHas<'page.once()'>}`>, ...rest: readonly unknown[]): void
  /** Refused, as `page.on()` is. */
  off(event: RetestTypeError<`page.off() is refused under R8. Wait for one event with page.waitForEvent(). ${RawAccessHas<'page.off()'>}`>, ...rest: readonly unknown[]): void
}

/**
 * What `page.waitForEvent()` waits for: a JavaScript dialog, a page this page opens, a file picker or a download.
 */
export type WaitedEvent = 'dialog' | 'popup' | 'filechooser' | 'download'

/**
 * The browser context of an app's page: the page and every page it and its popups open. Its routes answer every one of
 * them, a popup's first document included, after each page's own routes. Its cookies and storage calls are Playwright's,
 * and a step names each cookie, never its value. The Playwright driver's.
 */
export interface BrowserContext extends Pick<PlaywrightContext, 'cookies' | 'addCookies' | 'clearCookies' | 'storageState' | 'setStorageState'> {
  /** The page's `request`: requests from this context, with its cookies. */
  readonly request: ApiRequest
  /**
   * Answers every request of the context's pages whose address `pattern` matches with `answer`, from now on, after the
   * routes of the page that made the request. A later route answers before an earlier one.
   *
   * @example await page.context().route('/terms', { contentType: 'text/html', body: '<h1>Terms</h1>' })
   */
  route(pattern: RoutePattern, answer: RouteAnswer, options?: RouteOptions): Promise<void>
  /**
   * Removes every route of the context added with `pattern`, written as it was added. A pattern that matches no route
   * fails.
   *
   * @example await page.context().unroute('/terms')
   */
  unroute(pattern: RoutePattern): Promise<void>
  /**
   * Removes every route of the context. With none, it takes nothing away and passes.
   *
   * @example await page.context().unrouteAll()
   */
  unrouteAll(options?: UnrouteAllOptions): Promise<void>
}

/**
 * Playwright's options of `unrouteAll`. Retest's routes answer with data, so no handler of theirs is running when they
 * go, and each `behavior` is the same.
 */
export type UnrouteAllOptions = { readonly behavior?: 'wait' | 'ignoreErrors' | 'default' | undefined }

/** A route's options: it answers one HTTP `method` alone, such as `'POST'` in any case, and lets the others go on. */
export type RouteOptions = { readonly method?: string | undefined }

/**
 * A frame of an app's page: the document an `<iframe>` or `<frame>` element shows, found again by that element's
 * locator for every use. Its finders find elements inside that document, through its open shadow roots, and `frame()`
 * a frame inside it. It has no address of its own to go to: `goto`, `toHaveURL` and `toHaveTitle` are the page's.
 */
export interface Frame<Touch extends boolean = boolean> extends Finders<Touch> {
  /**
   * The frame shown by the `<iframe>` or `<frame>` element `locator` finds in this frame's document.
   *
   * @example const notes = order.frame(order.locator('iframe'))
   */
  frame(locator: Locator<Touch>): Frame<Touch>
}

/**
 * A JavaScript dialog an action opened: an alert, a confirm, a prompt or a `beforeunload` confirmation. It holds the page
 * until the test answers it, and the action that opened it finishes only then, so `accept()` and `dismiss()` each
 * resolve once the dialog is answered and that action is over. Answer each dialog once.
 */
export interface Dialog {
  /** The kind of dialog the page opened. */
  readonly type: DialogType
  /** The text the page showed, with every value the run hides replaced. A `beforeunload` dialog's is empty. */
  readonly message: string
  /** A prompt's default answer, and empty for any other dialog. */
  readonly defaultValue: string
  /**
   * Accepts the dialog, as its OK button does. A prompt takes the text to answer with, and without it answers with its
   * default. A `beforeunload` dialog accepted lets the page leave.
   *
   * @example await dialog.accept('Ada')
   */
  accept(promptText?: string): Promise<void>
  /**
   * Dismisses the dialog, as its Cancel button does. A prompt dismissed answers `null`; a `beforeunload` dialog
   * dismissed keeps the page where it is, so the navigation that asked fails.
   *
   * @example await dialog.dismiss()
   */
  dismiss(): Promise<void>
}

/**
 * A file picker a `page.fileChooser()` caught: the operating system's picker was never shown, and the page waits for
 * the files its input is given here.
 */
export interface FileChooser {
  /** Whether the picker's input takes several files, as its `multiple` attribute says. */
  readonly multiple: boolean
  /**
   * Gives the picker's input the files, as a person choosing them would, so the page hears its `input` and `change`
   * events. A path is read against the folder of the file that makes the call.
   *
   * @example await chooser.setFiles('./fixtures/report.pdf')
   */
  setFiles(files: InputFiles, options?: CallOptions): Promise<void>
}

/**
 * A download a `page.download()` caught. The process that runs Retest saves it in the run folder, under the name the
 * page suggested, whether or not the test asks for it.
 */
export interface Download {
  /** The name the browser suggested for the file, from the page's `download` attribute or the server's answer. */
  readonly suggestedFilename: string
  /**
   * Waits for the download to be saved, within the navigation budget or its own `{ timeout }`, and gives the absolute
   * path of its file in the run folder. A download the browser stopped fails, saying how much of it arrived.
   *
   * @example const csv = await readFile(await download.path(), 'utf8')
   */
  path(options?: CallOptions): Promise<string>
  /**
   * Waits for the download to be saved, as `path()` does, then copies its file to `path`, read against the folder of the
   * file that makes the call, making the folders it needs. The run folder keeps its own copy.
   *
   * @example await download.saveAs('./out/tasks.csv')
   */
  saveAs(path: string, options?: CallOptions): Promise<void>
}

/**
 * A file given by its content rather than a path: the name the page reads, its bytes or its text, which is written as
 * UTF-8, and, when given, the type the page must read for it. `buffer` is Playwright's name for the bytes. The
 * browser types a file by the end of its name, so a `mimeType` it does not give the file fails the call. The files given
 * by content in one call hold at most 50 MiB together.
 */
export type FilePayload =
  | { readonly name: string; readonly mimeType?: string | undefined; readonly content: string | Uint8Array }
  | { readonly name: string; readonly mimeType?: string | undefined; readonly buffer: Uint8Array }

/**
 * The files an input takes: a path, read against the folder of the file that makes the call, as an import is; a file by
 * its content; or a list of them. An empty list clears the input.
 */
export type InputFiles = string | FilePayload | readonly (string | FilePayload)[]

/**
 * Which requests a route answers: a glob of the address, query included, a `RegExp` searched for in the address, or a
 * `URLPattern`. A glob follows Playwright's rules: `*` matches any run without a `/`, `**` any run, `{a,b}` either word,
 * and a glob that starts with neither `*` nor a scheme is read against the app's base URL. A `URLPattern` is matched by
 * its parts, case and all.
 */
export type RoutePattern = string | RegExp | UrlPatternObject

/**
 * A response a route gives in the network's place: `status`, 200 unless given, `headers`, `contentType`, which sets the
 * `Content-Type` header, and `body`, text written as UTF-8, or bytes.
 */
export type RouteFulfil = {
  readonly status?: number | undefined
  readonly headers?: Readonly<Record<string, string>> | undefined
  readonly contentType?: string | undefined
  readonly body?: string | Uint8Array | undefined
  readonly abort?: never
}

/** A refusal: the request fails as Chrome's network error `abort` names, such as `'connectionrefused'`. */
export type RouteAbort = {
  readonly abort: AbortReason
  readonly status?: never
  readonly headers?: never
  readonly contentType?: never
  readonly body?: never
}

/** What a route answers each request it matches with: a response, or a refusal. Never both. */
export type RouteAnswer = RouteFulfil | RouteAbort

/**
 * An Electron app's page in a test: the first window the app opens, or a window `popup()` gave the test. It finds, acts
 * and checks as a web page does, and reloads and moves through its history, but it has no address to go to.
 */
export type ElectronPage = Omit<Page<false>, 'goto' | 'popup' | 'route' | 'unroute' | 'unrouteAll' | 'context' | 'waitForEvent' | 'raw' | 'mouse' | 'clock' | 'request' | 'localStorage' | 'sessionStorage'> & {
  readonly goto: RetestTypeError<'An Electron app has no address. Its page is the first window the app opens.'>
  /** Refused: Playwright has no way to share an Electron app with the test's process. */
  readonly raw: RetestTypeError<'Raw Playwright access is refused in an Electron app: Playwright has no way to share one.'>
  /**
   * Runs `action` and gives the window it makes the app open, as a page of its own: a window this window's document
   * opens, by `window.open` or a link with a target, or a `BrowserWindow` the app's main process makes once the action's
   * command reached the app. Its commands, checks and failure screenshot are its own, and it closes when the
   * test ends, or with `close()`. The wait starts before the action, and lasts the action budget or its own
   * `{ timeout }`. Several waits may be armed at once, each taking its own window in the order the windows open.
   *
   * @example const settings = await page.popup(() => page.getByRole('button', { name: 'Settings' }).click())
   */
  popup(action: () => Promise<unknown>, options?: CallOptions): Promise<ElectronPage>
  /** Starts waiting for the next dialog, window, file picker or download, before its action, as on a browser's page. */
  waitForEvent(event: 'dialog', options?: CallOptions): Promise<Dialog>
  waitForEvent(event: 'popup', options?: CallOptions): Promise<ElectronPage>
  waitForEvent(event: 'filechooser', options?: CallOptions): Promise<FileChooser>
  waitForEvent(event: 'download', options?: CallOptions): Promise<Download>
  readonly route: RetestTypeError<"Retest does not answer an Electron app's requests yet. route() is for a browser's page.">
  readonly unroute: RetestTypeError<"Retest does not answer an Electron app's requests yet. unroute() is for a browser's page.">
  readonly unrouteAll: RetestTypeError<"Retest does not answer an Electron app's requests yet. unrouteAll() is for a browser's page.">
  readonly context: RetestTypeError<"An Electron app's routes are not Retest's yet. context() is for a browser's page.">
  readonly mouse: RetestTypeError<"Retest does not support page.mouse in an Electron app yet. Click an element with a locator's click().">
  readonly clock: RetestTypeError<"Retest does not support page.clock in an Electron app yet. Use page.clock on a browser's page.">
  readonly request: RetestTypeError<"Retest does not support page.request in an Electron app yet. Use page.request on a browser's page.">
  readonly localStorage: RetestTypeError<"Retest does not support page.localStorage in an Electron app yet. Use page.localStorage on a browser's page.">
  readonly sessionStorage: RetestTypeError<"Retest does not support page.sessionStorage in an Electron app yet. Use page.sessionStorage on a browser's page.">
}

/**
 * The options of a request, as Playwright names them. `data` is text, or a value Retest sends as JSON. A header, a form
 * field or a query parameter may be a secret. Retest sends a secret only to an address the secret may go to, and then
 * follows no redirect.
 */
export type ApiRequestOptions = { readonly data?: unknown; readonly form?: RequestValues; readonly headers?: RequestValues; readonly params?: RequestValues } & RequestLimits

type RequestValues = Readonly<Record<string, string | Secret>>
type RequestLimits = { readonly failOnStatusCode?: boolean; readonly maxRedirects?: number; readonly timeout?: number }

/**
 * A response of `page.request`, read whole. It has Playwright's `ok()`, `status()`, `statusText()`, `url()`,
 * `headers()`, `text()`, `json()` and `dispose()`.
 */
export type ApiResponse = Pick<APIResponse, 'ok' | 'status' | 'statusText' | 'url' | 'headers' | 'text' | 'json' | 'dispose'>

/** Requests from an app's browser context, as Playwright's `page.request`. */
export type ApiRequest = Record<'get' | 'post' | 'put' | 'patch' | 'delete' | 'head', (url: string, options?: ApiRequestOptions) => Promise<ApiResponse>> & {
  fetch(url: string, options?: ApiRequestOptions & { readonly method?: string }): Promise<ApiResponse>
}

/** A point of an element, in CSS pixels from the top left corner of its padding box. */
export type ElementPoint = { readonly x: number; readonly y: number }

/**
 * Playwright's options every action leaves out, each a type error that says what to do instead. `force` stays
 * refused under R7.
 */
export type LeftOutActionOptions = {
  readonly force?: RetestTypeError<'force is refused: Retest acts only on an element a person could reach (R7 real-input). Wait for it with expect(), or close what covers it first.'>
  readonly trial?: RetestTypeError<`trial is left out: Retest runs an action only for real. Check that the element is ready with expect(). ${RawAccessHas<'trial'>}`>
  readonly noWaitAfter?: RetestTypeError<`noWaitAfter is left out: a navigation the action starts is the action's own. ${RawAccessHas<'noWaitAfter'>}`>
  readonly signal?: RetestTypeError<`signal is left out: an action ends when its time does. ${RawAccessHas<'signal'>}`>
  readonly steps?: RetestTypeError<`steps is left out: Retest moves the mouse to the element's point in one move. ${RawAccessHas<'steps'>}`>
  readonly scroll?: RetestTypeError<`scroll is left out: Retest scrolls the element into view when it is not. Check that it is in view with expect().toBeInViewport(). ${RawAccessHas<'scroll'>}`>
}

/** The options of `check` and `uncheck`: the point of the control to click, and the call's time. */
export type PositionOptions = CallOptions & LeftOutActionOptions & { readonly position?: ElementPoint }

/** The options of `hover`: the point of the element, the modifiers held through it, and the call's time. */
export type PointOptions = PositionOptions & { readonly modifiers?: readonly ModifierName[] }

/** The options of `dblclick`: as `click`'s, but its two presses are fixed. */
export type DblclickOptions = PointOptions & { readonly button?: MouseButton; readonly delay?: number }

/** The options of `click`: `button`, `modifiers`, `position`, `clickCount` from 1 to 3, `delay` in milliseconds. */
export type ClickOptions = DblclickOptions & { readonly clickCount?: number }

/** The options of `press`: `delay`, the milliseconds between the key's press and its release, and the call's time. */
export type PressOptions = CallOptions & LeftOutActionOptions & { readonly delay?: number }

/** An app's keyboard. Await each press, because an app takes one command at a time. */
export interface Keyboard {
  /**
   * Presses a key and releases it on whatever holds the keyboard focus, or on the page's body when nothing does.
   * It takes a named key such as `Enter` or `ArrowDown`, one character, or modifiers and a key, such as `Control+A`,
   * which hold Shift, Control, Alt or Meta down around the key. On the Playwright driver it takes every key Playwright
   * names, such as `F1`, `Insert`, `KeyA` or `Shift+a`, and `delay`.
   *
   * @example await page.keyboard.press('Shift+Tab')
   */
  press<const K extends string>(key: KeyArgument<K>, options?: PressOptions): Promise<void>
  /**
   * Holds one key down on whatever holds the keyboard focus, until `up()` lets it go. It takes one key of a US keyboard,
   * such as `Shift`, `ArrowDown` or `KeyA`, with no modifiers. A key held stays held across actions, so a click while
   * Shift is down is a Shift-click. Only the Playwright driver holds keys.
   *
   * @example await page.keyboard.down('Shift')
   */
  down<const K extends string>(key: KeyArgument<K>, options?: CallOptions): Promise<void>
  /**
   * Lets go of a key `down()` held, on whatever holds the keyboard focus.
   *
   * @example await page.keyboard.up('Shift')
   */
  up<const K extends string>(key: KeyArgument<K>, options?: CallOptions): Promise<void>
  /**
   * Types text key by key on whatever holds the keyboard focus, as Playwright's keyboard does: a character of a US
   * keyboard as its key, any other as its text. `delay` holds each key. It names no field, so it never types a
   * `secret()`: use `fill()` or `pressSequentially()` on the field. Only the Playwright driver types this way.
   *
   * @example await page.keyboard.type('Release notes')
   */
  type(text: string, options?: PressOptions): Promise<void>
  /**
   * Puts text in at once where the keyboard focus is, with no key events, as Playwright's `insertText` does. It never
   * types a `secret()`. Only the Playwright driver puts text in this way.
   *
   * @example await page.keyboard.insertText('ü')
   */
  insertText(text: string, options?: CallOptions): Promise<void>
}

/**
 * A way to find elements on an app's page. It holds a recipe, not an element: it is found again for every
 * action and every look. An action needs exactly one match; none waits until the action's time runs out,
 * and more than one fails at once. `first()`, `last()` and `nth()` are how a test chooses one, and the step's record
 * keeps the choice.
 */
export interface Locator<Touch extends boolean = boolean> extends Finders<Touch> {
  /**
   * Keeps the first match. Only an action that needs one element cares; a matcher that counts sees one. On a locator
   * that has chosen one already, it chooses from what that kept, which needs the Playwright driver.
   *
   * @example await page.getByRole('listitem').first().click()
   */
  first(): Locator<Touch>
  /**
   * Keeps the last match.
   *
   * @example await expect(page.getByRole('listitem').last()).toHaveText('Newest')
   */
  last(): Locator<Touch>
  /**
   * Keeps the match at `index`, counted from 0, and from the end when negative. An index past the matches keeps none.
   *
   * @example await page.getByRole('listitem').nth(1).click()
   */
  nth(index: number): Locator<Touch>
  /**
   * Keeps the matches that hold an element `has` finds, hold none `hasNot` finds, whose text is `hasText` and is not
   * `hasNotText`, or that are shown with `visible: true` and hidden with `false`. Text matches whole and
   * case-sensitive, as every finder's does; a `RegExp` is searched for instead. Needs the Playwright driver.
   *
   * @example await expect(page.getByRole('listitem').filter({ hasText: 'Buy milk' })).toHaveCount(1)
   * @example await page.getByRole('listitem').filter({ has: page.getByRole('button', { name: 'Delete' }) }).first().click()
   * @example await page.getByTestId('save').filter({ visible: true }).click()
   */
  filter(options: FilterOptions<Touch>): Locator<Touch>
  /**
   * Keeps the matches `locator` finds too: an element that both find. `locator` is of the same page and frame. Needs the
   * Playwright driver.
   *
   * @example await page.getByRole('button').and(page.getByTitle('Subscribe')).click()
   */
  and(locator: Locator<Touch>): Locator<Touch>
  /**
   * Finds this locator's matches and those `locator` finds, in the order the page shows them. `locator` is of the same
   * page and frame. Needs the Playwright driver.
   *
   * @example await expect(page.getByRole('button', { name: 'New' }).or(page.getByText('Nothing to add'))).toBeVisible()
   */
  or(locator: Locator<Touch>): Locator<Touch>
  /**
   * Replaces the field's value by typing, as a person would. A secret, or a code from an inbox's message, is typed by
   * the process that runs Retest.
   *
   * @example await page.getByLabel('Password').fill(secret('password'))
   */
  fill(value: string | Secret, options?: CallOptions): Promise<void>
  /**
   * Types the value key by key at the caret once the element is visible, enabled and keeps the keyboard focus, as
   * Playwright's `pressSequentially` does. `delay` holds each key. A `secret()` is typed through the same checks as
   * `fill()`'s. Only the Playwright driver types this way.
   *
   * @example await page.getByLabel('Search').pressSequentially('rel', { delay: 50 })
   */
  pressSequentially(value: string | Secret, options?: PressOptions): Promise<void>
  /**
   * Clicks the element's centre, or the point `position` names, once it is visible, stable, enabled and not covered
   * there. `button`, `modifiers` held through the press, `clickCount` presses in a row and a `delay` before each release
   * are as in Playwright. On a touch screen a click is a tap.
   *
   * @example await page.getByTestId('save-task').click({ timeout: 2000 })
   * @example await page.getByRole('row', { name: 'Ada' }).click({ button: 'right' })
   */
  click(options?: ClickOptions): Promise<void>
  /**
   * Clicks the element twice in a row, which the page hears as two clicks and a `dblclick`, once it is visible, stable,
   * enabled and not covered. Each press goes through the guard on input: a second press another element takes is
   * stopped, and the double click fails.
   *
   * @example await page.getByText('Release checklist').dblclick()
   */
  dblclick(options?: DblclickOptions): Promise<void>
  /**
   * Moves the mouse to the element's centre, or the point `position` names, once it is visible, stable and not covered.
   * A disabled element can be hovered.
   *
   * @example await page.getByRole('button', { name: 'Share' }).hover()
   */
  hover(options?: PointOptions): Promise<void>
  /**
   * Focuses the element once it is visible and enabled, then presses a key on it and releases it. It takes a named
   * key such as `Enter` or `ArrowDown`, one character, or modifiers and a key, such as `Control+A`. An uppercase
   * letter is typed with Shift. On the Playwright driver it takes every key Playwright names, such as `F1`, `Insert`,
   * `KeyA` or `Shift+a`, and `delay`.
   *
   * @example await page.getByLabel('Search').press('Enter')
   */
  press<const K extends string>(key: KeyArgument<K>, options?: PressOptions): Promise<void>
  /**
   * Chooses options in a `<select>` once it is visible, stable, enabled and not covered, with the keyboard, as a person
   * can: it types the start of the option's label, or for a `<select multiple>` moves to each option and toggles it.
   * The page hears the keys and the browser's own `input` and `change` events. A string names an option by its label,
   * `{ value }` by its `value` attribute, and a list chooses exactly those options in a `<select multiple>`.
   *
   * @example await page.getByLabel('Country').select('Canada')
   */
  select(choice: OptionChoice | readonly OptionChoice[], options?: CallOptions): Promise<void>
  /**
   * Chooses options as Playwright's `selectOption` names them, with the keyboard as `select()` does, and resolves with
   * the values of the options chosen. A string names the option whose value or label it is; an object names it by any
   * of `value`, `label` and `index`, each of which must match; a list chooses exactly those options in a
   * `<select multiple>`. A string that names two options, one by its value and one by its label, fails `ambiguous`.
   * Only the Playwright driver takes it.
   *
   * @example const [chosen] = await page.getByLabel('Country').selectOption({ label: 'Canada' })
   */
  selectOption(values: SelectOptionValue | readonly SelectOptionValue[], options?: CallOptions & LeftOutActionOptions): Promise<string[]>
  /**
   * Ticks a checkbox, radio button or switch by clicking it once, unless it is ticked already. A hidden native
   * control is clicked through its label. It fails if the click leaves it unticked, and never clicks again.
   *
   * @example await page.getByRole('checkbox', { name: 'Remember me' }).check()
   */
  check(options?: PositionOptions): Promise<void>
  /**
   * Unticks a checkbox or switch by clicking it once, unless it is unticked already. A radio button is unticked by
   * choosing another one.
   *
   * @example await page.getByLabel('Newsletter').uncheck()
   */
  uncheck(options?: PositionOptions): Promise<void>
  /**
   * Ticks the control when `checked` is true and unticks it when false, as `check()` and `uncheck()` do, with their
   * options. Only the Playwright driver takes it.
   *
   * @example await page.getByLabel('Newsletter').setChecked(false)
   */
  setChecked(checked: boolean, options?: PositionOptions): Promise<void>
  /**
   * Turns the mouse wheel once over the element's centre, by `x` and `y` CSS pixels, once it is visible, stable,
   * enabled and not covered. Every action already brings its element into view: scroll for what the page does on
   * scroll, such as loading more items.
   *
   * @example await page.getByTestId('terms').scroll({ y: 600 })
   */
  scroll(delta: ScrollDelta, options?: CallOptions): Promise<void>
  /**
   * Gives an `<input type="file">` the files, in place of those it held, as a person choosing them in the picker
   * would: the page hears its `input` and `change` events. The input must be there and enabled, and need not be
   * visible. A path is read against the folder of the file that makes the call; an empty list clears the input.
   *
   * @example await page.getByLabel('Attachment').setInputFiles('./fixtures/report.pdf')
   */
  setInputFiles(files: InputFiles, options?: CallOptions): Promise<void>
  /**
   * Drags the element onto the element `target` finds, once both are visible, stable and not covered, in view
   * together: it presses the mouse at the element's centre, moves it through `steps` positions, 5 unless given, to the
   * target's centre, and releases it there. When the page begins an HTML drag, the browser's drag events carry it to
   * the target, so the page's `drop` handler reads its `dataTransfer`.
   *
   * @example await page.getByText('Write release notes').dragTo(page.getByTestId('done-column'))
   */
  dragTo(target: Locator, options?: DragOptions): Promise<void>
  /**
   * Taps the element's centre, or the point `position` names, on an app whose every target has a touch screen.
   * `modifiers` are held through the tap.
   *
   * @example await phone.getByRole('button', { name: 'Save' }).tap()
   */
  readonly tap: Touch extends true ? (options?: PointOptions) => Promise<void> : RetestTypeError<"One of this app's targets has no touch screen. Use click().">
  /**
   * Empties the field, as `fill('')` does, through the same checks.
   *
   * @example await page.getByLabel('Search').clear()
   */
  clear(options?: CallOptions): Promise<void>
  /**
   * Moves the keyboard focus onto the element, once it is visible, enabled and not covered, as a person could. An element
   * that cannot take the focus fails. The Playwright driver's.
   *
   * @example await page.getByLabel('Title').focus()
   */
  focus(options?: CallOptions): Promise<void>
  /**
   * Takes the keyboard focus off the element. The Playwright driver's.
   *
   * @example await page.getByLabel('Title').blur()
   */
  blur(options?: CallOptions): Promise<void>
  /**
   * Scrolls the page until the element is in view, unless it is already, as Playwright's does. The Playwright driver's.
   *
   * @example await page.getByTestId('footer').scrollIntoViewIfNeeded()
   */
  scrollIntoViewIfNeeded(options?: CallOptions): Promise<void>
  /**
   * The element's `textContent`, the text of every node inside it, hidden ones included, once exactly one element
   * matches. Each read below is a look the runner serves and records, with every value Retest knows as a secret hidden;
   * a check of the value it gives is the test's own, and does not count as a check of the page. The Playwright driver's.
   *
   * @example expect(await page.getByTestId('status').textContent()).toBe('Saved')
   */
  textContent(options?: ReadOptions): Promise<string>
  /**
   * The element's `innerText`, its text as the page lays it out, once exactly one element matches.
   *
   * @example const total = await page.getByTestId('total').innerText()
   */
  innerText(options?: ReadOptions): Promise<string>
  /**
   * The value of the `<input>`, `<textarea>` or `<select>` the element is, or that its label names, once exactly one
   * element matches. A secret Retest typed reads as its name, such as `{{password}}`.
   *
   * @example expect(await page.getByLabel('Email').inputValue()).toBe('ada@tasks.example')
   */
  inputValue(options?: ReadOptions): Promise<string>
  /**
   * The value of the element's attribute `name`, or null when it has none, once exactly one element matches.
   *
   * @example const link = await page.getByRole('link', { name: 'Docs' }).getAttribute('href')
   */
  getAttribute(name: string, options?: ReadOptions): Promise<string | null>
  /**
   * How many elements match now. It does not wait.
   *
   * @example expect(await page.getByRole('listitem').count()).toBe(3)
   */
  count(): Promise<number>
  /**
   * Whether the one element that matches now is visible: false when none matches. It does not wait, and several matches fail.
   *
   * @example if (await page.getByText('Cookie settings').isVisible()) await page.getByRole('button', { name: 'Accept' }).click()
   */
  isVisible(options?: ReadOptions): Promise<boolean>
  /** True when the element is hidden, or when nothing matches. It does not wait. Several matches fail. */
  isHidden(options?: ReadOptions): Promise<boolean>
  /** Whether the element is enabled, once exactly one element matches. */
  isEnabled(options?: ReadOptions): Promise<boolean>
  /** Whether the element is disabled, once exactly one element matches. */
  isDisabled(options?: ReadOptions): Promise<boolean>
  /** Whether a person can type into the field, once exactly one element matches. */
  isEditable(options?: ReadOptions): Promise<boolean>
  /** Whether the checkbox, radio button or element with a checkable role is ticked, once exactly one element matches. */
  isChecked(options?: ReadOptions): Promise<boolean>
  /**
   * The element's box in CSS pixels from the top left of the main frame's viewport, or null for an element laid out
   * nowhere, once exactly one element matches.
   *
   * @example const box = await page.getByTestId('banner').boundingBox()
   */
  boundingBox(options?: ReadOptions): Promise<ElementBox | null>
  /**
   * Every match's `textContent`, in document order. It does not wait.
   *
   * @example expect(await page.getByRole('listitem').allTextContents()).toEqual(['Milk', 'Bread'])
   */
  allTextContents(): Promise<string[]>
  /** Every match's `innerText`, in document order. It does not wait. A match that is not an HTML element fails. */
  allInnerTexts(): Promise<string[]>
  /**
   * A locator for each element that matches now, by its place: `nth(0)`, `nth(1)` and so on. It does not wait.
   *
   * @example for (const row of await page.getByRole('row').all()) await expect(row).toBeVisible()
   */
  all(): Promise<Locator<Touch>[]>
  /**
   * Waits until the element is in `state`: `visible` unless given, `attached`, `detached` or `hidden`. Several matches
   * fail at once. The action budget, or its own `{ timeout }`. The Playwright driver's.
   *
   * @example await page.getByTestId('spinner').waitFor({ state: 'hidden' })
   */
  waitFor(options?: WaitForOptions): Promise<void>
}

/**
 * One step of a native locator written as data, as `locator(step)` takes it: the step `getByTestId`, `getByRole`,
 * `getByLabel`, `getByText` or, on Android, `getByPlaceholder` makes, read by that finder's rules, and with `pick` the
 * match `first()`, `last()` or `nth(index)` would keep. CSS steps are for web pages.
 */
export type NativeLocatorStep<Platform extends NativePlatform = NativePlatform> =
  | { readonly by: 'testId'; readonly value: TestIdValue; readonly pick?: NativeStepPick | undefined }
  | ({ readonly by: 'role'; readonly role: AriaRole; readonly name?: string | RegExp | undefined; readonly pick?: NativeStepPick | undefined } & TextOptions)
  | ({ readonly by: 'label' | 'text' | ([Platform] extends ['android'] ? 'placeholder' : never); readonly text: string | RegExp; readonly pick?: NativeStepPick | undefined } & TextOptions)

/** The match a step keeps: the first, the last, or the one at an index from 0, counted from the end when negative. */
export type NativeStepPick = 'first' | 'last' | number

/** Which way a swipe moves across the screen. */
export type SwipeDirection = 'up' | 'down' | 'left' | 'right'

/** Finders scoped to the owned native tree; identifiers are accessibility identifiers. */
interface NativeFinders<Platform extends NativePlatform> {
  getByTestId(id: TestIdValue): NativeLocator<Platform>
  getByRole(role: AriaRole, options?: NativeRoleOptions): NativeLocator<Platform>
  getByLabel(text: string | RegExp, options?: TextOptions): NativeLocator<Platform>
  getByText(text: string | RegExp, options?: TextOptions): NativeLocator<Platform>
  /**
   * Finds an Android field whose placeholder hint is this text, or matches this `RegExp`.
   *
   * @example await phone.getByPlaceholder('Task title').fill('Release checklist')
   */
  readonly getByPlaceholder: Platform extends 'android'
    ? (text: string | RegExp, options?: TextOptions) => NativeLocator<Platform>
    : RetestTypeError<'Retest finds native fields by placeholder on Android only. Find the field by its test id or label.'>
  /**
   * Finds elements by one step written as data, as the finder it names finds them.
   *
   * @example await phone.locator({ by: 'role', role: 'button', name: 'Save', pick: 'last' }).tap()
   */
  locator(step: NativeLocatorStep<Platform>): NativeLocator<Platform>
}

/**
 * A native app's keyboard. `press` works on both platforms. The software keyboard's own controls are an iOS app's,
 * since a macOS app has none; each waits within the action's time.
 */
export interface NativeKeyboard<Platform extends NativePlatform = NativePlatform> extends Keyboard {
  /**
   * Waits for the software keyboard to come up. It presses nothing.
   *
   * @example await phone.keyboard.wait()
   */
  readonly wait: Platform extends 'ios-simulator' ? (options?: CallOptions) => Promise<void> : Platform extends 'android' ? RetestTypeError<"An Android app's keyboard helpers are not built yet."> : RetestTypeError<'A macOS app has no software keyboard.'>
  /**
   * Dismisses the software keyboard by pressing its return key once, after the first-run card about sliding to type
   * when it shows, and waits for the keyboard to go. A keyboard that is not up passes and presses nothing; one whose
   * return key leaves it up fails, and nothing more is pressed.
   *
   * @example await phone.keyboard.dismiss()
   */
  readonly dismiss: Platform extends 'ios-simulator' ? (options?: CallOptions) => Promise<void> : Platform extends 'android' ? RetestTypeError<"An Android app's keyboard helpers are not built yet."> : RetestTypeError<'A macOS app has no software keyboard.'>
  /**
   * Presses Continue once on the keyboard's first-run card about sliding to type, when it shows, and waits for the card
   * to go. Without the card it passes and presses nothing.
   *
   * @example await phone.keyboard.dismissFirstRunCard()
   */
  readonly dismissFirstRunCard: Platform extends 'ios-simulator' ? (options?: CallOptions) => Promise<void> : Platform extends 'android' ? RetestTypeError<"An Android app's keyboard helpers are not built yet."> : RetestTypeError<'A macOS app has no software keyboard.'>
}

/**
 * The alert in front of a native app. An answer presses the one button whose label is exactly this text, once, and
 * waits for the alert to close. With no alert open, or with no button or several carrying the label, it fails and
 * presses nothing.
 */
export interface Alert {
  /**
   * Presses the named button through the alert's accept route on iOS; on macOS it clicks the button.
   *
   * @example await phone.alert.accept('Allow')
   */
  accept(button: string, options?: CallOptions): Promise<void>
  /**
   * Presses the named button through the alert's dismiss route on iOS; on macOS it clicks the button.
   *
   * @example await phone.alert.dismiss('Not Now')
   */
  dismiss(button: string, options?: CallOptions): Promise<void>
}

/** A native app's handle. Web commands are absent; forged commands are refused by the parent. */
export interface NativePage<Platform extends NativePlatform = NativePlatform> extends NativeFinders<Platform> {
  readonly goto: RetestTypeError<'A native app has no address. goto() is for web apps.'>
  readonly keyboard: NativeKeyboard<Platform>
  /** The alert in front of the app. */
  readonly alert: Alert
  scroll(delta: ScrollDelta, options?: CallOptions): Promise<void>
  /**
   * Swipes once from the centre of the app's window: one touch drag a third of the window's extent in the direction.
   *
   * @example await phone.swipe('up')
   */
  readonly swipe: Platform extends 'ios-simulator' ? (direction: SwipeDirection, options?: CallOptions) => Promise<void> : Platform extends 'android' ? RetestTypeError<'A swipe on an Android app is not built yet. Use scroll().'> : RetestTypeError<'A macOS app takes no swipe. Use scroll().'>
}

/** A recipe looked up afresh for each action and check in the owned app's tree. */
export interface NativeLocator<Platform extends NativePlatform = NativePlatform> extends NativeFinders<Platform> {
  first(): NativeLocator<Platform>
  last(): NativeLocator<Platform>
  nth(index: number): NativeLocator<Platform>
  fill(value: string | Secret, options?: CallOptions): Promise<void>
  press<const K extends string>(key: KeyArgument<K>, options?: CallOptions): Promise<void>
  scroll(delta: ScrollDelta, options?: CallOptions): Promise<void>
  /**
   * Swipes once from the element's centre, once it is visible, stable and not covered: one touch drag a third of its
   * extent in the direction.
   *
   * @example await phone.getByTestId('task-list').swipe('left')
   */
  readonly swipe: Platform extends 'ios-simulator' ? (direction: SwipeDirection, options?: CallOptions) => Promise<void> : Platform extends 'android' ? RetestTypeError<'A swipe on an Android app is not built yet. Use scroll().'> : RetestTypeError<'A macOS app takes no swipe. Use scroll().'>
  readonly tap: Platform extends 'ios-simulator' | 'android' ? (options?: CallOptions) => Promise<void> : RetestTypeError<'A macOS app has no touch screen. Use click().'>
  readonly click: Platform extends 'macos' ? (options?: CallOptions) => Promise<void> : Platform extends 'android' ? RetestTypeError<'An Android app takes taps. Use tap().'> : RetestTypeError<'An iOS app takes taps. Use tap().'>
  readonly select: RetestTypeError<"select() is for a web page's <select>. A native app has none.">
  readonly check: RetestTypeError<'check() is for a web page. Tap or click the native control instead.'>
  readonly uncheck: RetestTypeError<'uncheck() is for a web page. Tap or click the native control instead.'>
}

/** An option by its label, as a person reads it, or by its `value` attribute. */
export type OptionChoice = string | { readonly value: string }

/**
 * An option as `selectOption` names it: a string, the option's value or its label, or any of `value`, `label`
 * and `index`, each of which must match.
 */
export type SelectOptionValue = string | { readonly value?: string; readonly label?: string; readonly index?: number }

/** CSS pixels. Positive is right and down. An axis not given is 0. */
export type ScrollDelta = { readonly x?: number | undefined; readonly y?: number | undefined }

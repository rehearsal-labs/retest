import { failure } from '../protocol/failures.ts'
import { leftOutSentence } from '../protocol/left-out.ts'
import { currentScope } from './context.ts'
import { RetestError } from './failure.ts'
import { collectionRoot } from './registry.ts'
import { callerLocation } from './source-location.ts'

// The members of Playwright's API that Retest leaves out on purpose, by the object a test would call them on, so a call
// to one fails by name with what to use instead, never as "x is not a function" (second review, finding 6). The rows
// come from three places: the gaps that stay in phase-d-scope.md (V13), the members behind raw Playwright access in
// SURFACE part 8, and the members `src/playwright/not-yet.ts` names as left out on purpose, and the frame locator's
// choices, left out of 0.6.0 by the orchestrator's decision. Every other member Playwright's page, locator and context
// have that Retest does not build is here too, which tests/unit/api-playwright-members.test.ts reads from Playwright's
// own types to keep true.
//
// Each is a member of the class's prototype that refuses when it is called, or when it is read for a property such as
// `page.mouse`, installed once from this table when the class is defined. The objects are Retest's own classes with
// private fields: a proxy would break those fields and `instanceof`, and stubs written into the classes would put the
// members in Retest's types, where a type check would pass a call that fails when it runs. None of these is in the
// types; the `--playwright` compatibility's types and its guard keep their own wording for them (`isLeftOut`).

/** The objects whose left-out members Retest refuses by name. */
export type LeftOutOwner = 'page' | 'locator' | 'frameLocator' | 'context' | 'download' | 'fileChooser' | 'test' | 'test.describe' | 'test.step'

/** One member Retest leaves out: why, when the reason helps, and what to use instead, when Retest has something. */
export type LeftOutMember = {
  readonly name: string
  readonly read?: true
  readonly why?: string
  readonly instead?: string
}

const pageScript = 'a script in the page could read a typed secret'
const credentials = 'it carries cookies, which are credentials'
const checkInstead = 'Check what the page shows with expect() instead.'
const scripted = 'it sends an event by script, which is not real input (R7)'
const htmlHides = "it hands the test the element's HTML, where what was typed into a field can hide"
const listening = 'Retest hears every dialog, window and file picker itself, and a listener would let one go by unseen (R8)'
const listenInstead = 'Wait for one event with page.waitForEvent().'
const ariaInstead = 'Check what a person sees with expect(), such as toHaveText() or toBeVisible().'
const diagnosticsInstead = "The run keeps the page's console, its errors and its requests in its diagnostics: read them with retest inspect."
const storage = 'it can hold a sign-in token, which is a credential'
const highlight = 'Retest draws nothing on the page it tests'
const inspector = 'Retest runs no inspector'

// Playwright's page shorthands that act on a selector: in Retest each goes through a locator, so the runner finds one
// element before any input goes.
function throughLocator(names: readonly string[]): LeftOutMember[] {
  return names.map((name) => ({ name, instead: `Find the element with a locator, such as page.getByRole(), and call its ${name}().` }))
}

/** Every member Retest leaves out, by the object a test would call it on. */
export const leftOutMembers: Readonly<Record<LeftOutOwner, readonly LeftOutMember[]>> = {
  page: [
    { name: 'evaluate', why: pageScript, instead: checkInstead },
    { name: 'evaluateHandle', why: pageScript, instead: checkInstead },
    { name: 'waitForFunction', why: pageScript, instead: 'Wait for what the page shows with an assertion such as toBeVisible().' },
    { name: 'addInitScript', why: pageScript },
    { name: 'addScriptTag', why: pageScript },
    { name: 'exposeFunction', why: pageScript },
    { name: 'exposeBinding', why: pageScript },
    { name: 'waitForRequest', why: 'requests and responses come with raw access only', instead: 'Wait for what the page shows once the answer arrives.' },
    { name: 'waitForResponse', why: 'requests and responses come with raw access only', instead: 'Wait for what the page shows once the answer arrives.' },
    { name: 'routeWebSocket', why: 'a made-up socket answers from the test, outside the record' },
    { name: 'routeFromHAR', instead: 'Answer each request with page.route().' },
    { name: 'setContent', why: 'a page it writes would stand in for the app (R6)', instead: 'Serve the page from the app and open it with page.goto().' },
    { name: 'request', read: true, why: credentials },
    { name: 'setExtraHTTPHeaders', why: 'headers can carry credentials' },
    { name: 'mouse', read: true, why: 'it presses at a point no element was named for', instead: "Click the element with a locator's click()." },
    { name: 'touchscreen', read: true, why: 'it taps at a point no element was named for', instead: "Tap the element with a locator's tap()." },
    { name: 'addLocatorHandler', why: 'a handler closes what the page opened with no failure (R8)', instead: 'Wait for a dialog with page.dialog() and answer it.' },
    { name: 'removeLocatorHandler', why: 'a handler closes what the page opened with no failure (R8)' },
    { name: 'bringToFront' },
    { name: 'dragAndDrop', instead: "Drag with a locator's dragTo()." },
    { name: 'clock', read: true },
    { name: 'pdf' },
    { name: 'screenshot', instead: 'Compare the page with expect(page).toHaveScreenshot().' },
    { name: 'opener' },
    { name: 'content', why: "it hands the test the page's whole HTML, where what was typed into a field can hide", instead: 'Check what the page shows with toHaveText().' },
    { name: 'emulateMedia', instead: 'Set colorScheme, reducedMotion or forcedColors on the target.' },
    { name: 'frames', instead: 'Open a frame with page.frame(locator).' },
    { name: 'mainFrame', instead: "The page itself is the main frame's: find on it with its own finders." },
    { name: 'workers', instead: checkInstead },
    { name: 'viewportSize', instead: "Set the viewport on the target, change it with page.setViewportSize(), and check the page's layout with expect()." },
    ...throughLocator(['check', 'click', 'dblclick', 'fill', 'focus', 'getAttribute', 'hover', 'innerText', 'inputValue', 'isChecked', 'isEnabled', 'isVisible', 'press', 'selectOption', 'setChecked', 'setInputFiles', 'tap', 'textContent', 'uncheck']),
    { name: 'type', instead: "Use a locator's fill(), or its pressSequentially() to type key by key." },
    { name: 'dispatchEvent', why: scripted, instead: "Act on the element with a locator's click(), press() or fill()." },
    { name: 'innerHTML', why: htmlHides, instead: 'Check what the element shows with toHaveText().' },
    { name: 'isDisabled', instead: 'Check it with expect(locator).toBeDisabled().' },
    { name: 'isEditable', instead: 'Check it with expect(locator).toBeEditable().' },
    { name: 'isHidden', instead: 'Check it with expect(locator).toBeHidden().' },
    { name: 'waitForSelector', instead: 'Wait for the element with expect(locator).toBeVisible(), or with locator.waitFor().' },
    { name: 'waitForNavigation', instead: 'Wait for the address with expect(page).toHaveURL(), or for what the next page shows.' },
    { name: 'addListener', why: listening, instead: listenInstead },
    { name: 'prependListener', why: listening, instead: listenInstead },
    { name: 'removeListener', why: listening, instead: listenInstead },
    { name: 'removeAllListeners', why: listening, instead: listenInstead },
    { name: 'addStyleTag', why: 'a style the test adds changes what the page shows' },
    { name: 'ariaSnapshot', instead: ariaInstead },
    { name: 'ariaSnapshotJSON', instead: ariaInstead },
    { name: 'getByRef', instead: 'Find the element with getByRole() or another finder.' },
    { name: 'consoleMessages', instead: diagnosticsInstead },
    { name: 'clearConsoleMessages', instead: diagnosticsInstead },
    { name: 'pageErrors', instead: diagnosticsInstead },
    { name: 'clearPageErrors', instead: diagnosticsInstead },
    { name: 'requests', why: 'requests and responses come with raw access only', instead: diagnosticsInstead },
    { name: 'localStorage', read: true, why: storage },
    { name: 'sessionStorage', read: true, why: storage },
    { name: 'video', instead: 'Turn recording on in retest.config.ts, and Retest keeps a video of each test.' },
    { name: 'screencast', read: true, instead: 'Turn recording on in retest.config.ts, and Retest keeps a video of each test.' },
    { name: 'hideHighlight', why: highlight },
    { name: 'pause', why: inspector },
    { name: 'pickLocator', why: inspector, instead: 'Name the element by its role, label or test id.' },
    { name: 'cancelPickLocator', why: inspector },
    { name: 'isClosed' },
    { name: 'coverage', read: true },
    { name: 'requestGC' },
    { name: 'webmcp', read: true },
  ],
  locator: [
    { name: 'evaluate', why: pageScript, instead: 'Check the element with expect() instead.' },
    { name: 'evaluateAll', why: pageScript, instead: 'Check the elements with expect() instead.' },
    { name: 'evaluateHandle', why: pageScript },
    { name: 'elementHandle', why: 'a handle acts on the element outside the record', instead: 'Act through the locator itself.' },
    { name: 'elementHandles', why: 'a handle acts on the element outside the record', instead: 'Act through the locator itself.' },
    { name: 'highlight', why: 'Retest draws nothing on the page it tests' },
    { name: 'screenshot' },
    { name: 'ariaSnapshot', instead: 'Check what a person sees with expect(), such as toHaveText() or toBeVisible().' },
    { name: 'selectText', why: 'it selects the text by script', instead: 'Press the keys that select all in the field.' },
    { name: 'type', instead: 'Use fill(), or pressSequentially() to type key by key.' },
    { name: 'allInnerTexts', instead: 'Read the texts with allTextContents(), or check them with toHaveText([...]).' },
    { name: 'ariaSnapshotJSON', instead: ariaInstead },
    { name: 'contentFrame', instead: 'Open the frame with page.frame(locator).' },
    { name: 'describe', instead: 'Name the steps around the action with test.step().' },
    { name: 'description' },
    { name: 'dispatchEvent', why: scripted, instead: 'Act on the element with click(), press() or fill().' },
    { name: 'drop', why: 'it sends the drag and drop events by script, which is not real input (R7)', instead: 'Drag an element with dragTo(), or give files to an input with setInputFiles().' },
    { name: 'hideHighlight', why: highlight },
    { name: 'innerHTML', why: htmlHides, instead: 'Check what the element shows with toHaveText().' },
    { name: 'isDisabled', instead: 'Check it with expect(locator).toBeDisabled(), or read isEnabled().' },
    { name: 'isEditable', instead: 'Check it with expect(locator).toBeEditable().' },
    { name: 'isHidden', instead: 'Check it with expect(locator).toBeHidden(), or read isVisible().' },
    { name: 'normalize', instead: 'Name the element by its role, label or test id.' },
    { name: 'page', instead: 'Use the page the test was given.' },
    { name: 'visible', instead: 'Keep the visible matches with filter({ visible: true }).' },
    { name: 'waitForFunction', why: pageScript, instead: 'Wait for what the element shows with an assertion such as toBeVisible().' },
    { name: 'within', instead: 'Find inside the outer element with its own finders, as in row.getByRole().' },
  ],
  // A frame locator names one frame: its selector chooses it, and its element has a locator of its own.
  frameLocator: [
    { name: 'first', instead: "Name the one frame in the selector, as in page.frameLocator('iframe[title=\"Payment\"]')." },
    { name: 'last', instead: "Name the one frame in the selector, as in page.frameLocator('iframe[title=\"Payment\"]')." },
    { name: 'nth', instead: "Name the one frame in the selector, as in page.frameLocator('iframe[title=\"Payment\"]')." },
    { name: 'owner', instead: "Find the frame's element with a locator of its own, as in page.locator('iframe[title=\"Payment\"]')." },
  ],
  context: [
    { name: 'pages' },
    { name: 'request', read: true, why: credentials },
    { name: 'cookies', why: 'cookies are credentials' },
    { name: 'addCookies', why: 'cookies are credentials' },
    { name: 'clearCookies', why: 'cookies are credentials' },
    { name: 'setExtraHTTPHeaders', why: 'headers can carry credentials' },
    { name: 'grantPermissions' },
    { name: 'clearPermissions' },
    { name: 'routeFromHAR', instead: 'Answer each request with context().route().' },
    { name: 'routeWebSocket', why: 'a made-up socket answers from the test, outside the record' },
    { name: 'addInitScript', why: pageScript },
    { name: 'exposeFunction', why: pageScript },
    { name: 'exposeBinding', why: pageScript },
    { name: 'on', why: listening, instead: listenInstead },
    { name: 'once', why: listening, instead: listenInstead },
    { name: 'off', why: listening, instead: listenInstead },
    { name: 'addListener', why: listening, instead: listenInstead },
    { name: 'prependListener', why: listening, instead: listenInstead },
    { name: 'removeListener', why: listening, instead: listenInstead },
    { name: 'removeAllListeners', why: listening, instead: listenInstead },
    { name: 'waitForEvent', instead: 'Wait for one event of the page with page.waitForEvent().' },
    { name: 'newPage', instead: 'Give the test a second app in retest.config.ts, or wait for a window the page opens with page.popup().' },
    { name: 'close', instead: 'Retest closes the context when the test ends.' },
    { name: 'isClosed' },
    { name: 'browser', why: 'the browser holds the pages of other tests' },
    { name: 'backgroundPages' },
    { name: 'serviceWorkers' },
    { name: 'clock', read: true },
    { name: 'credentials', read: true, why: 'passkeys are credentials' },
    { name: 'debugger', read: true, why: inspector },
    { name: 'newCDPSession', why: "a session of the browser's own protocol acts outside the record" },
    { name: 'setDefaultTimeout', instead: 'Set it on the page with page.setDefaultTimeout().' },
    { name: 'setDefaultNavigationTimeout', instead: 'Set it on the page with page.setDefaultNavigationTimeout().' },
    { name: 'setGeolocation', instead: 'Set geolocation on the target in retest.config.ts.' },
    { name: 'setHTTPCredentials', instead: 'Set httpCredentials on the target in retest.config.ts.' },
    { name: 'setOffline', instead: 'Set offline on the target in retest.config.ts.' },
    { name: 'storageState', why: 'it holds cookies and tokens, which are credentials', instead: 'Save a sign-in with test.setup(), which tests then start from.' },
    { name: 'setStorageState', why: 'it holds cookies and tokens, which are credentials', instead: 'Save a sign-in with test.setup(), which tests then start from.' },
    { name: 'tracing', read: true, why: 'a trace records what was typed into every field' },
  ],
  // C-030: the rarer members of a download and a file picker. Retest's own have `suggestedFilename` and `multiple` as
  // properties, `path()`, `saveAs()` and `setFiles()`.
  download: [
    { name: 'url' },
    { name: 'failure' },
    { name: 'cancel' },
    { name: 'createReadStream', instead: 'Read the saved file at download.path().' },
    { name: 'delete' },
    { name: 'page' },
  ],
  fileChooser: [{ name: 'element' }, { name: 'page' }, { name: 'isMultiple', instead: 'Read chooser.multiple.' }],
  // Raw access gives Playwright's page, not Playwright Test's runner, so these say what to write instead and nothing of
  // raw access.
  test: [
    { name: 'beforeAll', instead: 'Set up in test.beforeEach(), or in a test.setup() the tests depend on.' },
    { name: 'afterAll', instead: 'Clean up in test.afterEach().' },
    { name: 'extend', instead: 'Share what tests need through test.beforeEach() or a function of your own.' },
    { name: 'use', instead: 'Set it in retest.config.ts.' },
    { name: 'fixme', instead: 'Skip the test with test.skip().' },
    { name: 'fail' },
    { name: 'slow' },
    { name: 'info' },
  ],
  'test.describe': [{ name: 'configure' }],
  'test.step': [{ name: 'skip', instead: 'Leave the step out, or skip the test with test.skip().' }],
}

const rawOwners: ReadonlySet<LeftOutOwner> = new Set(['page', 'locator', 'frameLocator', 'context', 'download', 'fileChooser'])

/**
 * What a left-out member's refusal says: that it is not in Retest, why when the reason helps, what to use instead, and
 * for a member of the page, a locator, a frame locator or the context, the sentence that turns raw access on.
 *
 * @example leftOutMessage('page', { name: 'dragAndDrop', instead: "Drag with a locator's dragTo()." })
 * // "page.dragAndDrop() is not in Retest. Drag with a locator's dragTo(). Raw Playwright access has page.dragAndDrop(): …"
 */
export function leftOutMessage(owner: LeftOutOwner, member: LeftOutMember): string {
  return leftOutSentence({ what: `${owner}.${member.name}${member.read === true ? '' : '()'}`, why: member.why, instead: member.instead, raw: rawOwners.has(owner) })
}

// A refusal inside a test is the test's failure at the line that made it; while a file loads, at its caller.
function refusal(owner: LeftOutOwner, member: LeftOutMember): RetestError {
  return refusalOf(leftOutMessage(owner, member), `${owner}.${member.name}`)
}

function refusalOf(message: string, named: string): RetestError {
  const details = { member: named }
  const run = currentScope()?.run
  if (run !== undefined) return run.fail({ ...failure('unsupported', message, run.location()), details })
  const root = collectionRoot()
  return new RetestError({ ...failure('unsupported', message, root === undefined ? undefined : callerLocation(root)), details })
}

/** An option of one of Retest's members that Playwright has and Retest leaves out, and what to do instead. */
export type LeftOutOption = {
  readonly member: string
  readonly option: string
  /** How the call is written when it is not `member({ option })`. */
  readonly form?: string
  readonly instead?: string
  readonly raw: boolean
}

const fromCentre = "Retest presses at the element's centre and drops at the target's centre."
const frameByElement = "Open the frame by its element, as in page.frame(page.locator('iframe[name=\"payment\"]'))."

/**
 * Every option Retest leaves out of a member it has: C-034's `runBeforeUnload`, C-028's drag positions and `trial`,
 * C-136's `test.step` options, and C-167's `page.frame({ name, url })`. Raw access gives Playwright's page, so the step's
 * options, which belong to Playwright's test runner, say nothing of it.
 */
export const leftOutOptions: readonly LeftOutOption[] = [
  { member: 'page.close', option: 'runBeforeUnload', instead: "Retest's close() runs the page's beforeunload handlers first, as a person closing it would. Leave the option out.", raw: true },
  { member: 'locator.dragTo', option: 'sourcePosition', instead: fromCentre, raw: true },
  { member: 'locator.dragTo', option: 'targetPosition', instead: fromCentre, raw: true },
  { member: 'locator.dragTo', option: 'trial', instead: 'Check the element with expect() instead.', raw: true },
  { member: 'test.step', option: 'timeout', form: 'test.step(name, body, { timeout })', instead: 'Leave the option out: the step has the time its test has left.', raw: false },
  { member: 'test.step', option: 'box', form: 'test.step(name, body, { box })', instead: 'Leave the option out.', raw: false },
  { member: 'page.frame', option: 'name', instead: frameByElement, raw: true },
  { member: 'page.frame', option: 'url', instead: frameByElement, raw: true },
  // The frame's name given as a string, as Playwright's page.frame('payment') takes it; found by its form, after the
  // object's entries, so an object's name is named as the object it is.
  { member: 'page.frame', option: 'name', form: 'page.frame(name)', instead: frameByElement, raw: true },
]

/**
 * What a left-out option's refusal says, in the words of a left-out member's, ending with the raw access sentence.
 *
 * @example leftOutOptionMessage(leftOutOptions[0]) // "page.close({ runBeforeUnload }) is not in Retest. Leave the option out. Raw Playwright access has …"
 */
export function leftOutOptionMessage(entry: LeftOutOption): string {
  return leftOutSentence({ what: optionCall(entry), instead: entry.instead, raw: entry.raw })
}

function optionCall(entry: LeftOutOption): string {
  return entry.form ?? `${entry.member}({ ${entry.option} })`
}

/**
 * The refusal for the first option of `member`'s options Retest leaves out, or undefined when it holds none. Any value
 * is refused, so a test says what it means without it.
 *
 * @example leftOutOptionIn('page.close', { runBeforeUnload: true })?.failure.class // 'unsupported'
 */
export function leftOutOptionIn(member: string, options: unknown): RetestError | undefined {
  if (typeof options !== 'object' || options === null) return undefined
  const entry = leftOutOptions.find((each) => each.member === member && each.option in options)
  return entry === undefined ? undefined : refusalOf(leftOutOptionMessage(entry), optionCall(entry))
}

/**
 * The refusal of a left-out call by the form it is written in, as `page.frame(name)` for a frame's name given as a
 * string.
 *
 * @example leftOutForm('page.frame(name)').failure.class // 'unsupported'
 */
export function leftOutForm(form: string): RetestError {
  const entry = leftOutOptions.find((each) => each.form === form)
  if (entry === undefined) throw new Error(`No left-out call is written ${form}.`)
  return refusalOf(leftOutOptionMessage(entry), form)
}

const installed = new WeakMap<object, Set<string>>()

/**
 * Gives `target`, a class's prototype or the test object, a refusing member for each member of `owner`'s that it does
 * not already have: a method that refuses when it is called, or a property that refuses when it is read. None is
 * enumerable, so nothing that walks an object's own keys meets one.
 *
 * @example refuseLeftOut(AppPage.prototype, 'page')
 */
export function refuseLeftOut(target: object, owner: LeftOutOwner): void {
  const names = installed.get(target) ?? new Set<string>()
  for (const member of leftOutMembers[owner]) {
    if (member.name in target) continue
    const refuse = (): never => {
      throw refusal(owner, member)
    }
    Object.defineProperty(refuse, 'name', { value: member.name })
    Object.defineProperty(target, member.name, member.read === true ? { get: refuse, configurable: true, enumerable: false } : { value: refuse, configurable: true, enumerable: false, writable: false })
    names.add(member.name)
  }
  installed.set(target, names)
}

/**
 * Whether `name` on `target` is a member Retest leaves out and refuses by name, on the object or its prototypes. The
 * `--playwright` compatibility reads it to keep its own wording for such a member.
 */
export function isLeftOut(target: object, name: string): boolean {
  for (let holder: object | null = target; holder !== null; holder = Object.getPrototypeOf(holder)) {
    if (installed.get(holder)?.has(name) === true) return true
  }
  return false
}

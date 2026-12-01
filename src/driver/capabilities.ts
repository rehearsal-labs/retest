import type { NativeKind, NewPageOptions, WebEngine } from '../browser/contract.ts'
import type { PageCommand } from '../protocol/commands.ts'
import type { PointerOptions } from '../protocol/pointer.ts'
import { needsEveryKey } from '../protocol/press-keys.ts'
import type { NotEnforced } from '../protocol/execution.ts'
import type { Failure, FailureDetail } from '../protocol/failures.ts'
import type { LocatorRecipe } from '../protocol/locator.ts'
import { commandLocators } from '../protocol/commands.ts'
import { newerFinder } from '../protocol/locator.ts'

// The driver contract's capabilities (SURFACE.md part 5, "What a driver declares"). A driver exports the list of what it
// has, and the runner reads that list before it calls: a call to a capability the driver did not declare never reaches
// the driver, and fails with the one error, `notSupported`. A driver that declares a capability and cannot do it for
// one element or one case says so with the same error. One list serves the runner, the test API's types and the
// agent's door.

/** Every capability a driver may declare, by group, as SURFACE.md part 5 names them. */
export const capabilityGroups = {
  actions: ['click', 'doubleClick', 'clickAt', 'tap', 'longPress', 'hover', 'fill', 'press', 'holdKeys', 'typeKeys', 'selectOption', 'check', 'scroll', 'swipe', 'dragTo', 'setInputFiles', 'focus'],
  navigation: ['navigate', 'address', 'title', 'loadStates', 'referer'],
  finding: ['locatorForms'],
  pageOpens: ['dialogs', 'filePicker', 'downloads', 'windows', 'popupBlocker', 'frames', 'shadowRoots'],
  network: ['routes', 'proxy', 'consoleRecords', 'networkRecords'],
  environment: ['emulation', 'touch', 'mobileLayout', 'savedState', 'clock'],
  secrets: ['secretFill', 'secretFieldMask', 'keyGuard'],
  capture: ['elementPicture', 'fullPagePicture', 'maskedPicture', 'stillPicture', 'cssScalePicture', 'pdf', 'liveFrames', 'layout', 'pageTree', 'elementIdentity', 'elementReads'],
  apps: ['install', 'launch', 'reset', 'alerts', 'keyboard'],
  raw: ['raw'],
} as const

/** A group of capabilities, such as `actions` or `pageOpens`. */
export type CapabilityGroup = keyof typeof capabilityGroups

/** A capability the contract names. */
export type NamedCapability = (typeof capabilityGroups)[CapabilityGroup][number]

/** Something only one platform has, added as a named step that shows in the record: `extra.<name>`. */
export type ExtraCapability = `extra.${string}`

/** A capability a driver may declare. */
export type Capability = NamedCapability | ExtraCapability

/** Every named capability, in the order part 5 lists them. */
export const capabilityNames: readonly NamedCapability[] = Object.values(capabilityGroups).flat()

/**
 * Whether a text names a capability: one the contract names, or `extra.` and a name.
 *
 * @example isCapability('swipe') // true
 */
export function isCapability(text: string): text is Capability {
  return capabilityNames.some((name) => name === text) || /^extra\.[A-Za-z][A-Za-z0-9]*$/.test(text)
}

/** The drivers that declare capabilities: Retest's own web drivers, the Playwright driver, and the native drivers. */
export type DriverId = 'retest' | 'playwright' | 'webdriveragent' | 'mac2' | 'agent-device'

/** What a driver drives: a web engine, an Electron app, or a kind of native app. */
export type Driven = WebEngine | 'electron' | NativeKind

/** What a driver says of a capability it lacks, in place of the list's own words: why it cannot, and what to do instead. */
export type CapabilityAdvice = { readonly cannot?: string; readonly instead?: string }

/**
 * A driver as the one error names it: its id, what it drives, the subject of the error's second sentence, such as
 * "The Playwright driver on Firefox", and its own words for capabilities it lacks, where it knows better than the list.
 */
export type DriverIdentity = {
  readonly driver: DriverId
  readonly drives: Driven
  readonly who: string
  readonly advice?: Readonly<Partial<Record<Capability, CapabilityAdvice>>>
  /**
   * The parts of R7 and R8 the driver enforces in its own code although it lacks the capability the part stands on,
   * such as Retest's own Firefox driver, which fails the action on a dialog it cannot hand to a test.
   */
  readonly enforcesInOwnCode?: readonly NotEnforced['part'][]
}

/** What a driver declares: who it is, and the capabilities it has. */
export type DriverDeclaration = DriverIdentity & { readonly capabilities: ReadonlySet<Capability> }

/**
 * A driver's declaration from who it is and the capabilities it has.
 *
 * @example declareDriver({ driver: 'playwright', drives: 'firefox', who: 'The Playwright driver on Firefox' }, ['click', 'fill']).capabilities.has('swipe') // false
 */
export function declareDriver(identity: DriverIdentity, capabilities: readonly Capability[]): DriverDeclaration {
  const { driver, drives, who, advice, enforcesInOwnCode } = identity
  const own = enforcesInOwnCode === undefined ? {} : { enforcesInOwnCode }
  return Object.freeze({ driver, drives, who, ...(advice === undefined ? {} : { advice }), ...own, capabilities: new Set(capabilities) })
}

/** Whether a driver declared a capability. */
export function declares(declaration: DriverDeclaration, capability: Capability): boolean {
  return declaration.capabilities.has(capability)
}

/** What a call cannot have from a driver, for the one error. */
export type NotSupported = {
  /** The capability the call needs. */
  readonly capability: Capability
  /** What the driver cannot do, when it is narrower than the capability, such as "fill a date field with keys". */
  readonly cannot?: string
  /** What to do instead, in place of the capability's own advice. */
  readonly instead?: string
  /** Facts the failure carries beside the capability and the driver, such as the element. */
  readonly details?: Readonly<Record<string, FailureDetail>>
}

/**
 * The one error for a capability a driver lacks: `unsupported`, with the capability's name and the driver's in its
 * details, and three lines: what is not supported, who cannot, and what to do instead. Nothing was sent.
 *
 * @example notSupported(playwrightOnFirefox, { capability: 'swipe' }).message // 'Not supported: swipe\nThe Playwright driver on Firefox cannot swipe.\nUse scroll(), or run this test on a phone target.'
 */
export function notSupported(driver: DriverIdentity, unsupported: NotSupported): Failure {
  const { capability } = unsupported
  const words = wordsOf(capability)
  const own = driver.advice?.[capability]
  const cannot = unsupported.cannot ?? own?.cannot ?? words.cannot
  const instead = unsupported.instead ?? own?.instead ?? words.instead ?? `Run this test on a target whose driver can ${words.cannot}.`
  return {
    class: 'unsupported',
    message: `Not supported: ${capability}\n${driver.who} cannot ${cannot}.\n${instead}`,
    details: { ...unsupported.details, capability, driver: driver.driver, drives: driver.drives, inputSent: false },
  }
}

/**
 * The one error for the first of `needed` the driver did not declare, or undefined when it declared them all.
 *
 * @example undeclared(nativeDeclaration, ['frames'])?.details?.capability // 'frames'
 */
export function undeclared(declaration: DriverDeclaration, needed: readonly Capability[]): Failure | undefined {
  const missing = needed.find((capability) => !declaration.capabilities.has(capability))
  return missing === undefined ? undefined : notSupported(declaration, { capability: missing })
}

/**
 * The one error for a locator that uses a form a driver without `locatorForms` does not find, such as `filter()` or
 * XPath, naming the member that needs it (lane D1); undefined when the driver declared it, or no locator uses one.
 *
 * @example locatorFormUndeclared(retestChromiumCapabilities, [{ by: 'altText', text: 'Logo' }])?.message // "Not supported: locatorForms\nRetest's own Chromium driver cannot find with getByAltText().\n…"
 */
export function locatorFormUndeclared(declaration: DriverDeclaration, locators: readonly LocatorRecipe[]): Failure | undefined {
  if (declaration.capabilities.has('locatorForms')) return undefined
  for (const locator of locators) {
    const member = newerFinder(locator)
    if (member !== undefined) return notSupported(declaration, { capability: 'locatorForms', cannot: `find with ${member}`, details: { finder: member } })
  }
  return undefined
}

/** Whether a failure is the one error, for a capability. */
export function isNotSupported(failure: Failure): boolean {
  const capability = failure.details?.['capability']
  return failure.class === 'unsupported' && typeof capability === 'string' && typeof failure.details?.['driver'] === 'string'
}

/**
 * The capabilities a page command needs from the driver, the commands every driver must take needing none: a look, and
 * a picture of the whole screen. A command whose locator is inside a frame also needs `frames`, and a fill of a secret or
 * an inbox's code `secretFill`. A navigation that waits for a load state other than `load` needs `loadStates`, one that
 * sends a `Referer` needs `referer`, and a look that reads facts for a read of the test's needs `elementReads` (lane D6).
 *
 * @example commandCapabilities({ kind: 'dragTo', locator: card, target: column }) // ['dragTo']
 */
export function commandCapabilities(command: PageCommand): readonly Capability[] {
  const own = ownCapabilities(command)
  const locators = commandLocators(command)
  const framed = locators.some((locator) => locator.frame !== undefined && locator.frame.length > 0)
  const forms = locators.some((locator) => newerFinder(locator) !== undefined)
  return [...own, ...(framed ? ['frames' as const] : []), ...(forms ? ['locatorForms' as const] : [])]
}

function ownCapabilities(command: PageCommand): readonly Capability[] {
  switch (command.kind) {
    case 'goto':
    case 'reload':
    case 'goBack':
    case 'goForward':
      return ['navigate', ...navigationOptions(command)]
    case 'fill': {
      // Lane D3: typed key by key, as pressSequentially types it (C-023), with a wait before each release.
      const needs: readonly (readonly [boolean, Capability])[] = [
        [typeof command.value !== 'string', 'secretFill'],
        [command.sequentially === true, 'typeKeys'],
        [command.delay !== undefined, inputDelayCapability],
      ]
      return ['fill', ...needs.filter(([needed]) => needed).map(([, capability]) => capability)]
    }
    case 'clear':
      return ['fill']
    case 'focus':
    case 'blur':
      return ['focus']
    case 'scrollIntoView':
      return ['scroll']
    case 'observeLoadState':
      return ['loadStates']
    case 'click':
    case 'tap':
    case 'hover':
      return [command.kind, ...pointerCapabilities(command)]
    case 'press': {
      // Lane D3: every key Playwright names (C-022), a key held down or let up and text typed on the page's keyboard
      // (C-023), and a wait before each release.
      const needs: readonly (readonly [boolean, Capability])[] = [
        [command.typed === undefined && needsEveryKey(command.key), everyKeyCapability],
        [command.stroke !== undefined, 'holdKeys'],
        [command.typed !== undefined, 'typeKeys'],
        [command.delay !== undefined, inputDelayCapability],
      ]
      return ['press', ...needs.filter(([needed]) => needed).map(([, capability]) => capability)]
    }
    case 'scroll':
    case 'dragTo':
    case 'swipe':
    case 'setInputFiles':
      return [command.kind]
    case 'select':
      // Lane D3: Playwright's forms of selectOption and the values it chose (C-020).
      return command.method === 'selectOption' ? ['selectOption', selectOptionFormsCapability] : ['selectOption']
    case 'check':
    case 'uncheck': {
      // Lane D3: setChecked() is a member of its own, which only a driver that declares it takes (C-018).
      const setChecked: readonly Capability[] = command.method === 'setChecked' ? [setCheckedCapability] : []
      return ['check', ...pointerCapabilities(command), ...setChecked]
    }
    case 'setChooserFiles':
      return ['filePicker']
    case 'nativeKeyboard':
      return ['keyboard']
    case 'nativeAlert':
      return ['alerts']
    case 'close':
      return ['windows']
    case 'observe':
      return command.facts === undefined ? [] : ['elementReads']
    case 'observePage':
      return ['address', 'title']
    case 'observeLayout':
      return ['layout']
    case 'setViewportSize':
      return ['emulation']
    case 'observeScreenshot':
      return pictureCapabilities(command)
  }
}

// What a navigation's options need beyond opening the address: a load state other than `load`, which every driver waits
// for, and a `Referer` of the test's own.
function navigationOptions(command: Extract<PageCommand, { kind: 'goto' | 'reload' | 'goBack' | 'goForward' }>): Capability[] {
  const waits: Capability[] = command.waitUntil === undefined || command.waitUntil === 'load' ? [] : ['loadStates']
  return command.kind === 'goto' && command.referer !== undefined ? [...waits, 'referer'] : waits
}

// What a picture for a comparison needs beyond the viewport (lane D7, C-061): one element, masks painted over it,
// animations stopped or the caret hidden, and CSS scale. An option that asks what every driver's picture already is
// (`animations: 'allow'`, `caret: 'initial'`, `scale: 'device'`) needs nothing.
function pictureCapabilities(command: Extract<PageCommand, { kind: 'observeScreenshot' }>): NamedCapability[] {
  const needs: NamedCapability[] = []
  if (command.locator !== undefined) needs.push('elementPicture')
  if (command.mask !== undefined && command.mask.length > 0) needs.push('maskedPicture')
  if (command.animations === 'disabled' || command.caret === 'hide') needs.push('stillPicture')
  if (command.scale === 'css') needs.push('cssScalePicture')
  return needs
}

/**
 * What a pointer action's options need beyond the action (C-017, C-024, C-025): two or three presses in a row a double
 * click, a point of the element a click at a point, and a button other than the left, modifiers held through the press
 * or a delay before the release each an extra of the drivers that have it.
 *
 * @example pointerCapabilities({ clickCount: 2, position: { x: 4, y: 2 } }) // ['doubleClick', 'clickAt']
 */
export function pointerCapabilities(options: PointerOptions): readonly Capability[] {
  const { clickCount, position, button, modifiers, delay } = options
  const needs: readonly (readonly [boolean, Capability])[] = [
    [clickCount !== undefined && clickCount > 1, 'doubleClick'],
    [position !== undefined, 'clickAt'],
    [button !== undefined && button !== 'left', mouseButtonCapability],
    [modifiers !== undefined && modifiers.length > 0, clickModifiersCapability],
    [delay !== undefined, inputDelayCapability],
  ]
  return needs.filter(([needed]) => needed).map(([, capability]) => capability)
}

/** A press of the right or the middle mouse button. */
export const mouseButtonCapability = 'extra.mouseButton'

/** Keys such as Shift held down through a pointer action. */
export const clickModifiersCapability = 'extra.clickModifiers'

/** A wait between each press and its release, of a mouse button or a key. */
export const inputDelayCapability = 'extra.inputDelay'

/** A tick or an untick written as `setChecked(checked)`, as Playwright writes it (C-018). */
export const setCheckedCapability = 'extra.setChecked'

/** Options chosen by Playwright's forms of `selectOption`, with the values chosen in the answer (C-020). */
export const selectOptionFormsCapability = 'extra.selectOptionForms'

/** Every key Playwright's keyboard names, as `F1`, `Insert`, `KeyA` or `Shift+a`, beyond the named keys of every driver (C-022). */
export const everyKeyCapability = 'extra.everyKey'

/**
 * The capabilities opening a page with these options needs from the browser's driver: an emulated screen, a touch
 * screen, a phone's layout, a proxy and a saved state, each only when the options ask for it.
 *
 * @example openingCapabilities({ emulation: { viewport: { width: 412, height: 915 }, deviceScaleFactor: 2.6, touch: true, isMobile: true } }) // ['emulation', 'touch', 'mobileLayout']
 */
export function openingCapabilities(options: NewPageOptions): readonly Capability[] {
  const { emulation, proxy, storageState } = options
  const screen: readonly Capability[] = emulation === undefined ? [] : ['emulation', ...(emulation.touch ? ['touch' as const] : []), ...(emulation.isMobile ? ['mobileLayout' as const] : [])]
  return [...screen, ...(proxy === undefined ? [] : ['proxy' as const]), ...(storageState === undefined ? [] : ['savedState' as const])]
}

/** A part of R7 or R8 and the capability it stands on, as an execution record names it. */
export type RulePart = NotEnforced & { readonly capability: NamedCapability }

// The capabilities the parts of R7 and R8 stand on (SURFACE.md part 5). A web page's dialogs, file pickers, windows and
// keys stand on four; a native app has none of them, and R8's dialog part stands on its alerts, while its drivers keep
// the rest of R7 and R8 in their own code this round. A driver that lacks the capability cannot enforce that part.
const webParts: readonly RulePart[] = [
  { rule: 'R8', part: 'dialog', capability: 'dialogs' },
  { rule: 'R8', part: 'file-picker', capability: 'filePicker' },
  { rule: 'R8', part: 'window', capability: 'popupBlocker' },
  { rule: 'R7', part: 'key', capability: 'keyGuard' },
]
const nativeParts: readonly RulePart[] = [{ rule: 'R8', part: 'dialog', capability: 'alerts' }]
const nativeKinds: ReadonlySet<Driven> = new Set<NativeKind>(['ios-simulator', 'macos', 'android'])

/**
 * The parts of R7 and R8 a driver does not enforce, because it lacks the capability each stands on and does not
 * enforce the part in its own code, so the session's record can name them. R8's window part does not apply to an
 * Electron app, which opens its own windows as a matter of course (DECISIONS.md D104). Empty for a driver that
 * enforces every part.
 *
 * @example unenforcedRuleParts(agentDeviceOnAndroid) // [{ rule: 'R8', part: 'dialog', capability: 'alerts' }]
 */
export function unenforcedRuleParts(declaration: DriverDeclaration): RulePart[] {
  const parts = nativeKinds.has(declaration.drives) ? nativeParts : webParts
  return parts.filter(({ part, capability }) => {
    if (declaration.capabilities.has(capability) || declaration.enforcesInOwnCode?.includes(part) === true) return false
    return !(part === 'window' && declaration.drives === 'electron')
  }).map((part) => ({ ...part }))
}

/**
 * A driver named inside a sentence rather than at its start.
 *
 * @example driverInSentence(playwrightOnFirefox) // 'the Playwright driver on Firefox'
 */
export function driverInSentence(driver: DriverIdentity): string {
  return driver.who.startsWith('The ') ? `the ${driver.who.slice(4)}` : driver.who
}

type Words = { readonly cannot: string; readonly instead?: string }

// What a driver that lacks each capability cannot do, as the error's second sentence ends, and what to do instead
// when there is a way the test can take. Without advice, the error says to run the test on a target that can.
const capabilityWords: Readonly<Record<NamedCapability, Words>> = {
  click: { cannot: 'click', instead: 'Use tap() on a phone or tablet.' },
  doubleClick: { cannot: 'double-click' },
  clickAt: { cannot: 'click at a point of an element' },
  tap: { cannot: 'tap', instead: 'Use click() on a desktop page or app.' },
  longPress: { cannot: 'press and hold' },
  hover: { cannot: 'hover' },
  fill: { cannot: 'fill a field' },
  press: { cannot: 'press keys' },
  holdKeys: { cannot: 'hold keys down' },
  typeKeys: { cannot: 'type text key by key' },
  selectOption: { cannot: 'choose an option' },
  check: { cannot: 'tick a box' },
  scroll: { cannot: 'scroll' },
  swipe: { cannot: 'swipe', instead: 'Use scroll(), or run this test on a phone target.' },
  dragTo: { cannot: 'drag' },
  setInputFiles: { cannot: 'give a file input files' },
  focus: { cannot: 'move the focus', instead: 'Click the element, or run this test with RETEST_DRIVER=playwright.' },
  navigate: { cannot: 'open an address' },
  address: { cannot: "read the page's address" },
  title: { cannot: "read the page's title" },
  loadStates: { cannot: 'wait for a load state of the page other than load', instead: 'Wait for what the page shows with expect(), or run this test with RETEST_DRIVER=playwright.' },
  referer: { cannot: "send a Referer of the test's own", instead: 'Leave out referer, or run this test with RETEST_DRIVER=playwright.' },
  locatorForms: {
    cannot: "find with Playwright's locator forms: XPath, filter(), and(), or(), getByAltText(), getByTitle(), getByRole()'s states and description, a choice after a choice, a RegExp in getByTestId() or a testIdAttribute",
    instead: 'Run this test on the Playwright driver: set RETEST_DRIVER=playwright.',
  },
  dialogs: { cannot: 'hand a test its dialogs' },
  filePicker: { cannot: 'catch a file picker', instead: 'Give the files to the file input with setInputFiles().' },
  downloads: { cannot: 'save downloads' },
  windows: { cannot: 'hand a test the windows its page opens' },
  popupBlocker: { cannot: 'block a window the page opens by itself' },
  frames: { cannot: 'reach inside a frame' },
  shadowRoots: { cannot: 'look inside a shadow root' },
  routes: { cannot: "answer a page's requests with routes", instead: 'Run this test against a server that answers as the test needs.' },
  proxy: { cannot: 'send a page through a proxy', instead: 'Leave out the proxy for this target.' },
  consoleRecords: { cannot: "record the page's console" },
  networkRecords: { cannot: "record the page's requests" },
  emulation: { cannot: 'emulate a screen', instead: 'Give this target a viewport alone.' },
  touch: { cannot: 'emulate a touch screen', instead: 'Give this target a screen with touch false, and use click().' },
  mobileLayout: { cannot: 'lay a page out as a phone does', instead: 'Give this target a screen with isMobile false.' },
  savedState: { cannot: 'save or restore a sign-in state' },
  clock: { cannot: 'set the clock' },
  secretFill: { cannot: 'type a secret', instead: 'Fill the field with text that is not a secret, or run this test on a target that types secrets.' },
  secretFieldMask: { cannot: 'tell which fields hide what is typed' },
  keyGuard: { cannot: 'stop a key that would land on another element' },
  elementPicture: { cannot: 'take a picture of one element', instead: 'Compare the whole page instead.' },
  fullPagePicture: { cannot: 'take a picture of the whole page' },
  maskedPicture: { cannot: 'paint over parts of a picture', instead: 'Compare a part of the page that does not change instead.' },
  stillPicture: { cannot: 'stop animations or hide the text caret for a picture', instead: "Leave out animations and caret, or set animations: 'allow' and caret: 'initial'." },
  cssScalePicture: { cannot: 'take a picture at CSS scale', instead: "Leave out scale, or set scale: 'device'." },
  pdf: { cannot: 'print the page as a PDF' },
  liveFrames: { cannot: 'record frames of the screen' },
  layout: { cannot: "measure the page's layout" },
  pageTree: { cannot: 'read the whole page at once' },
  elementIdentity: { cannot: 'hold one element from a look to an action' },
  elementReads: { cannot: 'read an element for the test: its text, value, attributes, box or state', instead: 'Check the element with expect(), or run this test with RETEST_DRIVER=playwright.' },
  install: { cannot: 'install an app' },
  launch: { cannot: 'launch an app' },
  reset: { cannot: "reset an app's data" },
  alerts: { cannot: "answer the system's alerts" },
  keyboard: { cannot: 'show or dismiss the software keyboard' },
  raw: { cannot: 'hand a test its own driver object' },
}

// What a driver that lacks each extra the actions use cannot do, in the same words as the named capabilities.
const extraWords: Readonly<Record<string, Words>> = {
  [mouseButtonCapability]: { cannot: 'press the right or the middle mouse button', instead: 'Click with the left button.' },
  [clickModifiersCapability]: { cannot: 'hold keys such as Shift through a click or a hover' },
  [inputDelayCapability]: { cannot: 'wait between a press and its release', instead: 'Leave out delay.' },
  [setCheckedCapability]: { cannot: 'tick or untick with setChecked()', instead: 'Use check() or uncheck().' },
  [selectOptionFormsCapability]: { cannot: "choose options by selectOption()'s forms and tell the values it chose", instead: "Use select() with an option's label or { value }." },
  [everyKeyCapability]: { cannot: 'press the keys Playwright names beyond its own, such as F1, Insert, KeyA or Shift+a', instead: 'Press a key it names, such as Enter, Tab or ArrowDown, or one character.' },
}

function wordsOf(capability: Capability): Words {
  const named = capabilityNames.find((name) => name === capability)
  if (named !== undefined) return capabilityWords[named]
  return extraWords[capability] ?? { cannot: `use ${capability.slice('extra.'.length)}` }
}

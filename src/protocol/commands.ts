import { describeDragArguments, dragThroughSchema, type DragThrough } from './drag.ts'
import { failureSchema, type Failure } from './failures.ts'
import { describeInputFiles, fileRecordSchema, inputFileRecordSchema, type FileRecord, type InputFileRecord } from './files.ts'
import { describeInboxReference, inboxCodeRefSchema, inboxLinkRefSchema, type InboxCodeRef, type InboxLinkRef } from './inbox.ts'
import { layoutLookSchema, type LayoutLook } from './layout.ts'
import { lookFactsSchema, observedFactsSchema, withheldValues, type LookFacts, type ObservedFacts, type WithheldValue } from './look-facts.ts'
import { defaultTestIdAttribute, describeLocator, emptyStepSchema, locatorRecipeSchema, stringLiteral, testIdStepsNamed, type EmptyStep, type LocatorRecipe } from './locator.ts'
import { describeOptionChoice, describeOptionChoices, optionChoiceRecordSchema, type OptionChoiceRecord } from './option-choices.ts'
import { pageFactsSchema, type PageFacts } from './page-facts.ts'
import { clickCountSchema, delaySchema, describePointerOptions, elementPointSchema, modifiersSchema, mouseButtonSchema, type MouseButton, type PointerOptions } from './pointer.ts'
import { loadStates, type LoadState } from './reads.ts'
import { parse, s, type Schema } from './schema.ts'
import { screenshotLookSchema, type PictureOptions, type ScreenshotLook } from './screenshot.ts'
import { describeScrollDelta } from './scroll-delta.ts'
import { secretRefSchema, type SecretRef } from './secret.ts'
import { shorten } from './text.ts'

/** What `fill` types: the text itself, or a secret or a code from an inbox, which the parent resolves. */
export type FillValue = string | SecretRef | InboxCodeRef

/** Where `goto` goes: an address, or a link from an inbox, which the parent resolves. */
export type GotoTarget = string | InboxLinkRef

/** How `keyboard.down` and `keyboard.up` move one key (C-023). */
export const keyStrokes = ['down', 'up'] as const

export type KeyStroke = (typeof keyStrokes)[number]

/** How the page's keyboard puts text in (C-023): key by key, as `keyboard.type`, or at once, as `keyboard.insertText`. */
export const typedAs = ['keys', 'text'] as const

export type TypedAs = (typeof typedAs)[number]

/** The members of Playwright's `page.mouse` and `page.clock` a test calls, by their own names. */
export const mouseMethods = ['move', 'down', 'up', 'click', 'dblclick', 'wheel'] as const
export const clockMethods = ['install', 'fastForward', 'runFor', 'pauseAt', 'resume', 'setFixedTime', 'setSystemTime'] as const
/** The members of Playwright's context for cookies and storage, and of a page's `localStorage` and `sessionStorage`. */
export const storageMethods = ['cookies', 'addCookies', 'clearCookies', 'storageState', 'setStorageState', 'localStorage.getItem', 'localStorage.setItem', 'localStorage.removeItem', 'localStorage.clear', 'localStorage.items', 'sessionStorage.getItem', 'sessionStorage.setItem', 'sessionStorage.removeItem', 'sessionStorage.clear', 'sessionStorage.items'] as const

/** The options of `page.request`. `secrets` names each header, form field or query parameter the runner fills in. */
type ApiRequestRecord = { data?: string; form?: Values; headers?: Values; params?: Values; secrets?: RequestSecret[]; failOnStatusCode?: boolean; maxRedirects?: number }
type Values = Record<string, string>
type RequestSecret = { part: 'form' | 'headers' | 'params'; name: string; secret: string }

/** A response of `page.request`, as Playwright read it, with its body as text and no `set-cookie` header. */
export type ApiResponseRecord = { url: string; status: number; statusText: string; headers: Record<string, string>; body: string }

/**
 * A page command from the child. `goto.url` is what the test passed, an address the parent resolves against the
 * base URL, or a link from an inbox, which only the parent can read. `reload`, `goBack` and `goForward` reload the
 * page and move through its history. `press.key` is the key as the test wrote it, which `parseKey` reads; a `press`
 * without a locator goes to the page's keyboard, to whatever holds the focus. `select.choices` are the options to
 * choose, in the order the test named them, which `optionChoicesProblem` checks. `select.multiple` is present when
 * the test passed a list, which only a
 * `<select multiple>` takes, even a list of one. `scroll` turns the mouse wheel by `x` and `y` CSS pixels, which
 * `scrollProblem` checks: at the element's centre, or without a locator at the viewport's. `hover` moves the mouse to
 * the element's centre. `observe` reads a locator's elements once, and `observePage` the page's address and title. `observeLayout`
 * measures the page's layout once, with the one element `locator` finds and the one `other` finds, each when given,
 * and with how much of their words a container cuts off when `words` is set.
 * With `after`, a look first waits until the page's document has changed since `after.changes`, as the page counts
 * its changes, or until `after.waitMs` have passed, and never past its own time. `check` marks a look a check sends
 * while it polls, which reports an assertion once it ends; a plain read, such as `page.url()`, sends none.
 */
export type PageCommand =
  /**
   * `waitUntil` is the load state a navigation waits for, when the test named one other than `load`, and `referer` the
   * `Referer` a `goto` sends, when the test gave one (C-065).
   */
  | { kind: 'goto'; url: GotoTarget; waitUntil?: LoadState; referer?: string }
  | { kind: 'reload'; waitUntil?: LoadState }
  | { kind: 'goBack'; waitUntil?: LoadState }
  | { kind: 'goForward'; waitUntil?: LoadState }
  /**
   * A fill, or with `sequentially` the value typed key by key at the caret, as `pressSequentially` types it, `delay`
   * milliseconds each key is held (C-023).
   */
  | { kind: 'fill'; locator: LocatorRecipe; value: FillValue; sequentially?: true; delay?: number }
  /**
   * A click with the pointer options the test gave (C-017): `clickCount` 2 is a double click, and `method: 'dblclick'`
   * says the test wrote `dblclick()` (C-024); `position` presses a point of the element (C-025).
   */
  | ({ kind: 'click'; locator: LocatorRecipe; method?: 'dblclick' } & PointerOptions)
  | ({ kind: 'tap'; locator: LocatorRecipe } & Pick<PointerOptions, 'modifiers' | 'position'>)
  | ({ kind: 'hover'; locator: LocatorRecipe } & Pick<PointerOptions, 'modifiers' | 'position'>)
  /**
   * A key, and with `delay` the milliseconds between its press and its release (C-022). On the page's keyboard alone
   * (C-023): `stroke` holds the key down or lets it up, as `keyboard.down` and `keyboard.up`; `typed` takes `key` as
   * text, typed key by key (`keys`, `keyboard.type`) or put in at once (`text`, `keyboard.insertText`).
   */
  | { kind: 'press'; locator?: LocatorRecipe; key: string; delay?: number; stroke?: KeyStroke; typed?: TypedAs }
  /** Options chosen with keys; `method: 'selectOption'` for Playwright's forms, whose answer names the values chosen (C-020). */
  | { kind: 'select'; locator: LocatorRecipe; choices: OptionChoiceRecord[]; multiple?: true; method?: 'selectOption' }
  /** A tick or an untick; `method: 'setChecked'` says the test wrote `setChecked(true)` or `setChecked(false)` (C-018). */
  | ({ kind: 'check'; locator: LocatorRecipe; method?: 'setChecked' } & Pick<PointerOptions, 'position'>)
  | ({ kind: 'uncheck'; locator: LocatorRecipe; method?: 'setChecked' } & Pick<PointerOptions, 'position'>)
  | { kind: 'scroll'; locator?: LocatorRecipe; x: number; y: number }
  /**
   * Gives a file input the files, as `inputFilesProblem` checks them, in place of those it held; none clears it.
   * `list` is present when the test passed a list, even of one or of none.
   */
  | { kind: 'setInputFiles'; locator: LocatorRecipe; files: InputFileRecord[]; list?: true }
  /** Gives the input of a file picker a `page.fileChooser()` caught the files, by the id the parent gave the picker. */
  | { kind: 'setChooserFiles'; chooser: string; files: InputFileRecord[]; list?: true }
  /**
   * Presses the mouse on the element `locator` finds, moves it through `steps` positions, 5 when absent, to the centre
   * of the element `target` finds, and releases it there; `dragProblem` checks `steps`.
   */
  | { kind: 'dragTo'; locator: LocatorRecipe; target: LocatorRecipe; steps?: number }
  | { kind: 'swipe'; locator?: LocatorRecipe; direction: 'up' | 'down' | 'left' | 'right' }
  | { kind: 'nativeKeyboard'; operation: 'dismiss' | 'dismissFirstRunCard' | 'wait' }
  | { kind: 'nativeAlert'; operation: 'accept' | 'dismiss'; button?: string }
  /** Closes a page the app opened, running its `beforeunload` handlers, and waits for it to go. */
  | { kind: 'close' }
  /** Changes the size of the open page's viewport, in CSS pixels, as Playwright's `page.setViewportSize` does. */
  | { kind: 'setViewportSize'; width: number; height: number }
  /**
   * `clear` empties a field as `fill('')` does, through the same guard (C-070). `focus` moves the keyboard focus onto an
   * element a person could reach, and `blur` takes it off the element (C-070b, R7). `scrollIntoView` scrolls the page
   * until the element is in view, as Playwright's `scrollIntoViewIfNeeded` does.
   */
  | { kind: 'clear'; locator: LocatorRecipe }
  | { kind: 'focus'; locator: LocatorRecipe }
  | { kind: 'blur'; locator: LocatorRecipe }
  | { kind: 'scrollIntoView'; locator: LocatorRecipe }
  /** `page.mouse`, `page.clock` and `page.request` as the test called them. A wheel's `x` and `y` are its distance. */
  | { kind: 'mouse'; method: (typeof mouseMethods)[number]; x?: number; y?: number; button?: MouseButton; clickCount?: number; delay?: number; steps?: number }
  | { kind: 'clock'; method: (typeof clockMethods)[number]; time?: number | string }
  | { kind: 'request'; method: string; url: string; options?: ApiRequestRecord }
  /** A call of cookies or storage, with the test's arguments as JSON. `names` names what it gave or read, never a value. */
  | { kind: 'storage'; method: (typeof storageMethods)[number]; args?: string; names?: string[] }
  /** `facts` names what the look reads besides what every look reads, for a check or a read that needs it (`LookFacts`). */
  | { kind: 'observe'; locator: LocatorRecipe; after?: ObserveAfter; check?: true; facts?: LookFacts; near?: true }
  | { kind: 'observePage'; after?: ObserveAfter; check?: true }
  /** `every` measures each match of `locator` and of each locator in `also`, as `toBeMisaligned` compares them. */
  | { kind: 'observeLayout'; locator?: LocatorRecipe; other?: LocatorRecipe; words?: true; every?: true; also?: LocatorRecipe[]; after?: ObserveAfter; check?: true }
  /**
   * Takes a picture of the page's viewport, or of the one element `locator` finds, for `toHaveScreenshot`, and says how
   * it stands against the baseline `name`, counting pixels further apart than `threshold`. `previous` names the look
   * before it in the same check, whose picture this one must match to have settled.
   */
  | ({ kind: 'observeScreenshot'; locator?: LocatorRecipe; name: string; threshold?: number; previous?: string; check?: true } & PictureOptions)
  /**
   * Waits, within its time, until the page's document has reached the load state `state`, as Playwright's
   * `waitForLoadState` does, and sends no input. The runner sends it for `waitForLoadState`, `waitForURL` and a
   * navigation's `waitUntil`, once no other document is on its way.
   */
  | { kind: 'observeLoadState'; state: LoadState }

/** What an `observe` waits for first: a change after the page's `changes` count, or `waitMs`, whichever comes first. */
export type ObserveAfter = { changes: number; waitMs: number }

/** The commands that act, as against those that only look. */
export type ActionKind = Exclude<PageCommand['kind'], 'observe' | 'observePage' | 'observeLayout' | 'observeScreenshot' | 'observeLoadState'>

/** The actions that open a document in the page, as `goto` does, and answer with the address it ended on. */
export type NavigationKind = Extract<ActionKind, 'goto' | 'reload' | 'goBack' | 'goForward'>

/** The kinds of command that open a document. */
export const navigationKinds: readonly NavigationKind[] = ['goto', 'reload', 'goBack', 'goForward']

/**
 * Whether a command's kind opens a document, as `goto` does.
 *
 * @example isNavigationKind('goBack') // true
 */
export function isNavigationKind(kind: PageCommand['kind']): kind is NavigationKind {
  return navigationKinds.some((each) => each === kind)
}

/** How many matches an observation lists at most. */
export const observedItemLimit = 100

/** One match as an observation lists it. */
export type ObservedItem = { text: string; visible: boolean }

/**
 * What `observe` saw. `visible`, `text`, `value`, `checked` and `enabled` are null unless exactly one element
 * matched. `value` is also null when that element is not a field, and `checked` when it is not a checkbox, a radio
 * button or an element with a checkable role. `enabled` is false for a disabled native control, and for an element
 * whose nearest `aria-disabled`, on it or an ancestor, is true. `items` lists the first `observedItemLimit` matches
 * in document order, and `itemsTruncated` says when more matched than it lists. When nothing matched, `emptyStep`
 * names the first step of the locator that kept nothing. `facts` holds what a look read for a check or a read that
 * asked for more (`ObservedFacts`), on a page that reads them; an `observation` event carries a read's alone.
 */
export type Observation = {
  count: number
  visible: boolean | null
  text: string | null
  value: string | null
  checked: boolean | null
  enabled: boolean | null
  selected?: boolean | null
  items: ObservedItem[]
  itemsTruncated: boolean
  emptyStep?: EmptyStep
  /** Candidate values seen on the page when nothing matched, to suggest a near match or longer text. */
  near?: string[]
  facts?: ObservedFacts
  /**
   * R1 (D143): the one match's `value` is a password field's, a field's Retest typed a secret into, or a native secure
   * text field's. Retest's own process judges it as it is, and writes it down nowhere, nor hands it to the test file's
   * process or the door, as `valueWithheldFromRecord` says.
   */
  valueWithheld?: WithheldValue
  /**
   * R1 (D143): the one match's `text` and each listed match's text as every record writes them, when a field Retest
   * typed a secret into, or anything inside one, made up part of them: that part reads `[withheld]`. Retest's own process
   * judges `text` and `items` as they are, and writes, and hands the test file's process and the door, only these.
   */
  textWithheld?: TextWithheld
}

/** A look's text and listed texts as a record writes them (R1, D143). */
export type TextWithheld = { text: string | null; items: string[] }

/** A part of a look at the page: its address or its title. */
export type PageLookPart = 'url' | 'title'

/**
 * What `observePage` saw: the page's whole address and its title, as the page has them, each read up to
 * `titleReadLimit` code units, until the parent redacts both and cleans the title. Each is null when the page has
 * none, and the title while another document is on its way. `cut` names each part the page held more of than Retest
 * read, and `hidden`, which only the parent sets, each part that holds the placeholder of a secret it hid.
 */
export type PageObservation = { url: string | null; title: string | null; cut?: PageLookPart[]; hidden?: PageLookPart[] }

/**
 * The answer to a page command. After `goto`, `reload`, `goBack` or `goForward`, `url` is the final page's origin and
 * path. `observePage` carries the app's base URL, its origin and path, in `baseUrl`, when the app has one. `page` is
 * the page the command went to, as the browser read it. `changed` is false when the element already was as a
 * `select`, `check` or `uncheck` asked, and nothing was sent. `via: 'label'` marks a `check` or `uncheck` that clicked
 * the control's own label, because the control is hidden. The parent gives each observation it serves an id,
 * `observationId`, and names the session that served it, `sessionId`; a locator or page assertion sends both back to
 * name the look its verdict rested on. `changes` is how many times the page's document had changed when the look was
 * taken, as the page counts them, so the next look can wait for the next change; a page that does not count them
 * leaves it out. `waitedMs` is how long the look waited first.
 */
export type CommandResult =
  /** `stayed` marks a `goBack` or `goForward` the page had no entry for, which went nowhere and passed, as Playwright's do. */
  | { ok: true; kind: NavigationKind; url: string; page?: PageFacts; stayed?: true }
  /**
   * `input: 'script'` says the driver set a `fill`'s value by script, R7's named exception for a date, time, month,
   * week, range or colour field, which the step's record then says, and `field` the input's type, as the page names it,
   * which the runner judges against the exception. The runner refuses a script on any other field,
   * on a fill that names none, and on any other action, as no real input. `masks` says whether the field a secret was
   * typed into masks its text; the runner reads an answer without it as one that masks.
   */
  | { ok: true; kind: 'fill' | 'clear' | 'click' | 'tap' | 'hover' | 'press' | 'scroll' | 'swipe' | 'nativeKeyboard' | 'nativeAlert' | 'setViewportSize'; input?: 'script'; field?: string; masks?: boolean; page?: PageFacts }
  | { ok: true; kind: 'focus' | 'blur' | 'scrollIntoView' | 'mouse' | 'clock'; page?: PageFacts }
  | { ok: true; kind: 'request'; response: ApiResponseRecord; page?: PageFacts }
  /** What a call of cookies or storage returned, as JSON. */
  | { ok: true; kind: 'storage'; value?: string; page?: PageFacts }
  | { ok: true; kind: 'select'; changed: boolean; values?: string[]; page?: PageFacts }
  | { ok: true; kind: 'check' | 'uncheck'; changed: boolean; via?: 'label'; page?: PageFacts }
  /** The page closed, so it names no page. */
  | { ok: true; kind: 'close'; page?: PageFacts }
  /**
   * The files the input's `change` carried, as the browser read them, and in `kept` what the input holds once the page's
   * own listeners ran, when that differs, as when a page clears an input it has read. A page that read nothing back
   * leaves both out.
   */
  | { ok: true; kind: 'setInputFiles' | 'setChooserFiles'; files?: FileRecord[]; kept?: FileRecord[]; page?: PageFacts }
  /** A drag that dropped on its target: through mouse events alone, or through the browser's drag events. */
  | { ok: true; kind: 'dragTo'; through: DragThrough; page?: PageFacts }
  | {
      ok: true
      kind: 'observe'
      observation: Observation
      observationId?: string
      sessionId?: string
      changes?: number
      waitedMs?: number
      page?: PageFacts
    }
  | {
      ok: true
      kind: 'observePage'
      observation: PageObservation
      baseUrl?: string
      observationId?: string
      sessionId?: string
      changes?: number
      waitedMs?: number
      page?: PageFacts
    }
  | {
      ok: true
      kind: 'observeLayout'
      observation: LayoutLook
      observationId?: string
      sessionId?: string
      changes?: number
      waitedMs?: number
      page?: PageFacts
    }
  | { ok: true; kind: 'observeScreenshot'; observation: ScreenshotLook; observationId?: string; sessionId?: string; page?: PageFacts }
  | { ok: true; kind: 'observeLoadState'; page?: PageFacts }
  | { ok: false; failure: Failure }

const fillValueSchema: Schema<FillValue> = s.union([s.string(), secretRefSchema, inboxCodeRefSchema])

const after = s.optional(s.object({ changes: s.number({ integer: true, min: 0 }), waitMs: s.number({ integer: true, min: 0 }) }))

const waitUntil = s.optional(s.enum(loadStates))

const mouseCounts = { clickCount: s.optional(clickCountSchema), delay: s.optional(delaySchema), steps: s.optional(s.number({ integer: true, min: 1 })) }
const values = s.optional(s.record(s.string()))
const requestSecretSchema = s.object({ part: s.enum(['form', 'headers', 'params']), name: s.string(), secret: s.string() })
const requestOptionsSchema: Schema<ApiRequestRecord> = s.object({ data: s.optional(s.string()), form: values, headers: values, params: values, secrets: s.optional(s.array(requestSecretSchema)), failOnStatusCode: s.optional(s.boolean()), maxRedirects: s.optional(s.number({ integer: true, min: 0 })) })

export const pageCommandSchema: Schema<PageCommand> = s.discriminatedUnion('kind', [
  s.object({ kind: s.literal('goto'), url: s.union([s.string(), inboxLinkRefSchema]), waitUntil, referer: s.optional(s.string()) }),
  s.object({ kind: s.literal('reload'), waitUntil }),
  s.object({ kind: s.literal('goBack'), waitUntil }),
  s.object({ kind: s.literal('goForward'), waitUntil }),
  s.object({ kind: s.literal('fill'), locator: locatorRecipeSchema, value: fillValueSchema, sequentially: s.optional(s.literal(true)), delay: s.optional(delaySchema) }),
  s.object({
    kind: s.literal('click'),
    locator: locatorRecipeSchema,
    method: s.optional(s.literal('dblclick')),
    button: s.optional(mouseButtonSchema),
    modifiers: s.optional(modifiersSchema),
    position: s.optional(elementPointSchema),
    clickCount: s.optional(clickCountSchema),
    delay: s.optional(delaySchema),
  }),
  s.object({ kind: s.literal('tap'), locator: locatorRecipeSchema, modifiers: s.optional(modifiersSchema), position: s.optional(elementPointSchema) }),
  s.object({ kind: s.literal('hover'), locator: locatorRecipeSchema, modifiers: s.optional(modifiersSchema), position: s.optional(elementPointSchema) }),
  s.object({
    kind: s.literal('press'),
    locator: s.optional(locatorRecipeSchema),
    key: s.string(),
    delay: s.optional(delaySchema),
    stroke: s.optional(s.enum(keyStrokes)),
    typed: s.optional(s.enum(typedAs)),
  }),
  s.object({
    kind: s.literal('select'),
    locator: locatorRecipeSchema,
    choices: s.array(optionChoiceRecordSchema),
    multiple: s.optional(s.literal(true)),
    method: s.optional(s.literal('selectOption')),
  }),
  s.object({ kind: s.literal('check'), locator: locatorRecipeSchema, position: s.optional(elementPointSchema), method: s.optional(s.literal('setChecked')) }),
  s.object({ kind: s.literal('uncheck'), locator: locatorRecipeSchema, position: s.optional(elementPointSchema), method: s.optional(s.literal('setChecked')) }),
  s.object({ kind: s.literal('scroll'), locator: s.optional(locatorRecipeSchema), x: s.number(), y: s.number() }),
  s.object({ kind: s.literal('setInputFiles'), locator: locatorRecipeSchema, files: s.array(inputFileRecordSchema), list: s.optional(s.literal(true)) }),
  s.object({ kind: s.literal('setChooserFiles'), chooser: s.string(), files: s.array(inputFileRecordSchema), list: s.optional(s.literal(true)) }),
  s.object({ kind: s.literal('dragTo'), locator: locatorRecipeSchema, target: locatorRecipeSchema, steps: s.optional(s.number({ integer: true, min: 1 })) }),
  s.object({ kind: s.literal('swipe'), locator: s.optional(locatorRecipeSchema), direction: s.enum(['up', 'down', 'left', 'right']) }),
  s.object({ kind: s.literal('nativeKeyboard'), operation: s.enum(['dismiss', 'dismissFirstRunCard', 'wait']) }),
  s.object({ kind: s.literal('nativeAlert'), operation: s.enum(['accept', 'dismiss']), button: s.optional(s.string()) }),
  s.object({ kind: s.literal('close') }),
  s.object({ kind: s.literal('setViewportSize'), width: s.number({ integer: true, min: 1 }), height: s.number({ integer: true, min: 1 }) }),
  s.object({ kind: s.literal('clear'), locator: locatorRecipeSchema }),
  s.object({ kind: s.literal('focus'), locator: locatorRecipeSchema }),
  s.object({ kind: s.literal('blur'), locator: locatorRecipeSchema }),
  s.object({ kind: s.literal('scrollIntoView'), locator: locatorRecipeSchema }),
  s.object({ kind: s.literal('mouse'), method: s.enum(mouseMethods), x: s.optional(s.number()), y: s.optional(s.number()), button: s.optional(mouseButtonSchema), ...mouseCounts }),
  s.object({ kind: s.literal('clock'), method: s.enum(clockMethods), time: s.optional(s.union([s.number(), s.string()])) }),
  s.object({ kind: s.literal('request'), method: s.string(), url: s.string(), options: s.optional(requestOptionsSchema) }),
  s.object({ kind: s.literal('storage'), method: s.enum(storageMethods), args: s.optional(s.string()), names: s.optional(s.array(s.string())) }),
  s.object({ kind: s.literal('observe'), locator: locatorRecipeSchema, after, check: s.optional(s.literal(true)), facts: s.optional(lookFactsSchema), near: s.optional(s.literal(true)) }),
  s.object({ kind: s.literal('observePage'), after, check: s.optional(s.literal(true)) }),
  s.object({
    kind: s.literal('observeLayout'),
    locator: s.optional(locatorRecipeSchema),
    other: s.optional(locatorRecipeSchema),
    words: s.optional(s.literal(true)),
    every: s.optional(s.literal(true)),
    also: s.optional(s.array(locatorRecipeSchema)),
    after,
    check: s.optional(s.literal(true)),
  }),
  s.object({
    kind: s.literal('observeScreenshot'),
    locator: s.optional(locatorRecipeSchema),
    name: s.string(),
    threshold: s.optional(s.number({ min: 0 })),
    previous: s.optional(s.string()),
    check: s.optional(s.literal(true)),
    // How the picture is taken, as `PictureOptions` names it.
    mask: s.optional(s.array(locatorRecipeSchema)),
    maskColor: s.optional(s.string()),
    animations: s.optional(s.enum(['disabled', 'allow'])),
    caret: s.optional(s.enum(['hide', 'initial'])),
    scale: s.optional(s.enum(['css', 'device'])),
  }),
  s.object({ kind: s.literal('observeLoadState'), state: s.enum(loadStates) }),
])

export const actionKindSchema: Schema<ActionKind> = s.enum([
  'goto',
  'reload',
  'goBack',
  'goForward',
  'fill',
  'click',
  'tap',
  'hover',
  'press',
  'select',
  'check',
  'uncheck',
  'scroll',
  'swipe',
  'nativeKeyboard',
  'nativeAlert',
  'close',
  'setInputFiles',
  'setChooserFiles',
  'dragTo',
  'setViewportSize',
  'clear',
  'focus',
  'blur',
  'scrollIntoView',
  'mouse',
  'clock',
  'request',
  'storage',
])

export const observationSchema: Schema<Observation> = s.object({
  count: s.number({ integer: true, min: 0 }),
  visible: s.nullable(s.boolean()),
  text: s.nullable(s.string()),
  value: s.nullable(s.string()),
  checked: s.nullable(s.boolean()),
  enabled: s.nullable(s.boolean()),
  selected: s.optional(s.nullable(s.boolean())),
  items: s.array(s.object({ text: s.string(), visible: s.boolean() })),
  itemsTruncated: s.boolean(),
  emptyStep: s.optional(emptyStepSchema),
  near: s.optional(s.array(s.string())),
  facts: s.optional(observedFactsSchema),
  valueWithheld: s.optional(s.enum(withheldValues)),
  textWithheld: s.optional(s.object({ text: s.nullable(s.string()), items: s.array(s.string()) })),
})

const pageLookPartSchema: Schema<PageLookPart> = s.enum(['url', 'title'])

export const pageObservationSchema: Schema<PageObservation> = s.object({
  url: s.nullable(s.string()),
  title: s.nullable(s.string()),
  cut: s.optional(s.array(pageLookPartSchema)),
  hidden: s.optional(s.array(pageLookPartSchema)),
})

const page = s.optional(pageFactsSchema)

const apiResponseSchema = s.object({ url: s.string(), status: s.number({ integer: true }), statusText: s.string(), headers: s.record(s.string()), body: s.string() })

export const commandResultSchema: Schema<CommandResult> = s.union([
  s.object({ ok: s.literal(true), kind: s.enum(['goto', 'reload', 'goBack', 'goForward']), url: s.string(), page, stayed: s.optional(s.literal(true)) }),
  s.object({ ok: s.literal(true), kind: s.enum(['fill', 'clear', 'click', 'tap', 'hover', 'press', 'scroll', 'swipe', 'nativeKeyboard', 'nativeAlert', 'setViewportSize']), input: s.optional(s.literal('script')), field: s.optional(s.string()), masks: s.optional(s.boolean()), page }),
  s.object({ ok: s.literal(true), kind: s.enum(['focus', 'blur', 'scrollIntoView', 'mouse', 'clock']), page }),
  s.object({ ok: s.literal(true), kind: s.literal('request'), response: apiResponseSchema, page }),
  s.object({ ok: s.literal(true), kind: s.literal('storage'), value: s.optional(s.string()), page }),
  s.object({ ok: s.literal(true), kind: s.literal('select'), changed: s.boolean(), values: s.optional(s.array(s.string())), page }),
  s.object({ ok: s.literal(true), kind: s.enum(['check', 'uncheck']), changed: s.boolean(), via: s.optional(s.literal('label')), page }),
  s.object({ ok: s.literal(true), kind: s.literal('close'), page }),
  s.object({ ok: s.literal(true), kind: s.enum(['setInputFiles', 'setChooserFiles']), files: s.optional(s.array(fileRecordSchema)), kept: s.optional(s.array(fileRecordSchema)), page }),
  s.object({ ok: s.literal(true), kind: s.literal('dragTo'), through: dragThroughSchema, page }),
  s.object({
    ok: s.literal(true),
    kind: s.literal('observe'),
    observation: observationSchema,
    observationId: s.optional(s.string()),
    sessionId: s.optional(s.string()),
    changes: s.optional(s.number({ integer: true, min: 0 })),
    waitedMs: s.optional(s.number({ integer: true, min: 0 })),
    page,
  }),
  s.object({
    ok: s.literal(true),
    kind: s.literal('observePage'),
    observation: pageObservationSchema,
    baseUrl: s.optional(s.string()),
    observationId: s.optional(s.string()),
    sessionId: s.optional(s.string()),
    changes: s.optional(s.number({ integer: true, min: 0 })),
    waitedMs: s.optional(s.number({ integer: true, min: 0 })),
    page,
  }),
  s.object({
    ok: s.literal(true),
    kind: s.literal('observeLayout'),
    observation: layoutLookSchema,
    observationId: s.optional(s.string()),
    sessionId: s.optional(s.string()),
    changes: s.optional(s.number({ integer: true, min: 0 })),
    waitedMs: s.optional(s.number({ integer: true, min: 0 })),
    page,
  }),
  s.object({
    ok: s.literal(true),
    kind: s.literal('observeScreenshot'),
    observation: screenshotLookSchema,
    observationId: s.optional(s.string()),
    sessionId: s.optional(s.string()),
    page,
  }),
  s.object({ ok: s.literal(true), kind: s.literal('observeLoadState'), page }),
  s.object({ ok: s.literal(false), failure: failureSchema }),
])

// The methods `page.request` has a call of its own for. Any other goes through `fetch`.
const requestMethods: ReadonlySet<string> = new Set(['get', 'post', 'put', 'patch', 'delete', 'head'])

/**
 * Names a page command the way a test writes it. A `fill` value is never shown; a secret shows its name, and a code
 * or a link from an inbox its placeholder. Text typed on the page's keyboard shows only its length, as its record does.
 * A long `press` key or option is cut short, as messages cut any text.
 *
 * @example describeCommand({ kind: 'click', locator: { by: 'testId', value: 'save-task' } }) // "getByTestId('save-task').click()"
 */
export function describeCommand(command: PageCommand): string {
  switch (command.kind) {
    case 'goto':
      return `page.goto(${typeof command.url === 'string' ? JSON.stringify(command.url) : describeInboxReference(command.url)})`
    case 'reload':
    case 'goBack':
    case 'goForward':
      return `page.${command.kind}()`
    case 'fill': {
      const delay = command.delay === undefined ? '' : `, { delay: ${command.delay} }`
      return `${describeLocator(command.locator)}.${command.sequentially === true ? 'pressSequentially' : 'fill'}(${describeFillValue(command.value)}${delay})`
    }
    case 'click': {
      const { method, clickCount, ...options } = command
      // A double click written as dblclick() shows as the test wrote it, without the count it implies.
      const shown = method === 'dblclick' ? options : clickCount === undefined ? options : { ...options, clickCount }
      return `${describeLocator(command.locator)}.${method ?? 'click'}(${describePointerOptions(shown)})`
    }
    case 'check':
    case 'uncheck': {
      if (command.method !== 'setChecked') return `${describeLocator(command.locator)}.${command.kind}(${describePointerOptions(command)})`
      const options = describePointerOptions(command)
      return `${describeLocator(command.locator)}.setChecked(${String(command.kind === 'check')}${options === '' ? '' : `, ${options}`})`
    }
    case 'tap':
    case 'hover':
      return `${describeLocator(command.locator)}.${command.kind}(${describePointerOptions(command)})`
    case 'press': {
      const delay = command.delay === undefined ? '' : `, { delay: ${command.delay} }`
      const key = stringLiteral(shorten(command.key)) + delay
      if (command.stroke !== undefined) return `page.keyboard.${command.stroke}(${key})`
      // Text typed on the page's keyboard is named by its length, as the step's record names it, never by its text, which
      // every failure that names the command would otherwise carry.
      if (command.typed !== undefined) {
        const characters = [...command.key].length
        return `page.keyboard.${command.typed === 'keys' ? 'type' : 'insertText'}(text of ${characters} ${characters === 1 ? 'character' : 'characters'}${delay})`
      }
      return command.locator === undefined ? `page.keyboard.press(${key})` : `${describeLocator(command.locator)}.press(${key})`
    }
    case 'select': {
      const { choices } = command
      const method = command.method ?? 'select'
      const described = command.multiple === true ? `[${choices.map((choice) => describeOptionChoice(choice, method)).join(', ')}]` : describeOptionChoices(choices, method)
      return `${describeLocator(command.locator)}.${method}(${described})`
    }
    case 'scroll': {
      const target = command.locator === undefined ? 'page' : describeLocator(command.locator)
      return `${target}.scroll(${describeScrollDelta(command)})`
    }
    case 'setInputFiles':
      return `${describeLocator(command.locator)}.setInputFiles(${describeInputFiles(command.files, command.list === true)})`
    case 'dragTo':
      return `${describeLocator(command.locator)}.dragTo(${describeDragArguments(command)})`
    case 'setChooserFiles':
      return `fileChooser.setFiles(${describeInputFiles(command.files, command.list === true)})`
    case 'swipe':
      return `${command.locator === undefined ? 'page' : describeLocator(command.locator)}.swipe(${stringLiteral(command.direction)})`
    case 'nativeKeyboard':
      return `page.keyboard.${command.operation}()`
    case 'nativeAlert':
      return `page.alert.${command.operation}(${command.button === undefined ? '' : stringLiteral(command.button)})`
    case 'close':
      return 'page.close()'
    case 'setViewportSize':
      return `page.setViewportSize({ width: ${command.width}, height: ${command.height} })`
    case 'observe':
      return `a look at ${describeLocator(command.locator)}`
    case 'observePage':
      return 'a look at the page'
    case 'observeLayout': {
      const { locator, other } = command
      if (locator === undefined) return "a look at the page's layout"
      return `a look at the layout of ${describeLocator(locator)}${other === undefined ? '' : ` and ${describeLocator(other)}`}`
    }
    case 'observeScreenshot':
      return command.locator === undefined ? 'a picture of the page' : `a picture of ${describeLocator(command.locator)}`
    case 'clear':
    case 'focus':
    case 'blur':
      return `${describeLocator(command.locator)}.${command.kind}()`
    case 'scrollIntoView':
      return `${describeLocator(command.locator)}.scrollIntoViewIfNeeded()`
    case 'mouse':
      return `page.mouse.${command.method}(${[command.x, command.y].filter((value) => value !== undefined).join(', ')})`
    case 'clock':
      return `page.clock.${command.method}(${command.time === undefined ? '' : JSON.stringify(command.time)})`
    case 'request': {
      const method = command.method.toLowerCase()
      if (requestMethods.has(method)) return `page.request.${method}(${stringLiteral(command.url)})`
      return `page.request.fetch(${stringLiteral(command.url)}, { method: ${stringLiteral(command.method)} })`
    }
    case 'storage':
      return `page${command.method.includes('.') ? '' : '.context()'}.${command.method}()`
    case 'observeLoadState':
      return `a wait for the page's ${command.state === 'commit' ? 'commit' : stringLiteral(command.state)} state`
  }
}

function describeFillValue(value: FillValue): string {
  if (typeof value === 'string') return ''
  return 'secret' in value ? `secret(${JSON.stringify(value.secret)})` : describeInboxReference(value)
}

/**
 * Every locator a command names: the one an action or a look acts on, the other elements a layout look measures, the
 * element a drag drops on, each element a picture masks, and the element of each frame any is inside, before it. A new
 * command that carries a locator names it here: the runner and the agent session check each locator this lists, its
 * selectors (`locatorProblem`), its texts against the secrets (`locatorTexts`) and the forms its driver declares
 * (`locatorFormUndeclared`), and check no other.
 *
 * @example commandLocators({ kind: 'observeLayout', locator: save, other: help }) // [save, help]
 */
export function commandLocators(command: PageCommand): LocatorRecipe[] {
  const own = 'locator' in command && command.locator !== undefined ? [command.locator] : []
  const masked = command.kind === 'observeScreenshot' ? (command.mask ?? []) : []
  const layout = command.kind === 'observeLayout' ? [...(command.other === undefined ? [] : [command.other]), ...(command.also ?? [])] : []
  const named = command.kind === 'observeLayout' ? [...own, ...layout] : command.kind === 'dragTo' ? [...own, command.target] : [...own, ...masked]
  return named.flatMap((locator) => [...(locator.frame ?? []), locator])
}

/**
 * The command with each test id step of every locator it carries reading `attribute`, the config's `testIdAttribute`
 * (C-004); the command itself for the default attribute. The runner writes it in for a web page before its own checks,
 * so they see the attribute the driver will read.
 *
 * @example withTestIdAttributeIn({ kind: 'click', locator: { by: 'testId', value: 'save' } }, 'data-test').locator // { by: 'testId', value: 'save', attribute: 'data-test' }
 */
export function withTestIdAttributeIn(command: PageCommand, attribute: string): PageCommand {
  if (attribute === defaultTestIdAttribute) return command
  const read = parse(pageCommandSchema, testIdStepsNamed(command, attribute))
  return read.ok ? read.value : command
}

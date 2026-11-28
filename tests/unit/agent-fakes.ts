import type { ChromiumCaptureOptions } from '../../src/browser/capture.ts'
import type {
  BrowserCommand,
  CaughtChooser,
  ChooserArm,
  DispatchedCommand,
  DownloadEnd,
  DownloadStart,
  FilesCapability,
  InputDispatch,
  LaunchOptions,
  NewPageOptions,
  NodePlacing,
  OwnedBrowser,
  OwnedPage,
  PageDownload,
  PageNavigation,
  PageReading,
  RequestResult,
  TextQuery,
  TreeNodeIdentity,
  WebRuntimeIdentity,
} from '../../src/browser/contract.ts'
import type { UnwaitedDialog } from '../../src/browser/dialogs.ts'
import type { DiagnosticCollection, DiagnosticSink } from '../../src/diagnostics/observations.ts'
import type { CaptureAvailability, CaptureStart, CaptureStats, FrameSource, StartCapture } from '../../src/media/capture.ts'
import type { CommandResult, Observation } from '../../src/protocol/commands.ts'
import type { Emulation } from '../../src/protocol/emulation.ts'
import type { Failure } from '../../src/protocol/failures.ts'
import type { FileRecord } from '../../src/protocol/files.ts'
import type { FrameOptions } from '../../src/protocol/frame-options.ts'
import type { RecordIdentity } from '../../src/protocol/identity.ts'
import type { LayoutLook } from '../../src/protocol/layout.ts'
import type { FrameRecipe, LocatorRecipe } from '../../src/protocol/locator.ts'
import type { TreeNode } from '../../src/protocol/page-tree.ts'
import type { StorageState } from '../../src/protocol/storage-state.ts'
import type { ElementIdentity, KeyedReading } from '../../src/agent/identity.ts'
import type { AgentLauncher } from '../../src/agent/targets.ts'
import { basename } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { BrowserError } from '../../src/browser/browser-error.ts'
import { failureSchema } from '../../src/protocol/failures.ts'
import { pageTextHolds } from '../../src/protocol/host-check.ts'
import { describeLocator, locatorSteps } from '../../src/protocol/locator.ts'
import { parse } from '../../src/protocol/schema.ts'
import { observationOf } from '../support/observation.ts'

// A small programmable browser for the agent session unit tests: a page whose elements a test sets, finds by test id,
// role and name, or text, keeps by place, counts its changes, opens documents, holds a command or loses its browser on
// request, and keeps the cookies and storage it was opened with. With `identity` its pages also key each element and
// act only on a pinned one, as the element identity a driver may offer; each element object is one node, so a test
// that shows the same objects in another order moves nodes, and one that shows new objects replaces them. An element
// may sit in a frame of the page, one level deep, which a locator reaches by the frame's test id or, as a look at the
// whole page writes it, by its place among the page's frames. With `files` its pages give file inputs files, catch the
// pickers a click opens, and tell of the downloads a test begins. It runs no app; the real engines run in the
// integration tests.

/**
 * An element of the fake page. `frame` is the test id of the frame it is inside, absent for the page's own document;
 * `picker` says a click on it opens a file picker, which takes one file or several, or belongs to no input, as
 * `showOpenFilePicker()` opens; `failsAfterPicker`, that the click then fails, as one a dialog stops does.
 */
export type FakeElement = { testId?: string; role?: string; name?: string; text: string; visible?: boolean; frame?: string; picker?: 'one' | 'several' | 'no-input'; failsAfterPicker?: true }

/** Faults and behaviours of the fake browser. Every switch is off by default. */
export type AgentFakeOptions = {
  /** Commands of this kind wait for `release` before they answer, unless they are stopped. */
  hold?: BrowserCommand['kind']
  /** A held command stopped by its signal answers as having sent its input. */
  holdSendsInput?: boolean
  disposeFails?: boolean
  /** Disposing a context never answers. */
  disposeHangs?: boolean
  /** The engine the browser states, when it states one. */
  states?: WebRuntimeIdentity['engine']
  /** Pages give a frame source of their own. */
  frameSource?: boolean
  /** `newPage` waits for this before it opens a page. */
  holdOpening?: Promise<void>
  launchFails?: string
  /** The launcher throws this before it returns a promise. */
  launchThrows?: string
  /** The launcher waits for this before it starts a browser; a rejection fails the launch. */
  launchAfter?: Promise<void>
  /** Closing the browser ends it, then throws this. */
  closeFails?: string
  /** The first reads of a page's text fail as reads that ran out of time, as a slow page's do. */
  lateReads?: number
  /** Pages key their elements and act only on a pinned one. */
  identity?: boolean
  /** Pages also look at the whole page and find its elements again, keyed as `identity` keys them. */
  tree?: boolean
  /** `newPage` refuses the options this names a problem with, as a driver that cannot honour them does. */
  refuses?: (options: NewPageOptions) => Failure | undefined
  /** Pages collect what they say and ask for into the sink a session's host gives them. */
  diagnostics?: boolean
  /** With `diagnostics`, the collection has no source for console messages, for this reason. */
  consoleUnavailable?: string
  /** With `diagnostics`, the collection answers only once this settles. */
  diagnosticsAfter?: Promise<void>
  /** With `diagnostics`, stopping the collection throws. */
  collectionStopThrows?: boolean
  /** Pages give files: they catch file pickers, and tell of downloads when opened with a downloads folder. */
  files?: boolean
  /** With `files`, pages refuse every download for this reason, as an Electron window in a session of its own does. */
  downloadsRefused?: Failure
  /** A passed click and hover say the pointer went to this point of the viewport, as Chrome's driver says. */
  pointsAt?: { x: number; y: number }
  /** Pages change their screen once open and take one frame as asked, as Chromium's do, and key their elements. */
  screen?: boolean
}

/**
 * A download the fake page began: the download as the browser tells it, which a test moves on as the browser would,
 * telling progress, then completing or stopping it.
 */
export class FakeDownload {
  readonly download: PageDownload
  readonly #ended = Promise.withResolvers<DownloadEnd>()
  #progress: { receivedBytes: number; totalBytes: number } | undefined

  constructor(parts: { guid: string; url: string; suggestedFilename: string; startedIn?: DownloadStart; tellsProgress: boolean }) {
    this.#progress = parts.tellsProgress ? { receivedBytes: 0, totalBytes: 0 } : undefined
    this.download = {
      guid: parts.guid,
      url: parts.url,
      suggestedFilename: parts.suggestedFilename,
      ...(parts.startedIn === undefined ? {} : { startedIn: parts.startedIn }),
      ended: this.#ended.promise,
      progress: () => (this.#progress === undefined ? undefined : { ...this.#progress }),
    }
  }

  progressed(receivedBytes: number, totalBytes: number): void {
    if (this.#progress !== undefined) this.#progress = { receivedBytes, totalBytes }
  }

  completed(filePath: string, bytes: number): void {
    this.#ended.resolve({ state: 'completed', filePath, receivedBytes: bytes, totalBytes: bytes })
  }

  canceled(end: Omit<Extract<DownloadEnd, { state: 'canceled' }>, 'state'> = {}): void {
    this.#ended.resolve({ state: 'canceled', ...end })
  }
}

/** The file pickers and downloads of a fake page: what was armed for, which pickers were caught, and who listens for downloads. */
export class FakeFiles {
  readonly #listeners = new Set<(download: PageDownload) => void>()
  #arm: PromiseWithResolvers<CaughtChooser> | undefined
  #caught = 0
  #begun = 0
  armed = 0
  released = 0
  /** Set, the files given a caught picker are refused for this reason, as the driver refuses two for a picker of one. */
  refusal: Failure | undefined
  /**
   * How the page closes a caught picker that gets no files: it closes it, as Chromium's does; it has no way to, as
   * WebKit's has none, and gives no `cancelChooser`; or the close fails for this reason.
   */
  closing: 'closes' | 'none' | Failure = 'closes'
  /** Each close asked of the page: the picker, and the time it was given. */
  readonly closes: { chooser: string; timeoutMs: number }[] = []

  armFileChooser(): ChooserArm {
    this.armed += 1
    const arm = Promise.withResolvers<CaughtChooser>()
    arm.promise.catch(() => undefined)
    this.#arm = arm
    return {
      opened: arm.promise,
      release: () => {
        if (this.#arm !== arm) return
        this.#arm = undefined
        this.released += 1
      },
    }
  }

  /** A click opened a picker: the arm waiting takes it and its id comes back, or with none there is no id. */
  opened(multiple: boolean): string | undefined {
    const arm = this.#arm
    if (arm === undefined) return undefined
    this.#arm = undefined
    this.#caught += 1
    const id = `chooser-${this.#caught}`
    arm.resolve({ id, multiple })
    return id
  }

  /** Closes a picker the page caught, as `FilesCapability.cancelChooser` does, or fails as `closing` says. */
  cancelChooser(chooser: string, timeoutMs: number): Promise<RequestResult> {
    this.closes.push({ chooser, timeoutMs })
    if (typeof this.closing === 'object') return Promise.resolve({ ok: false, failure: this.closing })
    if (!this.caught(chooser)) return Promise.resolve({ ok: false, failure: { class: 'usage', message: 'Could not close the file picker: it is not a picker this page caught, so Retest fired no cancel.' } })
    return Promise.resolve({ ok: true })
  }

  /** Whether the page caught a picker by this id. */
  caught(id: string): boolean {
    const number = /^chooser-(\d+)$/.exec(id)?.[1]
    return number !== undefined && Number(number) <= this.#caught
  }

  /** The page arms for a picker and opens one that belongs to no input, as `showOpenFilePicker()` does. */
  openedForNoInput(): void {
    const arm = this.#arm
    this.#arm = undefined
    arm?.reject(new BrowserError({ class: 'unsupported', message: 'The page opened a file picker that belongs to no <input type="file">, as showOpenFilePicker() opens, and Retest gives files only to an input.' }))
  }

  onDownload(listener: (download: PageDownload) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  get listening(): number {
    return this.#listeners.size
  }

  /** Begins a download, as a link to a file does, and tells every listener of it. */
  begin(parts: { url: string; suggestedFilename: string; startedIn?: DownloadStart; tellsProgress?: boolean }): FakeDownload {
    this.#begun += 1
    const download = new FakeDownload({ guid: `guid-${this.#begun}`, ...parts, tellsProgress: parts.tellsProgress ?? true })
    for (const listener of this.#listeners) listener(download.download)
    return download
  }
}

// Each element object is one node; its key names it and no other, for the test's whole life.
const elementKeys = new WeakMap<FakeElement, string>()
let keysGiven = 0

/** The key the fake's element identity gives an element. */
export function keyOf(element: FakeElement): string {
  const known = elementKeys.get(element)
  if (known !== undefined) return known
  keysGiven += 1
  const key = `node-${keysGiven}`
  elementKeys.set(element, key)
  return key
}

export class AgentFakePage implements OwnedPage {
  readonly browser: AgentFakeBrowser
  readonly options: NewPageOptions
  readonly commands: BrowserCommand[] = []
  readonly #navigation = new Set<(navigation: PageNavigation) => void>()
  readonly #dialogs = new Set<(dialog: UnwaitedDialog) => void>()
  readonly #held = new Set<() => void>()
  elements: FakeElement[] = []
  url: string | undefined
  cookies: StorageState['cookies']
  origins: StorageState['origins']
  changes = 0
  disposed = false
  identified: string | undefined
  /** Typed text, by the test id it went to; never shown back by the page. */
  readonly typed: { testId: string | undefined; value: string; secret?: string }[] = []
  /** The files each input took, by the test id of the input or by the picker that opened for it. */
  readonly given: { to: string; paths: readonly string[] }[] = []
  /** With `files`, the page's file pickers and downloads. */
  readonly fakeFiles: FakeFiles | undefined
  /** What a layout look measures; without it, the page cannot measure its layout. */
  layout: LayoutLook | undefined

  constructor(browser: AgentFakeBrowser, options: NewPageOptions) {
    this.browser = browser
    this.options = options
    this.cookies = options.storageState?.cookies.map((cookie) => ({ ...cookie })) ?? []
    this.origins = options.storageState?.origins.map((origin) => ({ origin: origin.origin, localStorage: origin.localStorage.map((item) => ({ ...item })) })) ?? []
    this.fakeFiles = browser.options.files === true ? new FakeFiles() : undefined
  }

  /** The page's file pickers, and its downloads when its context saves them, as a Chromium page gives them. */
  get files(): FilesCapability | undefined {
    const files = this.fakeFiles
    if (files === undefined) return undefined
    const refused = this.browser.options.downloadsRefused
    const pickers = {
      armFileChooser: () => files.armFileChooser(),
      ...(files.closing === 'none' ? {} : { cancelChooser: (chooser: string, timeoutMs: number) => files.cancelChooser(chooser, timeoutMs) }),
    }
    if (refused !== undefined) return { ...pickers, downloadsRefused: refused }
    if (this.options.downloads === undefined) return pickers
    return { ...pickers, onDownload: (listener: (download: PageDownload) => void) => files.onDownload(listener) }
  }

  /** The test ids of the page's frames, in the order its elements first name them. */
  frames(): string[] {
    return [...new Set(this.elements.flatMap((element) => (element.frame === undefined ? [] : [element.frame])))]
  }

  /**
   * The document a locator's frames reach: the page's own, undefined; the frame one step names by its test id, or by its
   * place among the page's frames as a look at the whole page writes it; or null, for no document the fake has.
   */
  documentOf(locator: LocatorRecipe): string | undefined | null {
    const path: readonly FrameRecipe[] = locator.frame ?? []
    if (path.length === 0) return undefined
    const [step] = path
    if (path.length > 1 || step === undefined) return null
    if (step.by === 'testId') return this.frames().includes(step.value) ? step.value : null
    if (step.by === 'css' && step.selector === 'iframe, frame' && typeof step.pick === 'number') return this.frames()[step.pick] ?? null
    return null
  }

  /** Replaces what the page shows, as an app redrawing does. */
  show(elements: FakeElement[]): void {
    this.elements = elements
    this.changes += 1
  }

  /** The page opens another document on its own. */
  open(path: string): void {
    const url = new URL(path, this.url ?? this.options.baseUrl ?? 'http://127.0.0.1:4173/')
    this.url = `${url.origin}${url.pathname}`
    this.changes += 1
    for (const listener of this.#navigation) listener({ url: this.url, title: Promise.resolve(undefined), cause: 'page', document: 'new' })
  }

  /** Lets every held command answer. */
  release(): void {
    for (const wake of [...this.#held]) wake()
  }

  identify(session: { sessionId: string }): void {
    this.identified = session.sessionId
  }

  async execute(command: BrowserCommand, timeoutMs: number, signal?: AbortSignal): Promise<CommandResult> {
    return this.run(command, timeoutMs, signal, undefined)
  }

  /** Runs a command; with `pin`, the element the command's locator finds once it is ready must be the node `pin` keys. */
  async run(command: BrowserCommand, timeoutMs: number, signal: AbortSignal | undefined, pin: string | undefined): Promise<CommandResult> {
    this.commands.push(command)
    if (!this.browser.connected) return { ok: false, failure: { class: 'session_lost', message: 'The fake page lost its browser.' } }
    if (this.browser.options.hold === command.kind) {
      const stopped = await this.#wait(timeoutMs, signal)
      if (stopped !== undefined) return { ok: false, failure: { ...stopped, details: { ...stopped.details, inputSent: this.browser.options.holdSendsInput === true } } }
    }
    if (!this.browser.connected) return { ok: false, failure: { class: 'outcome_unknown', message: 'The fake page lost its browser after the input went.' } }
    switch (command.kind) {
      case 'goto': {
        this.open(command.url)
        return { ok: true, kind: 'goto', url: this.url ?? command.url }
      }
      case 'observe':
        return { ok: true, kind: 'observe', observation: this.#observe(command.locator), changes: this.changes, ...this.facts() }
      case 'observePage':
        return { ok: true, kind: 'observePage', observation: { url: this.url ?? null, title: '' }, changes: this.changes }
      // A press at a point finds no element; the pointer goes where it was sent, as Chrome's driver says it went.
      case 'clickAt':
        this.changes += 1
        return { ok: true, kind: 'clickAt', point: { x: command.x, y: command.y } }
      case 'observeLayout':
        if (this.layout === undefined) return { ok: false, failure: { class: 'unsupported', message: 'The fake page cannot observeLayout.' } }
        return { ok: true, kind: 'observeLayout', observation: structuredClone(this.layout), changes: this.changes, ...this.facts() }
      case 'setChooserFiles': {
        if (this.fakeFiles?.caught(command.chooser) !== true) return { ok: false, failure: { class: 'usage', message: 'Could not give the file picker files: it is not a picker this page caught.', details: { inputSent: false } } }
        const refusal = this.fakeFiles?.refusal
        if (refusal !== undefined) return { ok: false, failure: refusal }
        this.given.push({ to: command.chooser, paths: command.paths })
        return { ok: true, kind: 'setChooserFiles', files: command.paths.map(fileRecordOf) }
      }
      case 'reload':
      case 'goBack':
      case 'goForward':
      case 'dragTo':
        return { ok: false, failure: { class: 'unsupported', message: `The fake page cannot ${command.kind}.` } }
      default:
        break
    }
    if (!('locator' in command) || command.locator === undefined) return { ok: true, kind: command.kind === 'press' ? 'press' : 'scroll' }
    const found = this.find(command.locator)
    if (found.length === 0) return { ok: false, failure: { class: 'not_found', message: `${describeLocator(command.locator)} matched no element.` } }
    if (found.length > 1) return { ok: false, failure: { class: 'ambiguous', message: `${describeLocator(command.locator)} matched ${found.length} elements.` } }
    const [element] = found
    if (pin !== undefined && (element === undefined || keyOf(element) !== pin)) {
      return { ok: false, failure: { class: 'not_actionable', message: `${describeLocator(command.locator)} finds another element than the one pinned.`, details: { refused: 'moved', inputSent: false } } }
    }
    this.changes += 1
    if (command.kind === 'fill') {
      this.typed.push({ testId: element?.testId, value: command.value, ...(command.secret === undefined ? {} : { secret: command.secret }) })
      return { ok: true, kind: 'fill' }
    }
    if (command.kind === 'setInputFiles') {
      this.given.push({ to: element?.testId ?? '', paths: command.paths })
      return { ok: true, kind: 'setInputFiles', files: command.paths.map(fileRecordOf) }
    }
    if (command.kind === 'click' && element?.picker === 'no-input') this.fakeFiles?.openedForNoInput()
    // A picker nobody armed for fails the click that opened it, as every driver's does.
    if (command.kind === 'click' && (element?.picker === 'one' || element?.picker === 'several') && this.fakeFiles?.opened(element.picker === 'several') === undefined) {
      const message = `The page opened a file picker as Retest went to click ${describeLocator(command.locator)}, and nothing was waiting for one. Retest closed the picker.`
      return { ok: false, failure: { class: 'not_actionable', message, details: { picker: 'file', inputSent: true } } }
    }
    if (command.kind === 'click' && element?.failsAfterPicker === true) {
      const message = `The page showed an alert dialog as Retest clicked ${describeLocator(command.locator)}. Retest dismissed it.`
      return { ok: false, failure: { class: 'not_actionable', message, details: { inputSent: true } } }
    }
    if (command.kind === 'select' || command.kind === 'check' || command.kind === 'uncheck') return { ok: true, kind: command.kind, changed: true }
    if (element?.testId === 'sign-in') this.cookies = [{ name: 'session', value: `signed-in-${this.browser.pages.indexOf(this)}`, domain: '127.0.0.1', path: '/', expires: -1, httpOnly: true, secure: false }]
    const { pointsAt } = this.browser.options
    if ((command.kind === 'click' || command.kind === 'hover') && pointsAt !== undefined) return { ok: true, kind: command.kind, point: { x: pointsAt.x, y: pointsAt.y } }
    return { ok: true, kind: command.kind }
  }

  /** How many times the page's text was read. */
  reads = 0

  async readPage(queries: readonly TextQuery[]): Promise<PageReading> {
    this.reads += 1
    if (!this.browser.connected) throw new Error('The fake page lost its browser.')
    if (this.reads <= (this.browser.options.lateReads ?? 0)) throw Object.assign(new Error('Could not read the page in time.'), { failure: { class: 'timeout', message: 'Could not read the page within 1 ms.' } })
    const text = this.elements.filter((element) => element.visible !== false).map((element) => element.text).join('\n')
    return { url: this.url, navigating: false, found: queries.map((query) => pageTextHolds(text, query)) }
  }

  onNavigation(listener: (navigation: PageNavigation) => void): () => void {
    this.#navigation.add(listener)
    return () => this.#navigation.delete(listener)
  }

  onUnwaitedDialog(listener: (dialog: UnwaitedDialog) => void): () => void {
    this.#dialogs.add(listener)
    return () => this.#dialogs.delete(listener)
  }

  /** The page shows an alert between commands, which Retest dismissed. */
  showDialog(message: string): void {
    for (const listener of this.#dialogs) listener({ type: 'alert', message, answered: 'dismissed', during: false })
  }

  async captureState(): Promise<StorageState> {
    return { cookies: this.cookies.map((cookie) => ({ ...cookie })), origins: this.origins.map((origin) => ({ origin: origin.origin, localStorage: origin.localStorage.map((item) => ({ ...item })) })) }
  }

  async screenshot(): Promise<Uint8Array> {
    return new Uint8Array([0x89, 0x50, 0x4e, 0x47, this.browser.pages.indexOf(this)])
  }

  async dispose(): Promise<void> {
    if (this.browser.options.disposeHangs === true) return new Promise<void>(() => undefined)
    if (this.browser.options.disposeFails === true) throw new Error('The fake context would not close.')
    this.disposed = true
  }

  // Waits until released, its time runs out or it is stopped; answers the stop's reason when it was stopped or timed out.
  async #wait(timeoutMs: number, signal: AbortSignal | undefined): Promise<Failure | undefined> {
    const { promise, resolve } = Promise.withResolvers<Failure | undefined>()
    const wake = (): void => resolve(undefined)
    this.#held.add(wake)
    const timer = setTimeout(() => resolve({ class: 'timeout', message: `The fake command took longer than ${timeoutMs} ms.` }), timeoutMs)
    const stop = (): void => {
      const parsed = parse(failureSchema, signal?.reason)
      resolve(parsed.ok ? parsed.value : { class: 'interrupted', message: 'Stopped.' })
    }
    if (signal?.aborted === true) stop()
    signal?.addEventListener('abort', stop, { once: true })
    const answer = await promise
    this.#held.delete(wake)
    clearTimeout(timer)
    signal?.removeEventListener('abort', stop)
    return answer
  }

  facts(): { page?: { url: string } } {
    return this.url === undefined ? {} : { page: { url: this.url } }
  }

  /** The elements a locator finds now, in the document its frames reach, in the page's order. */
  find(locator: LocatorRecipe): FakeElement[] {
    const document = this.documentOf(locator)
    return document === null ? [] : this.findIn(document, locator)
  }

  /** The elements a locator's own steps find now in one document, the page's own or a frame's, in the page's order. */
  findIn(document: string | undefined, locator: LocatorRecipe): FakeElement[] {
    const steps = locatorSteps(locator)
    if (steps.length !== 1) return []
    const [step] = steps
    if (step === undefined) return []
    const matched = this.elements.filter((element) => {
      if (element.frame !== document) return false
      if (step.by === 'testId') return element.testId === step.value
      if (step.by === 'role') return element.role === step.role && (step.name === undefined || element.name === step.name)
      if (step.by === 'text') return typeof step.text === 'string' && element.text === step.text
      return false
    })
    if (step.pick === undefined) return matched
    const index = step.pick === 'first' ? 0 : step.pick === 'last' ? matched.length - 1 : step.pick < 0 ? matched.length + step.pick : step.pick
    const kept = matched[index]
    return kept === undefined ? [] : [kept]
  }

  #observe(locator: LocatorRecipe): Observation {
    return observationOf(this.find(locator).map((element) => ({ text: element.text, visible: element.visible !== false })))
  }
}

/** A page whose driver offers element identity: keyed reads, and actions pinned to one node. */
export class AgentKeyedPage extends AgentFakePage implements ElementIdentity {
  /** Runs after each keyed read, as a page that changes between two reads does. */
  afterRead: (() => void) | undefined

  async readElements(locators: readonly LocatorRecipe[]): Promise<KeyedReading> {
    for (const locator of locators) this.commands.push({ kind: 'observe', locator })
    if (!this.browser.connected) return { ok: false, failure: { class: 'session_lost', message: 'The fake page lost its browser.' } }
    const reads = locators.map((locator) => {
      // A frame the fake does not have holds nothing, as a page says of a frame whose element is not there.
      if (this.documentOf(locator) === null) return { observation: { ...observationOf([]), emptyStep: { frame: 0, step: 0, matched: 0 } }, keys: [] }
      const found = this.find(locator)
      return { observation: observationOf(found.map((element) => ({ text: element.text, visible: element.visible !== false }))), keys: found.slice(0, 100).map(keyOf) }
    })
    this.afterRead?.()
    return { ok: true, reads, ...this.facts() }
  }

  async dispatchTo(command: BrowserCommand, key: string, timeoutMs: number, signal?: AbortSignal): Promise<DispatchedCommand> {
    const result = await this.run(command, timeoutMs, signal, key)
    return { result, input: inputOf(result) }
  }
}

/** The first bytes of a PNG and of a JPEG, which is all a fake frame holds. */
export const fakePng: Uint8Array = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
export const fakeJpeg: Uint8Array = new Uint8Array([0xff, 0xd8, 0xff, 0xe0])

/**
 * A keyed page whose driver gives an open page a new screen and takes one frame as asked, as Chromium's does: each
 * screen it was given and each frame's options are kept, `screenRefusal`, when set, refuses the next screens as the
 * driver refuses another user agent or touch screen, and `screenAfter` holds their answer.
 */
export class AgentScreenPage extends AgentKeyedPage {
  readonly screens: Emulation[] = []
  readonly framesTaken: FrameOptions[] = []
  screenRefusal: Failure | undefined
  /** Set, a new screen answers only once this settles, as a browser slow to take it does. */
  screenAfter: Promise<void> | undefined

  async setEmulation(emulation: Emulation): Promise<RequestResult> {
    await this.screenAfter
    if (this.screenRefusal !== undefined) return { ok: false, failure: this.screenRefusal }
    this.screens.push(emulation)
    return { ok: true }
  }

  async takeFrame(options: FrameOptions): Promise<Uint8Array> {
    this.framesTaken.push(options)
    return options.format === 'png' ? fakePng : fakeJpeg
  }
}

// A file as an input takes it, named by the last part of its path; the fake reads no file, so it counts no bytes.
function fileRecordOf(path: string): FileRecord {
  return { name: basename(path), size: 0 }
}

// How far a fake command's input got, as the fake's answers say.
function inputOf(result: CommandResult): InputDispatch {
  if (result.ok) return 'sent'
  const sent = result.failure.details?.['inputSent']
  if (typeof sent === 'boolean') return sent ? 'sent' : 'not_sent'
  return ['not_found', 'ambiguous', 'not_actionable', 'session_lost', 'unsupported'].includes(result.failure.class) ? 'not_sent' : 'unknown'
}

// Each element object is one DOM node to a look at the whole page, by a number of its own.
const nodeIds = new WeakMap<FakeElement, number>()
let nodesGiven = 0

/** The number a look at the whole page of the fake gives an element as its DOM node id. */
export function nodeIdOf(element: FakeElement): number {
  const known = nodeIds.get(element)
  if (known !== undefined) return known
  nodesGiven += 1
  nodeIds.set(element, nodesGiven)
  return nodesGiven
}

/**
 * A page whose driver also looks at the whole page: a root holding each element the page shows, by its role and name
 * or its text, and finds an element of such a look again by its node id, keyed as the keyed page keys it. With
 * `documentGone`, the document each element was looked at in is no longer there.
 */
export class AgentTreePage extends AgentKeyedPage implements TreeNodeIdentity {
  /** Each element a session asked the page to find again, with the locators it asked about. */
  readonly placings: { element: string; locators: readonly LocatorRecipe[] }[] = []
  documentGone = false

  override async run(command: BrowserCommand, timeoutMs: number, signal: AbortSignal | undefined, pin: string | undefined): Promise<CommandResult> {
    if (command.kind !== 'observeTree') return super.run(command, timeoutMs, signal, pin)
    this.commands.push(command)
    if (!this.browser.connected) return { ok: false, failure: { class: 'session_lost', message: 'The fake page lost its browser.' } }
    const nodes: TreeNode[] = [{ depth: 0, role: 'RootWebArea', name: 'Fake page' }]
    for (const [place, element] of this.elements.entries()) nodes.push({ depth: 1, role: element.role ?? 'generic', name: element.name ?? element.text, element: place })
    const elements = this.elements.map((element) => String(nodeIdOf(element)))
    return { ok: true, kind: 'observeTree', observation: { nodes, nodesTruncated: false, elements }, changes: this.changes, ...this.facts() }
  }

  async placeTreeNode(handle: string, locators: readonly LocatorRecipe[]): Promise<NodePlacing> {
    this.placings.push({ element: handle, locators })
    if (!this.browser.connected) return { ok: false, failure: { class: 'session_lost', message: 'The fake page lost its browser.' } }
    if (this.documentGone) return { ok: true, found: false, gone: 'document' }
    const element = this.elements.find((each) => String(nodeIdOf(each)) === handle)
    if (element === undefined) return { ok: true, found: false, gone: 'element' }
    // Each locator's own steps are read in the element's own document, as a driver reads them.
    const places = locators.map((locator) => {
      const found = this.findIn(element.frame, locator)
      return { place: found.indexOf(element), count: found.length }
    })
    const frame: FrameRecipe[] = element.frame === undefined ? [] : [{ by: 'css', selector: 'iframe, frame', pick: this.frames().indexOf(element.frame) }]
    return { ok: true, found: true, key: keyOf(element), frame, places }
  }
}

/** A page whose driver gives a frame source, as Chromium's does, and keeps the encoding each source was asked for. */
export class AgentFramedPage extends AgentFakePage {
  readonly sources: FakeFrameSource[] = []
  readonly encodings: (ChromiumCaptureOptions | undefined)[] = []

  frameSource(identity: RecordIdentity, options?: ChromiumCaptureOptions): FrameSource {
    const source = new FakeFrameSource(identity)
    this.sources.push(source)
    this.encodings.push(options)
    return source
  }
}

/** What the fake's collection says it hears. */
export const fakeScope: DiagnosticCollection['scope'] = {
  engine: 'chromium',
  source: 'page_target',
  console: { covered: ['top_level_document'], notCovered: ['service_workers'] },
  network: { covered: ['top_level_document'], notCovered: ['service_workers'] },
}

/** A page whose driver collects what it says and asks for: a test feeds the sink the host gave it. */
export class AgentDiagnosedPage extends AgentFakePage {
  sink: DiagnosticSink | undefined
  stopped = 0

  async collectDiagnostics(sink: DiagnosticSink): Promise<DiagnosticCollection> {
    this.sink = sink
    const { consoleUnavailable: reason, diagnosticsAfter, collectionStopThrows } = this.browser.options
    await diagnosticsAfter
    return {
      scope: fakeScope,
      ...(reason === undefined ? {} : { unavailable: { console: reason } }),
      stop: () => {
        this.stopped += 1
        if (collectionStopThrows === true) throw new Error('The fake collection would not stop.')
      },
    }
  }
}

export class FakeFrameSource implements FrameSource {
  readonly name = 'chromium' as const
  readonly identity: RecordIdentity
  stopped = 0
  /** Set, the start fails for this reason, as a screencast Chrome refused does. */
  refusing: string | undefined
  #capture: StartCapture | undefined

  constructor(identity: RecordIdentity) {
    this.identity = identity
  }

  availability(): CaptureAvailability {
    return { available: true, mode: 'screencast' }
  }

  // A source captures once, as Chromium's does: a second start is refused, and the first capture runs on.
  async start(capture: StartCapture): Promise<CaptureStart> {
    if (this.#capture !== undefined) return { ok: false, reason: 'This capture has started before; a source captures once.' }
    if (this.refusing !== undefined) return { ok: false, reason: this.refusing }
    this.#capture = capture
    return { ok: true, mode: 'screencast' }
  }

  /** The capture ends on its own, as when its page went, and tells the one who started it. */
  end(reason: string): void {
    this.#capture?.ended(reason)
  }

  async stop(): Promise<CaptureStats> {
    this.stopped += 1
    return { mode: 'screencast', requestedFps: 1, delivered: 0, superseded: 0, dropped: 0, problems: [] }
  }
}

// Above any process id an operating system hands out.
const firstFakePid = 2 ** 31 - 1

export class AgentFakeBrowser implements OwnedBrowser {
  readonly product = 'FakeBrowser'
  readonly version = '1.0'
  readonly userAgent = 'FakeBrowser/1.0'
  readonly pid: number
  readonly executablePath: string
  readonly options: AgentFakeOptions
  readonly launchOptions: LaunchOptions
  readonly pages: AgentFakePage[] = []
  readonly #listeners = new Set<(reason: string) => void>()
  #reason: string | undefined
  connected = true
  closed = false

  constructor(options: AgentFakeOptions, launchOptions: LaunchOptions, pid: number) {
    this.options = options
    this.launchOptions = launchOptions
    this.executablePath = launchOptions.executablePath
    this.pid = pid
  }

  get identity(): WebRuntimeIdentity | undefined {
    const engine = this.options.states
    return engine === undefined ? undefined : { kind: 'web', engine, product: this.product, version: this.version, executablePath: this.executablePath, processIds: [this.pid] }
  }

  async newPage(options: NewPageOptions): Promise<AgentFakePage> {
    await this.options.holdOpening
    if (!this.connected) throw new Error('The fake browser is not connected.')
    const refusal = this.options.refuses?.(options)
    if (refusal !== undefined) throw new BrowserError(refusal)
    const page = this.#pageFor(options)
    this.pages.push(page)
    return page
  }

  #pageFor(options: NewPageOptions): AgentFakePage {
    if (this.options.tree === true) return new AgentTreePage(this, options)
    if (this.options.screen === true) return new AgentScreenPage(this, options)
    if (this.options.identity === true) return new AgentKeyedPage(this, options)
    if (this.options.frameSource === true) return new AgentFramedPage(this, options)
    if (this.options.diagnostics === true) return new AgentDiagnosedPage(this, options)
    return new AgentFakePage(this, options)
  }

  onDisconnect(listener: (reason: string) => void): () => void {
    if (this.#reason !== undefined) {
      const reason = this.#reason
      queueMicrotask(() => listener(reason))
      return () => undefined
    }
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  async close(): Promise<void> {
    this.closed = true
    this.disconnect('The fake browser was closed.')
    if (this.options.closeFails !== undefined) throw new Error(this.options.closeFails)
  }

  disconnect(reason: string): void {
    if (!this.connected) return
    this.connected = false
    this.#reason = reason
    for (const listener of this.#listeners) listener(reason)
  }
}

/** A launcher that records every fake browser it starts. */
export function agentFakeLauncher(options: AgentFakeOptions = {}): { launch: AgentLauncher; browsers: AgentFakeBrowser[]; calls: { count: number } } {
  const browsers: AgentFakeBrowser[] = []
  const launched = async (launchOptions: LaunchOptions): Promise<AgentFakeBrowser> => {
    await options.launchAfter
    if (options.launchFails !== undefined) throw new Error(options.launchFails)
    const browser = new AgentFakeBrowser(options, launchOptions, firstFakePid - browsers.length)
    browsers.push(browser)
    return browser
  }
  const calls = { count: 0 }
  const launch: AgentLauncher = (launchOptions) => {
    calls.count += 1
    if (options.launchThrows !== undefined) throw new Error(options.launchThrows)
    return launched(launchOptions)
  }
  return { launch, browsers, calls }
}

/** Waits a tick, so promise chains of a release settle. */
export function settle(): Promise<void> {
  return sleep(5)
}

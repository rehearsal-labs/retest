import type { BrowserCommand, ChooserArm, FilesCapability, NewPageOptions, PageDownload, RequestResult, ResolvedInputFiles, WebSession } from '../../browser/contract.ts'
import type { DialogArming, DialogReply, UnwaitedDialog } from '../../browser/dialogs.ts'
import type { PopupArming, PopupWaitOptions } from '../../browser/popups.ts'
import type { CommandResult } from '../../protocol/commands.ts'
import type { DialogType } from '../../protocol/dialogs.ts'
import type { Failure } from '../../protocol/failures.ts'
import { Call } from './call.ts'
import type { Dialog, Download, FileChooser, Page } from './library.ts'
import type { UnaskedWindows } from './page-events-windows.ts'
import type { RawState } from './raw.ts'
import type { PageSession } from './session.ts'
import { heldByDialog, keptByBeforeunload, unwaitedDialogFailure, withKeptPage, withUnwaitedDialog } from '../../browser/dialogs.ts'
import { Listeners } from '../../browser/listeners.ts'
import { keepGuardRecord } from './guard.ts'
import { answerUnseen, PageDialogs } from './page-events-dialogs.ts'
import { pageDownload, PageFileChoosers } from './page-events-files.ts'
import { closePage, disposePopup, PagePopups } from './page-events-popups.ts'
import { sendsGesture, WindowAllowance } from './page-events-windows.ts'
import { answerWhenLeft, dialogKind } from './raw.ts'

// Lane B3, what the page opens: JavaScript dialogs, file pickers, downloads, popups and new windows, and closing a page
// (R8). Playwright's defaults are the opposite of R8's: it dismisses a dialog nobody listens for and lets the action
// pass, it lets a file picker nobody listens for go, and it switches the popup blocker off. So this lane listens to the
// page from the moment it exists, on Chromium, Firefox and WebKit alike:
//
// - A dialog the test waited for is handed to it and answered as it says (page-events-dialogs.ts). One nobody waited
//   for is dismissed, or a `beforeunload` accepted, so the page stays usable, and the command that ran meanwhile fails
//   `not_actionable`, naming it; one that opened between commands is told to the runner, which fails the test. No
//   dialog is ever answered as a pass.
// - A file picker the test waited for takes the files it is given; one nobody waited for is closed unanswered and fails
//   the action that opened it (page-events-files.ts).
// - A download is saved into the page's downloads folder, for the runner to keep, name and read for secrets.
// - A window is kept only on the back of a click, a tap or a key press Retest sent to the page in the last five seconds,
//   one window each, and any other is closed at once as blocked (page-events-windows.ts). A kept one is a page of its
//   own (page-events-popups.ts). This part asks the kind of target: an Electron app's window keeps every window its
//   document opens, since a person's Electron app blocks none (`UnaskedWindows`, lane B8).

// How long one read that lets the browser's word of a picker arrive may take; past it, the action answers as it is.
const heardOutReadMs = 250
// What the end-of-body ask keeps back of its time, so the count is handed over before the runner stops waiting.
const unaskedMarginMs = 50

// Whether `reading` settles within `timeoutMs`; what it gives or throws is not needed.
async function boundedRead(reading: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs)
  })
  try {
    await Promise.race([reading.then(() => undefined, () => undefined), late])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * A command's timeout while a dialog another page of the test was given is open: on Chromium and WebKit a page shares
 * its process with the pages it opens to its own site, and a dialog in one holds them all, so the timeout says which.
 *
 * @example withDialogElsewhere(timedOut, 'alert').details?.['dialogElsewhere'] // 'alert'
 */
export function withDialogElsewhere(failure: Failure, type: DialogType): Failure {
  const message = `${failure.message} Another page of this test shows ${type === 'alert' ? 'an' : 'a'} ${type} dialog it was given, which holds this page too while it is open. Answer that dialog first.`
  return { ...failure, message, details: { ...failure.details, dialogElsewhere: type } }
}

/** What the page's context is opened with for this lane: downloads saved only when the page has a folder for them. */
export function eventContextOptions(options: NewPageOptions): { readonly acceptDownloads: boolean } {
  return { acceptDownloads: options.downloads !== undefined }
}

/**
 * What the events of one page need besides its session: whether it is a page Retest opened in a context of its own,
 * which tells of its context's downloads, or a popup; the folder downloads are saved in; how a popup becomes a page of
 * its own; where the browser's log is; and how the browser's loss is heard. `context` is what a page and its popups
 * share.
 */
export type PageEventsOptions = {
  readonly kind: 'page' | 'popup'
  readonly downloads: string | undefined
  readonly openPopup: (popup: Page) => WebSession
  readonly note: ((line: string) => void) | undefined
  readonly onBrowserLost: (listener: (reason: string) => void) => () => void
  readonly context: ContextEvents
  /** Lane B8: what becomes of a window the page opens with no input of Retest's behind it (`UnaskedWindows`). */
  readonly unasked: UnaskedWindows
  /** Lane D9: how the page's browser stands with raw access, when it was launched for one raw test alone. */
  readonly raw?: RawState | undefined
}

/**
 * What the pages of one browser context share: every page of it that has been set up, and the dialogs of each, since a
 * dialog one of them shows can hold the others, as it does on Chromium and WebKit for the pages a page opens to its
 * own site, which share its process.
 */
export type ContextEvents = { readonly seen: WeakSet<Page>; readonly dialogs: Set<PageDialogs> }

/** What a page Retest opened shares with the popups it and they open. */
export function contextEvents(): ContextEvents {
  return { seen: new WeakSet<Page>(), dialogs: new Set<PageDialogs>() }
}

/** One command as this lane wraps it: the command, as failures name it, and its call. */
export type Wrapped = { readonly command: BrowserCommand; readonly described: string; readonly call: Call }

/** The dialogs, file pickers, downloads, popups and windows of one page. */
export class PageEvents {
  readonly #session: PageSession
  readonly #dialogs: PageDialogs
  readonly #choosers: PageFileChoosers
  readonly #windows = new WindowAllowance()
  readonly #popups: PagePopups
  readonly #downloads: Listeners<PageDownload>
  readonly #folder: string | undefined
  readonly #stops: (() => void)[] = []
  readonly #context: ContextEvents
  #browserLost: string | undefined

  constructor(session: PageSession, options: PageEventsOptions) {
    this.#session = session
    this.#dialogs = new PageDialogs(session.onListenerError, options.raw)
    this.#choosers = new PageFileChoosers(options.raw)
    this.#downloads = new Listeners(session.onListenerError)
    const { page, context } = session
    this.#context = options.context
    options.context.seen.add(page)
    options.context.dialogs.add(this.#dialogs)
    this.#stops.push(() => options.context.dialogs.delete(this.#dialogs))
    const dialog = (opened: Dialog): void => this.#dialogs.opened(opened)
    const chooser = (opened: FileChooser): void => this.#choosers.opened(opened)
    page.on('dialog', dialog)
    page.on('filechooser', chooser)
    this.#stops.push(() => page.off('dialog', dialog), () => page.off('filechooser', chooser))
    this.#popups = new PagePopups({
      page,
      windows: this.#windows,
      open: options.openPopup,
      forward: (unwaited) => this.#dialogs.forward(unwaited),
      browserLost: () => this.#browserLost,
      note: options.note,
      onListenerError: session.onListenerError,
      unasked: options.unasked,
      raw: options.raw,
    })
    const lose = (reason: string): void => this.#lost(reason)
    const closed = (): void => lose('the page was closed')
    const crashed = (): void => lose('the page crashed')
    page.on('close', closed)
    page.on('crash', crashed)
    this.#stops.push(() => page.off('close', closed), () => page.off('crash', crashed))
    this.#stops.push(options.onBrowserLost((reason) => {
      this.#browserLost ??= reason
      lose(reason)
    }))
    this.#folder = options.kind === 'page' ? options.downloads : undefined
    if (options.kind !== 'page') return
    // The page Retest opened hears its context's own: every download of it and its popups, and a dialog of a popup in
    // the moment before that popup is set up, which Playwright would otherwise answer by itself.
    const unseen = (opened: Dialog): void => {
      const from = opened.page()
      if (from !== null && options.context.seen.has(from)) return
      const raw = options.raw
      if (raw?.shared !== true) return this.#dialogs.forward(answerUnseen(opened))
      // Lane D9: a page the raw test opened in this context is its own to answer; one nobody answers fails as any does.
      const type = dialogKind(opened)
      const message = opened.message()
      void answerWhenLeft(opened, raw.graceMs).then((answered) => {
        if (answered === 'retest') this.#dialogs.forward({ type, message, answered: type === 'beforeunload' ? 'accepted' : 'dismissed', during: false, popup: true })
        else if (answered === 'test') raw.note(`A page the test opened showed ${type === 'alert' ? 'an' : 'a'} ${type} dialog, and the test answered it itself through raw Playwright access.`)
      })
    }
    context.on('dialog', unseen)
    this.#stops.push(() => context.off('dialog', unseen))
    const folder = this.#folder
    if (folder === undefined) return
    const download = (began: Download): void => this.#downloads.emit(pageDownload(began, folder, began.page() === page ? undefined : 'popup'))
    context.on('download', download)
    this.#stops.push(() => context.off('download', download))
  }

  /**
   * Runs one command of the page, and holds R8 around it. A dialog the test was given and has not answered holds the
   * page, so a command sent meanwhile fails at once, sending nothing, and one whose time ran out says why. A dialog
   * Retest answered while the command ran fails it, after its own failure when it failed of its own accord; a
   * `beforeunload` the test dismissed is the failure of the navigation it stopped. A file picker nobody waited for fails
   * the action that opened it, or the next action before it sends anything. A click, a tap or a key press lets the page
   * open one window.
   */
  async around(wrapped: Wrapped, run: () => Promise<CommandResult>): Promise<CommandResult> {
    // What the guard on input did for the command goes out with whatever result the command ends with.
    return keepGuardRecord(await this.#around(wrapped, run), wrapped.call.guard)
  }

  async #around({ command, described, call }: Wrapped, run: () => Promise<CommandResult>): Promise<CommandResult> {
    const holding = this.#dialogs.held
    if (holding !== undefined) return { ok: false, failure: heldByDialog(described, holding.type, false) }
    const acting = !command.kind.startsWith('observe')
    const dialogs = this.#dialogs.commandStarted()
    const gesture = sendsGesture(command.kind) ? this.#windows.began(() => call.inputSent) : undefined
    let result: CommandResult
    try {
      result = await this.#choosers.around(acting, described, async () => {
        const ran = await run()
        if (gesture !== undefined && ran.ok && call.inputSent) await this.#heardOut(call)
        return ran
      })
    } finally {
      gesture?.(call.inputSent)
    }
    const during = dialogs()
    // A navigation the guard heard begin, whose beforeunload the test dismissed, will not happen.
    if (during.kept) this.#session.navigation.stayed()
    const held = this.#dialogs.held
    if (!result.ok && held !== undefined) return { ok: false, failure: heldByDialog(described, held.type, call.inputSent) }
    if (during.unwaited !== undefined) {
      const failure = result.ok ? unwaitedDialogFailure(described, during.unwaited, call.inputSent) : withUnwaitedDialog(result.failure, during.unwaited)
      return { ok: false, failure }
    }
    if (!result.ok && during.kept) {
      const failure = result.failure.class === 'timeout' ? withKeptPage(result.failure) : keptByBeforeunload(described, call.inputSent)
      return { ok: false, failure }
    }
    const elsewhere = result.ok || result.failure.class !== 'timeout' ? undefined : this.#heldElsewhere()
    if (!result.ok && elsewhere !== undefined) return { ok: false, failure: withDialogElsewhere(result.failure, elsewhere) }
    return result
  }

  /** The kind of the dialog the test was given and has not answered, which holds the page, or undefined. */
  heldDialog(): DialogType | undefined {
    return this.#dialogs.held?.type
  }

  /** Hears each `beforeunload` dialog the test dismisses, which keeps the page where it was. Returns a stop. */
  onPageKept(listener: () => void): () => void {
    return this.#dialogs.onPageKept(listener)
  }

  armDialog(timeoutMs: number, signal?: AbortSignal): DialogArming {
    return this.#dialogs.arm(timeoutMs, signal)
  }

  answerDialog(id: string, reply: DialogReply, timeoutMs: number): Promise<RequestResult> {
    return this.#dialogs.answer(id, reply, timeoutMs)
  }

  onUnwaitedDialog(listener: (dialog: UnwaitedDialog) => void): () => void {
    return this.#dialogs.onUnwaited(listener)
  }

  armPopup(options: PopupWaitOptions): Promise<PopupArming> {
    return this.#popups.arm(options)
  }

  /** The page's file pickers, and, on a page with a downloads folder, the downloads its context makes. */
  get files(): FilesCapability {
    const armFileChooser = (): ChooserArm => this.#choosers.armFileChooser()
    // Lane C2: Playwright tells of a picker after a step of its own, so the count is taken once that word is heard. Review
    // finding 4: the count is already in Retest's process, so the reads that let that word arrive take only the time the
    // ask gives them, and the count is handed over whether or not they came back: a picker already heard is never lost.
    const unasked = async (timeoutMs: number): Promise<number> => {
      await this.#heardOut(new Call({ timeoutMs: Math.max(1, timeoutMs - unaskedMarginMs) }))
      return this.#choosers.takeUnexpected()
    }
    if (this.#folder === undefined) return { armFileChooser, unasked }
    return { armFileChooser, unasked, onDownload: (listener) => this.#downloads.add(listener) }
  }

  /** `setChooserFiles`: gives the input of a picker the page caught the files. */
  setChooserFiles(command: Extract<ResolvedInputFiles, { kind: 'setChooserFiles' }>, call: Call): Promise<CommandResult> {
    return this.#choosers.setFiles(command, call)
  }

  /** `close`: closes the page, its `beforeunload` handlers first. */
  closePage(call: Call): Promise<CommandResult> {
    return closePage({ page: this.#session.page, dialogs: this.#dialogs, call })
  }

  /**
   * Closes the pages this page opened while nothing waited, and, for a popup, the popup itself, within `timeoutMs`;
   * a page Retest opened goes with its context.
   */
  async dispose(kind: 'page' | 'popup', timeoutMs: number): Promise<void> {
    await this.#popups.disposeUnwaited(timeoutMs)
    if (kind === 'popup') await disposePopup(this.#session.page, timeoutMs)
  }

  /** Stops hearing the page, as it is disposed. */
  stop(): void {
    for (const stop of this.#stops.splice(0)) stop()
    this.#downloads.clear()
  }

  // Playwright tells of a file picker after a step of its own in the page, so a click that opened one can answer
  // first. Two reads of the page's title in Playwright's own world, one after the other, come back only after the
  // browser's word of such a picker has been told. A dialog open on the page would hold those reads, and none is read.
  // After a command, within what is left of its time, never past it (review of phase B, finding 8); at a test's end, when
  // no command runs, each read takes its own short time.
  async #heardOut(call?: Call): Promise<void> {
    for (let read = 0; read < 2; read += 1) {
      if (this.#dialogs.open !== undefined || this.#session.lost() !== undefined) return
      const left = call === undefined ? heardOutReadMs : call.deadline.remainingMs
      if (left <= 0) return
      await boundedRead(this.#session.page.title(), Math.min(heardOutReadMs, left))
    }
  }

  // A dialog another page of the context was given and has not answered, which can hold this page too.
  #heldElsewhere(): DialogType | undefined {
    for (const dialogs of this.#context.dialogs) {
      if (dialogs === this.#dialogs) continue
      const held = dialogs.held
      if (held !== undefined) return held.type
    }
    return undefined
  }

  #lost(reason: string): void {
    this.#dialogs.lost(reason)
    this.#choosers.lost(reason)
    this.#popups.lost(reason)
  }
}

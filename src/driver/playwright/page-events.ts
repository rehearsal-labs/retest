import type { BrowserCommand, ChooserArm, FilesCapability, NewPageOptions, RequestResult } from '../../browser/contract.ts'
import type { DialogArming, UnwaitedDialog } from '../../browser/dialogs.ts'
import type { PopupArming, PopupWaitOptions } from '../../browser/popups.ts'
import type { CommandResult } from '../../protocol/commands.ts'
import type { DialogType } from '../../protocol/dialogs.ts'
import type { Failure } from '../../protocol/failures.ts'
import type { Dialog } from './library.ts'
import type { PageSession } from './session.ts'
import { Listeners } from '../../browser/listeners.ts'
import { isDialogType } from '../../protocol/dialogs.ts'
import { notBuilt, notBuiltError } from './not-built.ts'

// Lane B3, what the page opens: dialogs, file pickers, popups and windows, downloads (R8). Not built yet. Until it is,
// nothing the page opens passes in silence. Playwright answers a dialog nobody listens for by itself and lets the action
// pass, so this lane listens from the moment the page opens: each dialog is dismissed, as a person closing it would, and
// fails the command it opened during, or is told to the runner when none was running; each file picker is caught, given
// no files, and fails its command the same way. Downloads are refused by the page's context. Popups and windows the page
// opens are not caught yet; they stay open in the page's context until it closes.

/** Something the page opened while a command ran, which fails that command. */
export type OpenedDuringCommand = { readonly kind: 'dialog'; readonly type: DialogType; readonly message: string } | { readonly kind: 'file picker' }

/** What the page's context is opened with for this lane: downloads refused until downloads are built. */
export function eventContextOptions(_options: NewPageOptions): { readonly acceptDownloads: boolean } {
  return { acceptDownloads: false }
}

/** The dialogs, file pickers, popups and downloads of one page. */
export class PageEvents {
  readonly #unwaited: Listeners<UnwaitedDialog>
  // What the page opened during the command running now, in order; undefined while no command runs.
  #during: OpenedDuringCommand[] | undefined

  constructor(session: PageSession) {
    this.#unwaited = new Listeners(session.onListenerError)
    session.page.on('dialog', (dialog) => this.#dialogOpened(dialog))
    session.page.on('filechooser', () => this.#during?.push({ kind: 'file picker' }))
  }

  /** Starts hearing what the page opens while one command runs. The function it returns ends that and says what opened. */
  commandStarted(): () => OpenedDuringCommand | undefined {
    const during: OpenedDuringCommand[] = []
    this.#during = during
    return () => {
      if (this.#during === during) this.#during = undefined
      return during[0]
    }
  }

  armDialog(): DialogArming {
    return { ok: false, failure: notBuilt('page.dialog()') }
  }

  answerDialog(): Promise<RequestResult> {
    return Promise.resolve({ ok: false, failure: notBuilt('Answering a dialog') })
  }

  onUnwaitedDialog(listener: (dialog: UnwaitedDialog) => void): () => void {
    return this.#unwaited.add(listener)
  }

  armPopup(_options: PopupWaitOptions): Promise<PopupArming> {
    return Promise.resolve({ ok: false, failure: notBuilt('page.popup()') })
  }

  /** File pickers and downloads: a wait for either is refused by name. */
  get files(): FilesCapability {
    return { armFileChooser: refusedChooser, downloadsRefused: notBuilt('page.download()') }
  }

  /** `setChooserFiles`: there is no picker to give files to yet. */
  setChooserFiles(): CommandResult {
    return { ok: false, failure: notBuilt('fileChooser.setFiles()') }
  }

  /** `close` of a page the app opened: popups are not built yet. */
  closePage(_command: Extract<BrowserCommand, { kind: 'close' }>): CommandResult {
    return { ok: false, failure: notBuilt('Closing a page the app opened, page.close(),') }
  }

  #dialogOpened(dialog: Dialog): void {
    // Dismissed at once, as the page's own event says, so the page goes on as it would for a person who closed it.
    void dialog.dismiss().catch(() => undefined)
    const type = dialog.type()
    if (!isDialogType(type)) return
    const message = dialog.message()
    if (this.#during !== undefined) {
      this.#during.push({ kind: 'dialog', type, message })
      return
    }
    this.#unwaited.emit({ type, message, answered: 'dismissed', during: false })
  }
}

/**
 * A command's answer once the page opened something during it: the command fails, its own failure first when it failed
 * of its own accord, and what the page opened is named after it.
 */
export function withOpenedDuring(result: CommandResult, opened: OpenedDuringCommand, command: string, inputSent: boolean): CommandResult {
  const failure = openedFailure(opened, command, inputSent)
  if (result.ok) return { ok: false, failure }
  return { ok: false, failure: { ...result.failure, message: `${result.failure.message} ${failure.message}`, details: { ...result.failure.details, ...failure.details } } }
}

function openedFailure(opened: OpenedDuringCommand, command: string, inputSent: boolean): Failure {
  if (opened.kind === 'file picker') {
    const message = `The page opened a file picker while Retest tried to ${command}. Retest gave it no files: file pickers are not built yet on the Playwright driver.`
    return { class: 'unsupported', message, details: { filePicker: true, inputSent, member: 'page.fileChooser()', driver: 'playwright' } }
  }
  const article = opened.type === 'alert' ? 'an' : 'a'
  const message = `The page opened ${article} ${opened.type} dialog while Retest tried to ${command}. Retest dismissed it: dialogs are not built yet on the Playwright driver.`
  return { class: 'unsupported', message, details: { dialog: opened.type, dialogMessage: opened.message, answered: 'dismissed', inputSent, member: 'page.dialog()', driver: 'playwright' } }
}

function refusedChooser(): ChooserArm {
  const opened = Promise.reject(notBuiltError('page.fileChooser()'))
  opened.catch(() => undefined)
  return { opened, release: () => undefined }
}

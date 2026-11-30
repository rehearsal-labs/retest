import type { RequestResult } from '../../browser/contract.ts'
import type { ClosedDialog, DialogArming, DialogReply, DialogWait, DuringCommand, OpenedDialog, UnwaitedDialog } from '../../browser/dialogs.ts'
import type { DialogType } from '../../protocol/dialogs.ts'
import type { Failure } from '../../protocol/failures.ts'
import type { Dialog } from './library.ts'
import type { RawState } from './raw.ts'
import { Listeners } from '../../browser/listeners.ts'
import { Deadline } from '../../protocol/deadline.ts'
import { isDialogType } from '../../protocol/dialogs.ts'
import { failureSchema } from '../../protocol/failures.ts'
import { parse } from '../../protocol/schema.ts'
import { closedReason, playwrightErrorText } from './errors.ts'
import { answerWhenLeft } from './raw.ts'

// The JavaScript dialogs of one page on the Playwright driver, on Chromium, Firefox and WebKit alike (R8). Playwright
// answers a dialog nobody listens for by itself, dismissing it, and lets the action pass; Retest listens from the moment
// the page exists, so no dialog is ever answered in silence. A dialog the test armed for is handed to it and holds the
// page until the test answers it: the action that opened it waits, as the browser does not finish that input before
// then, and a command sent meanwhile fails at once. Any other dialog Retest answers at once, as a person closing it would:
// it dismisses it, or accepts a `beforeunload` so the navigation the test asked for happens, and the command that ran
// meanwhile fails naming it. One that opened while no command ran is told to the runner, which fails the test.

// A dialog open on the page: who it was given to, and whether Retest has asked the browser to close it, so the command
// it held may answer before the browser says it closed and must not read as held.
type Open = OpenedDialog & { readonly dialog: Dialog; readonly by: 'test' | 'retest'; answering?: true }
type Waiter = { readonly settle: (wait: DialogWait) => void }

/** The dialogs of one page. Every dialog the page opens reaches `opened`, from the page's first moment on. */
export class PageDialogs {
  readonly #unwaited: Listeners<UnwaitedDialog>
  readonly #closed: Listeners<ClosedDialog>
  readonly #kept: Listeners<void>
  // Every dialog Retest answered itself, in order, so a command can tell which arrived while it ran.
  readonly #answeredByRetest: UnwaitedDialog[] = []
  // How many `beforeunload` dialogs the test dismissed, each keeping the page where it was.
  #pagesKept = 0
  #waiter: Waiter | undefined
  #open: Open | undefined
  #opened = 0
  #running = 0
  #lostReason: string | undefined
  // Lane D9: how the page's browser stands with raw access, when it was launched for one raw test alone.
  readonly #raw: RawState | undefined

  constructor(onListenerError: (error: unknown) => void, raw?: RawState) {
    this.#unwaited = new Listeners(onListenerError)
    this.#closed = new Listeners(onListenerError)
    this.#kept = new Listeners(onListenerError)
    this.#raw = raw
  }

  /** Hears each `beforeunload` dialog the test dismisses, which keeps the page where it was. Returns a stop. */
  onPageKept(listener: () => void): () => void {
    return this.#kept.add(listener)
  }

  /** The kind of the dialog open on the page, while one is, whoever it was given to. */
  get open(): DialogType | undefined {
    return this.#open?.type
  }

  /** The dialog the test was given and has not answered, which holds the page until it does. */
  get held(): OpenedDialog | undefined {
    const open = this.#open
    return open?.by === 'test' && open.answering !== true ? open : undefined
  }

  /**
   * Arms the page for its next dialog, at once, so a command sent after this call cannot open a dialog Retest would
   * answer itself. The wait settles with that dialog, or fails when `timeoutMs` runs out, when `signal` aborts, with its
   * reason when that is a `Failure`, or when the page goes. One wait at a time.
   */
  arm(timeoutMs: number, signal?: AbortSignal): DialogArming {
    if (this.#lostReason !== undefined) return { ok: false, failure: lost(this.#lostReason) }
    if (this.#waiter !== undefined) return { ok: false, failure: { class: 'usage', message: 'page.dialog() is already waiting for a dialog on this page. Await it before the next one.' } }
    const deadline = new Deadline(timeoutMs, { signal })
    const { promise, resolve } = Promise.withResolvers<DialogWait>()
    const timer = setTimeout(() => settle({ ok: false, failure: { class: 'timeout', message: `No dialog opened within ${deadline.budgetMs} ms.` } }), deadline.waitToEndMs)
    const stop = (): void => settle({ ok: false, failure: stopped(signal?.reason) })
    const waiter: Waiter = { settle: (wait) => settle(wait) }
    const settle = (wait: DialogWait): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', stop)
      if (this.#waiter === waiter) this.#waiter = undefined
      resolve(wait)
    }
    this.#waiter = waiter
    if (signal?.aborted === true) stop()
    else signal?.addEventListener('abort', stop, { once: true })
    return { ok: true, opened: promise }
  }

  /**
   * Answers the dialog the test was given, accepting it with a prompt's text or dismissing it, within `timeoutMs`. A
   * dialog that is no longer open, or one the test was not given, fails and nothing is sent.
   */
  async answer(id: string, reply: DialogReply, timeoutMs: number): Promise<RequestResult> {
    const open = this.#open
    if (open === undefined || open.id !== id || open.by !== 'test' || open.answering === true) {
      const message = this.#lostReason === undefined ? 'The dialog is no longer open, so Retest answered nothing.' : `The page is gone, so Retest answered nothing: ${this.#lostReason}.`
      return { ok: false, failure: { class: 'not_actionable', message } }
    }
    if (reply.promptText !== undefined && open.type !== 'prompt') {
      return { ok: false, failure: { class: 'usage', message: `accept() takes text only for a prompt dialog, and this is ${article(open.type)} ${open.type} dialog.` } }
    }
    // A person who presses OK on a prompt submits what it shows, its default when nothing was typed.
    const promptText = reply.promptText ?? (reply.accept && open.type === 'prompt' ? open.defaultValue : undefined)
    open.answering = true
    // The navigation a dismissed beforeunload stops can answer before the dialog is told closed, so it is counted now.
    if (open.type === 'beforeunload' && !reply.accept) this.#pagesKept += 1
    const answering = reply.accept ? open.dialog.accept(promptText) : open.dialog.dismiss()
    if (open.type === 'beforeunload' && !reply.accept) void answering.then(() => this.#kept.emit(), () => undefined)
    const settled = await within(answering, timeoutMs)
    if (settled.status === 'done') {
      this.#close(open, reply.accept)
      return { ok: true }
    }
    if (settled.status === 'failed') {
      const gone = this.#lostReason ?? closedReason(settled.error)
      if (gone !== undefined) return { ok: false, failure: lost(gone) }
      return { ok: false, failure: { class: 'outcome_unknown', message: `Retest asked the browser to answer the ${open.type} dialog, and could not tell whether it did: ${playwrightErrorText(settled.error)}` } }
    }
    return { ok: false, failure: { class: 'outcome_unknown', message: `Retest asked the browser to answer the ${open.type} dialog, and it did not say it had within ${timeoutMs} ms.` } }
  }

  /**
   * Hears each dialog Retest answered itself, those before the call first, since a popup runs before whoever waits for
   * it can listen. Returns a function that stops listening.
   */
  onUnwaited(listener: (dialog: UnwaitedDialog) => void): () => void {
    for (const dialog of this.#answeredByRetest) listener(dialog)
    return this.#unwaited.add(listener)
  }

  /**
   * Tells of a dialog Retest answered in a page this page opened while nothing waited for it, as this page's own: a
   * command running here fails with it, and the listeners hear it.
   */
  forward(dialog: UnwaitedDialog): void {
    const told: UnwaitedDialog = { ...dialog, during: this.#running > 0, popup: true }
    this.#answeredByRetest.push(told)
    this.#unwaited.emit(told)
  }

  /** Hears each dialog that closed, however it was answered. Returns a function that stops listening. */
  onClosed(listener: (dialog: ClosedDialog) => void): () => void {
    return this.#closed.add(listener)
  }

  /**
   * Marks a command running on the page. The function it returns marks it over, and says what dialogs did meanwhile: the
   * first Retest answered itself, which the command then fails with, and whether a `beforeunload` dialog was dismissed,
   * which kept the page where it was.
   */
  commandStarted(): () => DuringCommand {
    const from = this.#answeredByRetest.length
    const kept = this.#pagesKept
    this.#running += 1
    return () => {
      this.#running -= 1
      return { unwaited: this.#answeredByRetest[from], kept: this.#pagesKept > kept }
    }
  }

  /** A dialog the page opened: handed to the test that waits for one, or answered at once. */
  opened(dialog: Dialog): void {
    const type = dialog.type()
    // A kind this release does not know is answered as an alert is, so the page is never left held.
    const kind: DialogType = isDialogType(type) ? type : 'alert'
    const message = dialog.message()
    this.#opened += 1
    const opened: OpenedDialog = { id: `dialog-${this.#opened}`, type: kind, message, defaultValue: kind === 'prompt' ? dialog.defaultValue() : '' }
    const waiter = this.#waiter
    if (waiter !== undefined && this.#lostReason === undefined) {
      this.#open = { ...opened, dialog, by: 'test' }
      waiter.settle({ ok: true, dialog: opened })
      return
    }
    // Lane D9: while a raw test holds the page and no command of Retest's runs, the dialog may be the test's own to answer.
    if (this.#raw?.shared === true && this.#running === 0) return this.#leaveToTest(dialog, opened)
    const accept = kind === 'beforeunload'
    const open: Open = { ...opened, dialog, by: 'retest', answering: true }
    this.#open = open
    const unwaited: UnwaitedDialog = { type: kind, message, answered: accept ? 'accepted' : 'dismissed', during: this.#running > 0 }
    this.#answeredByRetest.push(unwaited)
    const answering = accept ? dialog.accept() : dialog.dismiss()
    answering.then(
      () => this.#close(open, accept),
      () => {
        // A page that went away took its dialog with it; a command waiting on it hears of the loss itself.
        if (this.#open === open) this.#open = undefined
      },
    )
    this.#unwaited.emit(unwaited)
  }

  // Lane D9: a dialog that opened while a raw test held the page and no command of Retest's ran is left to the test's own
  // listener for a moment. One it answered is noted, never failed: R8 is not enforced for it, and the stamp says so. One
  // nobody answered is answered by Retest, as Playwright answers one no listener takes, and fails the test as any
  // dialog nothing waited for does.
  #leaveToTest(dialog: Dialog, opened: OpenedDialog): void {
    const raw = this.#raw
    if (raw === undefined) return
    const open: Open = { ...opened, dialog, by: 'retest', answering: true }
    this.#open = open
    const accept = opened.type === 'beforeunload'
    raw.note(`The page showed ${article(opened.type)} ${opened.type} dialog while the test held the page through raw Playwright access; Retest leaves it to the test for ${raw.graceMs} ms.`)
    void answerWhenLeft(dialog, raw.graceMs).then((answered) => {
      if (answered === 'gone' || answered === 'test') {
        if (this.#open === open) this.#open = undefined
        if (answered === 'test') raw.note(`The page showed ${article(opened.type)} ${opened.type} dialog, and the test answered it itself through raw Playwright access.`)
        return
      }
      const unwaited: UnwaitedDialog = { type: opened.type, message: opened.message, answered: accept ? 'accepted' : 'dismissed', during: this.#running > 0 }
      this.#answeredByRetest.push(unwaited)
      this.#close(open, accept)
      this.#unwaited.emit(unwaited)
    })
  }

  /** The page went away: a wait fails with the reason, and no dialog is open any more. */
  lost(reason: string): void {
    this.#lostReason ??= reason
    this.#open = undefined
    this.#waiter?.settle({ ok: false, failure: lost(reason) })
  }

  #close(open: Open, accepted: boolean): void {
    if (this.#open === open) this.#open = undefined
    this.#closed.emit({ type: open.type, accepted })
  }
}

/**
 * Answers a dialog Retest met on a page it has not set up yet, as a popup's dialog in the moment before its page is
 * handed over: dismissed, or a `beforeunload` accepted, as Retest answers any dialog nothing waited for. Gives what the
 * page's opener tells of it.
 */
export function answerUnseen(dialog: Dialog): UnwaitedDialog {
  const type = dialog.type()
  const kind: DialogType = isDialogType(type) ? type : 'alert'
  const accept = kind === 'beforeunload'
  const answering = accept ? dialog.accept() : dialog.dismiss()
  answering.catch(() => undefined)
  return { type: kind, message: dialog.message(), answered: accept ? 'accepted' : 'dismissed', during: false, popup: true }
}

type Settled<T> = { readonly status: 'done'; readonly value: T } | { readonly status: 'failed'; readonly error: unknown } | { readonly status: 'timed_out' }

// Whether `work` settles within `timeoutMs`, and how. Playwright answers a dialog with no time limit of its own.
async function within<T>(work: Promise<T>, timeoutMs: number): Promise<Settled<T>> {
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<Settled<T>>((resolve) => {
    timer = setTimeout(() => resolve({ status: 'timed_out' }), Math.max(1, timeoutMs))
  })
  try {
    return await Promise.race([work.then((value): Settled<T> => ({ status: 'done', value }), (error: unknown): Settled<T> => ({ status: 'failed', error })), late])
  } finally {
    clearTimeout(timer)
  }
}

function lost(reason: string): Failure {
  return { class: 'session_lost', message: `The page went away before a dialog was answered: ${reason}.` }
}

// A wait stopped by its test or its caller says why, with the class the reason gives.
function stopped(reason: unknown): Failure {
  const parsed = parse(failureSchema, reason)
  return parsed.ok ? parsed.value : { class: 'interrupted', message: 'Retest stopped waiting for a dialog.' }
}

function article(word: string): string {
  return /^[aeiou]/.test(word) ? 'an' : 'a'
}

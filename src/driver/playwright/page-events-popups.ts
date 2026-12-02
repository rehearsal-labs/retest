import type { PageNavigation, WebEngine, WebSession } from '../contract.ts'
import type { UnwaitedDialog } from '../dialogs.ts'
import type { OpenedPopup, PopupArming, PopupEnd, PopupWait, PopupWaitOptions } from '../popups.ts'
import type { CommandResult } from '../../protocol/commands.ts'
import type { Failure } from '../../protocol/failures.ts'
import type { Call } from './call.ts'
import type { Dialog, Page } from './library.ts'
import type { PageDialogs } from './page-events-dialogs.ts'
import type { UnaskedWindows, WindowAllowance } from './page-events-windows.ts'
import type { RawState } from './raw.ts'
import { setTimeout as delay } from 'node:timers/promises'
import { BrowserError } from '../browser-error.ts'
import { keptByBeforeunload } from '../dialogs.ts'
import { Listeners } from './listeners.ts'
import { originAndPath } from '../../shared/page-url.ts'
import { firstNavigation } from '../popups.ts'
import { Deadline } from '../../protocol/deadline.ts'
import { failureSchema } from '../../protocol/failures.ts'
import { titleReadLimit } from '../../protocol/page-facts.ts'
import { parse } from '../../protocol/schema.ts'
import { isWebUrl } from '../../protocol/url.ts'
import { readUnloads, type UnloadCount } from './guard.ts'
import { blockedWindow, blockedWindowNote, keptWindowNote, windowAddress } from './page-events-windows.ts'
import { pageTitle } from './page-title.ts'

// The pages a page opens on the Playwright driver: by `window.open`, a link with a target or a form that posts to a new
// window. Playwright hands each over as a page of the same browser context, on Chromium, Firefox and WebKit alike. Each
// one is judged at once by R8's window rule (page-events-windows.ts): a window with no click, tap or key press of
// Retest's behind it is closed, as a person's browser blocks it, and a wait for it fails. A kept one is set up as a page
// of its own the moment Playwright tells of it, so its dialogs, pickers and navigations are heard from then on. The one
// a test waits for goes to it, to the oldest wait when several wait; any other is kept beside its opener, its dialogs
// answered and told as its opener's, and closed with it.

/** What a page's popups need: the page, its windows, how a popup becomes a page of its own, and where to tell things. */
export type PagePopupsOptions = {
  readonly page: Page
  readonly windows: WindowAllowance
  /** Sets a popup up as a page of its own, at once, before anything else of it is heard. */
  readonly open: (popup: Page) => WebSession
  /** Tells the opener's dialogs of a dialog Retest answered in a popup nothing waited for. */
  readonly forward: (dialog: UnwaitedDialog) => void
  /** Why the browser is gone, once it is, which takes every page with it. */
  readonly browserLost: () => string | undefined
  /** Adds a line to the browser's log, where a window Retest closed as blocked is recorded. */
  readonly note: ((line: string) => void) | undefined
  readonly onListenerError: (error: unknown) => void
  /** What becomes of a window with no input of Retest's behind it: closed in a browser, kept in an Electron app. */
  readonly unasked: UnaskedWindows
  /** Lane D9: how the page's browser stands with raw access, when it was launched for one raw test alone. */
  readonly raw?: RawState | undefined
}

// A wait armed for a popup: when it began, how it settles, and how it is taken once a popup came.
type Waiter = { readonly armedAt: number; readonly settle: (wait: PopupWait) => void; readonly take: () => void }

// How long the title of a popup's first document, already there when the popup is handed over, may take to read.
const titleReadMs = 1000

/** The popups of one page on the Playwright driver. */
export class PagePopups {
  readonly #options: PagePopupsOptions
  // The pages this page opened while nothing waited, kept until this page is disposed.
  readonly #unwaited = new Set<WebSession>()
  // The waits armed now, oldest first: each takes its own window, in the order the windows open (C-089).
  readonly #waiters: Waiter[] = []
  #lostReason: string | undefined

  constructor(options: PagePopupsOptions) {
    this.#options = options
    options.page.on('popup', (popup) => this.#opened(popup))
  }

  /**
   * Arms the page for the next page it opens that no wait armed before this one takes. The wait settles with that page,
   * or fails when its time runs out, when `signal` aborts, when the page opens a window Retest blocks while this is the
   * oldest wait, or when this page goes. Several waits may be armed at once (C-089): the oldest takes the first window
   * the page opens after it began, the next one the next window.
   */
  arm({ timeoutMs, signal }: PopupWaitOptions): Promise<PopupArming> {
    if (this.#lostReason !== undefined) return Promise.resolve({ ok: false, failure: lost(this.#lostReason) })
    const deadline = new Deadline(timeoutMs, { signal })
    const { promise, resolve } = Promise.withResolvers<PopupWait>()
    const timer = setTimeout(() => settle({ ok: false, failure: { class: 'timeout', message: `No page opened within ${deadline.budgetMs} ms.` } }), deadline.waitToEndMs)
    const stop = (): void => settle({ ok: false, failure: stopped(signal?.reason) })
    // A popup that came is the test's from then on, whatever happens to the wait's time or signal.
    const take = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', stop)
      const index = this.#waiters.indexOf(waiter)
      if (index >= 0) this.#waiters.splice(index, 1)
    }
    const waiter: Waiter = { armedAt: this.#options.windows.now(), settle: (wait) => settle(wait), take }
    const settle = (wait: PopupWait): void => {
      take()
      resolve(wait)
    }
    this.#waiters.push(waiter)
    if (signal?.aborted === true) stop()
    else signal?.addEventListener('abort', stop, { once: true })
    return Promise.resolve({ ok: true, opened: promise })
  }

  /** This page went away: every wait fails with the reason, and the pages it opens from now on are left alone. */
  lost(reason: string): void {
    this.#lostReason ??= reason
    for (const waiter of [...this.#waiters]) waiter.settle({ ok: false, failure: lost(reason) })
  }

  /** Closes the pages this page opened while nothing waited, within `timeoutMs`, as this page is disposed. */
  async disposeUnwaited(timeoutMs: number): Promise<void> {
    const pages = [...this.#unwaited]
    this.#unwaited.clear()
    await Promise.all(pages.map((page) => page.dispose(timeoutMs).catch(() => undefined)))
  }

  // Every page this page opens is judged at once: blocked and closed, or set up as a page of its own and kept. The oldest
  // wait is the one a window answers: it takes a window kept, and fails for one blocked (R8).
  #opened(popup: Page): void {
    if (this.#lostReason !== undefined) return
    const oldest = this.#waiters[0]
    const judged = this.#options.windows.opened(oldest?.armedAt)
    if (judged.verdict === 'blocked' && this.#options.unasked.target === 'electron') return this.#options.unasked.keep(popup)
    // Lane D9: a raw test's own input reaches the page through Playwright, which Retest does not see, so a window with no
    // input of Retest's behind it may be the test's: it is kept as a page of its own, and noted.
    if (judged.verdict === 'blocked' && this.#options.raw?.shared === true) {
      this.#options.raw.note(`the page opened ${windowAddress(popup.url())} with no input of Retest's behind it; the test has raw Playwright access, so Retest kept it`)
      return this.#keepUnwaited(popup, this.#options.open(popup))
    }
    if (judged.verdict === 'blocked') {
      const url = popup.url()
      popup.close().catch(() => undefined)
      this.#options.note?.(blockedWindowNote(url))
      oldest?.settle({ ok: false, failure: blockedWindow() })
      return
    }
    // The address the popup stands on now: a first document it committed before it was handed over has been told already.
    const initial = popup.url()
    const page = this.#options.open(popup)
    // Playwright can tell of a window after the next action began, so a wait takes only a window that input sent after
    // it began let through. The waits are oldest first, so when the oldest began after that input, every other did too.
    if (oldest === undefined || judged.gestureAt < oldest.armedAt) {
      this.#options.note?.(keptWindowNote(initial))
      return this.#keepUnwaited(popup, page)
    }
    oldest.take()
    oldest.settle({ ok: true, popup: this.#handed(popup, page, initial) })
  }

  // A page nothing waited for is kept, so its dialogs are answered, and each is told as this page's.
  #keepUnwaited(popup: Page, page: WebSession): void {
    this.#unwaited.add(page)
    page.onUnwaitedDialog?.((dialog) => this.#options.forward({ ...dialog, popup: true }))
    popup.once('close', () => this.#unwaited.delete(page))
  }

  // The popup a wait is given: its page, its navigations from its first, and how it ends.
  #handed(popup: Page, page: WebSession, initial: string): OpenedPopup {
    const told: PageNavigation[] = []
    const heard = new Listeners<PageNavigation>(this.#options.onListenerError)
    const first = alreadyCommitted(popup, initial)
    if (first !== undefined) told.push(first)
    page.onNavigation((navigation) => {
      told.push(navigation)
      heard.emit(navigation)
    })
    const follow = (listener: (navigation: PageNavigation) => void): (() => void) => {
      for (const navigation of told) listener(navigation)
      return heard.add(listener)
    }
    const gone = new Promise<PopupEnd>((resolve) => {
      const ended = (): void => {
        const reason = this.#options.browserLost()
        resolve(reason === undefined ? { kind: 'closed' } : { kind: 'lost', reason })
      }
      if (popup.isClosed()) ended()
      else popup.once('close', ended)
    })
    const closed = (): boolean => popup.isClosed() && this.#options.browserLost() === undefined
    return { page, follow, first: (timeoutMs) => firstNavigation(follow, gone, timeoutMs), gone, closed }
  }
}

// A popup whose first document committed before Playwright handed it over: that document, as a navigation the popup made
// itself, with the title it has once read. A popup still on its first empty document has told nothing yet.
function alreadyCommitted(popup: Page, initial: string): PageNavigation | undefined {
  const url = URL.parse(initial)
  if (!isWebUrl(url)) return undefined
  return { url: originAndPath(url), title: titleOf(popup, initial), cause: 'page', document: 'new' }
}

// The title of the popup's document at `shown`, or none: a read whose answer came once the popup was on another
// document read that document's, which is not the title of this one (popups on Windows recorded the partner's sign-in
// title for the page that sent itself on to it at once).
async function titleOf(popup: Page, shown: string): Promise<string | undefined> {
  const reading = pageTitle(popup).then((title) => (popup.url() === shown ? title : undefined))
  reading.catch(() => undefined)
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), titleReadMs)
  })
  try {
    const title = await Promise.race([reading.catch(() => undefined), late])
    if (title === undefined || title.trim() === '' || title.length <= titleReadLimit) return title === undefined || title.trim() === '' ? undefined : title
    const code = title.charCodeAt(titleReadLimit - 1)
    return title.slice(0, code >= 0xd800 && code <= 0xdbff ? titleReadLimit - 1 : titleReadLimit)
  } finally {
    clearTimeout(timer)
  }
}

/** What closing a page needs: the page, its engine, its dialogs, and the command's time and input. */
export type Closing = { readonly page: Page; readonly engine: WebEngine; readonly dialogs: PageDialogs; readonly call: Call }

// Playwright's WebKit runs a page's beforeunload handlers when asked to close with them, and then leaves open a page whose
// handlers asked nothing, popup or not, so Retest closes such a page without them, once they have run. WebKit itself
// closes a page whose handlers keep it busy, after about 50 ms and with no dialog, asking or not (playwright-core 1.65.1
// alone, measured on Linux; Windows does the same through Retest). The page's guard counts the window's beforeunload
// events and answers on the page's main thread, so an answer counting one more than before the close request comes after
// the handlers and after the dialog one of them asked for. A page answering with none dispatched, or with no guard to
// count them, is closed too once the close was asked two seconds before the read was sent, for a WebKit that dispatches
// none. A read the page does not answer, as while a handler runs, decides nothing, and a page that never answers keeps
// the close waiting until the command's time is up. A script call sent after the close request proves nothing: on
// Windows it was answered before the handlers ran.
const unaskedCloseMs = 2000
const unloadReadMs = 1000
const unloadPollMs = 50

type AfterHandlers = { readonly page: Page; readonly before: UnloadCount | undefined; readonly askedAt: number; readonly unasked: () => boolean }

async function closeOnceHandlersRan({ page, before, askedAt, unasked }: AfterHandlers): Promise<void> {
  while (unasked() && !page.isClosed()) {
    const sentAt = performance.now()
    const read = await readUnloads(page, unloadReadMs)
    if (!unasked() || page.isClosed()) return
    const dispatched = read?.kind === 'counted' && before?.kind === 'counted' && read.count > before.count
    if (dispatched || (read !== undefined && sentAt - askedAt >= unaskedCloseMs)) {
      await page.close().catch(() => undefined)
      return
    }
    await delay(unloadPollMs)
  }
}

/**
 * `close`: closes a page as a person closing it would, its `beforeunload` handlers first,
 * and waits for it to go. Playwright's `close()` runs them only when asked. A `beforeunload` dialog dismissed keeps the
 * page open, and the close fails at once, saying so. A page still open once the command's time is up fails as a timeout,
 * with its input sent.
 */
export async function closePage({ page, engine, dialogs, call }: Closing): Promise<CommandResult> {
  if (page.isClosed()) return { ok: false, failure: { class: 'not_actionable', message: 'Retest could not close the page: it was closed already.', details: { inputSent: false } } }
  const { promise, resolve } = Promise.withResolvers<CommandResult>()
  const closed = (): void => resolve({ ok: true, kind: 'close' })
  page.once('close', closed)
  let asked = false
  const heard = (dialog: Dialog): void => {
    if (dialog.type() === 'beforeunload') asked = true
  }
  page.on('dialog', heard)
  let ended = false
  const stopDialog = dialogs.onClosed(({ type, accepted }) => {
    if (type === 'beforeunload' && !accepted) resolve({ ok: false, failure: keptByBeforeunload('close the page', true) })
  })
  const timer = setTimeout(() => resolve({ ok: false, failure: { class: 'timeout', message: `Retest asked the page to close, and it was still open after ${call.deadline.budgetMs} ms.`, details: { inputSent: true } } }), call.deadline.waitToEndMs)
  try {
    // The guard starts counting before the request, so the read after it compares with this one; the command's timer
    // runs already, so a busy page cannot hold the close past its time.
    const before = engine === 'webkit' ? await readUnloads(page, Math.min(unloadReadMs, call.deadline.remainingMs)) : undefined
    const askedAt = performance.now()
    try {
      await call.handOver(() => page.close({ runBeforeUnload: true }))
    } catch (error) {
      // A page that went as it was asked to close may take the answer with it.
      if (!page.isClosed()) throw error
    }
    if (engine === 'webkit') void closeOnceHandlersRan({ page, before, askedAt, unasked: () => !asked && !ended })
    return await promise
  } finally {
    ended = true
    page.off('close', closed)
    page.off('dialog', heard)
    stopDialog()
    clearTimeout(timer)
  }
}

/**
 * Closes a popup as its test ends, without running its `beforeunload` handlers, and waits within `timeoutMs` for it to
 * go. Its opener's browser context stays. A popup that is gone already, or a browser that is, needs nothing.
 */
export async function disposePopup(page: Page, timeoutMs: number): Promise<void> {
  if (page.isClosed()) return
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, Math.max(1, timeoutMs))
  })
  try {
    await Promise.race([page.close().catch(() => undefined), late])
  } finally {
    clearTimeout(timer)
  }
  if (!page.isClosed()) throw new BrowserError({ class: 'cleanup_failed', message: `Could not close the popup: it was still open ${timeoutMs} ms after Retest asked.` })
}

function lost(reason: string): Failure {
  return { class: 'session_lost', message: `The page went away before it opened another page: ${reason}.` }
}

// A wait stopped by its test or its caller says why, with the class the reason gives.
function stopped(reason: unknown): Failure {
  const parsed = parse(failureSchema, reason)
  return parsed.ok ? parsed.value : { class: 'interrupted', message: 'Retest stopped waiting for a page to open.' }
}

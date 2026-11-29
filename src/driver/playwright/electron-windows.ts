import type { WindowRecord } from '../../browser/electron.ts'
import { elapsedMs } from '../../protocol/deadline.ts'

// Lane B8: the windows of one Electron app on the Playwright driver. Playwright tells of every window the app opens
// with its context's `page` event, the one `electronApplication.on('window')` follows, and names the window whose
// document opened it, or none for a window the app's main process made. The record below is what `windows.json`
// keeps: every window, its opener, when it opened and closed, and the page of a test it became. A window the main
// process made reaches a test only through a wait that an action of the test reached the app after it began: a window
// that opened earlier, or on a timer while the test did nothing, is no window the test's action opened.

/** What the record reads of a window: when it closes, and the window whose document opened it. Playwright's page is one. */
export type AppWindow = {
  once(event: 'close', listener: () => void): unknown
  opener(): Promise<AppWindow | null>
}

// One window as the record keeps it, with the page Playwright gave for it.
type Entry = WindowRecord & { readonly of: AppWindow }

/**
 * Every window of an Electron app, in the order Playwright told of them, from 1. The first is the test's page; a later
 * one is reachable once a wait gave it to a test. `existing` marks a window already open when Retest began to watch,
 * whose `openedMs` is when Retest learned of it. A window still open when the app quit has no `closedMs`.
 *
 * @example const windows = new AppWindows(monotonicClock(), (line) => log(line))
 */
export class AppWindows {
  readonly #startedAt: number
  readonly #log: (line: string) => void
  readonly #entries: Entry[] = []
  readonly #notes: string[] = []

  constructor(startedAt: number, log: (line: string) => void) {
    this.#startedAt = startedAt
    this.#log = log
  }

  /** The windows as `windows.json` writes them. */
  get records(): WindowRecord[] {
    return this.#entries.map(({ window, reachable, openedMs, existing, opener, page, closedMs }) => ({
      window,
      reachable,
      openedMs,
      ...(existing === undefined ? {} : { existing }),
      ...(opener === undefined ? {} : { opener }),
      ...(page === undefined ? {} : { page }),
      ...(closedMs === undefined ? {} : { closedMs }),
    }))
  }

  /** What Retest could not set up or keep in the app, as `windows.json` writes it. */
  get notes(): string[] {
    return [...this.#notes]
  }

  /** True once the app's first window, the test's page, has closed. */
  get firstClosed(): boolean {
    return this.#entries[0]?.closedMs !== undefined
  }

  note(text: string): void {
    this.#notes.push(text)
  }

  /** The number of the window `page` is, once recorded. */
  numberOf(page: AppWindow): number | undefined {
    return this.#entries.find((entry) => entry.of === page)?.window
  }

  /** Records the windows open when Retest began to watch the app, in the order Playwright lists them. */
  alreadyOpen(pages: readonly AppWindow[]): void {
    for (const page of pages) this.#record(page, true)
  }

  /** Records a window the app opened, once: a window Playwright tells of twice is the same window. */
  opened(page: AppWindow): void {
    if (this.numberOf(page) === undefined) this.#record(page, false)
  }

  /** Marks a later window reachable, as the page `name` of a test, which a wait gave it. The first is reachable already. */
  reached(page: AppWindow, name: string): void {
    const entry = this.#entries.find((known) => known.of === page)
    if (entry === undefined || entry.window === 1 || entry.page !== undefined) return
    entry.reachable = true
    entry.page = name
    this.#log(`window ${entry.window} is the test's page ${name}`)
  }

  #record(page: AppWindow, existing: boolean): void {
    const entry: Entry = { window: this.#entries.length + 1, reachable: this.#entries.length === 0, openedMs: elapsedMs(this.#startedAt), ...(existing ? { existing: true as const } : {}), of: page }
    this.#entries.push(entry)
    page.once('close', () => {
      entry.closedMs ??= elapsedMs(this.#startedAt)
      if (entry.window === 1) this.#log("the app closed its first window, which was the test's page")
    })
    if (entry.window === 1) return
    // Playwright names a window's opener only when asked; a window the main process made has none.
    page.opener().then(
      (opener) => {
        const from = opener === null ? undefined : this.numberOf(opener)
        if (from !== undefined) entry.opener = from
        const where = opener === null ? ', from its main process' : from === undefined ? '' : `, from window ${from}`
        this.#log(`the app opened window ${entry.window}${where}; a test reaches it only through page.popup()`)
      },
      () => this.#log(`the app opened window ${entry.window}; a test reaches it only through page.popup()`),
    )
  }
}

/** A wait for the next window the app's main process makes: the window, once one is given, and how to stop waiting. */
export type MainWindowWait<Window> = { readonly window: Promise<Window>; readonly cancel: () => void }

// A wait for a main-process window, and how many actions had reached the app when it began.
type Waiting<Window> = { readonly acts: number; readonly give: (window: Window) => void }

/**
 * What the windows of one Electron app share for the windows the app's main process makes: each action that may have
 * reached the app says so with `acted`; a window that waits for one says so with `wait`; and every window that names
 * no opener is offered to the waits, the oldest first, and taken by the first whose wait saw an action reach the app
 * after it began. Several windows of an app may wait at once.
 *
 * @example const main = new MainProcessWindows(); const wait = main.wait(); main.acted(); main.offer(page) // true
 */
export class MainProcessWindows<Window> {
  #acts = 0
  readonly #waits: Waiting<Window>[] = []

  /** Notes that a command that may act began in a window of the app, or a dialog was answered there. */
  acted(): void {
    this.#acts += 1
  }

  /** Waits for the next window the main process makes once an action reached the app after now. */
  wait(): MainWindowWait<Window> {
    const { promise, resolve } = Promise.withResolvers<Window>()
    const waiting: Waiting<Window> = { acts: this.#acts, give: resolve }
    this.#waits.push(waiting)
    return {
      window: promise,
      cancel: () => {
        const index = this.#waits.indexOf(waiting)
        if (index >= 0) this.#waits.splice(index, 1)
      },
    }
  }

  /** Offers a window the main process made; true when a wait took it. */
  offer(window: Window): boolean {
    const index = this.#waits.findIndex((waiting) => this.#acts > waiting.acts)
    if (index < 0) return false
    const [taking] = this.#waits.splice(index, 1)
    taking?.give(window)
    return taking !== undefined
  }
}

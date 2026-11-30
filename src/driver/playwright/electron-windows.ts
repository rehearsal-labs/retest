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
  #ending = false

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

  /**
   * Marks the app as quitting, or gone: a window that closes from now on closes with the app, and keeps no `closedMs`,
   * as Retest's own driver records it. Call it before Retest asks the app to quit, and once the app is lost.
   */
  ending(): void {
    this.#ending = true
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
      if (this.#ending || entry.closedMs !== undefined) return
      entry.closedMs = elapsedMs(this.#startedAt)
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

/**
 * How the windows of an app are told apart in time: the number of the newest window the app has now, and the number of
 * a window. Electron numbers its windows in the order it makes them.
 */
export type WindowNumbers<Window> = { readonly newest: () => Promise<number>; readonly idOf: (window: Window) => Promise<number | undefined> }

// A wait for a main-process window, and the number of the newest window the app had when the first action after the
// wait began, once one has: only a window made after it is the wait's.
type Waiting<Window> = { cutoff: number | undefined; readonly give: (window: Window) => void }

/**
 * The windows an Electron app's main process makes, and the waits for them. Playwright tells of a window only once it
 * has set it up, which can be after the next action began, so a window is placed in time by its number, not by when
 * Playwright told of it. Before each action that may reach the app, every wait that saw no action yet notes the newest
 * window there is; a window that names no opener goes to the oldest wait whose note is older than the window. A window
 * made before an action of the test reached the app since the wait began, or on a timer while the test did nothing,
 * is no window the test's action opened, and stays the app's. Several windows of an app may wait at once.
 *
 * @example const main = new MainProcessWindows({ newest, idOf }); const wait = main.wait(); await main.beforeAction(); await main.offer(window) // true for a window made after it
 */
export class MainProcessWindows<Window> {
  readonly #numbers: WindowNumbers<Window>
  readonly #waits: Waiting<Window>[] = []

  constructor(numbers: WindowNumbers<Window>) {
    this.#numbers = numbers
  }

  /** Waits for the next window the main process makes after an action that began after now. */
  wait(): MainWindowWait<Window> {
    const { promise, resolve } = Promise.withResolvers<Window>()
    const waiting: Waiting<Window> = { cutoff: undefined, give: resolve }
    this.#waits.push(waiting)
    return {
      window: promise,
      cancel: () => {
        const index = this.#waits.indexOf(waiting)
        if (index >= 0) this.#waits.splice(index, 1)
      },
    }
  }

  /**
   * Called before a command that may act in a window of the app, or the answer to a dialog there: every wait that saw no
   * action yet notes the newest window the app has. Asks the app nothing when no wait needs it. A note the app could not
   * give is asked again before the next action.
   */
  async beforeAction(): Promise<void> {
    const unnoted = this.#waits.filter((waiting) => waiting.cutoff === undefined)
    if (unnoted.length === 0) return
    const newest = await this.#numbers.newest().catch(() => undefined)
    if (newest === undefined) return
    for (const waiting of unnoted) waiting.cutoff ??= newest
  }

  /** Offers a window the main process made; true when a wait took it. */
  async offer(window: Window): Promise<boolean> {
    if (this.#waits.every((waiting) => waiting.cutoff === undefined)) return false
    const id = await this.#numbers.idOf(window).catch(() => undefined)
    if (id === undefined) return false
    const index = this.#waits.findIndex((waiting) => waiting.cutoff !== undefined && id > waiting.cutoff)
    if (index < 0) return false
    const [taking] = this.#waits.splice(index, 1)
    taking?.give(window)
    return taking !== undefined
  }
}

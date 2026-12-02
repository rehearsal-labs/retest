import type { WindowRecord } from '../electron.ts'
import { elapsedMs } from '../../protocol/deadline.ts'

// Lane B8: the windows of one Electron app on the Playwright driver. Playwright tells of every window the app opens
// with its context's `page` event, the one `electronApplication.on('window')` follows, and names the window whose
// document opened it, or none for a window the app's main process made. The record below is what `windows.json`
// keeps: every window, its opener, when it opened and closed, and the page of a test it became, numbered in the order
// Playwright told of them. A window the main process made reaches a test only through a wait that an action of the test
// reached the app after it began: a window that opened earlier, or on a timer while the test did nothing, is no window
// the test's action opened. Playwright tells of two windows one step opened in either order, so a wait chooses between
// them by the numbers Electron gave them as the app made them, never by the order Playwright told of them.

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
   * Marks the app as quitting, or gone: a window that closes from now on closes with the app, and keeps no `closedMs`.
   * Call it before Retest asks the app to quit, and once the app is lost.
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

/**
 * A wait for the windows the app makes after an action of the test: each is given as it comes, with its number, until
 * the wait is cancelled; `cutoff` is the number of the newest window the app had when the first action after the wait
 * began, once one has.
 */
export type MainWindowWait = { readonly cutoff: () => number | undefined; readonly cancel: () => void }

/** How the windows of an app are told apart in time: the number of the newest window the app has now. Electron numbers its windows in the order it makes them. */
export type WindowNumbers = { readonly newest: () => Promise<number> }

// A wait, the window it waits in, and the number of the newest window the app had when the first action after the wait
// began, once one has: only a window made after it, by the main process or by the document of the window that waits, is
// the wait's.
type Waiting<Window> = { cutoff: number | undefined; readonly owner: Window; readonly give: (window: Window, id: number, opener: Window | null) => void }

/**
 * The windows an Electron app makes, and the waits of its windows for them. Playwright tells of a window only once its
 * first document has committed, which can be after the next action began, and two windows one step opened in either
 * order, so a window is placed in time by the number Electron gave it as the app made it, never by when Playwright told
 * of it. Before each action that may reach the app, every wait that saw no action yet notes the newest window there is.
 * A window that names no opener, or that the waiting window's document opened with no input of Retest's behind it, goes
 * to the oldest wait whose note is older than the window, and that wait hears of every such window until it ends. A
 * window made before an action of the test reached the app since the wait began, or on a timer while the test did
 * nothing, is no window the test's action opened, and stays the app's. Several windows of an app may wait at once.
 *
 * @example const main = new MainProcessWindows({ newest }); const wait = main.wait(page, (window, id, opener) => …); await main.beforeAction(); main.offer(window, 7, null) // true for a window made after it
 */
export class MainProcessWindows<Window> {
  readonly #numbers: WindowNumbers
  readonly #waits: Waiting<Window>[] = []

  constructor(numbers: WindowNumbers) {
    this.#numbers = numbers
  }

  /** Waits in the window `owner` for the windows the app makes after an action that began after now, given to `give`. */
  wait(owner: Window, give: (window: Window, id: number, opener: Window | null) => void): MainWindowWait {
    const waiting: Waiting<Window> = { cutoff: undefined, owner, give }
    this.#waits.push(waiting)
    return {
      cutoff: () => waiting.cutoff,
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

  /**
   * Offers the window number `id`, which `opener`'s document opened with no input of Retest's behind it, or the main
   * process made when `opener` is null; true when a wait heard of it.
   */
  offer(window: Window, id: number, opener: Window | null): boolean {
    const waiting = this.#waits.find((each) => each.cutoff !== undefined && id > each.cutoff && (opener === null || opener === each.owner))
    waiting?.give(window, id, opener)
    return waiting !== undefined
  }
}

/**
 * The windows Playwright has told of, by the number Electron gave each, with the window whose document opened it, or
 * null for one the app's main process made.
 */
export class ToldWindows<Window> {
  readonly #byNumber = new Map<number, { readonly opener: Window | null }>()
  readonly #taken = new Set<number>()

  told(id: number, opener: Window | null): void {
    this.#byNumber.set(id, { opener })
  }

  /** Marks the window number `id` as given to a test by a wait, so no other wait waits for it. */
  taken(id: number): void {
    this.#taken.add(id)
  }

  /**
   * Whether the window number `id` is one a wait in `owner` may take: one the main process made, or one `owner`'s
   * document opened, that no wait gave a test yet; undefined while Playwright has not told of it.
   */
  takenIn(id: number, owner: Window): boolean | undefined {
    if (this.#taken.has(id)) return false
    const told = this.#byNumber.get(id)
    return told === undefined ? undefined : told.opener === null || told.opener === owner
  }
}

/**
 * The window a wait takes among the windows the app made after the wait's action, by their numbers in any order: the
 * first the app made that is the wait's (`isTheWaits`), once every window made before it is known; `untold` while a
 * window made before it is not told of yet, so it may be the wait's; undefined when none of them is the wait's.
 *
 * @example firstMade([6, 5], (id) => (id === 5 ? undefined : true)) // 'untold'
 */
export function firstMade(made: readonly number[], isTheWaits: (id: number) => boolean | undefined): number | 'untold' | undefined {
  for (const id of [...made].sort((left, right) => left - right)) {
    const theWaits = isTheWaits(id)
    if (theWaits === undefined) return 'untold'
    if (theWaits) return id
  }
  return undefined
}

/** A window that came to a wait: its number, how it is handed to the test once taken, and how it is let go if not. */
export type CameWindow<Popup> = { readonly id: number; readonly hand: () => Popup; readonly leave?: () => void }

/**
 * What a choice among the windows that came to one wait reads: the wait's cutoff, the numbers of the windows the app made
 * after a number, whether a window is the wait's (`isTheWaits`), and where the chosen one goes. `graceMs` is how long a
 * window made earlier, not told of yet or not come yet, is waited for once a later one came.
 */
export type ChoiceParts<Popup> = {
  readonly cutoff: () => number | undefined
  readonly madeAfter: (cutoff: number) => Promise<readonly number[] | undefined>
  readonly isTheWaits: (id: number) => boolean | undefined
  readonly chosen: (popup: Popup, id: number) => void
  readonly graceMs?: number
  readonly lookAgainMs?: number
}

// How long a window the app made earlier than one that came is waited for, and how often the app is asked meanwhile.
const untoldGraceMs = 2000
const lookAgainMs = 40

/**
 * The choice of one wait among the windows that came to it, which can come in either order: it takes the window the app
 * made first after the wait's action, by Electron's numbers, so two windows one step opened reach the test the same way
 * every run. A window that came is held while one made before it, which may be the wait's, has not been told of or has
 * not come yet, at most `graceMs`; then, or when the app cannot say what it made, the earliest made of those that came
 * is taken. Every other window that came is let go.
 *
 * @example const choice = new FirstWindowChoice({ cutoff, madeAfter, isTheWaits, chosen: (popup) => resolve(popup) }); choice.came({ id: 7, hand: () => popup })
 */
export class FirstWindowChoice<Popup> {
  readonly #parts: ChoiceParts<Popup>
  readonly #came = new Map<number, CameWindow<Popup>>()
  #firstCameAt: number | undefined
  #timer: NodeJS.Timeout | undefined
  #deciding = false
  #again = false
  #ended = false

  constructor(parts: ChoiceParts<Popup>) {
    this.#parts = parts
  }

  /** True while no window came to the wait. */
  get empty(): boolean {
    return this.#came.size === 0
  }

  /** A window came: it is taken once it is known to be the first the app made, or held until then. */
  came(window: CameWindow<Popup>): void {
    if (this.#ended) return window.leave?.()
    this.#came.set(window.id, window)
    this.#firstCameAt ??= performance.now()
    void this.#decide()
  }

  /** Stops choosing, as the wait ends another way, and lets every window that came go. */
  end(): void {
    if (this.#ended) return
    this.#ended = true
    clearTimeout(this.#timer)
    for (const window of this.#came.values()) window.leave?.()
    this.#came.clear()
  }

  async #decide(): Promise<void> {
    if (this.#ended) return
    if (this.#deciding) {
      this.#again = true
      return
    }
    this.#deciding = true
    try {
      const id = await this.#firstToTake()
      if (id !== undefined && !this.#ended) return this.#take(id)
    } finally {
      this.#deciding = false
    }
    if (this.#ended) return
    if (this.#again) {
      this.#again = false
      return void this.#decide()
    }
    clearTimeout(this.#timer)
    this.#timer = setTimeout(() => void this.#decide(), this.#parts.lookAgainMs ?? lookAgainMs)
  }

  // The number of the window to take now, or undefined while one made before it may still come.
  async #firstToTake(): Promise<number | undefined> {
    const earliest = Math.min(...this.#came.keys())
    const cutoff = this.#parts.cutoff()
    const made = cutoff === undefined ? undefined : await this.#parts.madeAfter(cutoff)
    if (made === undefined) return earliest
    const first = firstMade(made, this.#parts.isTheWaits)
    if (typeof first === 'number' && this.#came.has(first)) return first
    // None the app has now is the wait's, as when the one that came closed: the earliest that came is taken.
    if (first === undefined) return earliest
    const waited = performance.now() - (this.#firstCameAt ?? performance.now())
    return waited >= (this.#parts.graceMs ?? untoldGraceMs) ? earliest : undefined
  }

  // The chosen window goes to the test before the others are let go, so a wait they go on to knows it is taken.
  #take(id: number): void {
    const taken = this.#came.get(id)
    if (taken === undefined) return
    this.#came.delete(id)
    this.#ended = true
    clearTimeout(this.#timer)
    this.#parts.chosen(taken.hand(), id)
    for (const window of this.#came.values()) window.leave?.()
    this.#came.clear()
  }
}

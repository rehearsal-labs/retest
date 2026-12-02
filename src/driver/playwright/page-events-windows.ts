import type { BrowserCommand } from '../contract.ts'
import type { Page } from './library.ts'
import type { Clock } from '../../protocol/deadline.ts'
import type { Failure } from '../../protocol/failures.ts'
import { monotonicClock } from '../../protocol/deadline.ts'

// R8's window part, held by Retest itself on the Playwright driver (probe A4, decision D48). A person's browser opens a
// window only on the back of a click, a tap or a key press, for a few seconds after it, and blocks every other. Under
// Playwright the browser cannot hold that: every call Playwright makes into a page counts as a gesture on every engine,
// and its WebKit opens every window. So Retest judges each window from its own record of the input it sent: a window is
// kept only when a click, a tap or a key press Retest sent to that page or its frames came within the last five seconds,
// and each such input lets one window through. Any other window is closed at once, as blocked. This is Retest's own
// measure of what a person's browser blocks, the same on Chromium, Firefox and WebKit, not the browser's own.

/**
 * What becomes of a window a page opens with no click, tap or key press of Retest's behind it, by the kind of target the
 * page is. In a browser it is closed at once as blocked, as a person's browser blocks it (R8). An Electron app blocks no
 * window, and a window it opens by itself is ordinary desktop behaviour, so there it is kept and handed to `keep`: the
 * app records it and gives it to a wait by the rule its main process's windows follow (lane B8). Only the window part of
 * R8 asks the target; its dialogs and file pickers are held the same everywhere.
 */
export type UnaskedWindows = { readonly target: 'browser' } | { readonly target: 'electron'; readonly keep: (popup: Page) => void }

/** How a browser's page holds R8's window part: a window with no input of Retest's behind it is closed. */
export const browserWindows: UnaskedWindows = { target: 'browser' }

/** How long an input lets its page open a window, counted from the moment its command ended. */
export const windowAllowanceMs = 5000

// The commands whose input a person's browser counts as a gesture: a click (a tick and a drag begin with one), a tap,
// and a key press (a select is chosen with keys). Typing text, a hover, a scroll and files are none.
const gestureCommands: ReadonlySet<BrowserCommand['kind']> = new Set<BrowserCommand['kind']>(['click', 'tap', 'press', 'check', 'uncheck', 'select', 'dragTo'])

/**
 * Whether a command sends what a person's browser counts as a gesture, which lets the page open one window.
 *
 * @example sendsGesture('click') // true
 * @example sendsGesture('fill') // false
 */
export function sendsGesture(kind: BrowserCommand['kind']): boolean {
  return gestureCommands.has(kind)
}

// One gesture Retest sent: when its command began, whether its input may have gone while the command still runs, when
// the command ended, and whether a window already used it.
type Gesture = { readonly beganAt: number; readonly sent: () => boolean; endedAt: number | undefined; used: boolean }

/** How Retest judged a window the page opened: kept, with when the command whose input let it through began, or blocked. */
export type WindowVerdict = { readonly verdict: 'kept'; readonly gestureAt: number } | { readonly verdict: 'blocked' }

/**
 * The windows one page may open, judged from the gestures Retest sent to it. A gesture counts from the moment its
 * input may have gone until `windowAllowanceMs` after its command ended, and lets one window through.
 *
 * @example
 * const windows = new WindowAllowance()
 * const ended = windows.began(() => true)
 * ended(true)
 * windows.opened().verdict // 'kept'
 * windows.opened().verdict // 'blocked'
 */
export class WindowAllowance {
  readonly #clock: Clock
  readonly #gestures: Gesture[] = []

  constructor(clock: Clock = monotonicClock) {
    this.#clock = clock
  }

  /** The time on this allowance's clock, which a wait for a window marks its start with. */
  now(): number {
    return this.#clock()
  }

  /**
   * A command that sends a gesture begins. `sent` says, while it runs, whether its input may have gone yet. The function
   * it returns marks the command over, with whether its input may have gone at all: one that sent nothing lets no
   * window through.
   */
  began(sent: () => boolean): (inputSent: boolean) => void {
    const gesture: Gesture = { beganAt: this.#clock(), sent, endedAt: undefined, used: false }
    this.#gestures.push(gesture)
    return (inputSent) => {
      if (gesture.endedAt !== undefined) return
      if (!inputSent) {
        this.#forget(gesture)
        return
      }
      gesture.endedAt = this.#clock()
    }
  }

  /**
   * Judges a window the page opened now: kept when a gesture allows it, the oldest first, which it then uses; blocked
   * otherwise. While a wait that began at `waitingSince` is armed, a gesture that began after it is used first, so an
   * earlier click that opened no window does not make the window look older than the wait (lane B8).
   */
  opened(waitingSince?: number): WindowVerdict {
    const now = this.#clock()
    this.#prune(now)
    const allows = (gesture: Gesture): boolean => !gesture.used && (gesture.endedAt === undefined ? gesture.sent() : now - gesture.endedAt <= windowAllowanceMs)
    const sinceWait = waitingSince === undefined ? undefined : this.#gestures.find((gesture) => allows(gesture) && gesture.beganAt >= waitingSince)
    const allowing = sinceWait ?? this.#gestures.find(allows)
    if (allowing === undefined) return { verdict: 'blocked' }
    allowing.used = true
    return { verdict: 'kept', gestureAt: allowing.beganAt }
  }

  // A gesture whose time is over, or that let its window through and whose command ended, lets nothing more through.
  #prune(now: number): void {
    for (const gesture of [...this.#gestures]) {
      if (gesture.endedAt === undefined) continue
      if (gesture.used || now - gesture.endedAt > windowAllowanceMs) this.#forget(gesture)
    }
  }

  #forget(gesture: Gesture): void {
    const index = this.#gestures.indexOf(gesture)
    if (index >= 0) this.#gestures.splice(index, 1)
  }
}

/**
 * The failure of a wait for a page that the page opened with no click, tap or key press of Retest's behind it, which
 * Retest closed at once.
 *
 * @example blockedWindow().class // 'not_actionable'
 */
export function blockedWindow(): Failure {
  return {
    class: 'not_actionable',
    message: "The page opened a window without a click, a tap or a key press behind it. A person's browser blocks such a window, so Retest closed it, and no page opened.",
  }
}

/**
 * The line the browser's log keeps for a window Retest closed as blocked: its origin and path, never its query or
 * fragment, which can hold what the page was given.
 *
 * @example blockedWindowNote('http://127.0.0.1:4173/opened?token=1') // 'the page opened http://127.0.0.1:4173/opened without a click, a tap or a key press behind it; Retest closed it, as a person's browser blocks such a window'
 */
export function blockedWindowNote(url: string): string {
  return `the page opened ${windowAddress(url)} without a click, a tap or a key press behind it; Retest closed it, as a person's browser blocks such a window`
}

/**
 * The browser log's line for a window that input of Retest's let through and nothing waited for (R8): it stays open
 * beside its page until the test ends, so the record names it as it names a blocked one.
 *
 * @example keptWindowNote('http://127.0.0.1:4173/opened?token=1') // "the page opened http://127.0.0.1:4173/opened after a click, a tap or a key press of Retest's, and nothing waited for it; Retest keeps it open beside the page until the test ends"
 */
export function keptWindowNote(url: string): string {
  return `the page opened ${windowAddress(url)} after a click, a tap or a key press of Retest's, and nothing waited for it; Retest keeps it open beside the page until the test ends`
}

/**
 * A window's address as a record names it: its origin and path, or "a window" for one with no address of the web.
 *
 * @example windowAddress('about:blank') // 'a window'
 */
export function windowAddress(url: string): string {
  const opened = URL.parse(url)
  return opened === null || opened.origin === 'null' ? 'a window' : `${opened.origin}${opened.pathname}`
}

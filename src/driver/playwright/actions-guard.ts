import type { Call } from './call.ts'
import type { Locator } from './library.ts'
import type { PageSession } from './session.ts'

// The one door every input of the actions lane goes through: each pointer action (click, tap, hover, check, uncheck,
// dragTo), each key (press, and every key a select types) and each text (fill). Lane B6 builds the guard behind it
// (R7, decision D46), on the route probe A1 found: a guard the page's documents get before their own scripts, reached
// only from Playwright's utility world. Armed before the input goes and read after it, it stops a press that lands on
// another element than the one named, and a key or text that would land on another element than the one that holds
// the focus, before any listener of the page hears them, and says what it stopped. Until it lands, `guardedInput`
// only passes the input through and says the guard was not in place, and the actions behave as Playwright does.
//
// What the actions expect back, and what they do with it (actions-failures.ts, `guardFailure`):
// - `stopped`: every press, key or text the guard stopped, oldest first. A key or a text stopped fails the action at
//   once, whatever Playwright answered: Playwright cannot know the page never heard it. A press stopped fails the
//   action only when Playwright did not finish it, since Playwright sends a press again when its own check in the page
//   swallowed the first (probe A2, part 5), and what the guard stopped was never heard by the page. The count belongs
//   on the step's record (decision D46), which has no field for it yet.
// - `reachedDocument`: for a pointer action, whether a press reached the element's own document. False, with `at`
//   naming what is at the point, when a frame of another document took it: Playwright reads hearing nothing as done
//   (`setupHitTargetInterceptor` in its injected script, for "some <iframe> overlays the element from another frame"),
//   so the action's outcome is unknown, never a pass (browser-actions, the covering frame).
// - `dragEvents`: for a drag, whether the page began an HTML drag, which the browser's drag events carried. The guard
//   hears `dragstart` before any listener of the page, so it hears it even on a page that stops every `dragstart` from
//   going further; until it does, a watch in Playwright's utility world listens, after the page's own listeners.
// - A drag's release the guard stopped fails the drag whatever Playwright answered, since Playwright never sends a
//   drag's release again: the drop did not reach the target.
// - `armed`: false when the guard was not in place, as on a document that called `document.open()` (decision D28).

/** One input as the guard is armed for it. `target` is the element named; a key for the page's keyboard names none. */
export type GuardedInput =
  | { readonly kind: 'pointer'; readonly action: 'click' | 'tap' | 'hover' | 'check' | 'uncheck' | 'dragTo'; readonly target: Locator }
  | { readonly kind: 'keys'; readonly action: 'press' | 'select'; readonly target: Locator | undefined; readonly key: string }
  | { readonly kind: 'text'; readonly action: 'fill'; readonly target: Locator }

/**
 * An input the guard stopped before any listener of the page heard it: the event it stopped, and the element that
 * would have received it, described as the actions' failures name an element, such as `<div data-testid="cover">`.
 * `instead` is `pointer` when a press landed on that element, and `focus` when that element held the keyboard focus.
 */
export type StoppedInput = { readonly event: string; readonly element: string; readonly instead: 'pointer' | 'focus' }

/** What the guard saw of one input. */
export type GuardReading = {
  readonly armed: boolean
  readonly stopped: readonly StoppedInput[]
  readonly reachedDocument?: boolean
  readonly at?: string
  readonly dragEvents?: boolean
}

/** How one guarded input went: what Playwright answered or threw, and what the guard saw. */
export type Guarded<T> = { readonly sent: { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown }; readonly reading: GuardReading }

/** What the guard says while it is not built: it was not in place, and stopped nothing. */
const notInPlace: GuardReading = { armed: false, stopped: [] }

/**
 * Arms the guard for `input`, sends it with `send`, and reads what the guard saw. Never throws for what `send` throws:
 * the answer carries it, beside the reading, so a failure can say what the guard stopped.
 *
 * Lane B6 replaces this body: arm in the element's document (or the focused one, for a key without an element) before
 * `send`, and read and disarm after it, in both outcomes, within `call`'s time.
 */
export async function guardedInput<T>(_session: PageSession, _input: GuardedInput, _call: Call, send: () => Promise<T>): Promise<Guarded<T>> {
  try {
    return { sent: { ok: true, value: await send() }, reading: notInPlace }
  } catch (error) {
    return { sent: { ok: false, error }, reading: notInPlace }
  }
}

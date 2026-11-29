// Shared shapes of the probe. Everything here is data: the case a child process runs, the page's settings, and what
// each child writes back for the report.

export type Engine = 'chromium' | 'firefox' | 'webkit'

export const ENGINES: readonly Engine[] = ['chromium', 'firefox', 'webkit']

export type ActionName = 'click' | 'dblclick' | 'hover' | 'tap' | 'fill' | 'press' | 'check' | 'dragTo' | 'setInputFiles'

export const ACTIONS: readonly ActionName[] = ['click', 'dblclick', 'hover', 'tap', 'fill', 'press', 'check', 'dragTo', 'setInputFiles']

/** The actions Playwright checks in the page after the input went, and sends again when a press landed elsewhere. */
export const INTERCEPTED_ACTIONS: readonly ActionName[] = ['click', 'dblclick', 'hover', 'tap', 'check']

/** The actions that take `trial: true` in Playwright's public types. */
export const TRIAL_ACTIONS: readonly ActionName[] = ['click', 'dblclick', 'hover', 'tap', 'check', 'dragTo']

/**
 * Where an action fails, or what it meets:
 * - `ok`: nothing in the way, as a reference for what a finished action sends and the page hears.
 * - `missing`: the locator matches nothing until the time limit.
 * - `blocked`: the element is there and never becomes actionable (covered, read-only, or the action's own blocker).
 * - `blocked-source`: for `dragTo` only, the source is covered, so nothing should go.
 * - `cut`: the time limit lands after the input began (`delay`, or the page holding the first event).
 * - `crash-*`, `context-*`, `kill-*`: the page's process is killed, the context closed, or every browser process killed,
 *   before the input (while Playwright waits), during it (inside the page's handler of the first input event), or after it
 *   (in a task the page queues behind the last input event).
 * - `abort-before`, `abort-during`: the action's own `signal` aborts, as the runner stops an action whose time ran out.
 * - `crash-during-stop`: the page's process is killed during the input, and the probe aborts the action as soon as
 *   Playwright tells it the page crashed, as a driver would.
 * - `swallow-move`, `swallow-down`: a press lands on another element, so Playwright swallows it and sends it again.
 * - `trial`: `trial: true`.
 * - `replaced`, `replaced-reset`: for `check` only, the page replaces the box when it changes, kept ticked or fresh.
 */
export type Stage =
  | 'ok'
  | 'missing'
  | 'blocked'
  | 'blocked-source'
  | 'cut'
  | 'crash-before'
  | 'crash-during'
  | 'crash-after'
  | 'context-before'
  | 'context-during'
  | 'context-after'
  | 'kill-before'
  | 'kill-during'
  | 'kill-after'
  | 'abort-before'
  | 'abort-during'
  | 'crash-during-stop'
  | 'swallow-move'
  | 'swallow-down'
  | 'trial'
  | 'replaced'
  | 'replaced-reset'

export const FAILURE_STAGES: readonly Stage[] = [
  'ok',
  'missing',
  'blocked',
  'cut',
  'crash-before',
  'crash-during',
  'crash-after',
  'context-before',
  'context-during',
  'context-after',
  'kill-before',
  'kill-during',
  'kill-after',
  'abort-before',
  'abort-during',
  'crash-during-stop',
]

export type CaseSpec = { readonly engine: Engine; readonly action: ActionName; readonly stage: Stage }

/** What the test page does, read from its address. */
export type PageConfig = {
  caseId: string
  /** Element ids drawn with `display: none`. */
  hide?: string[]
  /** Element ids covered by an overlay that stays. */
  cover?: string[]
  /** Element ids made read-only. */
  readonly?: string[]
  /** The page's own first listener holds the main thread this long after it reports the first of these events on `element`. */
  block?: { events: string[]; element: string; ms: number; pressedOnly?: boolean }
  /** After the first of these events on `element`, the page reports `after` from a task of its own. */
  after?: { events: string[]; element: string }
  /** At the first of these events over `element`, the page covers `element` for `ms`. */
  swallow?: { events: string[]; element: string; ms: number }
  /** The checkbox is replaced by a new one when it changes: ticked as it was, or fresh. */
  replaceOnChange?: 'keep' | 'reset'
}

/** One event a listener in the page heard, as the page reported it to the probe's server. */
export type HeardEvent = {
  caseId: string
  listener: 'window-early' | 'window-late' | 'element' | 'page'
  type: string
  target: string
  trusted: boolean
  buttons: number | null
  at: number
}

/** An input message Playwright wrote to the browser, read from Playwright's own protocol log. */
export type InputMessage = {
  id: number
  method: string
  type: string | null
  sentAt: string
  answered: boolean
  answerError: string | null
}

export type ErrorFacts = {
  constructorName: string
  name: string
  isTimeoutError: boolean
  firstLine: string
  message: string
  ownKeys: string[]
  log: string[] | null
  hasAnsi: boolean
  /** The `cause` an abort carries: the reason the signal was aborted with. */
  cause: string | null
}

export type TriggerRecord = {
  kind: 'crash' | 'context' | 'kill' | 'abort' | 'none'
  when: 'before' | 'during' | 'after' | 'none'
  fired: boolean
  firedAt: string | null
  firedOnEvent: string | null
  detail: string[]
}

export type CaseResult = {
  spec: CaseSpec
  ok: boolean
  elapsedMs: number
  error: ErrorFacts | null
  heard: HeardEvent[]
  /** `page` when the in-page list could be read after the action, `beacons` when only the server's copy was left. */
  heardSource: 'page' | 'beacons'
  beacons: number
  lifecycle: { event: string; at: string }[]
  trigger: TriggerRecord
  afterState: Record<string, unknown> | null
  options: Record<string, unknown>
  browserVersion: string
  notes: string[]
  input?: InputMessage[]
  protocolLines?: number
}

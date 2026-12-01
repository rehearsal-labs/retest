import type { ModifierName } from '../protocol/keys.ts'
import type { ElementPoint, MouseButton, PointerOptions } from '../protocol/pointer.ts'
import { modifierNames } from '../protocol/keys.ts'
import { maxClickCount, maxDelayMs, mouseButtons, pointerOptionsProblem } from '../protocol/pointer.ts'
import { rawAccessHas } from '../protocol/raw-access.ts'
import { maxTimeout } from '../protocol/timeouts.ts'
import { forceRefusal } from './call-options.ts'
import { formatValue } from './format-value.ts'

// The options a pointer action or a key takes in phase D (C-017): `button`, `modifiers`, `position`, `clickCount` and
// `delay`, each on the actions that take it in Playwright, beside `timeout`. `force` stays refused under R7, and
// `trial`, `noWaitAfter`, `signal`, `steps` and `scroll` are left out (V13), each refused by name with what Retest does
// instead.

/** A name of a pointer option. */
export type PointerOptionName = keyof PointerOptions

/** The options read: the pointer options to send with the command, and the call's own time, when given. */
export type ReadActionOptions =
  | { readonly ok: true; readonly pointer: PointerOptions; readonly timeoutMs?: number }
  | { readonly ok: false; readonly problem: string; readonly rule?: 'R7' }

// The options phase D leaves out, with what to do instead.
const leftOut: Readonly<Record<string, (method: string) => string>> = {
  trial: (method) => `${method}() takes no trial option: Retest runs an action only for real. Check that the element is ready with expect(), such as toBeVisible() or toBeEnabled(). ${rawAccessHas('trial')}`,
  noWaitAfter: (method) => `${method}() takes no noWaitAfter option: a navigation the action starts is the action's own, and the next look waits for its document. ${rawAccessHas('noWaitAfter')}`,
  signal: (method) => `${method}() takes no signal option: an action ends when its time does, and the test's own time ends it. ${rawAccessHas('signal')}`,
  steps: (method) => `${method}() takes no steps option: Retest moves the mouse to the element's point in one move. ${rawAccessHas('steps')}`,
  scroll: (method) => `${method}() takes no scroll option: Retest scrolls the element into view when it is not, as a person would. To check that it is in view already, use expect(locator).toBeInViewport(). ${rawAccessHas('scroll')}`,
}

/**
 * Reads the options of `method`, which takes the pointer options `allowed` and `timeout`, as a JavaScript caller may
 * have passed them, and says what is wrong. A key set to undefined counts as absent.
 *
 * @example readActionOptions('click', { button: 'right', timeout: 2000 }, ['button']) // { ok: true, pointer: { button: 'right' }, timeoutMs: 2000 }
 */
export function readActionOptions(method: string, options: unknown, allowed: readonly PointerOptionName[]): ReadActionOptions {
  if (options === undefined) return { ok: true, pointer: {} }
  const names = [...allowed, 'timeout']
  const takes = names.length === 1 ? 'timeout' : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`
  if (typeof options !== 'object' || options === null || Array.isArray(options)) return { ok: false, problem: `${method}() takes options such as { timeout: 2000 }, in milliseconds, received ${formatValue(options)}.` }
  let pointer: PointerOptions = {}
  let timeoutMs: number | undefined
  for (const [key, value] of Object.entries(options)) {
    if (value === undefined) continue
    if (key === 'force') return { ok: false, problem: forceRefusal(method), rule: 'R7' }
    const refusal = leftOut[key]
    if (refusal !== undefined) return { ok: false, problem: refusal(method) }
    if (key === 'timeout') {
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > maxTimeout) return { ok: false, problem: `The timeout option of ${method}() must be a whole number of milliseconds from 1 to ${maxTimeout}, received ${formatValue(value)}.` }
      timeoutMs = value
      continue
    }
    const name = allowed.find((each) => each === key)
    if (name === undefined) return { ok: false, problem: `Unknown ${method}() option ${JSON.stringify(key)}. Its options are ${takes}.` }
    const read = readOption(method, name, value)
    if (!read.ok) return read
    pointer = { ...pointer, ...read.option }
  }
  const problem = pointerOptionsProblem(method, pointer)
  if (problem !== undefined) return { ok: false, problem: problem.message }
  return timeoutMs === undefined ? { ok: true, pointer } : { ok: true, pointer, timeoutMs }
}

type ReadOption = { readonly ok: true; readonly option: PointerOptions } | { readonly ok: false; readonly problem: string }

function readOption(method: string, name: PointerOptionName, value: unknown): ReadOption {
  switch (name) {
    case 'button': {
      const button = mouseButtons.find((each) => each === value)
      return button === undefined ? refused(`The button option of ${method}() is 'left', 'right' or 'middle', received ${formatValue(value)}.`) : { ok: true, option: { button: button satisfies MouseButton } }
    }
    case 'modifiers': {
      const list: unknown[] = Array.isArray(value) ? value : []
      const modifiers = list.map((each) => modifierNames.find((name) => name === each))
      if (!Array.isArray(value) || modifiers.some((each) => each === undefined)) {
        return refused(`The modifiers option of ${method}() is a list of 'Shift', 'Control', 'Alt', 'Meta' or 'ControlOrMeta', received ${formatValue(value)}.`)
      }
      return { ok: true, option: { modifiers: modifiers.filter((each): each is ModifierName => each !== undefined) } }
    }
    case 'position': {
      const point = readPoint(value)
      return point === undefined ? refused(`The position option of ${method}() is a point of the element, such as { x: 10, y: 5 }, in CSS pixels from its top left corner, received ${formatValue(value)}.`) : { ok: true, option: { position: point } }
    }
    case 'clickCount':
      return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= maxClickCount
        ? { ok: true, option: { clickCount: value } }
        : refused(`The clickCount option of ${method}() is a whole number from 1 to ${maxClickCount}, received ${formatValue(value)}.`)
    case 'delay':
      return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= maxDelayMs
        ? { ok: true, option: { delay: value } }
        : refused(`The delay option of ${method}() is a whole number of milliseconds from 0 to ${maxDelayMs}, received ${formatValue(value)}.`)
  }
}

function readPoint(value: unknown): ElementPoint | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const x: unknown = Reflect.get(value, 'x')
  const y: unknown = Reflect.get(value, 'y')
  if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) return undefined
  if (Object.keys(value).some((key) => key !== 'x' && key !== 'y')) return undefined
  return { x, y }
}

function refused(problem: string): ReadOption {
  return { ok: false, problem }
}

/**
 * The options that `run.action` reads itself, from what `readActionOptions` read: the call's own time.
 *
 * @example callOptionsOf({ ok: true, pointer: {}, timeoutMs: 2000 }) // { timeout: 2000 }
 */
export function callOptionsOf(read: Extract<ReadActionOptions, { ok: true }>): { readonly timeout: number } | undefined {
  return read.timeoutMs === undefined ? undefined : { timeout: read.timeoutMs }
}

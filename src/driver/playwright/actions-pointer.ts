import type { ModifierName } from '../../protocol/keys.ts'
import type { PointerOptions } from '../../protocol/pointer.ts'
import type { CallLimits } from './call.ts'
import type { InputAction } from './input-state.ts'
import type { Locator } from './library.ts'

// Phase D's pointer options on the Playwright driver (lane D3: C-017, C-024, C-025). Each goes to Playwright's own call
// as the test gave it, through the guard on input like every press: a press another element would take is stopped,
// a press at a point lands on the element named or one inside it, and every press of a double click is judged (a second
// press another element takes fails it). The modifiers a click holds are keys of their own, which reach whatever holds
// the focus, as a person's do; the guard lets those keys through for that click alone. On a touch screen the runner
// sends a click as a tap, and refuses one a tap cannot be (src/runner/touch-pointer.ts).

/** The pointer action Playwright is asked for, and its options. `method: 'dblclick'` is a double click written so. */
export type PointerCall = { readonly action: 'click' | 'tap' | 'hover'; readonly options: PointerOptions; readonly method?: 'dblclick' | undefined }

/**
 * Sends the pointer action to Playwright with its options, inside the call's limits.
 *
 * @example await sendPointer(locator, { action: 'click', options: { button: 'right' } }, limits)
 */
export function sendPointer(locator: Locator, { action, options, method }: PointerCall, limits: CallLimits): Promise<void> {
  const { button, modifiers, position, clickCount, delay } = options
  const point = position === undefined ? {} : { position }
  const held = modifiers === undefined ? {} : { modifiers }
  if (action === 'hover') return locator.hover({ ...limits, ...point, ...held })
  if (action === 'tap') return locator.tap({ ...limits, ...point, ...held })
  const pressed = { ...point, ...held, ...(button === undefined ? {} : { button }), ...(delay === undefined ? {} : { delay }) }
  if (method === 'dblclick') return locator.dblclick({ ...limits, ...pressed })
  return locator.click({ ...limits, ...pressed, ...(clickCount === undefined ? {} : { clickCount }) })
}

/**
 * Playwright's own wait before a pointer call, and no input: the same call with `trial`, which checks the element as the
 * call would, at the point it would press, and skips the action. It holds no keys, so nothing at all reaches the page.
 *
 * @example await trialPointer(locator, { action: 'click', options: {} }, call.limits)
 */
export function trialPointer(locator: Locator, { action, options }: PointerCall, limits: CallLimits): Promise<void> {
  const { position } = options
  const trial = { ...limits, trial: true, ...(position === undefined ? {} : { position }) }
  if (action === 'hover') return locator.hover(trial)
  if (action === 'tap') return locator.tap(trial)
  return locator.click(trial)
}

/**
 * The Playwright action whose call log tells how far the input of a pointer call got (R4): a double click logs its own,
 * and one that holds keys presses them before it logs that it performs the action.
 *
 * @example inputActionOf({ action: 'click', options: {}, method: 'dblclick' }) // 'dblclick'
 * @example inputActionOf({ action: 'click', options: { modifiers: ['Shift'] } }) // { action: 'click', holding: ['Shift'] }
 */
export function inputActionOf(call: PointerCall): InputAction {
  const action = call.method === 'dblclick' ? 'dblclick' : call.action
  const holding = call.options.modifiers ?? []
  return holding.length === 0 ? action : { action, holding }
}

/**
 * The keys a guard armed for this pointer action lets through: the modifiers it holds, by the names a keyboard event
 * gives them. `ControlOrMeta` is either, as the system decides.
 *
 * @example heldKeys({ modifiers: ['Shift', 'ControlOrMeta'] }) // ['Shift', 'Control', 'Meta']
 */
export function heldKeys(options: PointerOptions): readonly string[] {
  const named = (modifier: ModifierName): readonly string[] => (modifier === 'ControlOrMeta' ? ['Control', 'Meta'] : [modifier])
  return [...new Set((options.modifiers ?? []).flatMap(named))]
}

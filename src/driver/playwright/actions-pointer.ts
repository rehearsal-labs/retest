import type { Failure } from '../../protocol/failures.ts'
import type { ModifierName } from '../../protocol/keys.ts'
import type { PointerOptions } from '../../protocol/pointer.ts'
import type { CallLimits } from './call.ts'
import type { InputAction } from './input-state.ts'
import type { Locator } from './library.ts'
import type { PageSession } from './session.ts'
import { describeLocator, type LocatorRecipe } from '../../protocol/locator.ts'
import { describePointerOptions, pointerOptionsProblem } from '../../protocol/pointer.ts'
import { inputDelayCapability, mouseButtonCapability, notSupported } from '../capabilities.ts'
import { playwrightCapabilities } from './capabilities.ts'

// Phase D's pointer options on the Playwright driver (lane D3: C-017, C-024, C-025). Each goes to Playwright's own call
// as the test gave it, through the guard on input like every press: a press another element would take is stopped,
// a press at a point lands on the element named or one inside it, and every press of a double click is judged (a second
// press another element takes fails it). The modifiers a click holds are keys of their own, which reach whatever holds
// the focus, as a person's do; the guard lets those keys through for that click alone.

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

/**
 * Why a pointer action cannot go as asked before anything is sent: its options out of range, or, on a touch screen,
 * where a click is a tap (R7), a second press, another button or a delay, which a tap has none of. Undefined when it can.
 *
 * @example pointerRefused(session, recipe, { action: 'tap', options: { clickCount: 2 } })?.details?.['capability'] // 'doubleClick'
 */
export function pointerRefused(session: PageSession, recipe: LocatorRecipe, { action, options, method }: PointerCall): Failure | undefined {
  const written = method ?? (action === 'tap' ? 'click' : action)
  const problem = pointerOptionsProblem(written, options)
  if (problem !== undefined) return problem
  if (action !== 'tap') return undefined
  const declared = playwrightCapabilities(session.engine)
  // A double click written as dblclick() is named as the test wrote it, without the count it implies.
  const { clickCount, ...uncounted } = options
  const named = `${describeLocator(recipe)}.${written}(${describePointerOptions(method === 'dblclick' ? uncounted : options)})`
  const tapInstead = 'On a touch screen a click is a tap: give this target a screen with touch false, or leave the option out.'
  if (method === 'dblclick' || (clickCount !== undefined && clickCount > 1)) return notSupported(declared, { capability: 'doubleClick', cannot: `send ${named} on a touch screen, where a person taps`, instead: tapInstead })
  if (options.button !== undefined && options.button !== 'left') return notSupported(declared, { capability: mouseButtonCapability, cannot: `send ${named} on a touch screen, which has no mouse buttons`, instead: tapInstead })
  if (options.delay !== undefined) return notSupported(declared, { capability: inputDelayCapability, cannot: `send ${named} on a touch screen, where a tap is not held`, instead: tapInstead })
  return undefined
}

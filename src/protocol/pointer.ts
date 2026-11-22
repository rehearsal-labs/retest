import type { Failure } from './failures.ts'
import type { ModifierName } from './keys.ts'
import { modifierNames } from './keys.ts'
import { s, type Schema } from './schema.ts'
import { stringLiteral } from './locator.ts'

// The options of a pointer action that phase D keeps (C-017, C-024, C-025): the mouse button, the modifiers held
// through the press, the point of the element it presses, how many presses make it, and the time between a press and
// its release. Each is real input: the press goes where a person's would, through the guard on input (R7).

/** The mouse buttons a click presses. */
export const mouseButtons = ['left', 'right', 'middle'] as const

export type MouseButton = (typeof mouseButtons)[number]

/** A point of an element, in CSS pixels from the top left corner of its padding box, as Playwright measures it. */
export type ElementPoint = { x: number; y: number }

/**
 * The options a pointer action took, each present only when the test gave it: `button`, `modifiers` held through the
 * press in the order written, `position` of the press, `clickCount` presses in a row (two make a double click), and
 * `delay`, the milliseconds between each press and its release.
 */
export type PointerOptions = { button?: MouseButton; modifiers?: ModifierName[]; position?: ElementPoint; clickCount?: number; delay?: number }

/** The most presses one click makes: three, as a triple click selects a line. */
export const maxClickCount = 3

/** The longest a press may be held, in milliseconds. */
export const maxDelayMs = 10_000

export const elementPointSchema: Schema<ElementPoint> = s.object({ x: s.number({ min: 0 }), y: s.number({ min: 0 }) })

export const mouseButtonSchema: Schema<MouseButton> = s.enum(mouseButtons)

export const modifiersSchema: Schema<ModifierName[]> = s.array(s.enum(modifierNames))

export const clickCountSchema: Schema<number> = s.number({ integer: true, min: 1 })

export const delaySchema: Schema<number> = s.number({ integer: true, min: 0 })

// The schema of the options, each one optional, as each pointer command spreads them into its own.
const pointerOptionsShape = {
  button: s.optional(mouseButtonSchema),
  modifiers: s.optional(modifiersSchema),
  position: s.optional(elementPointSchema),
  clickCount: s.optional(clickCountSchema),
  delay: s.optional(delaySchema),
}

export const pointerOptionsSchema: Schema<PointerOptions> = s.object(pointerOptionsShape)

/**
 * What is wrong with pointer options beyond their types: a click count above three, a delay above ten seconds, a point
 * that is not a finite number, a modifier written twice; undefined when nothing is.
 *
 * @example pointerOptionsProblem('click', { clickCount: 4 })?.message // 'click() takes a clickCount from 1 to 3, received 4.'
 */
export function pointerOptionsProblem(method: string, options: PointerOptions): Failure | undefined {
  const { clickCount, delay, position, modifiers } = options
  if (clickCount !== undefined && clickCount > maxClickCount) return usage(`${method}() takes a clickCount from 1 to ${maxClickCount}, received ${clickCount}.`)
  if (delay !== undefined && delay > maxDelayMs) return usage(`${method}() takes a delay from 0 to ${maxDelayMs} milliseconds, received ${delay}.`)
  if (position !== undefined && (!Number.isFinite(position.x) || !Number.isFinite(position.y))) return usage(`${method}() takes a position of finite numbers, such as { x: 10, y: 5 }.`)
  if (modifiers !== undefined && new Set(modifiers).size !== modifiers.length) return usage(`${method}() takes each modifier once, received [${modifiers.map(stringLiteral).join(', ')}].`)
  return undefined
}

/**
 * The options as a test writes them, inside the call's parentheses, or empty when none was given.
 *
 * @example describePointerOptions({ button: 'right', position: { x: 4, y: 2 } }) // "{ button: 'right', position: { x: 4, y: 2 } }"
 */
export function describePointerOptions(options: PointerOptions): string {
  const parts = [
    options.button === undefined ? undefined : `button: ${stringLiteral(options.button)}`,
    options.modifiers === undefined ? undefined : `modifiers: [${options.modifiers.map(stringLiteral).join(', ')}]`,
    options.position === undefined ? undefined : `position: { x: ${options.position.x}, y: ${options.position.y} }`,
    options.clickCount === undefined ? undefined : `clickCount: ${options.clickCount}`,
    options.delay === undefined ? undefined : `delay: ${options.delay}`,
  ].filter((part) => part !== undefined)
  return parts.length === 0 ? '' : `{ ${parts.join(', ')} }`
}

/**
 * The options a pointer command carries, taken out of it, so a record or a driver reads them apart from the command.
 *
 * @example pointerOptionsOf({ kind: 'click', locator, button: 'right' }) // { button: 'right' }
 */
export function pointerOptionsOf(command: PointerOptions): PointerOptions {
  const { button, modifiers, position, clickCount, delay } = command
  return {
    ...(button === undefined ? {} : { button }),
    ...(modifiers === undefined ? {} : { modifiers }),
    ...(position === undefined ? {} : { position }),
    ...(clickCount === undefined ? {} : { clickCount }),
    ...(delay === undefined ? {} : { delay }),
  }
}

function usage(message: string): Failure {
  return { class: 'usage', message, details: { inputSent: false } }
}

/** The pointer options as an action's event records them, and `method: 'dblclick'` for a double click written so. */
export type PointerRecord = PointerOptions & { method?: 'dblclick' }

export const pointerRecordSchema: Schema<PointerRecord> = s.object({ ...pointerOptionsShape, method: s.optional(s.literal('dblclick')) })

/**
 * The record of a pointer command's options for its event, or undefined when the test gave none.
 *
 * @example pointerRecordOf({ kind: 'click', locator, clickCount: 2, method: 'dblclick' }) // { clickCount: 2, method: 'dblclick' }
 */
export function pointerRecordOf(command: PointerOptions & { method?: 'dblclick' | undefined }): PointerRecord | undefined {
  const options = pointerOptionsOf(command)
  const record = command.method === undefined ? options : { ...options, method: command.method }
  return Object.keys(record).length === 0 ? undefined : record
}

import type { ActionKind, PageCommand } from '../protocol/commands.ts'
import type { EventOfType } from './run-record.ts'
import { describeCommand, pageCommandSchema } from '../protocol/commands.ts'
import { describeLocator } from '../protocol/locator.ts'
import { pointerOptionsOf } from '../protocol/pointer.ts'
import { parse } from '../protocol/schema.ts'
import { plural, printable } from './format.ts'

/** An action as the parent recorded it, whether it completed or failed. */
export type ActionEvent = EventOfType<'action.completed'> | EventOfType<'action.failed'>

/**
 * An action as the test wrote it, for the actions whose kind and locator do not say what they did: a press with its
 * key, a select with its options, a check or an uncheck, a scroll with its distance, a drag with its target, a close, a
 * call of page.mouse, page.clock, page.request, cookies or storage, and a click, a double click, a tap or a hover with
 * the pointer options it went with. Undefined for any other action, and for an event without what the call needs, which
 * a report then names by its kind and locator.
 *
 * @example describeWrittenAction(event) // "getByLabel('Country').select('Canada')"
 */
export function describeWrittenAction(event: ActionEvent): string | undefined {
  const command = writtenCommand(event)
  return command === undefined ? undefined : printable(describeCommand(command))
}

function writtenCommand(event: ActionEvent): PageCommand | undefined {
  const { locator } = event
  const on = locator === undefined ? {} : { locator }
  switch (event.command) {
    case 'press':
      return event.key === undefined ? undefined : { kind: 'press', ...on, key: event.key, ...(event.stroke === undefined ? {} : { stroke: event.stroke }) }
    case 'select': {
      const { choices, multiple } = event
      if (locator === undefined || choices === undefined) return undefined
      return { kind: 'select', locator, choices, ...(multiple === undefined ? {} : { multiple }), ...(event.method === 'selectOption' ? { method: event.method } : {}) }
    }
    case 'check':
    case 'uncheck':
      return locator === undefined ? undefined : { kind: event.command, locator, ...(event.pointer?.position === undefined ? {} : { position: event.pointer.position }), ...(event.method === 'setChecked' ? { method: event.method } : {}) }
    case 'click': {
      const { pointer } = event
      if (locator === undefined || pointer === undefined) return undefined
      return { kind: 'click', locator, ...pointerOptionsOf(pointer), ...(pointer.method === undefined ? {} : { method: pointer.method }) }
    }
    case 'tap':
    case 'hover': {
      const { pointer } = event
      if (locator === undefined || pointer === undefined) return undefined
      const { modifiers, position } = pointer
      return { kind: event.command, locator, ...(modifiers === undefined ? {} : { modifiers }), ...(position === undefined ? {} : { position }) }
    }
    case 'scroll':
      return event.scroll === undefined ? undefined : { kind: 'scroll', ...on, ...event.scroll }
    case 'close':
      return { kind: 'close' }
    case 'dragTo': {
      const { drag } = event
      if (locator === undefined || drag === undefined) return undefined
      return { kind: 'dragTo', locator, target: drag.target, ...(drag.steps === undefined ? {} : { steps: drag.steps }) }
    }
    case 'mouse':
    case 'clock':
    case 'request':
    case 'storage': {
      // The names a storage step holds are its record's, not its command's.
      const read = parse(pageCommandSchema, { kind: event.command, ...Object.fromEntries(Object.entries(event.call ?? {}).filter(([key]) => key !== 'names')) })
      return read.ok ? read.value : undefined
    }
    default:
      return undefined
  }
}

const settled: Partial<Record<ActionKind, string>> = { select: 'selected', check: 'checked', uncheck: 'unchecked' }

/**
 * What an action's call leaves out: that it found the element already as asked and sent nothing, that it clicked or
 * tapped the control's label, that it tapped, that its choice was set by script rather than by real input, or the
 * files an input held once it took them, that a drag reached the page through the browser's drag events, and what the
 * guard on input did: the input events it stopped before the page heard them, and that it was not in place, so the
 * action went unguarded, and the cookies or storage items a call gave or read, by name. Each comes only from its event,
 * so a run that recorded none of them shows none.
 *
 * @example actionNotes(event) // ['clicked its label']
 */
export function actionNotes(event: ActionEvent): string[] {
  if (event.changed === false) return [`already ${settled[event.command] ?? 'as asked'}, sent nothing`]
  const names = event.call?.names
  const stored = names === undefined ? [] : [`${plural(names.length, event.call?.method.includes('.') === true ? 'item' : 'cookie')}: ${names.map(printable).join(', ')}`]
  return [...howItReached(event), ...(event.input === 'script' ? ['set by script'] : []), ...filesHeld(event), ...(event.drag?.through === 'drag-events' ? ['through drag events'] : []), ...stored, ...guardNotes(event)]
}

// The calls of page.mouse that the guard on input never judges, since they press nothing (R7).
const unjudgedMouse: ReadonlySet<string | undefined> = new Set(['move', 'up', 'wheel'])

/**
 * The words for an action that went unguarded, with the reason, which a report says where a person sees the test.
 *
 * @example unguardedNote(event) // "went unguarded: Retest's guard on input was not in place in the page"
 */
export function unguardedNote(event: ActionEvent): string {
  if (event.command === 'mouse' && unjudgedMouse.has(event.call?.method)) return "went unguarded: Retest's guard on input does not judge a mouse move, a release or a wheel"
  return "went unguarded: Retest's guard on input was not in place in the page"
}

/** The words for an action the guard judged after the page had erased it, which listened again first. */
export const guardErasedNote = "the page had erased Retest's guard on input, which listened again before this input"

// What the guard on input did for the action (D28, D46): the input it stopped before the page heard it, which was then
// sent again until it landed, whether the page had erased it, and whether it was in place at all.
function guardNotes(event: ActionEvent): string[] {
  const { stoppedEvents, unguarded, guardErased } = event
  return [
    ...(stoppedEvents === undefined ? [] : [`the guard stopped ${plural(stoppedEvents, 'input event')} the page never heard`]),
    ...(guardErased === true ? [guardErasedNote] : []),
    ...(unguarded === true ? [unguardedNote(event)] : []),
  ]
}

/**
 * An action as a line of a report names it: as the test wrote it when its kind and locator do not say what it did, and
 * otherwise by its kind and locator.
 *
 * @example describeActionCall(event) // "click getByRole('button', { name: 'Save' })"
 */
export function describeActionCall(event: ActionEvent): string {
  return describeWrittenAction(event) ?? `${event.command}${event.locator === undefined ? '' : ` ${describeLocator(event.locator)}`}`
}

// The files an input took, by name and size, or that it took none, and what it kept once the page's listeners ran when
// that differs.
function filesHeld({ files, kept }: ActionEvent): string[] {
  if (files === undefined) return []
  const listed = (records: readonly { name: string; size: number }[]): string => (records.length === 0 ? 'no files' : records.map((file) => `${printable(file.name)} ${plural(file.size, 'byte')}`).join(', '))
  return [listed(files), ...(kept === undefined ? [] : [`the page left it holding ${listed(kept)}`])]
}

function howItReached(event: ActionEvent): string[] {
  const tapped = event.touch === true
  if (event.via === 'label') return [`${tapped ? 'tapped' : 'clicked'} its label`]
  return tapped ? ['tapped'] : []
}

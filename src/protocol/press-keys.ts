import type { KeyStroke, TypedAs } from './commands.ts'
import type { Failure } from './failures.ts'
import type { Key, ModifierName } from './keys.ts'
import { modifierNames, namedKeys, parseKey } from './keys.ts'
import { quoteText } from './text.ts'

// Every key Playwright's keyboard names (C-022), beyond the 14 named keys every driver of Retest's presses: the codes of
// Playwright's US keyboard layout, as `KeyA`, `Digit1`, `F1` or `NumpadEnter`, a modifier pressed on its own, and a
// character typed with Shift held, as `Shift+a`. Only a driver that declares `extra.everyKey` presses them; on any other
// the runner refuses such a key by name before the driver hears of it. A key neither form takes is refused as `usage`
// in `parseKey`'s words, so a misspelt key reads as it always did.

/**
 * The codes of Playwright 1.65.1's US keyboard layout (`usKeyboardLayout`), each a key `press` names on a driver with
 * `extra.everyKey`, besides the named keys every driver takes. Playwright's `\n` and `\r`, which stand for Enter, are
 * left out: `Enter` names the key.
 */
export const layoutKeys = [
  'Escape', 'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12',
  'Backquote', 'Digit1', 'Digit2', 'Digit3', 'Digit4', 'Digit5', 'Digit6', 'Digit7', 'Digit8', 'Digit9', 'Digit0', 'Minus', 'Equal', 'Backslash', 'Backspace',
  'Tab', 'KeyQ', 'KeyW', 'KeyE', 'KeyR', 'KeyT', 'KeyY', 'KeyU', 'KeyI', 'KeyO', 'KeyP', 'BracketLeft', 'BracketRight',
  'CapsLock', 'KeyA', 'KeyS', 'KeyD', 'KeyF', 'KeyG', 'KeyH', 'KeyJ', 'KeyK', 'KeyL', 'Semicolon', 'Quote', 'Enter',
  'ShiftLeft', 'KeyZ', 'KeyX', 'KeyC', 'KeyV', 'KeyB', 'KeyN', 'KeyM', 'Comma', 'Period', 'Slash', 'ShiftRight',
  'ControlLeft', 'MetaLeft', 'AltLeft', 'Space', 'AltRight', 'AltGraph', 'MetaRight', 'ContextMenu', 'ControlRight',
  'PrintScreen', 'ScrollLock', 'Pause', 'PageUp', 'PageDown', 'Insert', 'Delete', 'Home', 'End',
  'ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown',
  'AudioVolumeMute', 'AudioVolumeDown', 'AudioVolumeUp', 'MediaTrackNext', 'MediaTrackPrevious', 'MediaPlayPause',
  'NumLock', 'NumpadDivide', 'NumpadMultiply', 'NumpadSubtract', 'Numpad7', 'Numpad8', 'Numpad9', 'Numpad4', 'Numpad5', 'Numpad6',
  'NumpadAdd', 'Numpad1', 'Numpad2', 'Numpad3', 'Numpad0', 'NumpadDecimal', 'NumpadEnter',
] as const

/** A key Playwright's keyboard names beyond the 14 every driver takes: a layout code, or a modifier on its own. */
export type LayoutKey = (typeof layoutKeys)[number] | ModifierName

/** A key `press` sends: one every driver takes, or one only a driver with `extra.everyKey` presses, as written. */
export type PressKey = { readonly every: false; readonly key: Key } | { readonly every: true; readonly written: string; readonly held: readonly ModifierName[] }

export type ReadPressKey = { readonly ok: true; readonly key: PressKey } | { readonly ok: false; readonly failure: Failure }

// One character Playwright's US layout has a key for: every printable ASCII character but the space, which is `Space`.
const layoutCharacter = /^[\x21-\x7e]$/
const overlapping: readonly ModifierName[] = ['Control', 'Meta']

/**
 * Reads the key `press` was given: one `parseKey` takes, which every driver presses, or one of Playwright's keys,
 * which only a driver with `extra.everyKey` presses. Anything else is refused in `parseKey`'s words.
 *
 * @example readPressKey('Enter') // { ok: true, key: { every: false, key: { kind: 'named', name: 'Enter', held: [] } } }
 * @example readPressKey('Shift+F5') // { ok: true, key: { every: true, written: 'Shift+F5', held: ['Shift'] } }
 */
export function readPressKey(text: string): ReadPressKey {
  const parsed = parseKey(text)
  if (parsed.ok) return { ok: true, key: { every: false, key: parsed.key } }
  const held = everyKeyModifiers(text)
  return held === undefined ? parsed : { ok: true, key: { every: true, written: text, held } }
}

/**
 * Whether only a driver with `extra.everyKey` presses this key: one of Playwright's keys that `parseKey` refuses.
 *
 * @example needsEveryKey('F1') // true
 * @example needsEveryKey('Control+A') // false
 */
export function needsEveryKey(text: string): boolean {
  const read = readPressKey(text)
  return read.ok && read.key.every
}

// The modifiers of one of Playwright's keys, in the order written, or undefined when the text names none: a layout code
// or a modifier alone, or modifiers, each once, before a layout code, a modifier or a character of the layout.
function everyKeyModifiers(text: string): readonly ModifierName[] | undefined {
  const parts = text.endsWith('++') && text.length > 2 ? [...text.slice(0, -2).split('+'), '+'] : text.split('+')
  const key = parts.pop()
  if (key === undefined || key === '') return undefined
  const held: ModifierName[] = []
  for (const part of parts) {
    const modifier = modifierNames.find((name) => name === part)
    if (modifier === undefined || held.includes(modifier)) return undefined
    if (modifier === 'ControlOrMeta' && held.some((each) => overlapping.includes(each))) return undefined
    if (overlapping.includes(modifier) && held.includes('ControlOrMeta')) return undefined
    held.push(modifier)
  }
  const modifier = modifierNames.find((name) => name === key)
  if (modifier !== undefined) return held.includes(modifier) || (modifier === 'ControlOrMeta' && held.some((each) => overlapping.includes(each))) || (overlapping.includes(modifier) && held.includes('ControlOrMeta')) ? undefined : held
  if (layoutKeys.some((name) => name === key) || namedKeys.some((name) => name === key)) return held
  return parts.length > 0 && layoutCharacter.test(key) ? held : undefined
}

/** A press as the protocol carries it, for `pressProblem`: its key or text, and how it goes. */
export type PressShape = { readonly locator?: unknown; readonly key: string; readonly delay?: number | undefined; readonly stroke?: KeyStroke | undefined; readonly typed?: TypedAs | undefined }

/**
 * What is wrong with a press (C-022, C-023): its key, read by `readPressKey`; a key held down or let up, which is one key
 * of a US keyboard with no modifiers and takes no delay; and text typed, which takes no key's rules. Either goes only to
 * the page's keyboard. Undefined when nothing is.
 *
 * @example pressProblem({ key: 'Shift+a', stroke: 'down' })?.message // 'keyboard.down() takes one key of a US keyboard, such as Shift, ArrowDown or KeyA, received "Shift+a".'
 */
export function pressProblem({ locator, key, delay, stroke, typed }: PressShape): Failure | undefined {
  if (stroke !== undefined && typed !== undefined) return usage('A press holds a key down, lets it up or types text, one of them.')
  if (typed !== undefined) return locator === undefined ? undefined : usage(`keyboard.${typed === 'keys' ? 'type' : 'insertText'}() types on the page's keyboard and names no element.`)
  const read = readPressKey(key)
  if (stroke === undefined) return read.ok ? undefined : read.failure
  const method = `keyboard.${stroke}()`
  if (locator !== undefined) return usage(`${method} goes to the page's keyboard and names no element.`)
  if (delay !== undefined) return usage(`${method} takes no delay: the key stays down until keyboard.up().`)
  const single = read.ok && (read.key.every ? read.key.held.length === 0 : read.key.key.held.length === 0 && (read.key.key.kind === 'named' || layoutCharacter.test(read.key.key.character)))
  return single ? undefined : usage(`${method} takes one key of a US keyboard, such as Shift, ArrowDown or KeyA, received ${quoteText(key)}.`)
}

function usage(message: string): Failure {
  return { class: 'usage', message }
}

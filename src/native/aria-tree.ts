import type { NativeKind } from '../driver/contract.ts'
import type { AriaRole } from '../protocol/aria-role.ts'
import type { NativeElement } from './locators.ts'
import { checkedReading, enabledReading, fieldTypes, nameOf, readValue, selectedReading, textReading, valueReading } from './locators.ts'

// `toMatchAriaSnapshot` on a native app: the tree of the one element a look found, written in the lines Playwright's
// `ariaSnapshot()` writes for a web page, so the web's matcher, diff and baselines take it unchanged. Each element type
// takes its role from its platform's table below. A named iOS element with the `Header` trait is a heading, as is a named
// Android element agent-device marks `heading`. A static text is a line of text, a field shows its value, and a secure field shows `•••`, as a password field does on the web. Any
// other type shows as `generic` with its name; one with no name is left out and what it holds shows in its place, as
// Playwright leaves out a `div`. A scroll indicator is left out. The tree is the session's, already redacted, so a
// typed secret reads as `{{name}}`.

/**
 * The role of each element type in a snapshot, per platform, for the common controls; `text` is a line of text. Each
 * role is one `getByRole` finds that type by on the platform.
 */
export const nativeAriaRoles: Readonly<Record<NativeKind, Readonly<Record<string, AriaRole | 'text'>>>> = {
  'ios-simulator': {
    Alert: 'alert', Button: 'button', Cell: 'cell', CollectionView: 'list', Image: 'img', Link: 'link', SearchField: 'searchbox', SecureTextField: 'textbox',
    Slider: 'slider', StaticText: 'text', Switch: 'switch', Tab: 'tab', TabBar: 'tablist', Table: 'list', TextField: 'textbox', TextView: 'textbox', Toggle: 'switch',
  },
  macos: {
    Alert: 'alert', Button: 'button', Cell: 'cell', CheckBox: 'checkbox', CollectionView: 'list', Image: 'img', Link: 'link', Outline: 'list', RadioButton: 'radio',
    SearchField: 'searchbox', SecureTextField: 'textbox', Slider: 'slider', StaticText: 'text', Switch: 'switch', Tab: 'tab', TabGroup: 'tablist', Table: 'list',
    TextField: 'textbox', TextView: 'textbox', Toggle: 'switch',
  },
  android: {
    Button: 'button', CheckBox: 'checkbox', CollectionView: 'list', Image: 'img', RadioButton: 'radio', SecureTextField: 'textbox', Slider: 'slider',
    StaticText: 'text', Switch: 'switch', TabBar: 'tablist', TextField: 'textbox', Toggle: 'switch',
  },
}

// A node of the snapshot: its key, its role and name and states, and what it holds, a text being a line of text.
type AriaNode = { readonly key: string; readonly children: readonly (AriaNode | string)[] }

const placeholder = /\{\{[A-Za-z][\w-]*\}\}/g
const plainWords = new Set(['y', 'n', 'yes', 'no', 'true', 'false', 'on', 'off', 'null', '~'])
const escapes: Readonly<Record<string, string>> = { '\\': '\\\\', '"': '\\"', '\b': '\\b', '\f': '\\f', '\n': '\\n', '\r': '\\r', '\t': '\\t' }

/**
 * The tree of one element as `toMatchAriaSnapshot` compares it, one line for each node.
 *
 * @example nativeAriaSnapshot(signInButton, 'ios-simulator') // '- button "Sign in"'
 */
export function nativeAriaSnapshot(element: NativeElement, platform: NativeKind): string {
  return nodesOf(element, platform).flatMap((node) => lines(node, 0)).join('\n')
}

function nodesOf(element: NativeElement, platform: NativeKind): (AriaNode | string)[] {
  const traits = platform === 'ios-simulator' ? (element.attributes['traits'] ?? '').split(',').map((trait) => trait.trim()) : []
  // A scroll indicator says where a view is scrolled, not what it holds, and its name changes with the content's
  // length: a Mac scroll bar, or an iOS adjustable element that is not an accessibility element.
  if (element.type === 'ScrollBar' || (traits.includes('Adjustable') && element.attributes['accessible'] === 'false')) return []
  // Android names a field that shows its text by that text, so a filled field's name is its hint, apart from its value.
  const name = spaced(platform === 'android' && fieldTypes.has(element.type) && element.attributes['hintShowing'] === 'false' ? (element.attributes['placeholderValue'] ?? '') : nameOf(element, platform))
  // SwiftUI wraps a section's heading in a container with the trait too, which has no name.
  const role = name !== '' && (traits.includes('Header') || element.attributes['heading'] === 'true') ? 'heading' : nativeAriaRoles[platform][element.type]
  if (role === 'text') return [spaced(readValue(textReading(element, platform)) ?? '')].filter((text) => text !== '')
  const children = fieldTypes.has(element.type) || element.type === 'Slider' ? [shownValue(element, platform)] : element.children.flatMap((child) => nodesOf(child, platform))
  const held = children.filter((child) => child !== '')
  if (role === undefined && name === '') return held
  const states = role === undefined ? [] : [readValue(checkedReading(element)) === true && 'checked', readValue(enabledReading(element)) === false && 'disabled', readValue(selectedReading(element, platform)) === true && 'selected']
  const key = `${role ?? 'generic'}${name === '' ? '' : ` ${JSON.stringify(name)}`}${states.map((state) => (state === false ? '' : ` [${state}]`)).join('')}`
  return [{ key, children: held.length === 1 && held[0] === name && !fieldTypes.has(element.type) ? [] : held }]
}

// A field's value as a person sees it typed, `•••` for a secure field, and nothing for an empty one or one whose value
// cannot be told from its placeholder.
function shownValue(element: NativeElement, platform: NativeKind): string {
  const value = spaced(readValue(valueReading(element, platform)) ?? '')
  return element.type === 'SecureTextField' && value !== '' ? '•••' : value
}

function lines(node: AriaNode | string, depth: number): string[] {
  const indent = '  '.repeat(depth)
  if (typeof node === 'string') return [`${indent}- text: ${yamlValue(node)}`]
  const [only, ...others] = node.children
  const key = `${indent}- ${needsQuotes(node.key) ? `'${node.key.replaceAll("'", "''")}'` : node.key}`
  if (only === undefined) return [key]
  if (typeof only === 'string' && others.length === 0) return [`${key}: ${yamlValue(only)}`]
  return [`${key}:`, ...node.children.flatMap((child) => lines(child, depth + 1))]
}

// A text as YAML writes a value, in double quotes when it would read as something else. A secret's `{{name}}` reads as a
// word, so a field that holds only a secret shows it bare, as the web's redacted trees do.
function yamlValue(text: string): string {
  if (!needsQuotes(text)) return text
  return `"${text.replace(/[\\"\x00-\x1f\x7f-\x9f]/g, (character) => escapes[character] ?? `\\x${character.charCodeAt(0).toString(16).padStart(2, '0')}`)}"`
}

function needsQuotes(text: string): boolean {
  const read = text.replace(placeholder, 'x')
  if (read === '' || !Number.isNaN(Number(read)) || plainWords.has(read.toLowerCase()) || /^[-+]?\.(inf|nan)$/i.test(read) || /^\/.*\/$/.test(read)) return true
  return /^\s|\s$|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]|^-|[\n:](\s|$)|\s#|[\n\r]|^[&*\],?!>|@"'#%[]|[{}`]/.test(read)
}

function spaced(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

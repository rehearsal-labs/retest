import type { NativeElement, NativeTree } from './locators.ts'
import { attribute, fieldTypes, identifierOf, nameOf } from './locators.ts'

// R1 (D143): the secure text fields a phone's or a Mac app's session has seen, so a field a password toggle turns into an
// ordinary one keeps its value out of every record. Every native look parses a new tree, so a field is remembered by
// what names it, never by the element read: its identifier where the platform gives one Retest can verify, and its
// label, placeholder and place (the top left corner of its frame) together. What each driver gives:
//
// - WebDriverAgent (iOS): turning `isSecureTextEntry` off keeps the same `UITextField`, so the same accessibility
//   identifier and frame come back as a `TextField`.
// - The macOS runner: an app that shows a password often swaps an `NSSecureTextField` for an `NSTextField` at the same
//   place, with or without the same identifier; the label, placeholder and place still match.
// - agent-device: on Android the password toggle keeps the same `EditText`, its resource id and its bounds, and only
//   `password` turns false; on iOS it reads WebDriverAgent's tree, as above.
//
// A field with no identifier, label or placeholder is remembered by its place alone, so an ordinary field that later sits
// at that place on another screen of the same session has its value withheld too: in doubt, Retest withholds.

/** The secure text fields one native session has seen, by what names them. */
export class SecureFieldMemory {
  readonly #names = new Set<string>()

  /** Notes every secure text field of a tree a look read. */
  note(tree: NativeTree): void {
    for (const element of tree.elements) if (element.type === 'SecureTextField') for (const name of namesOf(element, tree)) this.#names.add(name)
  }

  /**
   * Whether `element` is a field that was a secure text field at an earlier look: the same identifier, or the same label,
   * placeholder and place.
   */
  wasSecure(element: NativeElement, tree: NativeTree): boolean {
    if (!fieldTypes.has(element.type) || this.#names.size === 0) return false
    return namesOf(element, tree).some((name) => this.#names.has(name))
  }
}

// What names a field across trees: its verified identifier, and its label, placeholder and place together.
function namesOf(element: NativeElement, tree: NativeTree): string[] {
  const names: string[] = []
  const identifier = identifierOf(element, tree.platform)
  if (identifier.kind === 'verified') names.push(`id:${identifier.identifier}`)
  const frame = element.frame
  const place = frame === undefined ? '' : `${Math.round(frame.x)},${Math.round(frame.y)}`
  names.push(`seen:${nameOf(element, tree.platform)}|${attribute(element, 'placeholderValue')}|${place}`)
  return names
}

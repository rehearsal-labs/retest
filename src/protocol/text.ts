import { truncateText } from './failures.ts'

/**
 * Reads text the way locators and `toHaveText` compare it: trims both ends and turns each run of whitespace,
 * line breaks included, into one space. Nothing else changes: case, punctuation and every other character count.
 *
 * @example normalizeText('  Release\n  checklist ') // 'Release checklist'
 */
export function normalizeText(text: string): string {
  return text.trim().replace(/\s+/g, ' ')
}

/**
 * Reads text the way a check compares a string with it, as Playwright's checks do: drops zero-width spaces (U+200B)
 * and soft hyphens (U+00AD), then trims both ends and turns each run of whitespace, line breaks included, into one
 * space. Case and every other character count. A `RegExp` in a check meets the text as the page has it instead (C-045).
 *
 * @example checkText('  Re\u00adlease\n  checklist ') // 'Release checklist'
 */
export function checkText(text: string): string {
  return text.replace(/[\u200b\u00ad]/g, '').trim().replace(/\s+/g, ' ')
}

/** How `toHaveText` compares, as `checkText` reads text, printed with every result so a reader never has to guess. */
export const textComparison = 'whole text, zero-width spaces and soft hyphens dropped, ends trimmed, each run of spaces or line breaks read as one space'

// Messages stay readable; the full values travel in the event, truncated only past the event limit.
const messageLimit = 200

/** Text in quotes for a message, cut short when long. */
export function quoteText(text: string): string {
  const { text: shown, truncated } = truncateText(text, messageLimit)
  return `${JSON.stringify(shown)}${truncated ? '…' : ''}`
}

/** @example capitalize('the dialog') // 'The dialog' */
export function capitalize(text: string): string {
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`
}

/** Formatted text for a message, cut short when long. */
export function shorten(text: string): string {
  const { text: shown, truncated } = truncateText(text, messageLimit)
  return truncated ? `${shown}…` : shown
}

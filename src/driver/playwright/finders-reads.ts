import type { Observation } from '../../protocol/commands.ts'
import type { ElementBox } from '../../protocol/look-facts.ts'
import type { Call } from './call.ts'
import type { Locator } from './library.ts'
import { DeadlineReached } from './call.ts'
import { isTimeout } from './errors.ts'

// C-069: what a read of the test's asks of a look beyond what every look reads, read in the same task as the
// look, by the look engine, in Playwright's own world, where no script of the page can change the answer (probe A1). The
// look engine (finders-engine.ts) runs this source in its own scope: `readFactsOf` answers the facts of the one match a
// read asked for and `textsOf` every match's text.
//
// An element's box is the one fact Playwright measures itself, through the browser, relative to the main frame's
// viewport whatever frame the element is in: `withBox` asks for it right after the look, for the element the look found.
// The engine's own part is in finders-reads-source.ts, which imports nothing, so the engine can load it first.

// How long the measure of a box, or the read of a password field's value in an ARIA tree, waits for the element the look
// just found, before the read looks again. The tree itself may take the look's whole time, as a long one needs.
const boxWaitMs = 500

// What an ARIA tree shows in place of a password field's value, so no tree holds what such a field holds.
const passwordMask = '•••'

/**
 * The look's observation with the box of the one element it found, as Playwright measures it, or as it was when the
 * look found no single element. A box the page took away between the look and the measure is left out, and the read
 * looks again.
 */
export async function withBox(observation: Observation, locator: Locator, call: Call): Promise<Observation> {
  if (observation.count !== 1) return observation
  const box = await measureBox(locator, call)
  return box === undefined ? observation : { ...observation, facts: { ...observation.facts, box } }
}

/**
 * The look's observation with the ARIA tree of the one element it found, as Playwright's `ariaSnapshot()` writes it, with
 * the value of each password field in it, or that it is, masked. A tree the page took away between the look and the read
 * is left out, and the check looks again.
 */
export async function withAria(observation: Observation, locator: Locator, call: Call): Promise<Observation> {
  if (observation.count !== 1) return observation
  try {
    const tree = await call.within(locator.ariaSnapshot({ timeout: call.deadline.commandTimeoutMs }))
    const timeout = Math.min(call.deadline.commandTimeoutMs, boxWaitMs)
    const fields = await call.within(locator.locator('input[type="password" i]').or(locator.locator('xpath=self::input[translate(@type, "PASSWORD", "password") = "password"]')).all())
    const values = await Promise.all(fields.map((field) => call.within(field.inputValue({ timeout }))))
    return { ...observation, facts: { ...observation.facts, aria: maskPasswords(tree, values) } }
  } catch (error) {
    if (call.signal?.aborted === true || call.deadline.reached) throw error
    if (error instanceof DeadlineReached || isTimeout(error) || /strict mode violation|not attached/.test(String(error))) return observation
    throw error
  }
}

// Playwright writes a field's value after its key, on the line of whatever role the field has, in double quotes when YAML
// needs them, its spaces joined. Each ': ' in the line is tried from the left, so a name that holds one does not hide it.
function maskPasswords(tree: string, values: readonly string[]): string {
  const spaced = (text: string): string => text.replace(/\s+/g, ' ').trim()
  const hidden = new Set(values.map(spaced).filter((value) => value !== ''))
  if (hidden.size === 0) return tree
  const unquoted = (text: string): string => {
    try {
      return text.startsWith('"') ? String(JSON.parse(text)) : text
    } catch {
      return text
    }
  }
  return tree.split('\n').map((line) => {
    for (let at = line.indexOf(': '); at !== -1; at = line.indexOf(': ', at + 1)) {
      if (hidden.has(spaced(unquoted(line.slice(at + 2))))) return `${line.slice(0, at + 2)}${passwordMask}`
    }
    return line
  }).join('\n')
}

async function measureBox(locator: Locator, call: Call): Promise<ElementBox | null | undefined> {
  try {
    const box = await call.within(locator.boundingBox({ timeout: Math.min(call.deadline.commandTimeoutMs, boxWaitMs) }))
    return box === null ? null : { x: box.x, y: box.y, width: box.width, height: box.height }
  } catch (error) {
    if (call.signal?.aborted === true || call.deadline.reached) throw error
    if (error instanceof DeadlineReached || isTimeout(error) || /strict mode violation|not attached/.test(String(error))) return undefined
    throw error
  }
}

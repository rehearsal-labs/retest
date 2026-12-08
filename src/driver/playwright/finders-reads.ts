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

// How long the measure of a box waits for the element the look just found, before the read looks again.
const boxWaitMs = 500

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

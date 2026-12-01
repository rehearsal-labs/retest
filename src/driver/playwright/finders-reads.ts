import type { ResolvedFill } from '../../browser/contract.ts'
import type { Observation } from '../../protocol/commands.ts'
import type { Failure } from '../../protocol/failures.ts'
import type { ElementBox } from '../../protocol/look-facts.ts'
import type { Call } from './call.ts'
import type { Locator } from './library.ts'
import type { PageSession } from './session.ts'
import { DeadlineReached } from './call.ts'
import { isTimeout, Refusal } from './errors.ts'
import { lookEngineName, markPart } from './finders-engine.ts'
import { checkJoined } from './joined-selector.ts'
import { locate } from './locators.ts'

// Lane D6 (C-069): what a read of the test's asks of a look beyond what every look reads, read in the same task as the
// look, by the look engine, in Playwright's own world, where no script of the page can change the answer (probe A1). The
// look engine (finders-engine.ts) runs this source in its own scope: `readFactsOf` answers the facts of the one match a
// read asked for, `textsOf` every match's text, and `secretFields` holds the fields Retest typed a secret into in this
// document, which `markSecretField` notes as the fill ends.
//
// R1: a read never gives the test a password field's value, nor the value of a field Retest typed a secret into, nor
// the text of an editable element it typed a secret into or of one that holds such an element; each is withheld, named,
// and the read fails saying so. The page may have changed a typed secret into a form no redactor finds, so the field is
// withheld whatever it holds now.
//
// An element's box is the one fact Playwright measures itself, through the browser, relative to the main frame's
// viewport whatever frame the element is in: `withBox` asks for it right after the look, for the element the look found.
// The engine's own part is in finders-reads-source.ts, which imports nothing, so the engine can load it first.

// How long the note of a secret's field may take: one task of the field's document, given its own time, since the fill
// that typed the secret may have used all of its own.
const markWaitMs = 1000

// How long the measure of a box waits for the element the look just found, before the read looks again.
const boxWaitMs = 500

/**
 * Notes the field a secret was just typed into, in the look engine of its document, so no later read gives the test
 * what it holds (R1). A field the page took away holds nothing a later read can reach, so a note that finds none is no
 * failure of the fill, which has already passed. The note's selector is held to lane D1's check (joined-selector.ts)
 * before it is sent; one Playwright would read otherwise is not sent, and the fill fails as Retest's own fault.
 */
export async function markSecretField(session: PageSession, command: ResolvedFill): Promise<Failure | undefined> {
  if (command.secret === undefined) return undefined
  const located = locate(session.page, command.locator)
  if (!located.ok) return undefined
  const marking = located.locator.locator(markPart)
  try {
    checkJoined(located.locator, marking, [lookEngineName])
  } catch (error) {
    if (!(error instanceof Refusal)) throw error
    return {
      class: 'test_error',
      message: 'Retest typed the secret, then could not note the field it went into: Playwright would read the note otherwise than Retest built it, so Retest did not send it. This is a fault of Retest, not of the test or the app.',
      details: { inputSent: true, retestFault: true },
    }
  }
  // A note that fails found no field: the field or its document went as the fill ended.
  const noting = marking.count().then(
    () => undefined,
    () => undefined,
  )
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, markWaitMs)
  })
  await Promise.race([noting, late])
  clearTimeout(timer)
  return undefined
}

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

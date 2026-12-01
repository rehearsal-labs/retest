import type { ResolvedFill } from '../../browser/contract.ts'
import type { CommandResult } from '../../protocol/commands.ts'
import type { Failure } from '../../protocol/failures.ts'
import type { PageFacts } from '../../protocol/page-facts.ts'
import type { Call } from './call.ts'
import type { Locator } from './library.ts'
import type { PageSession } from './session.ts'
import { describeLocator, stringLiteral } from '../../protocol/locator.ts'
import { scriptedFields } from '../../protocol/real-input.ts'
import { shorten } from '../../protocol/text.ts'
import { afterInputAnswered, awaitReady, deliverUnguarded, thrownFailure } from './actions.ts'

// Lane D3 (C-014): R7's named exception. A date, time, month, week, datetime-local, range or colour field has no
// keyboard route that works alike in every browser, so Playwright's fill sets its value by script and sends the page
// `input` and `change`, and so does Retest, once the field is visible, enabled, editable and not covered. Playwright
// 1.65.1 reports such a fill done whatever the field kept, as an empty date field when the value is not a date, so
// Retest reads the field back: a field that holds another value than the one given fails, naming both. The step says
// the field was set by script (`input: 'script'`), and every report shows it.

/** The input types whose value Playwright sets by script: those R7's named exception allows (real-input.ts). */
export const scriptedTypes: typeof scriptedFields = scriptedFields

export type ScriptedType = (typeof scriptedTypes)[number]

// A value each type takes, for the failure of one it did not.
const examples: Readonly<Record<ScriptedType, string>> = {
  date: '2026-12-01',
  time: '13:45',
  'datetime-local': '2026-12-01T13:45',
  month: '2026-12',
  week: '2026-W49',
  range: '40',
  color: '#ff8800',
}

/**
 * Sets the field's value by script, as Playwright's fill does, and reads it back.
 *
 * @example await setByScript(session, { kind: 'fill', locator, value: '2026-12-01' }, { located, type: 'date', page }, call)
 */
export async function setByScript(session: PageSession, command: ResolvedFill, { located, type, page }: { readonly located: Locator; readonly type: ScriptedType; readonly page: PageFacts | undefined }, call: Call): Promise<CommandResult> {
  const named = describeLocator(command.locator)
  const action = `fill ${named}`
  const ready = await awaitReady(session, located, action, { enabled: true, editable: true, hit: true, focus: false }, call, { recipe: command.locator })
  if (!ready.ok) return ready
  const sent = await deliverUnguarded(session, call, 'fill', (limits) => located.fill(command.value, limits))
  if (!sent.ok) return { ok: false, failure: await thrownFailure(session, call, sent.error, action, located) }
  // Read back from the field the value went to while it is there, else through the test's own locator (`afterInput`): a
  // page that draws the field again as it changes shows the value in the field now in its place.
  // A page that does not answer whether the field is still there is asked again within the time; one that never answers
  // is read as nothing, and the value is then unknown (R4).
  const at = await afterInputAnswered(session, command.locator, located, call)
  const held = 'locator' in at ? await heldValue(at.locator, call) : undefined
  const wanted = command.value.trim()
  // The answer names the field's type, which the runner judges against R7's exception (review finding 10).
  if (held !== undefined && sameValue(type, held, wanted)) return { ok: true, kind: 'fill', input: 'script', field: type, ...(page === undefined ? {} : { page }) }
  return { ok: false, failure: kept(named, { type, wanted, held }) }
}

// A colour reads back in lower case, as `#ff8800` for `#FF8800`; every other value as it was set.
function sameValue(type: ScriptedType, held: string, wanted: string): boolean {
  return type === 'color' ? held.toLowerCase() === wanted.toLowerCase() : held === wanted
}

async function heldValue(located: Locator, call: Call): Promise<string | undefined> {
  try {
    return await located.inputValue(call.limits)
  } catch {
    return undefined
  }
}

function kept(named: string, { type, wanted, held }: { readonly type: ScriptedType; readonly wanted: string; readonly held: string | undefined }): Failure {
  const given = stringLiteral(shorten(wanted))
  if (held === undefined) {
    return { class: 'outcome_unknown', message: `Retest set ${named} to ${given} by script, and could not read the field back. Retest cannot tell what it holds.`, details: { input: 'script', inputSent: true } }
  }
  const holds = held === '' ? 'it is empty' : `it holds ${stringLiteral(shorten(held))}`
  return {
    class: 'not_actionable',
    message: `Could not fill ${named}: Retest set it to ${given} by script, and ${holds}. A ${type} field takes a value such as ${examples[type]}.`,
    details: { check: 'value', input: 'script', inputSent: true },
  }
}

import type { BrowserCommand, DispatchedCommand } from '../contract.ts'
import type { Failure } from '../../protocol/failures.ts'
import type { LocatorRecipe } from '../../protocol/locator.ts'
import type { Attempt } from './errors.ts'
import type { Located } from './locators.ts'
import { AsyncLocalStorage } from 'node:async_hooks'
import { isDeepStrictEqual } from 'node:util'
import { Refusal } from './errors.ts'
import { lookEngineName, pinPart } from './finders-engine.ts'
import { ownPartIn } from './joined-selector.ts'
import { pinGoneText } from './pin-gone.ts'

// Element identity, lane B1: a key from a keyed look names one node of one document, and an action pinned to that key
// acts on that node or on nothing. The keys live in the look engine's own world in the page (finders-engine.ts), so no
// page script can read one or move one to another node. A pinned command runs as any command does, inside `pinning`:
// every look at its locator checks that the one match is the pinned node and refuses at once when it is another, and
// the locator Playwright acts through keeps only that node, so Playwright's own wait and hit test can never land the
// input on another element.

/** The node a command now running is pinned to: the key a keyed look gave it, and the command's own locator. */
type Pin = { readonly key: string; readonly locator: LocatorRecipe }

const pinning = new AsyncLocalStorage<Pin>()

/**
 * Sends one command through `dispatch` with its own locator pinned to the node `key` names. A command that acts on no
 * element, or only reads one, is refused with `usage` and sends nothing, since there is no node to hold it to.
 *
 * @example return dispatchPinned(command, key, () => this.dispatch(command, timeoutMs, signal, commandToken))
 */
export function dispatchPinned(command: BrowserCommand, key: string, dispatch: () => Promise<DispatchedCommand>): Promise<DispatchedCommand> {
  const locator = command.kind === 'observe' || !('locator' in command) ? undefined : command.locator
  if (locator === undefined) {
    const message = `Retest pins only an action that sends input to an element it names by a locator, and this ${command.kind} is not one, so Retest sent nothing.`
    return Promise.resolve({ result: { ok: false, failure: { class: 'usage', message, details: { inputSent: false } } }, input: 'not_sent' })
  }
  return pinning.run({ key, locator }, dispatch)
}

/**
 * The key `recipe` is pinned to inside `dispatchPinned`, when `recipe` is the pinned command's own locator; undefined
 * for any other recipe, such as a drag's target, and outside a pinned command.
 */
export function pinnedKey(recipe: LocatorRecipe): string | undefined {
  const pin = pinning.getStore()
  return pin !== undefined && isDeepStrictEqual(pin.locator, recipe) ? pin.key : undefined
}

/**
 * A located recipe as an action hands it to Playwright: inside a pinned command, its locator keeps only the pinned
 * node, so Playwright's wait for the element, its hit test and its input reach that node or none. Its steps stay as they
 * were, so a look can tell the pinned node from another in its place.
 */
export function pinnedTo(located: Located, recipe: LocatorRecipe): Located {
  if (!located.ok) return located
  const key = pinnedKey(recipe)
  return key === undefined ? located : { ...located, locator: ownPartIn(located.locator, lookEngineName, pinPart(key)) }
}

/**
 * Whether an error is the pin's, thrown once the page removed the pinned element (`pinPart`): a wait for that element
 * can never end, so the action ends at once.
 */
export function isPinGone(error: unknown): boolean {
  return error instanceof Error && error.message.includes(pinGoneText)
}

/** The refusal of a pinned command whose locator now finds another element than the pinned one. */
export function movedRefusal(): Refusal {
  return new Refusal('The pinned element was moved or replaced', movedFailure)
}

// After input went, Retest cannot tell what the input did, so the outcome is unknown, as every such answer is (R4); before
// it, nothing went, and the runner may look and send again.
function movedFailure({ command, inputSent }: Attempt): Failure {
  if (inputSent) {
    return {
      class: 'outcome_unknown',
      message: `Retest began to ${command}, then its locator found another element than the one Retest acted on, which the page moved or replaced, so Retest cannot tell whether that took effect.`,
      details: { refused: 'moved', inputSent: true },
    }
  }
  return {
    class: 'not_actionable',
    message: `Could not ${command}: it finds another element than the one Retest was asked to act on, which the page moved or replaced, and Retest sent nothing to it.`,
    details: { refused: 'moved', inputSent: false },
  }
}

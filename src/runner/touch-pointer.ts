import type { BrowserCommand } from '../browser/contract.ts'
import type { DriverIdentity } from '../driver/capabilities.ts'
import type { PageCommand } from '../protocol/commands.ts'
import type { Failure } from '../protocol/failures.ts'
import { inputDelayCapability, mouseButtonCapability, notSupported } from '../driver/capabilities.ts'
import { describeCommand } from '../protocol/commands.ts'

// Lane D3 (C-017, C-024, C-025): on a touch screen the runner sends a click as a tap (R7, lane C2). A tap is one touch,
// with no mouse button and nothing held, so a click of two or three presses, with another button, or with a delay
// cannot go as one, and is refused by name before anything is sent. A click's point and the keys it holds go with the tap.

const tapInstead = 'On a touch screen a click is a tap: give this target a screen with touch false, or leave the option out.'

/**
 * Why a click on a touch screen cannot go as a tap, or undefined when it can.
 *
 * @example tapRefusal(declaration, { kind: 'click', locator, clickCount: 2 })?.details?.['capability'] // 'doubleClick'
 */
export function tapRefusal(driver: DriverIdentity, command: PageCommand | BrowserCommand): Failure | undefined {
  if (command.kind !== 'click') return undefined
  const named = describeCommand(command)
  if (command.method === 'dblclick' || (command.clickCount !== undefined && command.clickCount > 1)) {
    return notSupported(driver, { capability: 'doubleClick', cannot: `send ${named} on a touch screen, where a person taps`, instead: tapInstead })
  }
  if (command.button !== undefined && command.button !== 'left') return notSupported(driver, { capability: mouseButtonCapability, cannot: `send ${named} on a touch screen, which has no mouse buttons`, instead: tapInstead })
  if (command.delay !== undefined) return notSupported(driver, { capability: inputDelayCapability, cannot: `send ${named} on a touch screen, where a tap is not held`, instead: tapInstead })
  return undefined
}

/**
 * The tap a click is sent as on a touch screen: on the same element, at the same point, holding the same keys.
 *
 * @example tapOf({ kind: 'click', locator, position: { x: 4, y: 2 } }) // { kind: 'tap', locator, position: { x: 4, y: 2 } }
 */
export function tapOf(command: Extract<BrowserCommand, { kind: 'click' }>): Extract<BrowserCommand, { kind: 'tap' }> {
  const { locator, position, modifiers } = command
  return { kind: 'tap', locator, ...(position === undefined ? {} : { position }), ...(modifiers === undefined ? {} : { modifiers }) }
}

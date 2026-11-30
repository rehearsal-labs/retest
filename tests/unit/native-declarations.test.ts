import type { Failure } from '../../src/protocol/failures.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mac2Capabilities, webDriverAgentCapabilities } from '../../src/native/capabilities.ts'
import { NativePageAdapter } from '../../src/runner/native-pool.ts'
import { unixOnly } from '../support/platform-skip.ts'
import { deskSignIn, openFake, phoneSignIn } from './native-interaction-fake.ts'

// What WebDriverAgent and the mac2 runner declare is what they do (SURFACE.md part 5): a capability each declares
// reaches the executor and works, and one it does not, asked of the session directly, past the runner, is refused with
// the one error naming it, with nothing sent. The runner refuses an undeclared one before it asks the session at all
// (tests/unit/runner-capabilities.test.ts).

const macDriver = { skip: unixOnly("the macOS driver's own machinery") }
const button = { by: 'testId', value: 'sign-in-button' } as const

function oneError(failure: Failure | undefined, capability: string, driver: string): void {
  assert.ok(failure !== undefined, `expected the one error for ${capability}`)
  assert.equal(failure.class, 'unsupported')
  assert.match(failure.message, new RegExp(`^Not supported: ${capability}\\n`))
  assert.equal(failure.details?.['capability'], capability)
  assert.equal(failure.details?.['driver'], driver)
  // A native session writes how far input got in its own words, `not_sent`, over the error's `false`.
  assert.ok(failure.details?.['inputSent'] === false || failure.details?.['inputSent'] === 'not_sent', String(failure.details?.['inputSent']))
}

test("the iOS simulator's session declares WebDriverAgent's list, takes a tap, and refuses a click by name with nothing sent", async (t) => {
  const { app, interaction } = await openFake(t, { platform: 'ios-simulator', screen: phoneSignIn })
  assert.equal(interaction.capabilities, webDriverAgentCapabilities)
  assert.equal(new NativePageAdapter(interaction).capabilities, webDriverAgentCapabilities)
  const tapped = await interaction.dispatch({ kind: 'tap', locator: button }, 2000)
  assert.equal(tapped.result.ok, true, JSON.stringify(tapped.result))
  const sentBefore = app.requests.length
  const clicked = await interaction.dispatch({ kind: 'click', locator: button }, 2000)
  oneError(clicked.result.ok ? undefined : clicked.result.failure, 'click', 'webdriveragent')
  assert.equal(clicked.input, 'not_sent')
  assert.equal(app.requests.length, sentBefore, 'nothing reached the executor')
})

test("a Mac app's session declares the mac2 runner's list, takes a click, and refuses a tap, a swipe and the keyboard by name with nothing sent", macDriver, async (t) => {
  const { app, interaction } = await openFake(t, { platform: 'macos', screen: deskSignIn })
  assert.equal(interaction.capabilities, mac2Capabilities)
  const clicked = await interaction.dispatch({ kind: 'click', locator: button }, 2000)
  assert.equal(clicked.result.ok, true, JSON.stringify(clicked.result))
  const sentBefore = app.requests.length
  const tapped = await interaction.dispatch({ kind: 'tap', locator: button }, 2000)
  oneError(tapped.result.ok ? undefined : tapped.result.failure, 'tap', 'mac2')
  const swiped = await interaction.gesture({ kind: 'swipe', direction: 'up' }, 2000)
  oneError(swiped.result.ok ? undefined : swiped.result.failure, 'swipe', 'mac2')
  const keyboard = await interaction.waitForKeyboard(1000)
  oneError(keyboard.ok ? undefined : keyboard.failure, 'keyboard', 'mac2')
  const dismissed = await interaction.dismissKeyboard(1000)
  oneError(dismissed.result.ok ? undefined : dismissed.result.failure, 'keyboard', 'mac2')
  assert.equal(app.requests.length, sentBefore, 'nothing reached the executor')
})

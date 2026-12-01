import type { Capability, DriverDeclaration } from '../../src/driver/capabilities.ts'
import type { PageCommand } from '../../src/protocol/commands.ts'
import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { retestChromiumCapabilities, retestElectronCapabilities, retestFirefoxCapabilities, retestWebKitCapabilities } from '../../src/browser/capabilities.ts'
import {
  capabilityGroups,
  capabilityNames,
  commandCapabilities,
  declareDriver,
  isCapability,
  isNotSupported,
  notSupported,
  undeclared,
  unenforcedRuleParts,
} from '../../src/driver/capabilities.ts'
import { playwrightCapabilities, playwrightElectronCapabilities } from '../../src/driver/playwright/capabilities.ts'
import { mac2Capabilities, nativeCapabilities, webDriverAgentCapabilities } from '../../src/native/capabilities.ts'
import { failureSchema } from '../../src/protocol/failures.ts'
import { parse } from '../../src/protocol/schema.ts'

const playwrightOnFirefox = playwrightCapabilities('firefox', 'linux')
const button = { by: 'testId', value: 'save' } as const

// Every declaration a driver of Retest's makes, by the name the tests give it.
const declarations: Readonly<Record<string, DriverDeclaration>> = {
  'playwright chromium linux': playwrightCapabilities('chromium', 'linux'),
  'playwright firefox linux': playwrightOnFirefox,
  'playwright webkit linux': playwrightCapabilities('webkit', 'linux'),
  'playwright webkit macos': playwrightCapabilities('webkit', 'darwin'),
  'playwright webkit windows': playwrightCapabilities('webkit', 'win32'),
  'playwright electron': playwrightElectronCapabilities,
  'retest chromium': retestChromiumCapabilities,
  'retest firefox': retestFirefoxCapabilities,
  'retest webkit': retestWebKitCapabilities,
  'retest electron': retestElectronCapabilities,
  webdriveragent: webDriverAgentCapabilities,
  mac2: mac2Capabilities,
  'agent-device android': nativeCapabilities('android', true),
  'agent-device ios': nativeCapabilities('ios-simulator', true),
}

test('the list holds the capabilities SURFACE.md part 5 names, each once, by group', () => {
  assert.deepEqual(Object.keys(capabilityGroups), ['actions', 'navigation', 'finding', 'pageOpens', 'network', 'environment', 'secrets', 'capture', 'apps', 'raw'])
  assert.equal(new Set(capabilityNames).size, capabilityNames.length)
  // Lane D7 (C-061) adds three of a picture: masks painted over it, animations and the caret held still, CSS scale.
  // Lane D6 adds three: a load state other than load, a Referer of the test's own, and the reads of an element.
  assert.equal(capabilityNames.length, 59)
  assert.ok(isCapability('swipe'))
  assert.ok(isCapability('extra.biometrics'))
  assert.equal(isCapability('Swipe'), false)
  assert.equal(isCapability('extra.'), false)
})

test('a missing capability is one error: unsupported, named, with the driver, in three lines, and nothing sent', () => {
  const failure = notSupported(playwrightOnFirefox, { capability: 'swipe' })
  assert.equal(failure.class, 'unsupported')
  assert.equal(failure.message, 'Not supported: swipe\nThe Playwright driver on Firefox cannot swipe.\nUse scroll(), or run this test on a phone target.')
  assert.deepEqual(failure.details, { capability: 'swipe', driver: 'playwright', drives: 'firefox', inputSent: false })
  assert.ok(parse(failureSchema, failure).ok)
  assert.ok(isNotSupported(failure))
})

test('the one error for one case says what the driver cannot do and what to do instead, keeping its own facts', () => {
  const failure = notSupported(retestFirefoxCapabilities, { capability: 'fill', cannot: 'type "🙂" key by key', instead: 'Fill the field with text Firefox types.', details: { element: '<input>' } })
  assert.equal(failure.message, "Not supported: fill\nRetest's own Firefox driver cannot type \"🙂\" key by key.\nFill the field with text Firefox types.")
  assert.deepEqual(failure.details, { element: '<input>', capability: 'fill', driver: 'retest', drives: 'firefox', inputSent: false })
})

test('a capability with no advice of its own says to run the test where a driver can', () => {
  assert.match(notSupported(mac2Capabilities, { capability: 'clock' }).message, /^Not supported: clock\nRetest's macOS app driver cannot set the clock\.\nRun this test on a target whose driver can set the clock\.$/)
  // A driver's own words come before the list's.
  assert.equal(notSupported(mac2Capabilities, { capability: 'install' }).message, "Not supported: install\nRetest's macOS app driver cannot install a macOS app.\nRetest launches a macOS app where it is, at its path. Name the app by its path.")
  assert.match(notSupported(mac2Capabilities, { capability: 'extra.menuBar' }).message, /cannot use menuBar\./)
})

test('undeclared names the first capability a call needs that the driver did not declare, and nothing when it declared them all', () => {
  assert.equal(undeclared(playwrightOnFirefox, ['click', 'mobileLayout', 'swipe'])?.details?.['capability'], 'mobileLayout')
  assert.equal(undeclared(playwrightOnFirefox, ['click', 'fill']), undefined)
  assert.equal(undeclared(playwrightOnFirefox, []), undefined)
})

test('a command needs the capability of its action, frames for a locator in a frame, and secretFill for a secret', () => {
  const framed: LocatorRecipe = { ...button, frame: [{ by: 'css', selector: 'iframe' }] }
  const cases: readonly [PageCommand, readonly Capability[]][] = [
    [{ kind: 'goto', url: '/' }, ['navigate']],
    [{ kind: 'goBack' }, ['navigate']],
    [{ kind: 'click', locator: button }, ['click']],
    [{ kind: 'click', locator: framed }, ['click', 'frames']],
    [{ kind: 'click', locator: button, method: 'dblclick', clickCount: 2 }, ['click', 'doubleClick']],
    [{ kind: 'click', locator: button, clickCount: 1, button: 'left', modifiers: [] }, ['click']],
    [{ kind: 'click', locator: button, clickCount: 3, position: { x: 4, y: 2 }, button: 'right', modifiers: ['Shift'], delay: 50 }, ['click', 'doubleClick', 'clickAt', 'extra.mouseButton', 'extra.clickModifiers', 'extra.inputDelay']],
    [{ kind: 'hover', locator: button, modifiers: ['Alt'], position: { x: 0, y: 0 } }, ['hover', 'clickAt', 'extra.clickModifiers']],
    [{ kind: 'check', locator: framed, position: { x: 1, y: 1 } }, ['check', 'clickAt', 'frames']],
    [{ kind: 'press', key: 'Shift', stroke: 'down' }, ['press', 'extra.everyKey', 'holdKeys']],
    [{ kind: 'press', key: 'Enter', stroke: 'up' }, ['press', 'holdKeys']],
    [{ kind: 'press', key: 'Release notes', typed: 'keys', delay: 20 }, ['press', 'typeKeys', 'extra.inputDelay']],
    [{ kind: 'press', key: 'F1', typed: 'text' }, ['press', 'typeKeys']],
    [{ kind: 'fill', locator: button, value: 'Ada', sequentially: true }, ['fill', 'typeKeys']],
    [{ kind: 'fill', locator: button, value: { secret: 'password' }, sequentially: true, delay: 10 }, ['fill', 'secretFill', 'typeKeys', 'extra.inputDelay']],
    [{ kind: 'fill', locator: button, value: 'Ada' }, ['fill']],
    [{ kind: 'fill', locator: button, value: { secret: 'password' } }, ['fill', 'secretFill']],
    [{ kind: 'select', locator: button, choices: [{ label: 'Canada' }] }, ['selectOption']],
    [{ kind: 'uncheck', locator: button }, ['check']],
    [{ kind: 'dragTo', locator: button, target: framed }, ['dragTo', 'frames']],
    [{ kind: 'swipe', direction: 'up' }, ['swipe']],
    [{ kind: 'setChooserFiles', chooser: 'c1', files: [] }, ['filePicker']],
    [{ kind: 'nativeKeyboard', operation: 'dismiss' }, ['keyboard']],
    [{ kind: 'nativeAlert', operation: 'accept', button: 'OK' }, ['alerts']],
    [{ kind: 'close' }, ['windows']],
    [{ kind: 'observe', locator: button }, []],
    [{ kind: 'observePage' }, ['address', 'title']],
    [{ kind: 'observeLayout' }, ['layout']],
    [{ kind: 'observeScreenshot', name: 'home' }, []],
    [{ kind: 'observeScreenshot', name: 'save', locator: button }, ['elementPicture']],
    [{ kind: 'goto', url: '/', waitUntil: 'load' }, ['navigate']],
    [{ kind: 'goto', url: '/', waitUntil: 'networkidle', referer: 'https://example.com/' }, ['navigate', 'loadStates', 'referer']],
    [{ kind: 'reload', waitUntil: 'commit' }, ['navigate', 'loadStates']],
    [{ kind: 'clear', locator: button }, ['fill']],
    [{ kind: 'focus', locator: framed }, ['focus', 'frames']],
    [{ kind: 'blur', locator: button }, ['focus']],
    [{ kind: 'scrollIntoView', locator: button }, ['scroll']],
    [{ kind: 'observeLoadState', state: 'domcontentloaded' }, ['loadStates']],
    [{ kind: 'observe', locator: button, facts: { textContent: true } }, ['elementReads']],
  ]
  for (const [command, needed] of cases) assert.deepEqual(commandCapabilities(command), needed, command.kind)
})

test('every declaration names only capabilities of the list, and none no command of Retest reaches today', () => {
  const unreachable: readonly Capability[] = ['longPress', 'clock', 'pdf', 'fullPagePicture', 'pageTree', 'reset']
  for (const [name, declaration] of Object.entries(declarations)) {
    for (const capability of declaration.capabilities) assert.ok(isCapability(capability), `${name} declares ${capability}`)
    for (const capability of unreachable) assert.equal(declaration.capabilities.has(capability), false, `${name} declares ${capability}`)
  }
})

test('the Playwright driver declares what each engine does: no phone layout on Firefox, no proxy on WebKit on macOS, no swipe anywhere', () => {
  for (const engine of ['chromium', 'firefox', 'webkit'] as const) {
    const declared = playwrightCapabilities(engine, 'linux')
    assert.equal(declared.who, `The Playwright driver on ${{ chromium: 'Chromium', firefox: 'Firefox', webkit: 'WebKit' }[engine]}`)
    for (const capability of ['click', 'dragTo', 'dialogs', 'frames', 'routes', 'proxy', 'touch', 'keyGuard', 'popupBlocker', 'secretFill', 'focus', 'loadStates', 'referer', 'elementReads'] as const) assert.ok(declared.capabilities.has(capability), `${engine} ${capability}`)
    for (const capability of ['swipe', 'longPress', 'pdf', 'keyboard', 'alerts'] as const) assert.equal(declared.capabilities.has(capability), false, `${engine} ${capability}`)
  }
  assert.equal(playwrightOnFirefox.capabilities.has('mobileLayout'), false)
  // The driver taps on every engine where Retest opened the context with a touch screen, though Firefox and WebKit report
  // no touch points to the page under Playwright (lane B2, round 3).
  for (const engine of ['chromium', 'firefox', 'webkit'] as const) assert.ok(playwrightCapabilities(engine, 'linux').capabilities.has('tap'), engine)
  assert.ok(playwrightCapabilities('chromium', 'darwin').capabilities.has('mobileLayout'))
  assert.equal(playwrightCapabilities('webkit', 'darwin').capabilities.has('proxy'), false)
  assert.ok(playwrightCapabilities('webkit', 'win32').capabilities.has('proxy'))
  assert.equal(playwrightCapabilities('firefox', 'linux'), playwrightOnFirefox)
})

test('only the Playwright driver declares raw access, on Chromium, Firefox and WebKit on every system, and never for an Electron app (lane D9)', () => {
  for (const [name, declaration] of Object.entries(declarations)) {
    const expected = declaration.driver === 'playwright' && declaration.drives !== 'electron'
    assert.equal(declaration.capabilities.has('raw'), expected, `${name} raw`)
  }
  for (const engine of ['chromium', 'firefox', 'webkit'] as const) {
    for (const platform of ['linux', 'darwin', 'win32'] as const) assert.ok(playwrightCapabilities(engine, platform).capabilities.has('raw'), `${engine} ${platform}`)
  }
  assert.equal(playwrightElectronCapabilities.capabilities.has('raw'), false)
})

test("an Electron app's windows take no emulated screen, no taps, no proxy and no popup blocker on either driver", () => {
  for (const declared of [playwrightElectronCapabilities, retestElectronCapabilities]) {
    for (const capability of ['emulation', 'touch', 'tap', 'mobileLayout', 'proxy', 'popupBlocker'] as const) assert.equal(declared.capabilities.has(capability), false, `${declared.who} ${capability}`)
    assert.ok(declared.capabilities.has('dialogs'))
  }
  assert.ok(playwrightElectronCapabilities.capabilities.has('frames'))
  assert.equal(retestElectronCapabilities.capabilities.has('frames'), false)
})

test("Retest's own Firefox and WebKit drivers declare what they lack today, so the runner refuses it by name", () => {
  for (const declared of [retestFirefoxCapabilities, retestWebKitCapabilities]) {
    for (const capability of ['dialogs', 'routes', 'proxy', 'dragTo', 'frames', 'layout', 'elementPicture', 'tap', 'touch', 'mobileLayout', 'popupBlocker'] as const) assert.equal(declared.capabilities.has(capability), false, `${declared.who} ${capability}`)
    for (const capability of ['click', 'fill', 'windows', 'filePicker', 'keyGuard', 'secretFill'] as const) assert.ok(declared.capabilities.has(capability), `${declared.who} ${capability}`)
  }
})

test('the native drivers declare taps or clicks, alerts and the keyboard where each has them', () => {
  assert.ok(webDriverAgentCapabilities.capabilities.has('tap'))
  assert.equal(webDriverAgentCapabilities.capabilities.has('click'), false)
  assert.ok(webDriverAgentCapabilities.capabilities.has('keyboard'))
  assert.ok(mac2Capabilities.capabilities.has('click'))
  assert.equal(mac2Capabilities.capabilities.has('tap'), false)
  assert.equal(mac2Capabilities.capabilities.has('keyboard'), false)
  assert.equal(mac2Capabilities.capabilities.has('install'), false)
  const android = nativeCapabilities('android', false)
  assert.equal(android.who, 'agent-device on Android')
  assert.equal(android.capabilities.has('secretFill'), false)
  assert.equal(android.capabilities.has('swipe'), false)
  assert.ok(nativeCapabilities('ios-simulator', true).capabilities.has('secretFill'))
  assert.equal(nativeCapabilities('ios-simulator', false), webDriverAgentCapabilities)
  assert.equal(nativeCapabilities('macos', false), mac2Capabilities)
  for (const declared of [webDriverAgentCapabilities, mac2Capabilities, android]) {
    for (const capability of ['navigate', 'frames', 'dialogs', 'routes', 'emulation', 'hover', 'dragTo'] as const) assert.equal(declared.capabilities.has(capability), false, `${declared.who} ${capability}`)
  }
})

test('the parts of R7 and R8 a driver cannot enforce are named by the rule, the part and the capability each stands on', () => {
  for (const engine of ['chromium', 'firefox', 'webkit'] as const) assert.deepEqual(unenforcedRuleParts(playwrightCapabilities(engine, 'linux')), [], engine)
  assert.deepEqual(unenforcedRuleParts(retestChromiumCapabilities), [])
  // Retest's own Firefox and WebKit drivers fail the action on a dialog in their own code, and block no window.
  for (const declared of [retestFirefoxCapabilities, retestWebKitCapabilities]) {
    assert.deepEqual(unenforcedRuleParts(declared), [{ rule: 'R8', part: 'window', capability: 'popupBlocker' }], declared.who)
  }
  // R8's window part does not apply to an Electron app (DECISIONS.md D104).
  assert.deepEqual(unenforcedRuleParts(playwrightElectronCapabilities), [])
  assert.deepEqual(unenforcedRuleParts(retestElectronCapabilities), [])
  // A native app's dialog part stands on its alerts: agent-device has none, and the others answer them.
  for (const platform of ['android', 'ios-simulator'] as const) {
    assert.deepEqual(unenforcedRuleParts(nativeCapabilities(platform, true)), [{ rule: 'R8', part: 'dialog', capability: 'alerts' }], platform)
  }
  assert.deepEqual(unenforcedRuleParts(webDriverAgentCapabilities), [])
  assert.deepEqual(unenforcedRuleParts(mac2Capabilities), [])
  // A web driver that lacks every capability the parts stand on names all four, each part once.
  const bare = declareDriver({ driver: 'playwright', drives: 'chromium', who: 'A bare driver' }, ['click'])
  assert.deepEqual(unenforcedRuleParts(bare).map(({ rule, part }) => `${rule} ${part}`), ['R8 dialog', 'R8 file-picker', 'R8 window', 'R7 key'])
  const ownCode = declareDriver({ driver: 'retest', drives: 'firefox', who: 'A driver with its own guard', enforcesInOwnCode: ['key'] }, ['click'])
  assert.deepEqual(unenforcedRuleParts(ownCode).map(({ part }) => part), ['dialog', 'file-picker', 'window'])
})

test('a declaration is frozen and keeps what it was given', () => {
  const declared = declareDriver({ driver: 'playwright', drives: 'webkit', who: 'The Playwright driver on WebKit' }, ['click', 'extra.inspector'])
  assert.ok(Object.isFrozen(declared))
  assert.deepEqual([...declared.capabilities], ['click', 'extra.inspector'])
})

test('the Playwright driver presses twice, at a point, with any button, holding keys and waiting before each release; no other driver does (lane D3)', () => {
  const pointer = ['doubleClick', 'clickAt', 'extra.mouseButton', 'extra.clickModifiers', 'extra.inputDelay', 'extra.everyKey', 'holdKeys', 'typeKeys', 'extra.selectOptionForms'] as const
  for (const [name, declaration] of Object.entries(declarations)) {
    for (const capability of pointer) assert.equal(declaration.capabilities.has(capability), declaration.driver === 'playwright', `${name} ${capability}`)
  }
  // A driver that has none says so with the one error, in its own words for each.
  const said = (capability: Capability): string => notSupported(retestChromiumCapabilities, { capability }).message
  assert.equal(said('doubleClick'), "Not supported: doubleClick\nRetest's own Chromium driver cannot double-click.\nRun this test on a target whose driver can double-click.")
  assert.equal(said('clickAt'), "Not supported: clickAt\nRetest's own Chromium driver cannot click at a point of an element.\nRun this test on a target whose driver can click at a point of an element.")
  assert.equal(said('extra.mouseButton'), "Not supported: extra.mouseButton\nRetest's own Chromium driver cannot press the right or the middle mouse button.\nClick with the left button.")
  assert.equal(said('extra.clickModifiers'), "Not supported: extra.clickModifiers\nRetest's own Chromium driver cannot hold keys such as Shift through a click or a hover.\nRun this test on a target whose driver can hold keys such as Shift through a click or a hover.")
  assert.equal(said('extra.inputDelay'), "Not supported: extra.inputDelay\nRetest's own Chromium driver cannot wait between a press and its release.\nLeave out delay.")
})

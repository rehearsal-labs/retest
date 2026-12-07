import type { Capability, DriverDeclaration } from '../../src/driver/capabilities.ts'
import type { InputAction } from '../../src/driver/playwright/input-state.ts'
import type { CommandResult, PageCommand } from '../../src/protocol/commands.ts'
import type { Failure } from '../../src/protocol/failures.ts'
import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { answerOf, driverAnswers, driverFault, inputSaid, lookAnswers } from '../../src/driver/answers.ts'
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
import { centreFailure, lastFailedCheck, mobileWheel } from '../../src/driver/playwright/actions-failures.ts'
import { DeadlineReached } from '../../src/driver/playwright/call.ts'
import { playwrightCapabilities, playwrightElectronCapabilities } from '../../src/driver/playwright/capabilities.ts'
import {
  closedReason,
  commandStopped,
  connectionEnded,
  failureFromPlaywright,
  isAborted,
  isBetweenDocuments,
  isTimeout,
  navigationErrorText,
  playwrightErrorText,
  timedOut,
  withInputSaid,
} from '../../src/driver/playwright/errors.ts'
import { callLog, inputAfterFailure, readInputState } from '../../src/driver/playwright/input-state.ts'
import { sameSite } from '../../src/driver/playwright/network-documents.ts'
import { pageTitle, withoutPlaceholder } from '../../src/driver/playwright/page-title.ts'
import { mac2Capabilities, nativeCapabilities, webDriverAgentCapabilities } from '../../src/native/capabilities.ts'
import { failureSchema } from '../../src/protocol/failures.ts'
import { parse } from '../../src/protocol/schema.ts'
import { isOurs } from '../../src/runner/outcome.ts'

describe('driver answers contract', () => {
  const save = { by: 'testId', value: 'save' } as const
  const click: PageCommand = { kind: 'click', locator: save }
  const goto: PageCommand = { kind: 'goto', url: '/tasks' }

  function failed(failure: Failure): CommandResult {
    return { ok: false, failure }
  }

  test('the closed list holds the nine answers part 5 names and three the look gives until the runner looks', () => {
    assert.deepEqual([...driverAnswers], ['done', 'stale', 'not_actionable', 'page_opened', 'navigation_failed', 'may_have_arrived', 'lost', 'timeout', 'cancelled', 'unsupported'])
    assert.deepEqual([...lookAnswers], ['not_found', 'ambiguous', 'usage'])
  })

  test('each driver answer is read as one of the list, with how far its input got', () => {
    const cases: readonly [PageCommand, CommandResult, ReturnType<typeof answerOf>][] = [
      [click, { ok: true, kind: 'click' }, { answer: 'done', input: 'sent' }],
      [click, { ok: true, kind: 'tap' }, { answer: 'done', input: 'sent' }],
      [click, failed({ class: 'not_actionable', message: 'covered', details: { inputSent: false } }), { answer: 'not_actionable', input: 'not_sent' }],
      [click, failed({ class: 'not_actionable', message: 'moved', details: { refused: 'moved', inputSent: false } }), { answer: 'stale', input: 'not_sent' }],
      [click, failed({ class: 'not_actionable', message: 'a confirm', details: { dialog: 'confirm', inputSent: true } }), { answer: 'page_opened', input: 'unknown' }],
      [click, failed({ class: 'not_actionable', message: 'a picker', details: { picker: 'file', inputSent: false } }), { answer: 'page_opened', input: 'not_sent' }],
      [goto, failed({ class: 'not_actionable', message: 'net::ERR', details: { url: '/tasks', errorText: 'net::ERR_CONNECTION_REFUSED' } }), { answer: 'navigation_failed', input: 'sent' }],
      [goto, failed({ class: 'setup_failed', message: 'the proxy failed', details: { proxy: 'http://127.0.0.1:9' } }), { answer: 'navigation_failed', input: 'sent' }],
      [click, failed({ class: 'outcome_unknown', message: 'lost after' }), { answer: 'may_have_arrived', input: 'unknown' }],
      [click, failed({ class: 'session_lost', message: 'lost before' }), { answer: 'lost', input: 'not_sent' }],
      [click, failed({ class: 'timeout', message: 'slow', details: { inputSent: true } }), { answer: 'timeout', input: 'unknown' }],
      [click, failed({ class: 'timeout', message: 'slow', details: { inputSent: false } }), { answer: 'timeout', input: 'not_sent' }],
      [click, failed({ class: 'timeout', message: 'slow' }), { answer: 'timeout', input: 'unknown' }],
      [click, failed({ class: 'interrupted', message: 'stopped', details: { inputSent: 'sent' } }), { answer: 'cancelled', input: 'sent' }],
      [click, failed({ class: 'unsupported', message: 'Not supported: click' }), { answer: 'unsupported', input: 'not_sent' }],
      [click, failed({ class: 'not_found', message: 'none' }), { answer: 'not_found', input: 'not_sent' }],
      [click, failed({ class: 'ambiguous', message: 'two' }), { answer: 'ambiguous', input: 'not_sent' }],
      [click, failed({ class: 'usage', message: 'a selector the page cannot read' }), { answer: 'usage', input: 'not_sent' }],
    ]
    for (const [command, result, expected] of cases) assert.deepEqual(answerOf(command, result, { stopped: false }), expected, JSON.stringify(result))
  })

  test("after the runner looked, no match and several matches are the runner's to say, and a driver that says them is at fault (lane C2)", () => {
    const looked = { stopped: false, lookedFirst: true }
    assert.deepEqual(answerOf(click, failed({ class: 'not_found', message: 'none' }), looked), { answer: 'fault', answered: 'not_found' })
    assert.deepEqual(answerOf(click, failed({ class: 'ambiguous', message: 'two' }), looked), { answer: 'fault', answered: 'ambiguous' })
    const changed = failed({ class: 'not_actionable', message: 'matched 2 elements as Retest came to act', details: { stale: true, count: 2, inputSent: false } })
    assert.deepEqual(answerOf(click, changed, looked), { answer: 'stale', input: 'not_sent' })
    const select: PageCommand = { kind: 'select', locator: save, choices: [{ label: 'Two' }] }
    assert.deepEqual(answerOf(select, failed({ class: 'not_found', message: 'no option', details: { choice: 'Two' } }), looked), { answer: 'not_found', input: 'not_sent' })
    assert.deepEqual(answerOf(select, failed({ class: 'ambiguous', message: 'two options', details: { choice: 'Two' } }), looked), { answer: 'ambiguous', input: 'not_sent' })
    assert.deepEqual(answerOf(click, failed({ class: 'usage', message: 'two files for one' }), looked), { answer: 'usage', input: 'not_sent' })
  })

  test('a command the runner stopped answers cancelled, whatever class its stop gave it', () => {
    const stopped = failed({ class: 'check_failed', message: 'Another check failed. Retest stopped before it could click.', details: { inputSent: false } })
    assert.deepEqual(answerOf(click, stopped, { stopped: true }), { answer: 'cancelled', input: 'not_sent' })
  })

  test('the driver saying how far its input got wins over what the answer implies', () => {
    assert.deepEqual(answerOf(click, failed({ class: 'outcome_unknown', message: 'lost' }), { stopped: false, input: 'sent' }), { answer: 'may_have_arrived', input: 'sent' })
    assert.deepEqual(answerOf({ kind: 'observe', locator: save }, { ok: true, kind: 'observe', observation: { count: 0, visible: null, text: null, value: null, checked: null, enabled: null, items: [], itemsTruncated: false } }, { stopped: false, input: 'not_sent' }), { answer: 'done', input: 'not_sent' })
  })

  test('an answer outside the list is a fault of the driver', () => {
    for (const kind of ['check_failed', 'host_check_failed', 'no_assertions', 'not_awaited', 'test_error', 'evidence_incomplete', 'concurrent_commands'] as const) {
      assert.deepEqual(answerOf(click, failed({ class: kind, message: '…' }), { stopped: false }), { answer: 'fault', answered: kind })
    }
    assert.deepEqual(answerOf(click, failed({ class: 'setup_failed', message: 'a frame of another site' }), { stopped: false }), { answer: 'fault', answered: 'setup_failed' })
    assert.deepEqual(answerOf(click, { ok: true, kind: 'fill' }, { stopped: false }), { answer: 'fault', answered: 'another_command' })
  })

  test("a driver's fault ends the test as Retest's own, unknown, with the driver's own failure after it", () => {
    const driver = playwrightCapabilities('webkit', 'linux')
    const fault = driverFault("click getByTestId('save')", failed({ class: 'check_failed', message: 'The page says no.' }), driver)
    assert.equal(fault.class, 'outcome_unknown')
    assert.ok(isOurs(fault))
    assert.match(fault.message, /^Retest cannot tell what happened to click getByTestId\('save'\): the Playwright driver on WebKit answered with check_failed, which is not an answer a driver may give\. This is a fault of Retest, not of the app\.$/)
    assert.equal(fault.details?.['driverFault'], true)
    assert.equal(fault.details?.['answered'], 'check_failed')
    assert.equal(fault.details?.['also'], 'check_failed: The page says no.')
    const other = driverFault("click getByTestId('save')", { ok: true, kind: 'fill' }, driver)
    assert.match(other.message, /answered that it did fill,/)
  })

  test('how far input got is read from both ways drivers write it', () => {
    assert.equal(inputSaid({ class: 'timeout', message: '', details: { inputSent: false } }), 'not_sent')
    assert.equal(inputSaid({ class: 'timeout', message: '', details: { inputSent: true } }), 'unknown')
    assert.equal(inputSaid({ class: 'timeout', message: '', details: { inputSent: 'not_sent' } }), 'not_sent')
    assert.equal(inputSaid({ class: 'timeout', message: '', details: { inputSent: 'sent' } }), 'sent')
    assert.equal(inputSaid({ class: 'timeout', message: '' }), undefined)
  })
})

describe('driver capabilities contract', () => {
  const playwrightOnFirefox = playwrightCapabilities('firefox', 'linux')
  const button = { by: 'testId', value: 'save' } as const

  const declarations: Readonly<Record<string, DriverDeclaration>> = {
    'playwright chromium linux': playwrightCapabilities('chromium', 'linux'),
    'playwright firefox linux': playwrightOnFirefox,
    'playwright webkit linux': playwrightCapabilities('webkit', 'linux'),
    'playwright webkit macos': playwrightCapabilities('webkit', 'darwin'),
    'playwright webkit windows': playwrightCapabilities('webkit', 'win32'),
    'playwright electron': playwrightElectronCapabilities,
    webdriveragent: webDriverAgentCapabilities,
    mac2: mac2Capabilities,
    'agent-device android': nativeCapabilities('android', true),
    'agent-device ios': nativeCapabilities('ios-simulator', true),
  }

  test('the list holds the capabilities SURFACE.md part 5 names, each once, by group', () => {
    assert.deepEqual(Object.keys(capabilityGroups), ['actions', 'navigation', 'finding', 'pageOpens', 'network', 'environment', 'secrets', 'capture', 'apps', 'raw'])
    assert.equal(new Set(capabilityNames).size, capabilityNames.length)
    assert.equal(capabilityNames.length, 61)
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
    const failure = notSupported(playwrightOnFirefox, { capability: 'fill', cannot: 'type "🙂" key by key', instead: 'Fill the field with text Firefox types.', details: { element: '<input>' } })
    assert.equal(failure.message, 'Not supported: fill\nThe Playwright driver on Firefox cannot type "🙂" key by key.\nFill the field with text Firefox types.')
    assert.deepEqual(failure.details, { element: '<input>', capability: 'fill', driver: 'playwright', drives: 'firefox', inputSent: false })
  })

  test('a capability with no advice of its own says to run the test where a driver can', () => {
    assert.match(notSupported(mac2Capabilities, { capability: 'clock' }).message, /^Not supported: clock\nRetest's macOS app driver cannot set the clock\.\nRun this test on a target whose driver can set the clock\.$/)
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
      [{ kind: 'mouse', method: 'click', x: 4, y: 2 }, ['mouse']],
      [{ kind: 'clock', method: 'install' }, ['clock']],
      [{ kind: 'request', method: 'GET', url: '/api/tasks' }, ['requests']],
    ]
    for (const [command, needed] of cases) assert.deepEqual(commandCapabilities(command), needed, command.kind)
  })

  test('every declaration names only capabilities of the list, and none no command of Retest reaches today', () => {
    const unreachable: readonly Capability[] = ['longPress', 'pdf', 'fullPagePicture', 'pageTree', 'reset']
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

  test("an Electron app's windows take no emulated screen, no taps, no proxy and no popup blocker", () => {
    for (const capability of ['emulation', 'touch', 'tap', 'mobileLayout', 'proxy', 'popupBlocker'] as const) assert.equal(playwrightElectronCapabilities.capabilities.has(capability), false, capability)
    assert.ok(playwrightElectronCapabilities.capabilities.has('dialogs'))
    assert.ok(playwrightElectronCapabilities.capabilities.has('frames'))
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
    assert.deepEqual(unenforcedRuleParts(playwrightElectronCapabilities), [])
    for (const platform of ['android', 'ios-simulator'] as const) {
      assert.deepEqual(unenforcedRuleParts(nativeCapabilities(platform, true)), [{ rule: 'R8', part: 'dialog', capability: 'alerts' }], platform)
    }
    assert.deepEqual(unenforcedRuleParts(webDriverAgentCapabilities), [])
    assert.deepEqual(unenforcedRuleParts(mac2Capabilities), [])
    const bare = declareDriver({ driver: 'playwright', drives: 'chromium', who: 'A bare driver' }, ['click'])
    assert.deepEqual(unenforcedRuleParts(bare).map(({ rule, part }) => `${rule} ${part}`), ['R8 dialog', 'R8 file-picker', 'R8 window', 'R7 key'])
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
    const said = (capability: Capability): string => notSupported(mac2Capabilities, { capability }).message
    assert.equal(said('doubleClick'), "Not supported: doubleClick\nRetest's macOS app driver cannot double-click.\nRun this test on a target whose driver can double-click.")
    assert.equal(said('clickAt'), "Not supported: clickAt\nRetest's macOS app driver cannot click at a point of an element.\nRun this test on a target whose driver can click at a point of an element.")
    assert.equal(said('extra.mouseButton'), "Not supported: extra.mouseButton\nRetest's macOS app driver cannot press the right or the middle mouse button.\nClick with the left button.")
    assert.equal(said('extra.clickModifiers'), "Not supported: extra.clickModifiers\nRetest's macOS app driver cannot hold keys such as Shift through a click or a hover.\nRun this test on a target whose driver can hold keys such as Shift through a click or a hover.")
    assert.equal(said('extra.inputDelay'), "Not supported: extra.inputDelay\nRetest's macOS app driver cannot wait between a press and its release.\nLeave out delay.")
  })
})

// How far an action's input got, read from the call log Playwright 1.65.1 attaches to its errors (R4).
describe('Playwright action call-log input state and failures', () => {
  function playwrightError(first: string, log: readonly string[], name = 'Error'): Error {
    const error = new Error(`${first}\nCall log:\n${log.join('\n')}`)
    error.name = name
    return Object.assign(error, { log: [...log] })
  }

  const resolved = ["  - waiting for locator('#target')", '    - locator resolved to <button id="target" class="spot">Press me</button>']

  test('a covered click cut by its time before any input was not sent', () => {
    const error = playwrightError(
      'locator.click: Timeout 2000ms exceeded.',
      [...resolved, '  - attempting click action', '    2 × waiting for element to be visible, enabled and stable', '      - element is visible, enabled and stable', '      - scrolling into view if needed', '      - done scrolling', '      - <div class="overlay" id="overlay-target"></div> intercepts pointer events', '    - retrying click action', '    - waiting 20ms'],
      'TimeoutError',
    )
    assert.equal(inputAfterFailure(error, 'click'), 'not_sent')
    assert.equal(lastFailedCheck(callLog(error)), 'hit-target')
  })

  test('a click cut between its press and its release, a crash during it, and a stop after it are unknown', () => {
    const performing = [...resolved, '  - attempting click action', '    - waiting for element to be visible, enabled and stable', '    - element is visible, enabled and stable', '    - scrolling into view if needed', '    - done scrolling', '    - performing click action']
    assert.equal(inputAfterFailure(playwrightError('locator.click: Timeout 3000ms exceeded.', performing, 'TimeoutError'), 'click'), 'unknown')
    assert.equal(inputAfterFailure(playwrightError('locator.click: Target crashed ', performing), 'click'), 'unknown')
    assert.equal(inputAfterFailure(playwrightError('locator.click: the runner stopped the action', [...performing, '  - operation was aborted: the runner stopped the action'], 'AbortError'), 'click'), 'unknown')
  })

  test("a pointer action whose log says it finished was sent, and one that never reached its input wasn't", () => {
    const done = [...resolved, '  - attempting click action', '    - performing click action', '    - click action done', '    - waiting for scheduled navigations to finish']
    assert.equal(readInputState('click', playwrightError('locator.click: Target page, context or browser has been closed', done)).state, 'sent')
    const hidden = [...resolved, '  - attempting hover action', '    2 × waiting for element to be visible and stable', '      - element is not visible', '    - retrying hover action']
    assert.equal(readInputState('hover', playwrightError('locator.hover: Target crashed ', hidden)).state, 'not_sent')
    assert.equal(lastFailedCheck(callLog(playwrightError('locator.hover: Timeout 50ms exceeded.', hidden))), 'visible')
  })

  test('a drag that pressed at the source and timed out over a covered target was sent: the button is down', () => {
    const log = [
      "  - waiting for locator('#source')",
      '    - locator resolved to <div id="source" class="spot">drag</div>',
      '  - attempting move and down action',
      '    - performing move and down action',
      '    - move and down action done',
      "  - waiting for locator('#dest')",
      '    - locator resolved to <div id="dest" class="spot">drop</div>',
      '  - attempting move and up action',
      '    - <div class="overlay" id="overlay-dest"></div> intercepts pointer events',
      '    - retrying move and up action',
    ]
    assert.equal(inputAfterFailure(playwrightError('locator.dragTo: Timeout 2000ms exceeded.', log, 'TimeoutError'), 'dragTo'), 'sent')
    const releasing = [...log.slice(0, 8), '    - performing move and up action']
    assert.equal(inputAfterFailure(playwrightError('locator.dragTo: Timeout 2000ms exceeded.', releasing, 'TimeoutError'), 'dragTo'), 'unknown')
  })

  test('fill: a failed last check sent nothing, and a check passed or cut short may have typed', () => {
    const checking = ["  - waiting for locator('#text')", '    - locator resolved to <input value="" id="text" type="text" class="spot"/>', '    - fill("hello")', '  - attempting fill action', '    - waiting for element to be visible, enabled and editable']
    assert.equal(inputAfterFailure(playwrightError('locator.fill: Timeout 1500ms exceeded.', [...checking, '      - element is not editable'], 'TimeoutError'), 'fill'), 'not_sent')
    assert.equal(inputAfterFailure(playwrightError('locator.fill: Target crashed ', checking), 'fill'), 'unknown')
    assert.equal(inputAfterFailure(playwrightError('locator.fill: stopped', [...checking, '  - operation was aborted: stopped'], 'AbortError'), 'fill'), 'unknown')
    assert.equal(inputAfterFailure(playwrightError('locator.fill: Timeout 1500ms exceeded.', checking.slice(0, 1), 'TimeoutError'), 'fill'), 'not_sent')
    assert.equal(lastFailedCheck(callLog(playwrightError('locator.fill: Timeout 1500ms exceeded.', [...checking, '      - element is not editable']))), 'editable')
  })

  test('press and setInputFiles may have acted once they found their element, and an error raised before input sent nothing', () => {
    assert.equal(inputAfterFailure(playwrightError('locator.press: Timeout 3000ms exceeded.', ["  - waiting for locator('#text')", '    - locator resolved to <input/>', '  - elementHandle.press("a")'], 'TimeoutError'), 'press'), 'unknown')
    assert.equal(inputAfterFailure(playwrightError('locator.press: Timeout 1500ms exceeded.', ["  - waiting for locator('#nothing')"], 'TimeoutError'), 'press'), 'not_sent')
    assert.equal(inputAfterFailure(playwrightError('locator.setInputFiles: Timeout 1500ms exceeded.', ["  - waiting for locator('#nothing')"], 'TimeoutError'), 'setInputFiles'), 'not_sent')
    assert.equal(inputAfterFailure(playwrightError('locator.setInputFiles: Error: Node is not an HTMLInputElement', resolved), 'setInputFiles'), 'not_sent')
    assert.equal(inputAfterFailure(playwrightError('locator.setInputFiles: Timeout 1500ms exceeded.', resolved, 'TimeoutError'), 'setInputFiles'), 'unknown')
  })

  test('a log line the rule does not know, as a later release would word one, reads unknown, never not sent (review of phase B, finding 6)', () => {
    const reworded = [...resolved, '  - attempting tap action', '    - dispatching tap action']
    assert.equal(readInputState('tap', playwrightError('locator.tap: Timeout 1500ms exceeded.', reworded, 'TimeoutError')).state, 'unknown')
    assert.equal(readInputState('click', playwrightError('locator.click: Target crashed ', [...resolved, '  - clicking at the element'])).state, 'unknown')
    assert.equal(readInputState('setInputFiles', playwrightError('locator.setInputFiles: Timeout 1500ms exceeded.', ["  - waiting for locator('#file')", '    - found <input id="file" type="file">'], 'TimeoutError')).state, 'unknown')
    assert.equal(readInputState('press', playwrightError('locator.press: Timeout 1500ms exceeded.', [...resolved, '  - pressing the key'], 'TimeoutError')).state, 'unknown')
    assert.equal(readInputState('tap', playwrightError('locator.tap: Timeout 1500ms exceeded.', [...resolved, '  - attempting tap action', '    - waiting for element to be visible, enabled and stable', '    - element is not visible', '  - retrying tap action, attempt #2', '    - waiting 20ms'], 'TimeoutError')).state, 'not_sent')
  })

  test('a failure with no call log never ran in Playwright, and one of no named action counts as unknown', () => {
    const actions = ['click', 'dblclick', 'hover', 'tap', 'check', 'dragTo', 'press', 'fill', 'setInputFiles'] as const satisfies readonly InputAction[]
    for (const action of actions) assert.equal(inputAfterFailure(new Error('locator.click: Target closed'), action), 'not_sent', action)
    assert.equal(inputAfterFailure(new Error('keyboard.press: Target crashed')), 'unknown')
  })

  test('the call log is read from the message when the error carries no log field, colour codes and compression marks removed', () => {
    const error = new Error('locator.click: Timeout 50ms exceeded.\nCall log:\n\u001b[2m  - attempting click action\u001b[22m\n\u001b[2m    3 × waiting for element to be visible, enabled and stable\u001b[22m\n')
    assert.deepEqual(callLog(error), ['attempting click action', 'waiting for element to be visible, enabled and stable'])
  })

  test('each check Playwright names in its log is the check Retest names, the last one counting', () => {
    const cases: readonly [string, string][] = [
      ['element is not visible', 'visible'],
      ['element is not enabled', 'enabled'],
      ['element is not editable', 'editable'],
      ['element is not stable', 'stable'],
      ['element is inert', 'inert'],
      ['<span class="cover"></span> intercepts pointer events', 'hit-target'],
      ['element is outside of the viewport', 'in-view'],
      ['element was detached from the DOM, retrying', 'attached'],
    ]
    for (const [line, check] of cases) assert.equal(lastFailedCheck(['attempting click action', line]), check, line)
    assert.equal(lastFailedCheck(['element is not visible', 'element is not stable']), 'stable')
    assert.equal(lastFailedCheck(['attempting click action', 'performing click action']), undefined)
  })

  test("Playwright's WebKit refusing the wheel on a page laid out as a phone is the one error for scroll, in the words of release 1.65.1", () => {
    const webkit = playwrightCapabilities('webkit')
    assert.deepEqual(mobileWheel('Mouse wheel is not supported in mobile WebKit', "scroll getByTestId('terms')", webkit, true), {
      class: 'unsupported',
      message: "Not supported: scroll\nThe Playwright driver on WebKit cannot scroll getByTestId('terms') with the mouse wheel on a page laid out as a phone, which Playwright does not support on WebKit.\nScroll with keys there, give this WebKit target a screen with isMobile false, or run it on Chromium.",
      details: { capability: 'scroll', driver: 'playwright', drives: 'webkit', inputSent: true },
    })
    assert.equal(mobileWheel('Target page, context or browser has been closed', "scroll getByTestId('terms')", webkit, true), undefined)
  })

  test('a pointer action that holds keys presses them after "done scrolling", so a log that stops there is unknown (lane D3)', () => {
    const checks = [...resolved, '  - attempting click action', '    - waiting for element to be visible, enabled and stable', '    - element is visible, enabled and stable', '    - scrolling into view if needed']
    const atKeys = playwrightError('locator.click: Timeout 1500ms exceeded.', [...checks, '    - done scrolling'], 'TimeoutError')
    const holding: InputAction = { action: 'click', holding: ['Shift'] }
    assert.equal(inputAfterFailure(atKeys, 'click'), 'not_sent')
    assert.deepEqual(readInputState(holding, atKeys), { state: 'unknown', reason: 'the call log stops at "done scrolling", after which Playwright presses Shift' })
    const waiting = playwrightError('locator.click: Timeout 1500ms exceeded.', checks, 'TimeoutError')
    assert.equal(inputAfterFailure(waiting, holding), 'not_sent')
    const covered = playwrightError('locator.dblclick: Timeout 1500ms exceeded.', [...checks, '    - done scrolling', '    - <div class="overlay"></div> intercepts pointer events', '  - retrying dblclick action'], 'TimeoutError')
    assert.equal(inputAfterFailure(covered, { action: 'dblclick', holding: ['Control', 'Meta'] }), 'not_sent')
    const pressed = playwrightError('locator.dblclick: Timeout 1500ms exceeded.', [...checks, '    - done scrolling', '    - performing dblclick action'], 'TimeoutError')
    assert.deepEqual(readInputState({ action: 'dblclick', holding: ['Alt'] }, pressed), { state: 'unknown', reason: '"performing dblclick action" with no "done" after it' })
  })
})

describe('centreFailure diagnostics', () => {
  const action = "click getByRole('button', { name: 'Pay now' })"

  test('an element on top is named, and a look that found none says no element is at its centre', () => {
    assert.deepEqual(centreFailure(action, { kind: 'covered', by: '<div id="cookies">' }, 10000), {
      class: 'not_actionable',
      message: `Could not ${action} within 10000 ms: another element, <div id="cookies">, covers its centre.`,
      details: { check: 'hit-target', covering: '<div id="cookies">', waitedMs: 10000 },
    })
    assert.deepEqual(centreFailure(action, { kind: 'nothing' }, 10000), {
      class: 'not_actionable',
      message: `Could not ${action} within 10000 ms: no element is at its centre.`,
      details: { check: 'hit-target', covering: null, waitedMs: 10000 },
    })
  })

  test('a look that gave no answer in time says Retest could not read which element takes the press, never that none is there', () => {
    assert.deepEqual(centreFailure(action, { kind: 'unread' }, 10000), {
      class: 'not_actionable',
      message: `Could not ${action} within 10000 ms: another element would take a press at its centre, and Retest could not read in time which.`,
      details: { check: 'hit-target', covering: null, centre: 'unread', waitedMs: 10000 },
    })
    const atPoint = centreFailure(action, { kind: 'unread' }, 10000, { at: { x: 4, y: 2 } })
    assert.equal(atPoint.message, `Could not ${action} within 10000 ms: another element would take a press at its point { x: 4, y: 2 }, and Retest could not read in time which.`)
    assert.deepEqual(atPoint.details, { check: 'hit-target', covering: null, centre: 'unread', waitedMs: 10000, atX: 4, atY: 2 })
    const source = centreFailure("drag getByTestId('card') to getByTestId('zone')", { kind: 'unread' }, 5000, { subject: { role: 'source', named: "getByTestId('card')" } })
    assert.equal(source.message, "Could not drag getByTestId('card') to getByTestId('zone') within 5000 ms: getByTestId('card'): another element would take a press at its centre, and Retest could not read in time which.")
    assert.equal(source.details?.['element'], 'source')
  })

  test('a cover gone by the time Retest looked is told as one, and a check the element failed first is told by its own words', () => {
    assert.equal(centreFailure(action, { kind: 'clear' }, 10000).message, `Could not ${action} within 10000 ms: another element would take a press at its centre until the time ran out, and was gone when Retest looked.`)
    assert.equal(centreFailure(action, { kind: 'clear' }, 10000).details?.['centre'], 'cleared')
    assert.equal(centreFailure(action, { kind: 'failed', check: 'attached' }, 10000).message, `Could not ${action} within 10000 ms: it was removed from the page while Retest checked it.`)
  })
})

describe('Playwright error translation and withInputSaid', () => {
  const click = "click getByTestId('save')"

  function thrown(message: string, name?: string): Error {
    const error = new Error(message)
    if (name !== undefined) error.name = name
    return error
  }

  const refused = thrown('page.goto: net::ERR_CONNECTION_REFUSED at http://127.0.0.1:5173/?token=secret#top\nCall log:\n  - navigating to "http://127.0.0.1:5173/?token=secret#top", waiting until "load"\n')
  const timedOutClick = thrown("locator.click: Timeout 500ms exceeded.\nCall log:\n  - waiting for getByTestId('save')\n", 'TimeoutError')
  const closed = thrown('locator.click: Target page, context or browser has been closed\nBrowser logs:\n\n<launching> /opt/google/chrome/chrome --user-data-dir=/tmp/x')
  const crashed = thrown('page.goto: Navigation failed because page crashed!')
  const aborted = thrown('locator.click: The operation was aborted', 'AbortError')
  const strict = thrown("locator.click: Error: strict mode violation: getByTestId('save') resolved to 2 elements:\n    1) <button data-testid=\"save\">Save</button>")
  const destroyed = thrown('locator.evaluateAll: Execution context was destroyed, most likely because of a navigation')

  describe('the words of a Playwright error that may go into a failure', () => {
    test('are its first line, without the call and with every address cut to its origin and path', () => {
      assert.equal(playwrightErrorText(refused), 'net::ERR_CONNECTION_REFUSED at http://127.0.0.1:5173/')
      assert.equal(playwrightErrorText(strict), "strict mode violation: getByTestId('save') resolved to 2 elements:")
    })

    test('never hold the call log, a query or the browser log', () => {
      for (const error of [refused, timedOutClick, closed]) {
        const text = playwrightErrorText(error)
        assert.doesNotMatch(text, /Call log|token=secret|Browser logs|user-data-dir/)
      }
    })

    test("of a navigation are the browser's own words, without the address Playwright adds", () => {
      assert.equal(navigationErrorText(refused), 'net::ERR_CONNECTION_REFUSED')
      assert.equal(navigationErrorText(thrown('page.goto: NS_ERROR_CONNECTION_REFUSED')), 'NS_ERROR_CONNECTION_REFUSED')
      assert.equal(navigationErrorText(thrown('page.goto: Could not connect to server')), 'Could not connect to server')
    })

    test('are read from anything thrown, an error or not', () => {
      assert.equal(playwrightErrorText('page.title: nothing there'), 'nothing there')
    })
  })

  describe('what a Playwright error says', () => {
    test("a timeout is told by its class, and by Retest's own bound around a call", () => {
      assert.equal(isTimeout(timedOutClick), true)
      assert.equal(isTimeout(new DeadlineReached('out of time')), true)
      assert.equal(isTimeout(thrown('locator.click: Timeout 500ms exceeded.')), false, 'only the class tells a timeout, never the words')
    })

    test('an aborted call is told by its class', () => {
      assert.equal(isAborted(aborted), true)
      assert.equal(isAborted(timedOutClick), false)
    })

    test('a closed page, context or browser, and a crashed page, are read from the first line', () => {
      assert.equal(closedReason(closed), 'the page, its context or its browser was closed')
      assert.equal(closedReason(crashed), 'the page crashed')
      assert.equal(closedReason(timedOutClick), undefined)
      assert.equal(closedReason(thrown('locator.click: Timeout 500ms exceeded.\nCall log:\n  - Target closed earlier')), undefined)
    })

    test("a document that went while a read ran is told apart, and Retest's own timeout is not one", () => {
      assert.equal(isBetweenDocuments(destroyed), true)
      assert.equal(isBetweenDocuments(thrown('page.screenshot: Protocol error (Page.captureScreenshot): Unable to capture screenshot')), true)
      assert.equal(isBetweenDocuments(new DeadlineReached('Execution context was destroyed')), false)
      assert.equal(isBetweenDocuments(timedOutClick), false)
    })
  })

  describe('the failure a Playwright error becomes', () => {
    const ranOut: Failure = { class: 'timeout', message: 'The test ran longer than its 400 ms budget.' }

    test('is the stop first, whatever the error, with the class the stop gives', () => {
      const controller = new AbortController()
      controller.abort(ranOut)
      const failure = failureFromPlaywright(closed, { command: click, timeoutMs: 500, inputSent: true, signal: controller.signal })
      assert.equal(failure.class, 'timeout')
      assert.equal(failure.message, "The test ran longer than its 400 ms budget. Retest had already begun to click getByTestId('save'). Input it sent is not taken back, so it may have taken effect.")
      assert.deepEqual(failure.details, { inputSent: true })
    })

    test('is a lost page when the page went, an unknown outcome once input may have gone', () => {
      assert.deepEqual(failureFromPlaywright(closed, { command: click, timeoutMs: 500, inputSent: false }), connectionEnded(click, false, 'the page, its context or its browser was closed'))
      assert.equal(failureFromPlaywright(closed, { command: click, timeoutMs: 500, inputSent: true }).class, 'outcome_unknown')
    })

    test("names the reason the page already gave for its loss before the error's own words", () => {
      const failure = failureFromPlaywright(timedOutClick, { command: click, timeoutMs: 500, inputSent: true, lost: 'the page crashed' })
      assert.deepEqual(failure, {
        class: 'outcome_unknown',
        message: "Retest lost the page after it began to click getByTestId('save'), so it cannot tell whether that took effect: the page crashed.",
        details: { reason: 'the page crashed', lost: true },
      })
    })

    test('is a timeout that says whether input went', () => {
      assert.deepEqual(failureFromPlaywright(timedOutClick, { command: click, timeoutMs: 500, inputSent: false }), timedOut({ command: click, timeoutMs: 500, inputSent: false }))
      assert.deepEqual(failureFromPlaywright(timedOutClick, { command: click, timeoutMs: 500, inputSent: true }), {
        class: 'timeout',
        message: "Retest began to click getByTestId('save'), but the page did not confirm it within 500 ms. It may or may not have taken effect.",
        details: { inputSent: true },
      })
    })

    test('before the hand-over says what the browser said and that nothing was sent', () => {
      assert.deepEqual(failureFromPlaywright(strict, { command: click, timeoutMs: 500, inputSent: false }), {
        class: 'not_actionable',
        message: "Could not click getByTestId('save'): strict mode violation: getByTestId('save') resolved to 2 elements:",
        details: { inputSent: false },
      })
    })

    test('after the hand-over leaves the outcome unknown (R4)', () => {
      const failure = failureFromPlaywright(strict, { command: click, timeoutMs: 500, inputSent: true })
      assert.equal(failure.class, 'outcome_unknown')
      assert.deepEqual(failure.details, { inputSent: true })
    })

    test('never quotes the query or the call log of the error it came from', () => {
      const failure = failureFromPlaywright(refused, { command: 'open http://127.0.0.1:5173/', timeoutMs: 500, inputSent: true })
      assert.doesNotMatch(JSON.stringify(failure), /token=secret|Call log|navigating to/)
    })

    test('of a stop with a reason that is no failure reads as the command running out of time', () => {
      assert.deepEqual(commandStopped(click, false, 'gone'), {
        class: 'timeout',
        message: "The time to click getByTestId('save') ran out. Retest stopped before it could click getByTestId('save'), and sent nothing.",
        details: { inputSent: false },
      })
    })
  })

  describe('withInputSaid on stopped actions', () => {
    const stopped: CommandResult = { ok: false, failure: { class: 'interrupted', message: 'The run was stopped.' } }

    test("a stopped action's answer that says nothing of its input takes the call's", () => {
      assert.deepEqual(withInputSaid('click', stopped, { input: 'unknown', stopped: true }), { ok: false, failure: { class: 'interrupted', message: 'The run was stopped.', details: { inputSent: true } } })
      assert.deepEqual(withInputSaid('click', stopped, { input: 'sent', stopped: true }), { ok: false, failure: { class: 'interrupted', message: 'The run was stopped.', details: { inputSent: true } } })
      assert.deepEqual(withInputSaid('fill', stopped, { input: 'not_sent', stopped: true }), { ok: false, failure: { class: 'interrupted', message: 'The run was stopped.', details: { inputSent: false } } })
    })

    test('an answer that already says, one of an action nobody stopped, a look and a done action are left as they are', () => {
      const said: CommandResult = { ok: false, failure: { class: 'interrupted', message: 'The run was stopped.', details: { inputSent: false, check: 'visible' } } }
      assert.equal(withInputSaid('click', said, { input: 'unknown', stopped: true }), said)
      const covered: CommandResult = { ok: false, failure: { class: 'not_actionable', message: 'Covered.', details: { check: 'hit-target' } } }
      assert.equal(withInputSaid('click', covered, { input: 'not_sent', stopped: false }), covered)
      assert.equal(withInputSaid('observe', stopped, { input: 'unknown', stopped: true }), stopped)
      const done: CommandResult = { ok: true, kind: 'click' }
      assert.equal(withInputSaid('click', done, { input: 'sent', stopped: true }), done)
    })
  })
})

describe('page title placeholders and sameSite checks', () => {
  test("Playwright's word for a page on its way elsewhere reads as no title", async () => {
    assert.equal(withoutPlaceholder('Loading http://127.0.0.1:61105/popups/partner/sign-in'), '')
    assert.equal(withoutPlaceholder('Loading https://example.com/'), '')
    assert.equal(await pageTitle({ title: async () => 'Loading http://127.0.0.1:61105/popups/partner/sign-in' }), '')
  })

  test("a page's own title is read as it is, one that begins with Loading included", async () => {
    for (const title of ['Tasks', 'Loading your tasks', 'Loading…', 'Loading', 'Loading http://', '']) assert.equal(withoutPlaceholder(title), title)
    assert.equal(await pageTitle({ title: async () => 'Partner' }), 'Partner')
  })

  test('sibling hosts, a host within another, and one host are one site; another scheme, another domain and an IP are not', () => {
    assert.equal(sameSite('https://app.test', 'https://login.app.test/x'), true)
    assert.equal(sameSite('https://a.app.test', 'https://b.app.test'), true)
    assert.equal(sameSite('http://localhost:4173', 'http://login.localhost:4173/x'), true)
    assert.equal(sameSite('https://app.test:8443', 'https://app.test'), true, 'document.domain leaves the port out')
    assert.equal(sameSite('https://app.test', 'http://app.test'), false)
    assert.equal(sameSite('https://app.test', 'https://other.test'), false)
    assert.equal(sameSite('http://127.0.0.1:4173', 'http://localhost:4173'), false)
    assert.equal(sameSite('http://127.0.0.1:4173', 'http://127.0.0.1:9000/x'), true)
    assert.equal(sameSite('http://10.0.0.1', 'http://10.0.0.2'), false)
    assert.equal(sameSite('data:text/html,a', 'http://app.test'), false)
    assert.equal(sameSite('https://a.example.co.uk', 'https://b.other.co.uk'), true)
  })
})

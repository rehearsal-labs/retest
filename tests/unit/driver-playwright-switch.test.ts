import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { webDriverChoice } from '../../src/driver/choice.ts'
import { Call, DeadlineReached } from '../../src/driver/playwright/call.ts'
import { inputAfterFailure } from '../../src/driver/playwright/input-state.ts'
import { quietPlaywright, withoutPlaywrightDebug } from '../../src/driver/playwright/library.ts'
import { notBuilt } from '../../src/driver/playwright/not-built.ts'
import { describeCommand } from '../../src/driver/playwright/page.ts'
import { browserEnvironment } from '../../src/driver/playwright/runtime.ts'

describe('the switch between the drivers', () => {
  test("unset or empty, Retest's own drivers run the web targets", () => {
    assert.deepEqual(webDriverChoice({}), { ok: true, driver: 'retest' })
    assert.deepEqual(webDriverChoice({ RETEST_DRIVER: '' }), { ok: true, driver: 'retest' })
  })

  test('playwright moves them onto the Playwright driver', () => {
    assert.deepEqual(webDriverChoice({ RETEST_DRIVER: 'playwright' }), { ok: true, driver: 'playwright' })
  })

  test('any other value names no driver and is refused by name, never read as the old drivers', () => {
    const choice = webDriverChoice({ RETEST_DRIVER: 'Playwright' })
    assert.equal(choice.ok, false)
    if (choice.ok) return
    assert.equal(choice.message, 'RETEST_DRIVER is "Playwright", and the only driver it can name is playwright. Set RETEST_DRIVER=playwright, or leave it unset to run Retest\'s own drivers.')
  })
})

describe("Playwright's own logs and inspector, kept shut (R1)", () => {
  test('every pw: entry leaves DEBUG, and -pw:* keeps a wildcard from turning them back on', () => {
    assert.equal(withoutPlaywrightDebug('pw:api,pw:protocol'), undefined)
    assert.equal(withoutPlaywrightDebug('pw:protocol app:*'), 'app:*,-pw:*')
    assert.equal(withoutPlaywrightDebug('*'), '*,-pw:*')
    assert.equal(withoutPlaywrightDebug('pw*,-pw:browser,app'), 'app,-pw:*')
  })

  test('DEBUG and PWDEBUG are cleaned in place', () => {
    const environment: Record<string, string | undefined> = { DEBUG: 'pw:protocol', PWDEBUG: 'console', PATH: '/usr/bin' }
    quietPlaywright(environment)
    assert.deepEqual(environment, { PATH: '/usr/bin' })
  })

  test("a browser starts with this process's environment, every hidden variable and Playwright's switches left out", () => {
    const environment = { PATH: '/usr/bin', RETEST_PASSWORD: 'hunter2', DEBUG: 'pw:api,app', PWDEBUG: '1' }
    assert.deepEqual(browserEnvironment(['RETEST_PASSWORD'], environment), { PATH: '/usr/bin', DEBUG: 'app,-pw:*' })
    assert.equal(environment.RETEST_PASSWORD, 'hunter2', 'the process keeps its own environment')
  })
})

describe('the time a Playwright call is given', () => {
  test('is what is left of the command, never zero, which Playwright reads as no limit', async () => {
    const call = new Call({ timeoutMs: 1 })
    await delay(5)
    assert.equal(call.limits.timeout, 1)
    assert.equal(new Call({ timeoutMs: 0 }).limits.timeout, 1)
    assert.ok(new Call({ timeoutMs: 5000 }).limits.timeout > 4000)
  })

  test('carries the command signal, when it has one', () => {
    const controller = new AbortController()
    assert.equal(new Call({ timeoutMs: 100, signal: controller.signal }).limits.signal, controller.signal)
    assert.equal('signal' in new Call({ timeoutMs: 100 }).limits, false)
  })

  test('bounds a call that takes no limit of its own', async () => {
    const call = new Call({ timeoutMs: 20 })
    await assert.rejects(call.within(new Promise(() => undefined)), DeadlineReached)
  })
})

describe('how far an action got (R4)', () => {
  test('nothing was sent before the hand-over, and the input was sent once Playwright answered', async () => {
    const call = new Call({ timeoutMs: 1000 })
    assert.equal(call.input, 'not_sent')
    let during: string | undefined
    await call.handOver(async () => {
      during = call.input
    })
    assert.equal(during, 'unknown')
    assert.equal(call.input, 'sent')
  })

  test('a failure after the hand-over leaves the input unknown, never not sent', async () => {
    const call = new Call({ timeoutMs: 1000 })
    await assert.rejects(call.handOver(() => Promise.reject(new Error('locator.click: Timeout 500ms exceeded.'))))
    assert.equal(call.input, 'unknown')
    assert.equal(call.inputSent, true)
    assert.equal(inputAfterFailure(new Error('anything')), 'unknown')
  })

  test('nothing is handed over once the time is up', async () => {
    const call = new Call({ timeoutMs: 0 })
    await delay(2)
    let handed = false
    await assert.rejects(call.handOver(async () => {
      handed = true
    }), DeadlineReached)
    assert.equal(handed, false)
    assert.equal(call.input, 'not_sent')
  })
})

describe('a command as failures name it', () => {
  test('names the address a goto opens, without its query, and an action by its locator', () => {
    assert.equal(describeCommand({ kind: 'goto', url: '/tasks?token=1' }, 'http://127.0.0.1:4173'), 'open http://127.0.0.1:4173/tasks')
    assert.equal(describeCommand({ kind: 'click', locator: { by: 'testId', value: 'save' } }, undefined), "click getByTestId('save')")
  })

  test('never names the text a fill types, and names a secret by its placeholder', () => {
    assert.equal(describeCommand({ kind: 'fill', locator: { by: 'testId', value: 'title' }, value: 'Release checklist' }, undefined), "fill getByTestId('title')")
    assert.equal(describeCommand({ kind: 'fill', locator: { by: 'testId', value: 'password' }, value: 'hunter2', secret: 'password' }, undefined), "fill getByTestId('password') with {{password}}")
  })
})

test('a member no lane has built yet answers unsupported, naming the member and the driver', () => {
  assert.deepEqual(notBuilt('dragTo()'), {
    class: 'unsupported',
    message: 'dragTo() is not built yet on the Playwright driver.',
    details: { member: 'dragTo()', driver: 'playwright' },
  })
})

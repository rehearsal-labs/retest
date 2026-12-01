import type { LeftOutMember, LeftOutOwner } from '../../src/api/left-out.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { test as retestTest } from '../../src/index.ts'
import { AppContext, AppFrame, AppLocator, AppPage } from '../../src/api/app-page.ts'
import { RetestError } from '../../src/api/failure.ts'
import { isLeftOut, leftOutMembers, leftOutMessage, leftOutOptionMessage, leftOutOptions } from '../../src/api/left-out.ts'
import { guard } from '../../src/playwright/not-yet.ts'
import { inProcessRun, pageWithText } from '../support/api/in-process-run.ts'

// Second review, finding 6: every member of Playwright's that Retest leaves out fails by name on Retest's own object,
// with what to use instead and, where raw access has it, the sentence that turns it on; never as a TypeError.

const file = 'tests/unit/api-left-out.test.ts'
const page = pageWithText('Release checklist')

// Calls the member, or reads it when it is a property, as a test that does not know Retest leaves it out would.
function use(target: object, member: LeftOutMember): unknown {
  const value: unknown = Reflect.get(target, member.name)
  if (member.read === true) return value
  assert.equal(typeof value, 'function', member.name)
  return typeof value === 'function' ? Reflect.apply(value, target, []) : undefined
}

function thrownBy(work: () => unknown): RetestError {
  try {
    work()
  } catch (error) {
    assert.ok(error instanceof RetestError, String(error))
    return error
  }
  return assert.fail('nothing was thrown')
}

// The objects a test reaches inside a run, whose refusals carry the raw access sentence.
const owners: readonly Extract<LeftOutOwner, 'page' | 'locator' | 'frameLocator' | 'context'>[] = ['page', 'locator', 'frameLocator', 'context']

describe('a member Retest leaves out', () => {
  for (const owner of owners) {
    for (const member of leftOutMembers[owner]) {
      test(`${owner}.${member.name} fails by name inside a test, with the raw access sentence, and sends nothing`, async () => {
        const { runPage, commands } = inProcessRun(file, page)
        const verdict = await runPage(({ page: handle }) => {
          const target = { page: handle, locator: handle.getByTestId('save'), frameLocator: handle.frameLocator('iframe'), context: handle.context() }[owner]
          return use(target, member)
        })
        assert.equal(verdict.failure?.class, 'unsupported', `${owner}.${member.name}`)
        assert.equal(verdict.failure?.message, leftOutMessage(owner, member))
        assert.match(verdict.failure?.message ?? '', / is not in Retest[.:]/)
        assert.match(verdict.failure?.message ?? '', /Raw Playwright access has \S+: give the test \{ raw: true \} and call page\.raw\(\)\.$/)
        assert.doesNotMatch(verdict.failure?.message ?? '', /is not a function/)
        assert.deepEqual(verdict.failure?.details, { member: `${owner}.${member.name}` })
        assert.equal(verdict.failure?.location?.file, file, 'located at the line that used it')
        assert.deepEqual(commands, [])
      })
    }
  }

  for (const [owner, target] of [
    ['test', retestTest],
    ['test.describe', retestTest.describe],
    ['test.step', retestTest.step],
  ] as const) {
    for (const member of leftOutMembers[owner]) {
      test(`${owner}.${member.name} fails by name while a file loads, and says nothing of raw access, which has no test runner`, () => {
        const error = thrownBy(() => use(target, member))
        assert.equal(error.failure.class, 'unsupported')
        assert.equal(error.failure.message, leftOutMessage(owner, member))
        assert.doesNotMatch(error.failure.message, /Raw Playwright access/)
      })
    }
  }

  // C-034: runBeforeUnload stays out of 0.6.0, refused as a left-out option is.
  test('page.close({ runBeforeUnload }) fails by name, with any value, and closes nothing', async () => {
    for (const value of [true, false]) {
      const { runPage, commands } = inProcessRun(file, page)
      const verdict = await runPage(({ page: handle }) => Reflect.apply(Reflect.get(handle, 'close'), handle, [{ runBeforeUnload: value }]))
      assert.equal(verdict.failure?.class, 'unsupported')
      assert.equal(
        verdict.failure?.message,
        'page.close({ runBeforeUnload }) is not in Retest. Retest\'s close() runs the page\'s beforeunload handlers first, as a person closing it would. Leave the option out. Raw Playwright access has page.close({ runBeforeUnload }): give the test { raw: true } and call page.raw().',
      )
      assert.deepEqual(verdict.failure?.details, { member: 'page.close({ runBeforeUnload })' })
      assert.deepEqual(commands, [])
    }
    const close = leftOutOptions.find((entry) => entry.member === 'page.close')
    assert.ok(close !== undefined)
    assert.equal(leftOutOptionMessage(close), "page.close({ runBeforeUnload }) is not in Retest. Retest's close() runs the page's beforeunload handlers first, as a person closing it would. Leave the option out. Raw Playwright access has page.close({ runBeforeUnload }): give the test { raw: true } and call page.raw().")
  })

  test('reads as Playwright names it, says why where that helps, and what to use instead', () => {
    assert.equal(
      leftOutMessage('page', { name: 'evaluate', why: 'a script in the page could read a typed secret', instead: 'Check what the page shows with expect() instead.' }),
      'page.evaluate() is not in Retest: a script in the page could read a typed secret. Check what the page shows with expect() instead. Raw Playwright access has page.evaluate(): give the test { raw: true } and call page.raw().',
    )
    assert.equal(leftOutMessage('page', { name: 'clock', read: true }), 'page.clock is not in Retest. Raw Playwright access has page.clock: give the test { raw: true } and call page.raw().')
    assert.equal(leftOutMessage('test', { name: 'use', instead: 'Set it in retest.config.ts.' }), 'test.use() is not in Retest. Set it in retest.config.ts.')
  })

  test("is none of the members Retest has, stays out of every object's own keys, and keeps instanceof", async () => {
    const prototypes: Readonly<Record<(typeof owners)[number], object>> = { page: AppPage.prototype, locator: AppLocator.prototype, frameLocator: AppFrame.prototype, context: AppContext.prototype }
    for (const owner of owners) {
      for (const member of leftOutMembers[owner]) {
        const descriptor = Object.getOwnPropertyDescriptor(prototypes[owner], member.name)
        assert.ok(descriptor !== undefined && descriptor.enumerable === false, `${owner}.${member.name} is a refusing member of its own`)
        assert.ok(isLeftOut(prototypes[owner], member.name), `${owner}.${member.name}`)
      }
    }
    assert.equal(isLeftOut(AppPage.prototype, 'goto'), false)
    const { runPage } = inProcessRun(file, page)
    const verdict = await runPage(({ page: handle }) => {
      assert.ok(handle instanceof AppPage)
      assert.deepEqual(Object.keys(handle).filter((key) => leftOutMembers.page.some((member) => member.name === key)), [])
    })
    assert.equal(verdict.failure, undefined)
  })

  test("a Playwright file keeps the compatibility's own wording for each", async () => {
    const { runPage } = inProcessRun(file, page)
    const messages: string[] = []
    const verdict = await runPage(({ page: handle }) => {
      const guarded = guard(handle, 'page')
      assert.equal('evaluate' in guarded, false)
      for (const member of leftOutMembers.page) {
        try {
          Reflect.get(guarded, member.name)
          messages.push(`page.${member.name} was read`)
        } catch (error) {
          messages.push(error instanceof RetestError ? error.failure.message : String(error))
        }
      }
    })
    assert.deepEqual(messages, leftOutMembers.page.map((member) => `page.${member.name} is not supported yet by Retest's Playwright compatibility.`))
    assert.equal(verdict.failure?.message, "page.evaluate is not supported yet by Retest's Playwright compatibility.")
  })
})

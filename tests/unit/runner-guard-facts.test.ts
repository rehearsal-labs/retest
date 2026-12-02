import type { InputGuardFacts, OwnedPage } from '../../src/driver/contract.ts'
import type { CommandResult } from '../../src/protocol/commands.ts'
import type { EventBody } from '../../src/protocol/events.ts'
import type { FakePage } from '../support/fake-browser.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { parse } from '../../src/protocol/schema.ts'
import { retestEventSchema } from '../../src/protocol/events.ts'
import { scriptedApp, scriptedTest } from '../support/scripted-process.ts'

// D28, D46, D127: what the driver's guard on input did for a command reaches the step's record in keys of its own:
// `stoppedEvents` when it stopped input the page never heard, and `unguarded` when a document had no guard in place.

type ActionEvent = Extract<EventBody, { type: 'action.completed' | 'action.failed' }>

// The fake page, whose driver tells the guard's facts for each answer it gives, as the Playwright driver does.
function guarded(facts: InputGuardFacts | undefined): (page: FakePage) => OwnedPage {
  const answers = new WeakSet<CommandResult>()
  return (page) => ({
    get url() {
      return page.url
    },
    readPage: page.readPage.bind(page),
    onNavigation: page.onNavigation.bind(page),
    captureState: page.captureState.bind(page),
    screenshot: page.screenshot.bind(page),
    dispose: page.dispose.bind(page),
    capabilities: page.capabilities,
    execute: async (command, timeoutMs, signal, token) => {
      const result = await page.execute(command, timeoutMs, signal, token)
      if (command.kind !== 'observe') answers.add(result)
      return result
    },
    inputGuardOf: (result) => (answers.has(result) ? facts : undefined),
  })
}

function actionOf(events: readonly { body: EventBody }[]): ActionEvent {
  const found = events.map(({ body }) => body).find((body): body is ActionEvent => body.type === 'action.completed' || body.type === 'action.failed')
  assert.ok(found !== undefined, 'the action was written')
  return found
}

const click = { kind: 'click', locator: { by: 'testId', value: 'save-task' } } as const

describe("the guard's facts on the step's record", () => {
  test('a click the guard stopped twice before it landed says so in stoppedEvents, and the record reads as a v1 event', async () => {
    const scripted = await scriptedTest({ wrap: guarded({ stoppedEvents: 2, inPlace: true }) })
    scripted.process.deliver({ type: 'command', ...scripted.process.scope, id: 1, app: scriptedApp, command: click, timeoutMs: 1000 })
    assert.equal((await scripted.process.answer(1)).ok, true)
    const event = actionOf(scripted.events)
    assert.deepEqual([event.type, event.stoppedEvents, event.unguarded], ['action.completed', 2, undefined])
    assert.equal(parse(retestEventSchema, { schemaVersion: 1, runId: 'run-1', sequence: 1, time: new Date().toISOString(), elapsedMs: 1, origin: 'parent', ...event }).ok, true)
    await scripted.finish()
  })

  test('input into a document with no guard in place says unguarded, and a guard that stopped nothing says nothing', async () => {
    const unguarded = await scriptedTest({ wrap: guarded({ stoppedEvents: 0, inPlace: false }) })
    unguarded.process.deliver({ type: 'command', ...unguarded.process.scope, id: 1, app: scriptedApp, command: click, timeoutMs: 1000 })
    await unguarded.process.answer(1)
    assert.deepEqual([actionOf(unguarded.events).stoppedEvents, actionOf(unguarded.events).unguarded], [undefined, true])
    await unguarded.finish()

    const quiet = await scriptedTest({ wrap: guarded({ stoppedEvents: 0, inPlace: true }) })
    quiet.process.deliver({ type: 'command', ...quiet.process.scope, id: 1, app: scriptedApp, command: click, timeoutMs: 1000 })
    await quiet.process.answer(1)
    const event = actionOf(quiet.events)
    assert.equal('stoppedEvents' in event || 'unguarded' in event || 'guardErased' in event, false)
    await quiet.finish()
  })

  test('input a guard judged after the page erased it says guardErased, and only input no guard judged is counted as unguarded', async () => {
    const erased = await scriptedTest({ wrap: guarded({ stoppedEvents: 0, inPlace: true, erased: true }) })
    erased.process.deliver({ type: 'command', ...erased.process.scope, id: 1, app: scriptedApp, command: click, timeoutMs: 1000 })
    await erased.process.answer(1)
    assert.deepEqual([actionOf(erased.events).guardErased, actionOf(erased.events).unguarded], [true, undefined])
    assert.equal(erased.running.unguardedSteps, 0)
    await erased.finish()

    const unguarded = await scriptedTest({ wrap: guarded({ stoppedEvents: 0, inPlace: false }) })
    for (const id of [1, 2]) {
      unguarded.process.deliver({ type: 'command', ...unguarded.process.scope, id, app: scriptedApp, command: click, timeoutMs: 1000 })
      await unguarded.process.answer(id)
    }
    assert.equal(unguarded.running.unguardedSteps, 2, 'each step no guard judged is counted')
    await unguarded.finish()
  })
})

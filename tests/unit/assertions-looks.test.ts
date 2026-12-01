import type { CommandResult, PageCommand } from '../../src/protocol/commands.ts'
import type { ManualTime } from '../support/manual-time.ts'
import assert from 'node:assert/strict'
import { describe, test as check } from 'node:test'
import { expect } from '../../src/index.ts'
import { lookFloorMs } from '../../src/assertions/look-until.ts'
import { inProcessRun, pageWithText } from '../support/api/in-process-run.ts'
import { manualTime } from '../support/manual-time.ts'
import { observationOf } from '../support/observation.ts'

const file = 'tests/unit/assertions-looks.test.ts'

/** A page that counts its changes: each look answers the next text, and says how many changes it has seen. */
function changingPage(texts: readonly string[], changesPerLook: readonly number[]) {
  let looks = 0
  const respond = (command: PageCommand): CommandResult => {
    if (command.kind !== 'observe') return { ok: false, failure: { class: 'unsupported', message: 'looks only' } }
    const index = Math.min(looks++, texts.length - 1)
    const text = texts[index] ?? ''
    const changes = changesPerLook[index] ?? 0
    return { ok: true, kind: 'observe', observation: observationOf([{ text, visible: true }]), changes }
  }
  return respond
}

function observes(commands: readonly PageCommand[]) {
  return commands.flatMap((command) => (command.kind === 'observe' ? [command.after ?? null] : []))
}

describe('a locator assertion on a page that counts its changes', () => {
  check('asks each later look to wait for the next change, at most the poll delay, and from the third on at least the floor apart', async () => {
    const time = manualTime()
    const { runPage, commands, events } = inProcessRun(file, changingPage(['Saving…', 'Saving…', 'Saving…', 'Saved'], [1, 1, 2, 3]), { time })
    const verdict = await time.runUntil(runPage(({ page }) => expect(page.getByTestId('saved-task')).toHaveText('Saved')))
    assert.equal(verdict.status, 'passed')
    // The clock moves only while the test process sleeps, and this page answers at once, so each wait reads exactly:
    // the second look goes at once and asks the page for the whole delay of 50; each later look pays the floor and asks
    // the page for what the delay leaves beyond it.
    assert.deepEqual(observes(commands), [
      null,
      { changes: 1, waitMs: 50 },
      { changes: 1, waitMs: 100 - lookFloorMs },
      { changes: 2, waitMs: 250 - lookFloorMs },
    ])
    const passed = events().find((event) => event.type === 'assertion.passed')
    assert.ok(passed?.type === 'assertion.passed')
    assert.equal(passed.attempts, 4)
  })

  check('a page that does not count its changes is looked at on the poll delays alone', async () => {
    const time = manualTime()
    const { runPage, commands } = inProcessRun(file, pageWithText('Saving…'), { time })
    const verdict = await time.runUntil(runPage(({ page }) => expect(page.getByTestId('saved-task')).toHaveText('Saved')))
    assert.equal(verdict.failure?.class, 'check_failed')
    assert.ok(observes(commands).every((after) => after === null))
    assert.match(verdict.failure?.message ?? '', /Looked 4 times in 300 ms\./)
  })

  check('the last look still lands on the deadline, with the page asked for what time is left', async () => {
    const time = manualTime()
    const { runPage, commands } = inProcessRun(file, changingPage(['Saving…'], [1]), { time, timeouts: { assertion: 120 } })
    const verdict = await time.runUntil(runPage(({ page }) => expect(page.getByTestId('saved-task')).toHaveText('Saved')))
    assert.equal(verdict.failure?.class, 'check_failed')
    // This page answers each look at once, whatever it is asked to wait for. Looks at 0, 0, 50, 100 and 120: the second
    // goes at once, the floor is paid in full from the third while time allows, and the last look's pause is cut to the
    // deadline.
    assert.deepEqual(observes(commands), [null, { changes: 1, waitMs: 50 }, { changes: 1, waitMs: 50 }, { changes: 1, waitMs: 20 }, { changes: 1, waitMs: 0 }])
    assert.match(verdict.failure?.message ?? '', /Looked 5 times in 120 ms\./)
  })
})

/**
 * A page that counts its changes as a browser's page does: its text changes at the given times on the run's clock, and
 * a look asked to wait for a change past a count answers once the page has one, or once its wait is over. `looks` holds
 * when each look read the page.
 */
function timedPage(time: ManualTime, changes: readonly { at: number; text: string }[], first: string) {
  const looks: number[] = []
  const count = (): number => changes.filter((change) => change.at <= time.now()).length
  const page = async (command: PageCommand): Promise<CommandResult> => {
    if (command.kind !== 'observe') return { ok: false, failure: { class: 'unsupported', message: 'looks only' } }
    const { after } = command
    if (after !== undefined && count() <= after.changes) {
      const next = changes.find((change) => change.at > time.now())
      await time.sleep(next === undefined ? after.waitMs : Math.min(next.at - time.now(), after.waitMs))
    }
    looks.push(time.now())
    const text = changes.findLast((change) => change.at <= time.now())?.text ?? first
    return { ok: true, kind: 'observe', observation: observationOf([{ text, visible: true }]), changes: count() }
  }
  return { page, looks }
}

describe('the second look of a check on a page that counts its changes', () => {
  check('reads the page as soon as it tells of the change that answers the action, without waiting out the floor', async () => {
    const time = manualTime()
    const { page, looks } = timedPage(time, [{ at: 5, text: 'Saved' }], 'Saving…')
    const { runPage, events } = inProcessRun(file, page, { time })
    const verdict = await time.runUntil(runPage(({ page: app }) => expect(app.getByTestId('saved-task')).toHaveText('Saved')))
    assert.equal(verdict.status, 'passed')
    assert.deepEqual(looks, [0, 5], 'the second look reads the page as it changes')
    const passed = events().find((event) => event.type === 'assertion.passed')
    assert.ok(passed?.type === 'assertion.passed')
    assert.deepEqual([passed.attempts, passed.durationMs], [2, 5])
  })

  check('is no sooner on a page that does not change, and a check that never passes looks as many times as before', async () => {
    const time = manualTime()
    const { page, looks } = timedPage(time, [], 'Saving…')
    const { runPage } = inProcessRun(file, page, { time })
    const verdict = await time.runUntil(runPage(({ page: app }) => expect(app.getByTestId('saved-task')).toHaveText('Saved')))
    assert.equal(verdict.failure?.class, 'check_failed')
    // Looks at 0, then after each poll delay of 50, 100 and the 150 left of the 300 ms budget.
    assert.deepEqual(looks, [0, 50, 150, 300])
    assert.match(verdict.failure?.message ?? '', /Looked 4 times in 300 ms\./)
  })

  check('adds one look, no more, on a page in constant motion that never passes', async () => {
    const time = manualTime()
    const motion = Array.from({ length: 300 }, (_, index) => ({ at: index + 1, text: `Saving ${index + 1}` }))
    const { page, looks } = timedPage(time, motion, 'Saving 0')
    const { runPage } = inProcessRun(file, page, { time })
    const verdict = await time.runUntil(runPage(({ page: app }) => expect(app.getByTestId('saved-task')).toHaveText('Saved')))
    assert.equal(verdict.failure?.class, 'check_failed')
    // The second look waits for the first change, a millisecond on; every later one comes the floor after the last.
    assert.deepEqual(looks, [0, 1, 51, 101, 151, 201, 251, 300])
    assert.match(verdict.failure?.message ?? '', /Looked 8 times in 300 ms\./)
  })
})

/**
 * A clock that reads fractions of a millisecond, as the host's monotonic clock does: each look takes `lookMs`, and each
 * wait ends `earlyMs` before its time, as a Node timer can when read against that clock. `looks` holds when each look
 * was sent.
 */
function fractionalTime({ lookMs, earlyMs }: { lookMs: number; earlyMs: number }) {
  const time = manualTime()
  let spent = 0
  const looks: number[] = []
  const now = (): number => time.now() + spent
  const page = (command: PageCommand): CommandResult => {
    if (command.kind !== 'observe') return { ok: false, failure: { class: 'unsupported', message: 'looks only' } }
    looks.push(now())
    spent += lookMs
    return { ok: true, kind: 'observe', observation: observationOf([{ text: 'Saving…', visible: true }]) }
  }
  const sleep = (ms: number, signal?: AbortSignal): Promise<void> => time.sleep(Math.max(0, ms - earlyMs), signal)
  return { time: { now, sleep, runUntil: time.runUntil }, page, looks }
}

describe('an assertion on a clock that reads fractions of a millisecond', () => {
  const cases = [
    { name: 'when each look takes a tenth of a millisecond', lookMs: 0.1, earlyMs: 0 },
    { name: 'when, besides, every wait ends 0.6 ms before its time', lookMs: 0.1, earlyMs: 0.6 },
    { name: 'when an early last wait and its read would straddle the deadline', lookMs: 0.2, earlyMs: 0.9 },
  ]
  for (const { name, lookMs, earlyMs } of cases) {
    check(`fails only once its whole time has passed, with its last look at or after its deadline, ${name}`, async () => {
      const clock = fractionalTime({ lookMs, earlyMs })
      const { runPage, events } = inProcessRun(file, clock.page, { time: clock.time, timeouts: { assertion: 120 } })
      const verdict = await clock.time.runUntil(runPage(({ page }) => expect(page.getByTestId('saved-task')).toHaveText('Saved')))
      assert.equal(verdict.failure?.class, 'check_failed')
      const last = clock.looks.at(-1) ?? 0
      assert.ok(last >= 120, `the last look was sent at ${last} ms of 120: ${clock.looks.join(', ')}`)
      assert.ok(clock.looks.slice(0, -1).every((at) => at < 120), `one look at or after the deadline, the last: ${clock.looks.join(', ')}`)
      const failed = events().find((event) => event.type === 'assertion.failed')
      assert.ok(failed?.type === 'assertion.failed')
      assert.ok(failed.durationMs >= 120, `the assertion gave up after ${failed.durationMs} ms of 120`)
      assert.equal(failed.attempts, clock.looks.length)
      assert.ok(clock.time.now() < 122, `the final look ended at ${clock.time.now()} ms of 120`)
    })
  }
})

check('a non-time failure after an earlier look returns at once, including in the deadline\'s last fraction', async () => {
  const clock = manualTime()
  let spent = 0
  let looks = 0
  const time = { now: () => clock.now() + spent, sleep: clock.sleep }
  const refusal = { class: 'unsupported', message: 'The page cannot read this locator.' } as const
  const { runPage } = inProcessRun(file, () => {
    looks++
    if (looks === 1) return { ok: true, kind: 'observe', observation: observationOf([{ text: 'Saving', visible: true }]) }
    spent = 69.5
    return { ok: false, failure: refusal }
  }, { time, timeouts: { assertion: 120 } })
  const verdict = await clock.runUntil(runPage(({ page }) => expect(page.getByTestId('saved-task')).toHaveText('Saved')))
  assert.equal(looks, 2)
  assert.equal(verdict.failure?.class, refusal.class)
  assert.equal(verdict.failure?.message, refusal.message)
  assert.equal(time.now(), 119.5)
})

// Lane D7: a busy event loop reads its timers late, so the look handed the last few milliseconds can run out of them
// early, and its timeout comes back with whole milliseconds still left. That is the check's own deadline: the loop looks
// again while time is left, and the check ends on what its last look read, as one that ran out of time.
check('a look that runs out of its time early, after an earlier look, ends the check on what that look read', async () => {
  const clock = manualTime()
  let spent = 0
  let looks = 0
  const time = { now: () => clock.now() + spent, sleep: clock.sleep }
  const { runPage } = inProcessRun(file, () => {
    looks++
    if (looks === 1) return { ok: true, kind: 'observe', observation: observationOf([{ text: 'Saving', visible: true }]) }
    // The look comes back with 4 ms of the check's 120 left, as one handed the last 6 ms whose timer fired early.
    spent = Math.max(spent, 116 - clock.now())
    return { ok: false, failure: { class: 'timeout', message: 'The page did not answer within 6 ms while Retest tried to read the page.', details: { inputSent: false } } }
  }, { time, timeouts: { assertion: 120 } })
  const verdict = await clock.runUntil(runPage(({ page }) => expect(page.getByTestId('saved-task')).toHaveText('Saved')))
  assert.equal(verdict.failure?.class, 'check_failed', JSON.stringify(verdict.failure))
  assert.match(verdict.failure?.message ?? '', /Saving/)
  assert.ok(time.now() >= 120, `the check looked until its time was up, ${time.now()} ms of 120`)
})

// While the page is opening another document, a Chromium page takes no look: it waits for that document, and once the
// look's time is up it says what it was opening instead of answering. What an earlier look read is of the document the
// page was leaving, so the check ends as having read nothing, not as that look.
describe('a check whose time runs out while the page is opening another document', () => {
  const leaving = (budgetMs: number): CommandResult => ({
    ok: false,
    failure: {
      class: 'timeout',
      message: `Could not read getByTestId('task-heading') within ${budgetMs} ms: the page was still opening http://127.0.0.1:4173/leaving/save, so Retest read nothing.`,
      details: { check: 'navigation', url: 'http://127.0.0.1:4173/leaving/save', waitedMs: budgetMs },
    },
  })

  // Each look of the page that is leaving waits out the check's time, which starts at 0 on the manual clock, as the
  // browser's look waits out the time it is given.
  function leavingPage(clock: ReturnType<typeof manualTime>, firstLook: CommandResult | undefined, budgetMs: number) {
    let spent = 0
    let looks = 0
    const time = { now: () => clock.now() + spent, sleep: clock.sleep }
    const respond = (): CommandResult => {
      looks++
      if (looks === 1 && firstLook !== undefined) return firstLook
      const left = Math.max(0, budgetMs - time.now())
      spent += left
      return leaving(left)
    }
    return { time, respond }
  }

  check('fails as having read nothing, naming the address, even after a look of the page it was leaving', async () => {
    const clock = manualTime()
    const form = { ok: true, kind: 'observe', observation: observationOf([{ text: 'Editing: Release checklist', visible: true }]) } as const
    const page = leavingPage(clock, form, 120)
    const { runPage } = inProcessRun(file, page.respond, { time: page.time, timeouts: { assertion: 120 } })
    const verdict = await clock.runUntil(runPage(({ page: app }) => expect(app.getByTestId('task-heading')).toHaveText('Saved')))
    assert.equal(verdict.failure?.class, 'timeout')
    assert.equal(verdict.failure?.message, "The page was still opening http://127.0.0.1:4173/leaving/save when the check's 120 ms ran out, so the check read nothing.")
    assert.equal(verdict.failure?.details?.['url'], 'http://127.0.0.1:4173/leaving/save')
  })

  check('fails the same way when the first look already found the page leaving, and a negated check does not pass on it', async () => {
    const clock = manualTime()
    const page = leavingPage(clock, undefined, 120)
    const { runPage } = inProcessRun(file, page.respond, { time: page.time, timeouts: { assertion: 120 } })
    const verdict = await clock.runUntil(runPage(({ page: app }) => expect(app.getByTestId('error-banner')).not.toBeVisible()))
    assert.equal(verdict.failure?.class, 'timeout')
    assert.match(verdict.failure?.message ?? '', /^The page was still opening http:\/\/127\.0\.0\.1:4173\/leaving\/save when the check's 120 ms ran out/)
  })
})

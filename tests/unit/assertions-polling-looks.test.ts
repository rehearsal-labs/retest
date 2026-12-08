import type { CommandResult, PageCommand } from '../../src/protocol/commands.ts'
import type { ChildEvent } from '../../src/protocol/events.ts'
import type { Responder } from '../support/api/in-process-run.ts'
import type { ManualTime } from '../support/manual-time.ts'
import assert from 'node:assert/strict'
import { describe, test as check } from 'node:test'
import { lookFloorMs } from '../../src/assertions/look-until.ts'
import { expect, test } from '../../src/index.ts'
import { truncateText } from '../../src/protocol/failures.ts'
import { callLoosely } from '../support/api/call-loosely.ts'
import { inProcessRun, pageWithText } from '../support/api/in-process-run.ts'
import { manualTime } from '../support/manual-time.ts'
import { observationOf } from '../support/observation.ts'

const file = 'tests/unit/assertions-polling-looks.test.ts'

describe('locator and value expect behavior', () => {
  function savedAfter(ready: number): { respond: Responder; looks: () => number } {
    let looks = 0
    const respond: Responder = (command: PageCommand) => {
      if (command.kind !== 'observe') return { ok: true, kind: 'click' }
      looks++
      const text = looks > ready ? 'Release checklist' : 'Saving…'
      return { ok: true, kind: 'observe', observation: observationOf([{ text, visible: true }]) }
    }
    return { respond, looks: () => looks }
  }

  describe('locator assertions', () => {
    check('look again until the text appears, and never repeat the action before them', async () => {
      const page = savedAfter(3)
      const { commands, events, runPage } = inProcessRun(file, page.respond, { timeouts: { assertion: 2000 } })
      const verdict = await runPage(async ({ page: handle }) => {
        await handle.getByTestId('save-task').click()
        await expect(handle.getByTestId('saved-task')).toHaveText('Release checklist')
      })
      assert.equal(verdict.status, 'passed')
      assert.deepEqual(
        commands.map((command) => command.kind),
        ['click', 'observe', 'observe', 'observe', 'observe'],
      )
      const passed = events().find((event) => event.type === 'assertion.passed')
      assert.ok(passed?.type === 'assertion.passed')
      assert.equal(passed.attempts, 4)
      assert.equal(passed.timeoutMs, 2000)
      assert.ok(passed.durationMs >= 50 + 100 + 250 - 10, `backed off, took ${passed.durationMs} ms`)
      assert.deepEqual(passed.locator, { by: 'testId', value: 'saved-task' })
      assert.equal(passed.session, 'page')
    })

    check('report expected and actual text, attempts and the rule when time runs out', async () => {
      const page = savedAfter(Number.POSITIVE_INFINITY)
      const { events, runPage } = inProcessRun(file, page.respond, { timeouts: { assertion: 200 } })
      const verdict = await runPage(async ({ page: handle }) => {
        await expect(handle.getByTestId('saved-task')).toHaveText('Release checklist')
      })
      assert.equal(verdict.failure?.class, 'check_failed')
      const failed = events().find((event) => event.type === 'assertion.failed')
      assert.ok(failed?.type === 'assertion.failed')
      assert.deepEqual(failed.expected, truncateText('Release checklist'))
      assert.deepEqual(failed.actual, truncateText('Saving…'))
      assert.equal(failed.comparison, 'whole text, zero-width spaces and soft hyphens dropped, ends trimmed, each run of spaces or line breaks read as one space')
      assert.equal(failed.attempts, page.looks())
      assert.ok(failed.attempts >= 3)
      assert.ok(failed.durationMs >= 200 - 1, `looked for ${failed.durationMs} ms of 200`)
      assert.equal(failed.failure, verdict.failure)
      assert.equal(verdict.failure?.details?.['timeoutMs'], 200)
    })

    check('the assertion budget is cut to the time the test has left', async () => {
      const page = savedAfter(Number.POSITIVE_INFINITY)
      const { events, runPage } = inProcessRun(file, page.respond, { timeouts: { assertion: 5000, test: 150 } })
      await runPage(async ({ page: handle }) => {
        await expect(handle.getByTestId('saved-task')).toBeVisible().catch(() => undefined)
        await expect(handle.getByTestId('saved-task')).toHaveText('x').catch(() => undefined)
      })
      const failed = events().find((event) => event.type === 'assertion.failed')
      assert.ok(failed?.type === 'assertion.failed')
      assert.ok((failed.timeoutMs ?? 0) <= 150, `budget ${failed.timeoutMs}`)
    })

    check('a failed look ends the assertion with that failure', async () => {
      const lost: Responder = () => ({ ok: false, failure: { class: 'session_lost', message: 'The browser is gone.' } })
      const { runPage } = inProcessRun(file, lost)
      const verdict = await runPage(async ({ page }) => {
        await expect(page.getByTestId('saved-task')).toBeVisible()
      })
      assert.equal(verdict.failure?.class, 'session_lost')
      assert.equal(verdict.failure?.location?.file, file)
    })

    check('a look that times out at the assertion deadline falls back to the last observation', async () => {
      let looks = 0
      const slow: Responder = () => {
        looks++
        if (looks === 1) return { ok: true, kind: 'observe', observation: observationOf([]) }
        return new Promise((resolve) => setTimeout(() => resolve({ ok: false, failure: { class: 'timeout', message: 'slow' } }), 150))
      }
      const { runPage } = inProcessRun(file, slow, { timeouts: { assertion: 100 } })
      const verdict = await runPage(async ({ page }) => {
        await expect(page.getByTestId('saved-task')).toBeVisible()
      })
      assert.equal(verdict.failure?.class, 'not_found')
    })

    check('an answer that is not an observation never makes it look forever', async () => {
      const wrong: Responder = () => ({ ok: true, kind: 'click' })
      const { runPage } = inProcessRun(file, wrong, { timeouts: { assertion: 120 } })
      const verdict = await runPage(async ({ page }) => {
        await expect(page.getByTestId('saved-task')).toBeVisible()
      })
      assert.equal(verdict.failure?.class, 'not_found')
    })
  })

  describe('value assertions', () => {
    check('toBe checks at once with Object.is and reports both values', async () => {
      const { events, commands, runPage } = inProcessRun(file, () => undefined)
      const verdict = await runPage(() => {
        expect(Number.NaN).toBe(Number.NaN)
        expect(0).toBe(-0)
      })
      assert.equal(commands.length, 0)
      assert.equal(verdict.assertionCount, 2)
      assert.equal(verdict.failure?.class, 'check_failed')
      assert.equal(verdict.failure?.message, 'Expected -0, received 0. toBe compares with Object.is.')
      const [passed, failed] = events()
      assert.ok(passed?.type === 'assertion.passed' && failed?.type === 'assertion.failed')
      assert.equal(passed.session, undefined)
      assert.deepEqual(failed.expected, truncateText('-0'))
      assert.equal(failed.comparison, 'Object.is')
    })

    check('a very long value is truncated in the event and shortened in the message', async () => {
      const { events, runPage } = inProcessRun(file, () => undefined)
      const long = 'x'.repeat(5000)
      const verdict = await runPage(() => {
        expect(long).toBe('y')
      })
      const failed = events().find((event) => event.type === 'assertion.failed')
      assert.ok(failed?.type === 'assertion.failed')
      assert.equal(failed.actual?.truncated, true)
      assert.equal(failed.actual?.length, 5002)
      assert.ok((verdict.failure?.message.length ?? 0) < 500)
    })

    check('expect outside a test is a usage error', () => {
      assert.throws(() => expect(1).toBe(1), { name: 'RetestError', message: 'expect() can only run inside a test.' })
    })
  })
})

describe('assertion look scheduling and navigation deadlines', () => {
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
      assert.deepEqual(observes(commands), [null, { changes: 1, waitMs: 50 }, { changes: 1, waitMs: 50 }, { changes: 1, waitMs: 20 }, { changes: 1, waitMs: 0 }])
      assert.match(verdict.failure?.message ?? '', /Looked 5 times in 120 ms\./)
    })
  })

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
      assert.deepEqual(looks, [0, 1, 51, 101, 151, 201, 251, 300])
      assert.match(verdict.failure?.message ?? '', /Looked 8 times in 300 ms\./)
    })
  })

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

  check("a non-time failure after an earlier look returns at once, including in the deadline's last fraction", async () => {
    const clock = manualTime()
    let spent = 0
    let looks = 0
    const time = { now: () => clock.now() + spent, sleep: clock.sleep }
    const refusal = { class: 'unsupported', message: 'The page cannot read this locator.' } as const
    const { runPage, events } = inProcessRun(file, () => {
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
    assert.equal(events().find((event) => event.type === 'assertion.failed')?.unanswered, 1, 'the refused look gave no answer')
  })

  check('a look that runs out of its time early, after an earlier look, ends the check on what that look read', async () => {
    const clock = manualTime()
    let spent = 0
    let looks = 0
    const time = { now: () => clock.now() + spent, sleep: clock.sleep }
    const { runPage, events } = inProcessRun(file, () => {
      looks++
      if (looks === 1) return { ok: true, kind: 'observe', observation: observationOf([{ text: 'Saving', visible: true }]) }
      spent = Math.max(spent, 116 - clock.now())
      return { ok: false, failure: { class: 'timeout', message: 'The page did not answer within 6 ms while Retest tried to read the page.', details: { inputSent: false } } }
    }, { time, timeouts: { assertion: 120 } })
    const verdict = await clock.runUntil(runPage(({ page }) => expect(page.getByTestId('saved-task')).toHaveText('Saved')))
    assert.equal(verdict.failure?.class, 'check_failed', JSON.stringify(verdict.failure))
    assert.match(verdict.failure?.message ?? '', /Saving/)
    const failed = events().find((event) => event.type === 'assertion.failed')
    assert.equal(failed?.attempts, looks, 'counts every look sent, including those that gave no answer')
    assert.equal(failed?.unanswered, undefined, "a look cut off by the check's own time is not counted as giving no answer")
    assert.ok(time.now() >= 120, `the check looked until its time was up, ${time.now()} ms of 120`)
  })

  describe('a check whose time runs out while the page is opening another document', () => {
    const leaving = (budgetMs: number): CommandResult => ({
      ok: false,
      failure: {
        class: 'timeout',
        message: `Could not read getByTestId('task-heading') within ${budgetMs} ms: the page was still opening http://127.0.0.1:4173/leaving/save, so Retest read nothing.`,
        details: { check: 'navigation', url: 'http://127.0.0.1:4173/leaving/save', waitedMs: budgetMs },
      },
    })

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
})

describe('expect.poll', () => {
  const page = pageWithText('Saved')

  function reading<T>(first: T, ...later: T[]): { read: () => T; reads: () => number } {
    const values = [first, ...later]
    let reads = 0
    return {
      read: () => values[Math.min(reads++, values.length - 1)] ?? first,
      reads: () => reads,
    }
  }

  for (const earlyMs of [0, 0.6, 0.9]) {
    check(`reads at or after its fractional-clock deadline when waits fire ${earlyMs} ms early`, async () => {
      const clock = manualTime()
      let spent = 0
      const looks: number[] = []
      const time = { now: () => clock.now() + spent, sleep: (ms: number, signal?: AbortSignal) => clock.sleep(Math.max(0, ms - earlyMs), signal) }
      const { runPage } = inProcessRun(file, page, { time })
      const verdict = await clock.runUntil(runPage(() => expect.poll(() => {
        looks.push(time.now())
        spent += earlyMs === 0.9 ? 0.2 : 0.1
        return 'Saving'
      }, { timeout: 120 }).toBe('Saved')))
      assert.equal(verdict.failure?.class, 'check_failed')
      assert.ok((looks.at(-1) ?? 0) >= 120, `last read at ${looks.at(-1)}: ${looks.join(', ')}`)
      assert.ok(time.now() < 122, `the wait ended at ${time.now()}`)
    })
  }

  check('a pending read is timed out only once the exact deadline is reached, even with early timers', async () => {
    const clock = manualTime()
    const time = { now: clock.now, sleep: (ms: number, signal?: AbortSignal) => clock.sleep(Math.max(0, ms - 0.6), signal) }
    const { runPage } = inProcessRun(file, page, { time })
    const verdict = await clock.runUntil(runPage(() => expect.poll(() => new Promise<number>(() => {}), { timeout: 120 }).toBe(1)))
    assert.equal(verdict.failure?.class, 'timeout')
    assert.ok(time.now() >= 120 && time.now() < 121, `timed out at ${time.now()}`)
  })

  check('reads again until the value passes, and reports one assertion with its looks', async () => {
    const status = reading(404, 404, 200)
    const { runPage, events, commands } = inProcessRun(file, page)
    const verdict = await runPage(() => expect.poll(async () => status.read()).toBe(200))
    assert.equal(verdict.status, 'passed')
    assert.equal(verdict.assertionCount, 1)
    assert.equal(status.reads(), 3)
    assert.deepEqual(commands, [], 'a poll never touches a page')
    const passed = events().find((event) => event.type === 'assertion.passed')
    assert.ok(passed?.type === 'assertion.passed')
    assert.equal(passed.matcher, 'toBe')
    assert.equal(passed.attempts, 3)
    assert.equal(passed.session, undefined)
    assert.equal(passed.actual?.text, '200')
  })

  check('fails when its time runs out, with the last value, its looks and its budget', async () => {
    const time = manualTime()
    const looks: number[] = []
    const { runPage, events } = inProcessRun(file, page, { time })
    const read = () => {
      looks.push(time.now())
      return 'Saving…'
    }
    const verdict = await time.runUntil(runPage(() => expect.poll(read, { timeout: 150 }).toEqual('Saved')))
    assert.equal(verdict.failure?.class, 'check_failed')
    assert.equal(verdict.failure?.message, "Expected 'Saved', received 'Saving…'. Looked 3 times in 150 ms.")
    assert.deepEqual(looks, [0, 50, 150], 'the last look is at the deadline')
    const failed = events().find((event) => event.type === 'assertion.failed')
    assert.ok(failed?.type === 'assertion.failed')
    assert.deepEqual([failed.timeoutMs, failed.attempts, failed.durationMs], [150, 3, 150])
    assert.equal(failed.failure.details?.['timeoutMs'], 150)
  })

  check('waits the given intervals between looks, the last one repeating', async () => {
    const time = manualTime()
    const looks: number[] = []
    const { runPage } = inProcessRun(file, page, { time })
    const read = () => looks.push(time.now())
    const verdict = await time.runUntil(runPage(() => expect.poll(read, { intervals: [10, 60] }).toBe(4)))
    assert.equal(verdict.status, 'passed')
    assert.deepEqual(looks, [0, 10, 70, 130])
  })

  check('never repeats an action: one inside its function fails the test and is never sent', async () => {
    const { runPage, commands } = inProcessRun(file, page)
    const verdict = await runPage(({ page: handle }) =>
      expect
        .poll(async () => {
          await handle.getByTestId('save-task').click()
          return 1
        })
        .toBe(1),
    )
    assert.deepEqual(commands, [])
    assert.equal(verdict.failure?.class, 'usage')
    assert.match(
      verdict.failure?.message ?? '',
      /^Refused: R5 failure-is-final\nexpect\.poll\(\) calls its function again on every look, so the function may only read\. getByTestId\('save-task'\)\.click\(\) on line \d+ would run again each time\.\nTake the action out of the function, and run it once before expect\.poll\(\)\.$/,
    )
    assert.equal(verdict.failure?.details?.['also'], undefined, 'the failure is reported once')
  })

  check('a step inside its function may only read as well', async () => {
    const { runPage, commands } = inProcessRun(file, page)
    const verdict = await runPage(({ page: handle }) =>
      expect.poll(() => test.step('Save again', () => handle.getByTestId('save-task').click().then(() => 1))).toBe(1),
    )
    assert.deepEqual(commands, [])
    assert.equal(verdict.failure?.class, 'usage')
  })

  check('its function may read the page through an assertion', async () => {
    const { runPage, commands } = inProcessRun(file, page)
    const verdict = await runPage(({ page: handle }) =>
      expect
        .poll(async () => {
          await expect(handle.getByTestId('saved-task')).toBeVisible()
          return 'seen'
        })
        .toBe('seen'),
    )
    assert.equal(verdict.status, 'passed')
    assert.deepEqual(commands.map((command) => command.kind), ['observe'])
  })

  check('an error from its function is a look that did not pass; the last one fails the test', async () => {
    let reads = 0
    const flaky = await inProcessRun(file, page).runPage(() =>
      expect
        .poll(() => {
          reads++
          if (reads < 3) throw new Error('not ready')
          return 'ready'
        })
        .toBe('ready'),
    )
    assert.equal(flaky.status, 'passed')
    const broken = await inProcessRun(file, page).runPage(() =>
      expect
        .poll(
          (): number => {
            throw new TypeError('no such task')
          },
          { timeout: 60 },
        )
        .toBe(1),
    )
    assert.equal(broken.failure?.class, 'test_error')
    assert.match(broken.failure?.message ?? '', /^The function given to expect\.poll\(\) threw on its last look: TypeError: no such task\. Looked \d+ times in 60 ms\.$/)
  })

  check('a function still running when its time runs out fails with timeout', async () => {
    const { runPage } = inProcessRun(file, page)
    const verdict = await runPage(() => expect.poll(() => new Promise<number>(() => {}), { timeout: 50 }).toBe(1))
    assert.equal(verdict.failure?.class, 'timeout')
    assert.equal(verdict.failure?.message, 'The function given to expect.poll() was still running when its 50 ms ran out.')
  })

  check('looks only when awaited', async () => {
    const status = reading(200)
    const { runPage } = inProcessRun(file, page)
    const verdict = await runPage(() => {
      void expect.poll(status.read).toBe(200)
      expect(1).toBe(1)
    })
    assert.equal(status.reads(), 0)
    assert.equal(verdict.failure?.class, 'not_awaited')
    assert.match(verdict.failure?.message ?? '', /^Refused: R2 must-check\nexpect\.poll\(\)\.toBe\(\) on line \d+ never ran because nothing awaited it\.\nAdd await before expect\(\)\.$/)
  })

  check('offers toContain and toMatch, re-read each look', async () => {
    const tags = reading<readonly string[]>([], ['slow'], ['slow', 'smoke'])
    const text = reading('Saving', 'Saved')
    const { runPage } = inProcessRun(file, page)
    const verdict = await runPage(async () => {
      await expect.poll(tags.read).toContain('smoke')
      await expect.poll(text.read).toMatch(/^saved$/i)
    })
    assert.equal(verdict.status, 'passed')
    assert.equal(tags.reads(), 3)
  })

  const misuses: [string, unknown[], string][] = [
    ['a value instead of a function', [3], 'expect.poll() takes a function that reads a value, received 3.'],
    ['an unknown option', [() => 1, { retries: 2 }], 'expect.poll() options take timeout and intervals, such as { timeout: 10000, intervals: [100, 500] }, received { retries: 2 }.'],
    ['a timeout of zero', [() => 1, { timeout: 0 }], 'expect.poll() takes timeout as a whole number of milliseconds from 1 to 2147483647, received 0.'],
    ['no intervals', [() => 1, { intervals: [] }], 'expect.poll() takes intervals as a list of waits in whole milliseconds, such as [100, 500], received [].'],
  ]
  for (const [what, args, message] of misuses) {
    check(`${what} is a usage failure`, async () => {
      const verdict = await inProcessRun(file, page).runPage(() => callLoosely(expect, 'poll', args))
      assert.equal(verdict.failure?.class, 'usage')
      assert.equal(verdict.failure?.message, message)
    })
  }
})

describe('the look a locator assertion rests on', () => {
  type Assertion = Extract<ChildEvent, { type: 'assertion.passed' | 'assertion.failed' }>
  const session = 'attempt1:page'

  function servedPage(ready: number, withoutId: (look: number) => boolean = () => false): Responder {
    let looks = 0
    return (command) => {
      if (command.kind !== 'observe') return { ok: true, kind: 'click' }
      looks++
      const text = looks > ready ? 'Release checklist' : 'Saving…'
      const observation = observationOf([{ text, visible: true }])
      return withoutId(looks) ? { ok: true, kind: 'observe', observation } : { ok: true, kind: 'observe', observation, observationId: `o${looks}`, sessionId: session }
    }
  }

  function assertions(events: ChildEvent[]): Assertion[] {
    return events.flatMap((event) => (event.type === 'assertion.passed' || event.type === 'assertion.failed' ? [event] : []))
  }

  check('a pass names its last look and sends its matcher and arguments whole', async () => {
    const { runPage, events } = inProcessRun(file, servedPage(2))
    const verdict = await runPage(({ page }) => expect(page.getByTestId('saved-task')).toHaveText('Release checklist'))
    assert.equal(verdict.status, 'passed')
    const [passed] = assertions(events())
    assert.equal(passed?.type, 'assertion.passed')
    assert.equal(passed.observationId, 'o3')
    assert.equal(passed.sessionId, session, 'with the session that served it')
    assert.deepEqual(passed.check, { matcher: 'toHaveText', text: 'Release checklist' })
    assert.equal('judgedBy' in passed, false, 'who judged a pass is the parent to say')
  })

  check('a failure names the last look its actual text came from', async () => {
    const { runPage, events } = inProcessRun(file, servedPage(Number.POSITIVE_INFINITY), { timeouts: { assertion: 120 } })
    const verdict = await runPage(({ page }) => expect(page.getByTestId('saved-task')).toHaveText('Release checklist'))
    assert.equal(verdict.failure?.class, 'check_failed')
    const [failed] = assertions(events())
    assert.equal(failed?.type, 'assertion.failed')
    assert.equal(failed.observationId, `o${failed.attempts}`)
    assert.equal(failed.sessionId, session)
    assert.deepEqual(failed.actual, truncateText('Saving…'))
    assert.deepEqual(failed.check, { matcher: 'toHaveText', text: 'Release checklist' })
  })

  check('a soft failure names its look and carries its check like any other', async () => {
    const { runPage, events } = inProcessRun(file, servedPage(Number.POSITIVE_INFINITY), { timeouts: { assertion: 60 } })
    await runPage(async ({ page }) => {
      await expect.soft(page.getByTestId('saved-task')).toBeVisible()
      await expect.soft(page.getByTestId('saved-task')).toHaveCount(2)
    })
    const found = assertions(events()).map((event) => [event.type, event.soft ?? false, event.observationId, event.check])
    assert.deepEqual(found, [
      ['assertion.passed', false, 'o1', { matcher: 'toBeVisible' }],
      ['assertion.failed', true, found[1]?.[2], { matcher: 'toHaveCount', count: 2 }],
    ])
    assert.match(String(found[1]?.[2]), /^o\d+$/)
  })

  check('each matcher sends its own record', async () => {
    const { runPage, events } = inProcessRun(file, servedPage(0), { timeouts: { assertion: 60 } })
    const texts = ['Release checklist']
    const verdict = await runPage(async ({ page }) => {
      const task = page.getByTestId('saved-task')
      await expect(task).toBeVisible()
      await expect(task).toHaveText('Release checklist')
      const listed = expect(task).toHaveText(texts)
      texts.push('changed after the call')
      await listed
      await expect(task).toHaveCount(1)
      await expect(task).toHaveValue('').catch(() => undefined)
      await expect(page.getByTestId('dialog')).toBeHidden().catch(() => undefined)
    })
    assert.equal(verdict.status, 'failed')
    assert.deepEqual(
      assertions(events()).map((event) => event.check),
      [
        { matcher: 'toBeVisible' },
        { matcher: 'toHaveText', text: 'Release checklist' },
        { matcher: 'toHaveText', texts: ['Release checklist'] },
        { matcher: 'toHaveCount', count: 1 },
        { matcher: 'toHaveValue', value: '' },
        { matcher: 'toBeHidden' },
      ],
    )
  })

  check('an expected text past the event limit is cut in expected and whole in check', async () => {
    const long = 'x'.repeat(5000)
    const { runPage, events } = inProcessRun(file, servedPage(0), { timeouts: { assertion: 60 } })
    await runPage(({ page }) => expect(page.getByTestId('saved-task')).toHaveText(long))
    const [failed] = assertions(events())
    assert.equal(failed?.expected?.truncated, true)
    assert.deepEqual(failed?.check, { matcher: 'toHaveText', text: long })
  })

  check('a look served without an id is named by none, even after one with an id', async () => {
    const { runPage, events } = inProcessRun(file, servedPage(1, (look) => look === 2))
    const verdict = await runPage(({ page }) => expect(page.getByTestId('saved-task')).toHaveText('Release checklist'))
    assert.equal(verdict.status, 'passed')
    const [passed] = assertions(events())
    assert.equal(passed?.attempts, 2)
    assert.equal(passed !== undefined && ('observationId' in passed || 'sessionId' in passed), false)
    assert.deepEqual(passed?.check, { matcher: 'toHaveText', text: 'Release checklist' })
  })

  check('a look that failed after one that was served names the one that was served', async () => {
    let looks = 0
    const losing: Responder = () => {
      looks++
      if (looks > 1) return { ok: false, failure: { class: 'session_lost', message: 'The browser is gone.' } }
      return { ok: true, kind: 'observe', observation: observationOf([]), observationId: 'o1', sessionId: session }
    }
    const { runPage, events } = inProcessRun(file, losing)
    const verdict = await runPage(({ page }) => expect(page.getByTestId('saved-task')).toBeVisible())
    assert.equal(verdict.failure?.class, 'session_lost')
    const [failed] = assertions(events())
    assert.deepEqual([failed?.observationId, failed?.sessionId], ['o1', session])
    assert.equal(failed?.actual, null)
    assert.deepEqual(failed?.check, { matcher: 'toBeVisible' })
  })

  check('an assertion whose first look failed names none', async () => {
    const lost: Responder = () => ({ ok: false, failure: { class: 'session_lost', message: 'The browser is gone.' } })
    const { runPage, events } = inProcessRun(file, lost)
    await runPage(({ page }) => expect(page.getByTestId('saved-task')).toBeHidden())
    const [failed] = assertions(events())
    assert.equal(failed !== undefined && 'observationId' in failed, false)
    assert.deepEqual(failed?.check, { matcher: 'toBeHidden' })
  })

  check('beside a locator assertion, value assertions and expect.poll name no look and send no check', async () => {
    const { runPage, events } = inProcessRun(file, servedPage(0))
    const verdict = await runPage(async ({ page }) => {
      await expect(page.getByTestId('saved-task')).toBeVisible()
      expect(2).toBe(2)
      expect.soft('a').toBe('b')
      await expect.poll(() => 3).toBe(3)
    })
    assert.equal(verdict.status, 'failed')
    const found = assertions(events()).map((event) => [event.matcher, event.observationId, event.check, 'judgedBy' in event])
    assert.deepEqual(found, [
      ['toBeVisible', 'o1', { matcher: 'toBeVisible' }, false],
      ['toBe', undefined, undefined, false],
      ['toBe', undefined, undefined, false],
      ['toBe', undefined, undefined, false],
    ])
    for (const event of assertions(events()).slice(1)) assert.equal('observationId' in event || 'check' in event, false)
  })
})

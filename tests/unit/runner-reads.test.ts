import type { RunTime } from '../../src/api/run-time.ts'
import type { CommandResult, Observation, PageCommand } from '../../src/protocol/commands.ts'
import type { ObservedFacts } from '../../src/protocol/look-facts.ts'
import type { ReadRequest } from '../../src/protocol/reads.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { retestChromiumCapabilities, retestFirefoxCapabilities, retestWebKitCapabilities } from '../../src/browser/capabilities.ts'
import { playwrightCapabilities, playwrightElectronCapabilities } from '../../src/driver/playwright/capabilities.ts'
import { inState, readFacts, readRefusal, runRead } from '../../src/runner/reads.ts'
import { observationOf } from '../support/observation.ts'

// Lane D6: the runner's side of a read or a wait, as functions of the looks a fake page answers and a clock that moves
// only when the read waits.

const status = { by: 'testId', value: 'status' } as const

/** A clock that starts at zero and moves only as far as each wait asks. */
function fakeTime(): RunTime & { readonly slept: number[] } {
  let now = 0
  const slept: number[] = []
  return {
    slept,
    now: () => now,
    sleep: (ms) => {
      slept.push(ms)
      now += ms
      return Promise.resolve()
    },
  }
}

/** A page that answers each look with the next answer of the list, and the last one from then on. */
function pageAnswering(answers: readonly CommandResult[]): { readonly looks: PageCommand[]; readonly look: (command: PageCommand) => Promise<CommandResult> } {
  const looks: PageCommand[] = []
  return {
    looks,
    look: (command) => {
      looks.push(command)
      const answer = answers[Math.min(looks.length - 1, answers.length - 1)]
      if (answer === undefined) throw new Error('The fake page has no answer')
      return Promise.resolve(answer)
    },
  }
}

function seen(observation: Observation, facts?: ObservedFacts): CommandResult {
  return { ok: true, kind: 'observe', observation: facts === undefined ? observation : { ...observation, facts } }
}

const none = observationOf([])
const one = (text = 'Saved', visible = true): Observation => observationOf([{ text, visible }])
const three = observationOf([
  { text: 'Milk', visible: true },
  { text: 'Bread', visible: true },
  { text: 'Eggs', visible: true },
])

describe('which driver serves a read', () => {
  test("Retest's own drivers declare none of lane D6's capabilities, so each read and wait is refused with the one error", () => {
    for (const declaration of [retestChromiumCapabilities, retestFirefoxCapabilities, retestWebKitCapabilities]) {
      for (const capability of ['elementReads', 'loadStates', 'referer', 'focus'] as const) assert.equal(declaration.capabilities.has(capability), false, `${declaration.who} ${capability}`)
    }
    const read = readRefusal({ kind: 'element', locator: status, read: { method: 'textContent' } }, retestChromiumCapabilities)
    assert.equal(read?.class, 'unsupported')
    assert.equal(
      read?.message,
      "Not supported: elementReads\nRetest's own Chromium driver cannot read an element for the test: its text, value, attributes, box or state.\nCheck the element with expect(), or run this test with RETEST_DRIVER=playwright.",
    )
    assert.deepEqual(read?.details, { capability: 'elementReads', driver: 'retest', drives: 'chromium', inputSent: false })
    assert.match(readRefusal({ kind: 'waitForURL', url: '**/done', waitUntil: 'load' }, retestChromiumCapabilities)?.message ?? '', /cannot wait for the page's address with page\.waitForURL\(\)\./)
    assert.equal(readRefusal({ kind: 'waitForTimeout', ms: 10 }, retestChromiumCapabilities), undefined, 'a pause needs nothing of a driver')
  })

  test('the Playwright driver serves every read and wait, on every engine and in an Electron app', () => {
    for (const declaration of [playwrightCapabilities('chromium', 'linux'), playwrightCapabilities('firefox', 'linux'), playwrightCapabilities('webkit', 'darwin'), playwrightElectronCapabilities]) {
      for (const request of [{ kind: 'element', locator: status, read: { method: 'count' } }, { kind: 'waitForLoadState', state: 'load' }] as const satisfies readonly ReadRequest[]) {
        assert.equal(readRefusal(request, declaration), undefined, `${declaration.who} ${request.kind}`)
      }
    }
  })

  test('a read asks its look for the one fact it needs, and none for what every look reads', () => {
    assert.deepEqual(readFacts({ method: 'getAttribute', name: 'href' }), { attribute: 'href' })
    assert.deepEqual(readFacts({ method: 'allTextContents' }), { texts: true })
    assert.deepEqual(readFacts({ method: 'boundingBox' }), { box: true })
    for (const method of ['count', 'isVisible', 'isEnabled', 'isChecked'] as const) assert.equal(readFacts({ method }), undefined, method)
  })
})

describe('a read that waits for one element', () => {
  test('looks until exactly one matches, then answers from that look', async () => {
    const time = fakeTime()
    const page = pageAnswering([seen(none), seen(none), seen(one(), { textContent: 'Saved ' })])
    const answer = await runRead({ kind: 'element', locator: status, read: { method: 'textContent' } }, 1000, { look: page.look, time })
    assert.deepEqual(answer, { ok: true, value: 'Saved ' })
    assert.equal(page.looks.length, 3)
    assert.deepEqual(page.looks[0], { kind: 'observe', locator: status, facts: { textContent: true } })
  })

  test('fails at once on several matches, having read none of them', async () => {
    const page = pageAnswering([seen(three)])
    const answer = await runRead({ kind: 'element', locator: { by: 'role', role: 'listitem' }, read: { method: 'textContent' } }, 1000, { look: page.look, time: fakeTime() })
    assert.deepEqual(answer, {
      ok: false,
      failure: { class: 'ambiguous', message: "getByRole('listitem').textContent() needs exactly one element, and getByRole('listitem') matches 3. Retest read none of them.", details: { count: 3 } },
    })
    assert.equal(page.looks.length, 1)
  })

  test('fails as not found once its time is up, naming the step that kept nothing', async () => {
    const empty = { ...none, emptyStep: { step: 0, matched: 0 } }
    const page = pageAnswering([seen(empty)])
    const answer = await runRead({ kind: 'element', locator: { by: 'testId', value: 'list' }, read: { method: 'innerText' } }, 300, { look: page.look, time: fakeTime() })
    assert.equal(answer.ok, false)
    assert.ok(!answer.ok)
    assert.equal(answer.failure.class, 'not_found')
    assert.match(answer.failure.message, /^getByTestId\('list'\)\.innerText\(\) found no element within 300 ms\./)
    assert.deepEqual(answer.failure.details, { waitedMs: 300 })
  })

  test('a last look the time cut short keeps what the looks before it saw', async () => {
    const cut: CommandResult = { ok: false, failure: { class: 'timeout', message: "The page did not answer within 1 ms while Retest tried to read getByTestId('status').", details: { inputSent: false } } }
    const page = pageAnswering([seen(none), seen(none), seen(none), seen(none), cut])
    const answer = await runRead({ kind: 'element', locator: status, read: { method: 'textContent' } }, 300, { look: page.look, time: fakeTime() })
    assert.ok(!answer.ok)
    assert.equal(answer.failure.class, 'not_found')
    assert.equal(answer.failure.message, "getByTestId('status').textContent() found no element within 300 ms.")
    const waiting = pageAnswering([seen(one()), seen(one()), seen(one()), seen(one()), cut])
    const waited = await runRead({ kind: 'waitFor', locator: status, state: 'detached' }, 300, { look: waiting.look, time: fakeTime() })
    assert.ok(!waited.ok)
    assert.equal(waited.failure.message, "getByTestId('status').waitFor({ state: 'detached' }) ran out of its 300 ms: its element is still there.")
  })

  test('R1: a withheld value fails the read by name, saying why, and gives nothing', async () => {
    for (const [why, words] of [['password', 'a password field, which may hold a secret'], ['secret', 'a field Retest typed a secret into']] as const) {
      const page = pageAnswering([seen(one(''), { withheld: why })])
      const answer = await runRead({ kind: 'element', locator: status, read: { method: 'inputValue' } }, 500, { look: page.look, time: fakeTime() })
      assert.deepEqual(answer, {
        ok: false,
        failure: {
          class: 'usage',
          message: `Refused: R1 secret-stays-out\ngetByTestId('status').inputValue() does not read ${words}.\nCheck what the page shows instead, such as a message beside the field.`,
          details: { withheld: why, rule: 'R1' },
        },
      })
    }
  })

  test('an element that cannot give the read fails as usage: no HTML element, no field, nothing to tick', async () => {
    const cases = [
      [{ method: 'innerText' }, { innerText: null }, /its element is not an HTML element, so it has no innerText\.$/],
      [{ method: 'inputValue' }, { inputValue: null }, /its element is not an <input>, a <textarea> or a <select>, nor the label of one\.$/],
      [{ method: 'isChecked' }, undefined, /its element is not a checkbox, a radio button or an element with a checkable role\.$/],
    ] as const
    for (const [read, facts, words] of cases) {
      const page = pageAnswering([seen(one(), facts)])
      const answer = await runRead({ kind: 'element', locator: status, read }, 500, { look: page.look, time: fakeTime() })
      assert.ok(!answer.ok, read.method)
      assert.equal(answer.failure.class, 'usage', read.method)
      assert.match(answer.failure.message, words, read.method)
    }
  })

  test('a box the page took away between the look and its measure is looked for again', async () => {
    const box = { x: 10, y: 20, width: 100, height: 50 }
    const page = pageAnswering([seen(one()), seen(one(), { box })])
    const answer = await runRead({ kind: 'element', locator: status, read: { method: 'boundingBox' } }, 1000, { look: page.look, time: fakeTime() })
    assert.deepEqual(answer, { ok: true, value: box })
    assert.equal(page.looks.length, 2)
  })

  test("enabled and checked come from every look's own facts", async () => {
    const off = pageAnswering([seen(observationOf([{ text: 'Off', visible: true }], null, { enabled: false, checked: true }))])
    assert.deepEqual(await runRead({ kind: 'element', locator: status, read: { method: 'isEnabled' } }, 500, { look: off.look, time: fakeTime() }), { ok: true, value: false })
    assert.deepEqual(await runRead({ kind: 'element', locator: status, read: { method: 'isChecked' } }, 500, { look: off.look, time: fakeTime() }), { ok: true, value: true })
  })
})

describe('a read of the page as it is now', () => {
  test('count, isVisible and allTextContents look once and do not wait', async () => {
    const page = pageAnswering([seen(none)])
    const context = { look: page.look, time: fakeTime() }
    assert.deepEqual(await runRead({ kind: 'element', locator: status, read: { method: 'count' } }, 500, context), { ok: true, value: 0 })
    assert.deepEqual(await runRead({ kind: 'element', locator: status, read: { method: 'isVisible' } }, 500, context), { ok: true, value: false })
    assert.equal(page.looks.length, 2)
    const listed = pageAnswering([seen(three, { texts: ['Milk', 'Bread', 'Eggs'] })])
    assert.deepEqual(await runRead({ kind: 'element', locator: status, read: { method: 'allTextContents' } }, 500, { look: listed.look, time: fakeTime() }), { ok: true, value: ['Milk', 'Bread', 'Eggs'] })
    assert.deepEqual(listed.looks, [{ kind: 'observe', locator: status, facts: { texts: true } }])
  })

  test('isVisible on several matches fails, as Playwright strict reads do', async () => {
    const page = pageAnswering([seen(three)])
    const answer = await runRead({ kind: 'element', locator: status, read: { method: 'isVisible' } }, 500, { look: page.look, time: fakeTime() })
    assert.equal(answer.ok ? undefined : answer.failure.class, 'ambiguous')
  })
})

describe('the waits', () => {
  test('locator.waitFor() reads each state as Playwright names it', () => {
    const table = [
      ['attached', none, false],
      ['attached', one('x', false), true],
      ['detached', none, true],
      ['detached', one(), false],
      ['visible', one('x', false), false],
      ['visible', one(), true],
      ['hidden', none, true],
      ['hidden', one('x', false), true],
      ['hidden', one(), false],
    ] as const
    for (const [state, observation, expected] of table) assert.equal(inState(state, observation), expected, `${state} on ${observation.count}`)
  })

  test('locator.waitFor() looks until the state holds, and fails as a timeout saying how the element stood', async () => {
    const appears = pageAnswering([seen(none), seen(one('x', false)), seen(one())])
    assert.deepEqual(await runRead({ kind: 'waitFor', locator: status, state: 'visible' }, 1000, { look: appears.look, time: fakeTime() }), { ok: true, value: null })
    assert.equal(appears.looks.length, 3)
    const stays = pageAnswering([seen(one())])
    const answer = await runRead({ kind: 'waitFor', locator: status, state: 'hidden' }, 300, { look: stays.look, time: fakeTime() })
    assert.deepEqual(answer, {
      ok: false,
      failure: { class: 'timeout', message: "getByTestId('status').waitFor({ state: 'hidden' }) ran out of its 300 ms: its element is still visible.", details: { state: 'hidden', waitedMs: 300 } },
    })
  })

  test('page.waitForURL() matches the address as the test may see it, by Playwright rules, then waits for the load state', async () => {
    const at = (url: string): CommandResult => ({ ok: true, kind: 'observePage', observation: { url, title: 'Page' }, baseUrl: 'http://127.0.0.1:4173/' })
    const looks: PageCommand[] = []
    const answers = [at('http://127.0.0.1:4173/edit'), at('http://127.0.0.1:4173/reset?token={{token}}'), { ok: true, kind: 'observeLoadState' } as const]
    const look = (command: PageCommand): Promise<CommandResult> => {
      looks.push(command)
      return Promise.resolve(answers[looks.length - 1] ?? at('http://127.0.0.1:4173/edit'))
    }
    const answer = await runRead({ kind: 'waitForURL', url: '/reset?token=*', waitUntil: 'networkidle' }, 1000, { look, time: fakeTime() })
    assert.deepEqual(answer, { ok: true, value: null })
    assert.deepEqual(looks.map((command) => command.kind), ['observePage', 'observePage', 'observeLoadState'])
    assert.deepEqual(looks[2], { kind: 'observeLoadState', state: 'networkidle' })
  })

  test('page.waitForURL() that never matches fails as a timeout naming where the page is', async () => {
    const page = pageAnswering([{ ok: true, kind: 'observePage', observation: { url: 'http://127.0.0.1:4173/edit', title: 'Edit' } }])
    const answer = await runRead({ kind: 'waitForURL', url: { pattern: 'done$', flags: '' }, waitUntil: 'load' }, 200, { look: page.look, time: fakeTime() })
    assert.ok(!answer.ok)
    assert.equal(answer.failure.class, 'timeout')
    assert.equal(answer.failure.message, 'page.waitForURL(/done$/) ran out of its 200 ms: the page is at "http://127.0.0.1:4173/edit".')
  })

  test('page.waitForLoadState() is one wait the driver keeps, and page.waitForTimeout() a pause the runner keeps', async () => {
    const page = pageAnswering([{ ok: true, kind: 'observeLoadState' }])
    const time = fakeTime()
    assert.deepEqual(await runRead({ kind: 'waitForLoadState', state: 'domcontentloaded' }, 500, { look: page.look, time }), { ok: true, value: null })
    assert.deepEqual(page.looks, [{ kind: 'observeLoadState', state: 'domcontentloaded' }])
    assert.deepEqual(await runRead({ kind: 'waitForTimeout', ms: 250 }, 250, { look: page.look, time }), { ok: true, value: null })
    assert.deepEqual(time.slept, [250])
  })
})

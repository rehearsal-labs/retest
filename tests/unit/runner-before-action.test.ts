import type { BrowserCommand } from '../../src/browser/contract.ts'
import type { LookingPage } from '../../src/runner/before-action.ts'
import type { CommandResult, Observation, PageCommand } from '../../src/protocol/commands.ts'
import type { Failure } from '../../src/protocol/failures.ts'
import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { Deadline } from '../../src/protocol/deadline.ts'
import { actionPhrase, awaitDocument, heldElements, inWholeTime, isStale, judgeLook, lookBeforeAction, sendAction, sendLooked, stillOpening, toldInput } from '../../src/runner/before-action.ts'

// Lane C2: the runner's look before an action, on a page whose driver leaves it the look. The fake page answers each
// look from a script of observations, and records every command it was sent.

const save: LocatorRecipe = { by: 'testId', value: 'save' }
const field: LocatorRecipe = { by: 'testId', value: 'field' }

function seen(count: number, single: Partial<Observation> = {}): Observation {
  const one = count === 1
  return {
    count,
    visible: one ? (single.visible ?? true) : null,
    text: one ? 'Save' : null,
    value: null,
    checked: null,
    enabled: one ? (single.enabled ?? true) : null,
    items: Array.from({ length: count }, () => ({ text: 'Save', visible: true })),
    itemsTruncated: false,
    ...(single.emptyStep === undefined ? {} : { emptyStep: single.emptyStep }),
  }
}

type FakePage = LookingPage & { readonly sent: PageCommand[] }

// A page that answers its looks in turn, the last again once the list runs out, or each by a function of the command,
// and says a document is on its way while `opening` says so.
function fakePage(looks: readonly (Observation | CommandResult)[] | ((command: PageCommand) => Observation), options: { runnerLooks?: boolean; opening?: () => boolean } = {}): FakePage {
  const sent: PageCommand[] = []
  let index = 0
  const page: FakePage = {
    sent,
    ...(options.runnerLooks === false ? {} : { runnerLooks: true as const }),
    ...(options.opening === undefined ? {} : { openingDocument: options.opening }),
    execute: async (command) => {
      sent.push(command)
      const next = typeof looks === 'function' ? looks(command) : looks[Math.min(index, looks.length - 1)]
      index += 1
      if (next === undefined) throw new Error('the fake page has no look to give')
      return 'ok' in next ? next : { ok: true, kind: 'observe', observation: next }
    },
  }
  return page
}

function look(page: LookingPage, command: PageCommand, budgetMs = 400, touch = false): ReturnType<typeof lookBeforeAction> {
  return lookBeforeAction({ page, command, deadline: new Deadline(budgetMs), signal: new AbortController().signal, touch })
}

describe('the look before an action', () => {
  test('passes at once on one match, having sent nothing but one look', async () => {
    const page = fakePage([seen(1)])
    assert.deepEqual(await look(page, { kind: 'click', locator: save }), { ok: true, looked: true })
    assert.deepEqual(page.sent, [{ kind: 'observe', locator: save }])
  })

  test('refuses several matches at once as ambiguous, in the words the drivers gave', async () => {
    const page = fakePage([seen(3)])
    assert.deepEqual(await look(page, { kind: 'click', locator: save }), {
      ok: false,
      failure: { class: 'ambiguous', message: "Could not click getByTestId('save'): it matches 3 elements, and a locator must match exactly one. Retest did not click any of them.", details: { count: 3 } },
    })
    assert.equal(page.sent.length, 1, 'one look, and no more')
  })

  test('looks again until one element matches, within the time', async () => {
    const page = fakePage([seen(0), seen(0), seen(1)])
    assert.deepEqual(await look(page, { kind: 'fill', locator: field, value: 'Ada' }), { ok: true, looked: true })
    assert.equal(page.sent.length, 3)
  })

  test('fails as not found once the time is up, naming the step that kept nothing', async () => {
    const page = fakePage([seen(0, { emptyStep: { step: 0, matched: 0 } })])
    const startedAt = performance.now()
    const looked = await look(page, { kind: 'hover', locator: save }, 150)
    assert.ok(performance.now() - startedAt >= 140, 'it looked for the whole time')
    assert.equal(looked.ok, false)
    assert.equal(looked.ok ? undefined : looked.failure.class, 'not_found')
    assert.match(looked.ok ? '' : looked.failure.message, /^Could not hover getByTestId\('save'\): no element matched within 150 ms\./)
    assert.deepEqual(looked.ok ? undefined : looked.failure.details, { waitedMs: 150 })
  })

  test("names the action in place of the look in a look's failure, as the page named it before", async () => {
    const held: CommandResult = { ok: false, failure: { class: 'not_actionable', message: "Retest could not read getByTestId('save'): the confirm dialog the test was given still holds the page. Answer it first with dialog.accept() or dialog.dismiss().", details: { dialog: 'confirm', inputSent: false } } }
    const looked = await look(fakePage([held]), { kind: 'click', locator: save })
    assert.equal(looked.ok ? undefined : looked.failure.message, "Retest could not click getByTestId('save'): the confirm dialog the test was given still holds the page. Answer it first with dialog.accept() or dialog.dismiss().")
    assert.deepEqual(looked.ok ? undefined : looked.failure.details, { dialog: 'confirm', inputSent: false })
  })

  test('a last look the time cuts short keeps what the looks before it saw', async () => {
    const late: CommandResult = { ok: false, failure: { class: 'timeout', message: "The page did not answer within 1 ms while Retest tried to read getByTestId('field').", details: { inputSent: false } } }
    let looks = 0
    const page = fakePage(() => {
      looks += 1
      return seen(1, { visible: false })
    })
    const startedAt = performance.now()
    const slow: LookingPage = { ...page, execute: async (command, timeoutMs, signal) => (performance.now() - startedAt >= 100 ? late : page.execute(command, timeoutMs, signal)) }
    const looked = await look(slow, { kind: 'press', locator: field, key: 'Enter' }, 120)
    assert.ok(looks > 0)
    assert.equal(looked.ok ? undefined : looked.failure.class, 'not_actionable')
    assert.equal(looked.ok ? undefined : looked.failure.details?.['rule'], 'R7')
  })

  // Lane G1 (this file on Windows): a look handed what was left of the time can answer that its time ran out a moment
  // before the action's own time is up, where timers are coarse. It keeps what the looks before it saw, and the answer
  // waits for the action's whole time.
  test("a look whose own time runs out before the action's keeps what the looks before it saw, once the whole time is up", async () => {
    const late: CommandResult = { ok: false, failure: { class: 'timeout', message: "The page did not answer within 1 ms while Retest tried to read getByTestId('field').", details: { inputSent: false } } }
    const page = fakePage(() => seen(1, { visible: false }))
    const startedAt = performance.now()
    const early: LookingPage = { ...page, execute: async (command, timeoutMs, signal) => (performance.now() - startedAt >= 60 ? late : page.execute(command, timeoutMs, signal)) }
    const looked = await look(early, { kind: 'press', locator: field, key: 'Enter' }, 200) // the look's own time runs out well within the action's
    assert.equal(looked.ok ? undefined : looked.failure.class, 'not_actionable')
    assert.ok(performance.now() - startedAt >= 199, 'answered once the whole time was up')
  })

  test("gives a look's own failure back as it is, and sends nothing after it", async () => {
    const refused: CommandResult = { ok: false, failure: { class: 'usage', message: 'The page cannot read this CSS selector.' } }
    const page = fakePage([refused])
    assert.deepEqual(await look(page, { kind: 'click', locator: save }), refused)
    assert.equal(page.sent.length, 1)
  })

  test('names a drag end that matches several, or none, as the drivers did', async () => {
    const card: LocatorRecipe = { by: 'testId', value: 'card' }
    const column: LocatorRecipe = { by: 'testId', value: 'column' }
    const many = fakePage([seen(1), seen(2)])
    assert.deepEqual(await look(many, { kind: 'dragTo', locator: card, target: column }), {
      ok: false,
      failure: { class: 'ambiguous', message: "Could not drag getByTestId('card') to getByTestId('column'): getByTestId('column') matches 2 elements, and a locator must match exactly one. Retest did not drag.", details: { element: 'target', count: 2 } },
    })
    const none = fakePage((command) => (command.kind === 'observe' && command.locator === card ? seen(0) : seen(1)))
    const missing = await look(none, { kind: 'dragTo', locator: card, target: column }, 100)
    assert.deepEqual(missing, {
      ok: false,
      failure: { class: 'not_found', message: "Could not drag getByTestId('card') to getByTestId('column'): no element matched getByTestId('card') within 100 ms.", details: { element: 'source', waitedMs: 100 } },
    })
  })

  // R7: a key needs an element a person could reach.
  test('R7: holds a key until its element is visible and enabled, and fails naming the check with the rule once the time is up', async () => {
    const hidden = fakePage([seen(1, { visible: false })])
    assert.deepEqual(await look(hidden, { kind: 'press', locator: field, key: 'Enter' }, 120), {
      ok: false,
      failure: { class: 'not_actionable', message: "Refused: R7 real-input\nCould not press Enter on getByTestId('field') within 120 ms: it is not visible.\nWait until a person can see the element, or act on one they can see.", details: { check: 'visible', covering: null, waitedMs: 120, rule: 'R7' } },
    })
    const disabled = fakePage([seen(1, { enabled: false })])
    assert.deepEqual(await look(disabled, { kind: 'press', locator: field, key: 'Enter' }, 120), {
      ok: false,
      failure: { class: 'not_actionable', message: "Refused: R7 real-input\nCould not press Enter on getByTestId('field') within 120 ms: it is disabled.\nWait until the element is enabled, or check why the page keeps it disabled.", details: { check: 'enabled', covering: null, waitedMs: 120, rule: 'R7' } },
    })
    const later = fakePage([seen(1, { enabled: false }), seen(1)])
    assert.deepEqual(await look(later, { kind: 'press', locator: field, key: 'Enter' }), { ok: true, looked: true })
  })

  test('passes an action that names no element, and a page that looks for itself, without a look', async () => {
    const page = fakePage([seen(2)])
    assert.deepEqual(await look(page, { kind: 'press', key: 'Enter' }), { ok: true, looked: false })
    assert.deepEqual(await look(page, { kind: 'goto', url: '/' }), { ok: true, looked: false })
    const own = fakePage([seen(2)], { runnerLooks: false })
    assert.deepEqual(await look(own, { kind: 'click', locator: save }), { ok: true, looked: false })
    assert.deepEqual([...page.sent, ...own.sent], [])
  })

  test('sends no look while a document is on its way, and looks once it has arrived (C-054)', async () => {
    let opening = true
    const page = fakePage([seen(1)], { opening: () => opening })
    setTimeout(() => {
      opening = false
    }, 80)
    const startedAt = performance.now()
    assert.deepEqual(await look(page, { kind: 'click', locator: save }, 1000), { ok: true, looked: true })
    assert.ok(performance.now() - startedAt >= 70, 'it waited for the document')
    assert.equal(page.sent.length, 1)
  })

  test('a click on a page that emulates a touch screen is named as the tap it is (R7)', async () => {
    const page = fakePage([seen(2)])
    const looked = await look(page, { kind: 'click', locator: save }, 400, true)
    assert.match(looked.ok ? '' : looked.failure.message, /^Could not tap getByTestId\('save'\): .* Retest did not tap any of them\.$/)
  })
})

describe('what the look holds', () => {
  test('every action that names an element, and both ends of a drag', () => {
    assert.deepEqual(heldElements({ kind: 'select', locator: field, choices: [{ label: 'Red' }] }), [{ recipe: field }])
    assert.deepEqual(heldElements({ kind: 'scroll', x: 0, y: 100 }), [])
    assert.deepEqual(heldElements({ kind: 'setChooserFiles', chooser: 'chooser-1', files: [] }), [])
  })

  test("each action's phrase as the drivers worded it", () => {
    assert.equal(actionPhrase({ kind: 'select', locator: field, choices: [{ label: 'Red' }, { label: 'Blue' }], multiple: true }, false).described, "select ['Red', 'Blue'] in getByTestId('field')")
    assert.equal(actionPhrase({ kind: 'setInputFiles', locator: field, files: [] }, false).described, "set the files of getByTestId('field')")
    assert.equal(actionPhrase({ kind: 'press', locator: field, key: 'Shift+Tab' }, false).verb, 'press Shift+Tab on')
  })

  test('a judgement is a pure function of the look', () => {
    const command: PageCommand = { kind: 'check', locator: field }
    const phrase = actionPhrase(command, false)
    assert.equal(judgeLook({ command, phrase, held: [{ recipe: field }], observations: [seen(1, { enabled: false })], waitedMs: 10 }).kind, 'ready', 'R7 asks this of a key alone')
    assert.equal(judgeLook({ command, phrase, held: [{ recipe: field }], observations: [seen(0)], waitedMs: 10 }).kind, 'waiting')
  })
})

describe('the hold while a document is on its way', () => {
  test('ends when the time does, so the look is sent and says the page was still opening', async () => {
    const startedAt = performance.now()
    assert.equal(await awaitDocument({ openingDocument: () => true }, new Deadline(60), undefined), true)
    const tookMs = performance.now() - startedAt
    assert.ok(tookMs >= 55 && tookMs < 1000, `the hold took ${Math.round(tookMs)} ms`)
  })

  test('an action whose look the page held until its time ran out is refused in the drivers\' words, with its whole time and nothing sent', async () => {
    const unread: Failure = { class: 'timeout', message: "Could not read getByTestId('field') within 1 ms: the page was still opening http://127.0.0.1:5/next, so Retest read nothing.", details: { check: 'navigation', url: 'http://127.0.0.1:5/next', waitedMs: 1 } }
    const page = fakePage([{ ok: false, failure: unread }], { opening: () => true })
    assert.deepEqual(await look(page, { kind: 'fill', locator: field, value: 'Ada' }, 80), {
      ok: false,
      failure: {
        class: 'not_actionable',
        message: "Could not fill getByTestId('field') within 80 ms: the page was still opening http://127.0.0.1:5/next, and Retest does not fill in a document about to be replaced.",
        details: { check: 'navigation', url: 'http://127.0.0.1:5/next', waitedMs: 80 },
      },
    })
    assert.equal(page.sent.length, 1, 'the one look the hold ended with, and no action')
    const upload: PageCommand = { kind: 'setInputFiles', locator: field, files: [] }
    assert.match(stillOpening(unread, { command: upload, phrase: actionPhrase(upload, false), touch: false, waitedMs: 80 })?.message ?? '', /, and Retest gives no files in a document about to be replaced\.$/)
    const tap: PageCommand = { kind: 'click', locator: save }
    assert.match(stillOpening(unread, { command: tap, phrase: actionPhrase(tap, true), touch: true, waitedMs: 80 })?.message ?? '', /^Could not tap getByTestId\('save'\) within 80 ms: .*, and Retest does not tap in a document/)
    assert.equal(stillOpening({ class: 'timeout', message: 'slow' }, { command: tap, phrase: actionPhrase(tap, false), touch: false, waitedMs: 80 }), undefined)
  })

  test('ends at once on a page that does not tell, and when its signal fires', async () => {
    const startedAt = performance.now()
    assert.equal(await awaitDocument({}, new Deadline(5000), undefined), false)
    const stop = new AbortController()
    stop.abort()
    await awaitDocument({ openingDocument: () => true }, new Deadline(5000), stop.signal)
    assert.ok(performance.now() - startedAt < 500)
  })
})

describe("the action's whole time in the page's answer", () => {
  test('a failure that names the time the page was handed names the whole time instead', () => {
    const handed: CommandResult = { ok: false, failure: { class: 'not_actionable', message: "Could not press Enter on getByTestId('plain') within 296 ms: it did not keep the keyboard focus.", details: { check: 'focused', covering: null, waitedMs: 296 } } }
    assert.deepEqual(inWholeTime(handed, 296, 300), {
      ok: false,
      failure: { class: 'not_actionable', message: "Could not press Enter on getByTestId('plain') within 300 ms: it did not keep the keyboard focus.", details: { check: 'focused', covering: null, waitedMs: 300 } },
    })
    const other: CommandResult = { ok: false, failure: { class: 'outcome_unknown', message: 'The browser was lost.' } }
    assert.equal(inWholeTime(other, 296, 300), other)
    const done: CommandResult = { ok: true, kind: 'click' }
    assert.equal(inWholeTime(done, 296, 300), done)
  })

  test('an action sent as the runner sends it is looked before, and goes with what is left of its time', async () => {
    const handed: number[] = []
    const page: LookingPage = {
      runnerLooks: true,
      execute: async (command, timeoutMs) => {
        if (command.kind === 'observe') return { ok: true, kind: 'observe', observation: seen(1) }
        handed.push(timeoutMs)
        return { ok: false, failure: { class: 'timeout', message: `The page did not answer within ${timeoutMs} ms while Retest tried to click getByTestId('save').`, details: { inputSent: false } } }
      },
    }
    const result = await sendAction(page, { kind: 'click', locator: save }, 300)
    assert.equal(handed.length, 1)
    assert.ok((handed[0] ?? 0) <= 300)
    assert.equal(result.ok ? undefined : result.failure.message, "The page did not answer within 300 ms while Retest tried to click getByTestId('save').")
  })
})

// A page whose looks come from one script and whose actions are answered from another, each the last again once its
// script runs out. `sent` holds every command, `acted` the actions alone.
function changingPage(looks: readonly Observation[], answers: readonly CommandResult[]): FakePage & { readonly acted: PageCommand[] } {
  const sent: PageCommand[] = []
  const acted: PageCommand[] = []
  let looked = 0
  let answered = 0
  return {
    sent,
    acted,
    runnerLooks: true,
    execute: async (command) => {
      sent.push(command)
      if (command.kind === 'observe') {
        const observation = looks[Math.min(looked, looks.length - 1)]
        looked += 1
        if (observation === undefined) throw new Error('the fake page has no look to give')
        return { ok: true, kind: 'observe', observation }
      }
      acted.push(command)
      const answer = answers[Math.min(answered, answers.length - 1)]
      answered += 1
      if (answer === undefined) throw new Error('the fake page has no answer to give')
      return answer
    },
  }
}

const stale = (count: number): CommandResult => ({ ok: false, failure: { class: 'not_actionable', message: `getByTestId('save') matched ${count} elements as Retest came to act …`, details: { stale: true, count, inputSent: false } } })

describe('an element that changed after the look (stale, lane C2)', () => {
  test('a stale answer with nothing sent is one; the same class with input sent, or with no stale fact, is not', () => {
    assert.equal(isStale(stale(2)), true)
    assert.equal(isStale({ ok: false, failure: { class: 'not_actionable', message: 'covered', details: { inputSent: false } } }), false)
    assert.equal(isStale({ ok: false, failure: { class: 'not_actionable', message: '…', details: { stale: true, inputSent: true } } }), false)
    assert.equal(isStale({ ok: true, kind: 'click' }), false)
  })

  test('the runner looks again and sends again when the page changed between its look and the hand-over', async () => {
    const page = changingPage([seen(1)], [stale(0), { ok: true, kind: 'click' }])
    const result = await sendAction(page, { kind: 'click', locator: save }, 400)
    assert.deepEqual(result, { ok: true, kind: 'click' })
    assert.equal(page.acted.length, 2, 'sent twice')
    assert.equal(page.sent.filter((command) => command.kind === 'observe').length, 2, 'looked before each send')
  })

  test('the look after a stale answer words what it found: several elements fail at once as ambiguous, and nothing more is sent', async () => {
    const page = changingPage([seen(1), seen(2)], [stale(2)])
    const result = await sendAction(page, { kind: 'click', locator: save }, 400)
    assert.equal(result.ok ? undefined : result.failure.class, 'ambiguous')
    assert.equal(result.ok ? undefined : result.failure.message, "Could not click getByTestId('save'): it matches 2 elements, and a locator must match exactly one. Retest did not click any of them.")
    assert.equal(page.acted.length, 1)
  })

  test('an element that changes at every hand-over until the time runs out fails as a timeout naming the action, with nothing sent', async () => {
    const page = changingPage([seen(1)], [stale(0)])
    const deadline = new Deadline(150)
    const result = await sendLooked({ page, command: { kind: 'click', locator: save }, deadline, signal: new AbortController().signal, touch: false }, (ms) => page.execute({ kind: 'click', locator: save }, ms))
    assert.equal(result.ok ? undefined : result.failure.class, 'timeout')
    assert.match(result.ok ? '' : result.failure.message, /^Could not click getByTestId\('save'\) within 150 ms: the element changed each time Retest came to act, so Retest sent nothing\.$/)
    assert.deepEqual(result.ok ? undefined : result.failure.details, { inputSent: false, waitedMs: 150 })
  })

  // A page waits out the time it was handed, which is what was left rounded down to a whole millisecond: the runner
  // waits the rest, so the action never answers before its own time (conformance A10 and A11 gave up at 499 of 500 ms).
  test("a page that answers out of time before the action's time is up is answered only once that time is up", async (t) => {
    const outOfTime: CommandResult = { ok: false, failure: { class: 'timeout', message: "Could not click getByTestId('save') within 59 ms: it is disabled.", details: { inputSent: false, waitedMs: 59 } } }
    const stillHidden: CommandResult = { ok: false, failure: { class: 'not_actionable', message: "Could not click getByTestId('save') within 59 ms: it is not visible.", details: { check: 'visible', waitedMs: 59, inputSent: false } } }
    for (const answer of [outOfTime, stillHidden]) {
      await t.test(answer.ok ? '' : answer.failure.class, async () => {
        const page = changingPage([seen(1)], [answer])
        const deadline = new Deadline(60) // a page that answers at once, well within the time
        const result = await sendLooked({ page, command: { kind: 'click', locator: save }, deadline, signal: new AbortController().signal, touch: false }, (ms) => page.execute({ kind: 'click', locator: save }, ms))
        assert.equal(result.ok ? undefined : result.failure.class, answer.ok ? undefined : answer.failure.class)
        assert.equal(deadline.reached, true, 'the answer waited for the whole time')
      })
    }
  })

  test('a stale answer once the signal fired is given back as it is, and the runner looks no more', async () => {
    const page = changingPage([seen(1)], [stale(0)])
    const stop = new AbortController()
    stop.abort()
    const result = await sendLooked({ page, command: { kind: 'click', locator: save }, deadline: new Deadline(400), signal: stop.signal, touch: false }, (ms) => page.execute({ kind: 'click', locator: save }, ms))
    assert.deepEqual(result, stale(0))
    assert.equal(page.sent.filter((command) => command.kind === 'observe').length, 0)
  })
})

// Review finding 7: on a page that offers element identity, the look at the action's own element is keyed, and the
// action is pinned to the key of the element the runner judged. The fake page gives each keyed look the next key, and
// answers each pinned action from a script.
function identityPage(answers: readonly CommandResult[], looks: readonly Observation[] = [seen(1)]): LookingPage & { readonly keyedLooks: LocatorRecipe[]; readonly pinned: (readonly [BrowserCommand['kind'], string])[]; readonly unpinned: PageCommand[] } {
  const keyedLooks: LocatorRecipe[] = []
  const pinned: (readonly [BrowserCommand['kind'], string])[] = []
  const unpinned: PageCommand[] = []
  let answered = 0
  return {
    keyedLooks,
    pinned,
    unpinned,
    runnerLooks: true,
    lookToAct: async (recipe) => {
      keyedLooks.push(recipe)
      const observation = looks[Math.min(keyedLooks.length - 1, looks.length - 1)] ?? seen(1)
      return { result: { ok: true, kind: 'observe', observation }, keys: observation.count === 1 ? [`k${keyedLooks.length}`] : [] }
    },
    execute: async (command) => {
      unpinned.push(command)
      return command.kind === 'observe' ? { ok: true, kind: 'observe', observation: seen(1) } : { ok: true, kind: 'click' }
    },
    dispatchTo: async (command, key) => {
      pinned.push([command.kind, key])
      const answer = answers[Math.min(answered, answers.length - 1)]
      answered += 1
      if (answer === undefined) throw new Error('the fake page has no answer to give')
      return { result: answer, input: answer.ok ? 'sent' : 'not_sent' }
    },
  }
}

const moved: CommandResult = { ok: false, failure: { class: 'not_actionable', message: "Could not click getByTestId('save'): it finds another element than the one Retest was asked to act on, which the page moved or replaced, and Retest sent nothing to it.", details: { refused: 'moved', inputSent: false } } }

describe('the element the runner judged is the element the action reaches (review finding 7)', () => {
  test('the look is keyed, and the action goes pinned to the key of the element the look judged', async () => {
    const page = identityPage([{ ok: true, kind: 'click' }])
    assert.deepEqual(await sendAction(page, { kind: 'click', locator: save }, 400), { ok: true, kind: 'click' })
    assert.deepEqual(page.keyedLooks, [save])
    assert.deepEqual(page.pinned, [['click', 'k1']])
    assert.deepEqual(page.unpinned, [], 'nothing went unpinned')
  })

  test('an action whose element the page replaced after the look is looked at again, and pinned to what that look found', async () => {
    const page = identityPage([moved, { ok: true, kind: 'click' }])
    assert.deepEqual(await sendAction(page, { kind: 'click', locator: save }, 400), { ok: true, kind: 'click' })
    assert.deepEqual(page.pinned, [['click', 'k1'], ['click', 'k2']])
  })

  test("a drag is pinned to its source, and its target is looked at as before", async () => {
    const target: LocatorRecipe = { by: 'testId', value: 'column' }
    const page = identityPage([{ ok: true, kind: 'dragTo', through: 'mouse' }])
    assert.deepEqual(await sendAction(page, { kind: 'dragTo', locator: save, target }, 400), { ok: true, kind: 'dragTo', through: 'mouse' })
    assert.deepEqual(page.keyedLooks, [save])
    assert.deepEqual(page.unpinned, [{ kind: 'observe', locator: target }])
    assert.deepEqual(page.pinned, [['dragTo', 'k1']])
  })

  test('a stale or moved answer after the page heard Retest focus the element is final: the runner neither looks nor sends again', async () => {
    const focused: CommandResult = { ok: false, failure: { class: 'not_actionable', message: '… The page heard Retest focus the element once.', details: { refused: 'moved', inputSent: false, focusSent: true } } }
    assert.equal(isStale(moved), true)
    assert.equal(isStale(focused), false)
    assert.equal(isStale({ ok: false, failure: { class: 'not_actionable', message: '…', details: { stale: true, count: 2, inputSent: false, focusSent: true } } }), false)
    const page = identityPage([focused])
    const result = await sendAction(page, { kind: 'fill', locator: field, value: 'Ada' }, 400)
    assert.deepEqual(result, focused)
    assert.deepEqual(page.pinned, [['fill', 'k1']], 'sent once')
    assert.deepEqual(page.keyedLooks, [field], 'looked once')
  })
})

describe('the action as the runner tells the page to send it (R7, lane C2)', () => {
  const looking = { runnerLooks: true as const }
  test('on a touch screen a click is a tap, and a check or an uncheck taps', () => {
    assert.deepEqual(toldInput(looking, { kind: 'click', locator: save }, true), { kind: 'tap', locator: save })
    assert.deepEqual(toldInput(looking, { kind: 'check', locator: save }, true), { kind: 'check', locator: save, tap: true })
    assert.deepEqual(toldInput(looking, { kind: 'uncheck', locator: save }, true), { kind: 'uncheck', locator: save, tap: true })
  })

  test('without a touch screen, or on a page that looks for itself, every action goes as it is', () => {
    const click = { kind: 'click', locator: save } as const
    assert.equal(toldInput(looking, click, false), click)
    assert.equal(toldInput({}, click, true), click)
    const hover = { kind: 'hover', locator: save } as const
    assert.equal(toldInput(looking, hover, true), hover)
  })

  test('the runner sends the tap it decided, and the page hears a tap', async () => {
    const page = changingPage([seen(1)], [{ ok: true, kind: 'tap' }])
    assert.deepEqual(await sendAction(page, { kind: 'click', locator: save }, 400, { touch: true }), { ok: true, kind: 'tap' })
    assert.deepEqual(page.acted, [{ kind: 'tap', locator: save }])
  })
})

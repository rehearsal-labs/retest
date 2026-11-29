import type { BrowserCommand } from '../../browser/contract.ts'
import type { CommandResult } from '../../protocol/commands.ts'
import type { Failure } from '../../protocol/failures.ts'
import type { Key, ModifierName } from '../../protocol/keys.ts'
import type { OptionChoiceRecord } from '../../protocol/option-choices.ts'
import type { PageFacts } from '../../protocol/page-facts.ts'
import type { Watched } from './actions.ts'
import type { Call } from './call.ts'
import type { Locator, Page } from './library.ts'
import type { PageSession } from './session.ts'
import { parseKey } from '../../protocol/keys.ts'
import { describeLocator } from '../../protocol/locator.ts'
import { describeOptionChoice, describeOptionChoices, optionChoicesProblem } from '../../protocol/option-choices.ts'
import { s } from '../../protocol/schema.ts'
import { shorten } from '../../protocol/text.ts'
import { awaitReady, deliver, endWatch, findOne, nextPause, pageFactsNow, readOrNothing, readPageView, sentFailure, settleAfterInput, startWatch, watchedSchema } from './actions.ts'
import { notReady, stillOpening, unfit } from './actions-failures.ts'
import { readInPlaywrightWorld } from './actions-world.ts'

// Keys and select. A key goes to an element only once it is visible and enabled and has kept the keyboard focus
// Retest moved to it (R7, C-016): Playwright's own press focuses by script and checks nothing. The key itself goes
// through Playwright's keyboard, as the browser's own input, so the page hears a person's keys. A select is chosen
// with those keys too, never by Playwright's `selectOption`, which sets the option by script (R7, C-019, decision
// D14): a select that takes one option is typed into, as a person types the start of an option's label, and one that
// takes several moves its focus with a modifier held and toggles each option with Space. Every key goes through the
// guard on input (guard.ts, lane B6), which stops a key the focus would take to another element.

// The modifier a select that takes several options moves and toggles with, which leaves the rest of its selection alone.
const listModifier: ModifierName = process.platform === 'darwin' ? 'Meta' : 'Control'

type Keyboard = Page['keyboard']

/**
 * The key as Playwright's keyboard names it: its modifiers in the order the test wrote them, then the key. A
 * character no key of Playwright's US layout types, such as `é`, is undefined: Playwright types it as text.
 *
 * @example playwrightKey({ kind: 'named', name: 'Tab', held: ['Shift'] }) // 'Shift+Tab'
 * @example playwrightKey({ kind: 'character', character: 'é', shift: false, held: [] }) // undefined
 */
export function playwrightKey(key: Key): string | undefined {
  const name = key.kind === 'named' ? key.name : key.character
  if (key.kind === 'character' && !usLayout.test(key.character)) return undefined
  return [...key.held, name].join('+')
}

// The characters Playwright's US layout has a key for: every printable ASCII character.
const usLayout = /^[\x20-\x7e]$/

/**
 * `press`: one key, with its modifiers, to the element the locator finds once it is visible, enabled and keeps the
 * focus, or without a locator to whatever holds the focus.
 */
export async function press(session: PageSession, command: Extract<BrowserCommand, { kind: 'press' }>, call: Call): Promise<CommandResult> {
  const parsed = parseKey(command.key)
  if (!parsed.ok) return parsed
  const key = parsed.key
  const verb = `press ${shorten(command.key)}`
  if (command.locator === undefined) return pressOnPage(session, command.key, key, verb, call)
  const action = `${verb} on ${describeLocator(command.locator)}`
  const found = await findOne(session, command.locator, `${verb} on`, call)
  if (!found.ok) return found
  const ready = await awaitReady(session, found.locator, action, { enabled: true, editable: false, hit: false, focus: true }, call)
  if (!ready.ok) return ready
  const named = describeLocator(command.locator)
  // A character no key types goes in as text, at the caret. The guard judges it as a key, which it never hears, so it
  // reads as unknown: its arming for text selects the field's whole text first, and the character would replace it.
  const sent = await deliver(session, call, { recipe: command.locator, locator: found.locator, action: 'press' }, undefined, () => keyThenSettle(session, key, call))
  const failure = await sentFailure(session, call, sent, { action, located: found.locator, renamed: [[`the key on ${named}`, `${shorten(command.key)} on ${named}`]] })
  return failure === undefined ? { ok: true, kind: 'press', page: found.page } : { ok: false, failure }
}

// One key, then a moment for a navigation the key set off, as Enter in a form does, to begin while the key is still
// the command's input.
async function keyThenSettle(session: PageSession, key: Key, call: Call): Promise<void> {
  await call.within(sendKey(session.page.keyboard, key))
  await settleAfterInput(session, call)
}

// A key for the page's keyboard goes to whatever holds the focus, once no other document is on its way. A key the
// focus sends into a frame never reaches the page's own document, so what received it cannot be told.
async function pressOnPage(session: PageSession, written: string, key: Key, verb: string, call: Call): Promise<CommandResult> {
  // One read first, so a navigation the page has already set off is heard of before Retest decides it is not opening one.
  await readPageView(session, call).catch(() => undefined)
  for (let attempt = 0; ; attempt += 1) {
    const opening = session.navigation.opening()
    if (opening === undefined) break
    if (call.deadline.reached) return { ok: false, failure: stillOpening(verb, 'press', opening, call.deadline.budgetMs) }
    await call.pause(nextPause(attempt))
  }
  const view = await readPageView(session, call)
  const page = await pageFactsNow(session, call)
  const sent = await deliver(session, call, { recipe: undefined, locator: undefined, action: 'press' }, undefined, () => keyThenSettle(session, key, call))
  const said = shorten(written)
  const failure = await sentFailure(session, call, sent, { action: verb, located: undefined, renamed: [['press the key', `press ${said}`], ['pressed the key', `pressed ${said}`]] })
  if (failure !== undefined) return { ok: false, failure }
  if (view.frameFocus !== null) {
    return {
      ok: false,
      failure: {
        class: 'outcome_unknown',
        message: `Retest ${verb.replace(/^press/, 'pressed')}, but the key never reached the page's document, and the keyboard focus is on ${view.frameFocus}. Retest cannot tell what received the key.`,
        details: { focus: view.frameFocus },
      },
    }
  }
  return { ok: true, kind: 'press', page }
}

/** Sends one key through Playwright's keyboard: pressed, or a character no key types put in as text. */
function sendKey(keyboard: Keyboard, key: Key): Promise<void> {
  const named = playwrightKey(key)
  if (named !== undefined) return keyboard.press(named)
  if (key.kind === 'character' && key.held.length === 0) return keyboard.type(key.character)
  return Promise.reject(new Error(`Playwright's keyboard has no key for ${JSON.stringify(key.kind === 'character' ? key.character : key.name)} with modifiers.`))
}

const plannedKeySchema = s.object({ key: s.string(), toggle: s.boolean() })
const selectSchema = s.discriminatedUnion('status', [
  s.object({ status: s.literal('unsupported'), reason: s.enum(['select', 'multiple']), element: s.string() }),
  s.object({ status: s.literal('unreachable'), element: s.string() }),
  s.object({ status: s.literal('option'), problem: s.enum(['ambiguous', 'missing', 'disabled']), choice: s.number({ integer: true, min: 0 }), count: s.number({ integer: true, min: 0 }) }),
  s.object({ status: s.literal('unchanged') }),
  s.object({ status: s.literal('blocked'), check: s.enum(['attached', 'visible', 'enabled', 'editable', 'stable', 'in-view', 'hit-target', 'focused']), covering: s.nullable(s.string()) }),
  s.object({ status: s.literal('ready'), plan: s.object({ quietMs: s.number({ min: 0 }), keys: s.array(plannedKeySchema) }), want: s.array(s.string()) }),
])
const selectionSchema = s.object({ status: s.enum(['selected', 'other', 'lost']), selected: s.array(s.string()) })

type Prepared = NonNullable<Awaited<ReturnType<typeof readSelect>>>

/**
 * `select`: chooses the options the test named with the keyboard, as a person can, and reads the select until it holds
 * exactly them. A select already as asked gets no input. Retest never types again: a select that took the keys and
 * holds other options fails once the time is up.
 */
export async function select(session: PageSession, command: Extract<BrowserCommand, { kind: 'select' }>, call: Call): Promise<CommandResult> {
  const problem = optionChoicesProblem(command.choices)
  if (problem !== undefined) return { ok: false, failure: problem }
  const multiple = command.multiple === true
  const choices = multiple ? `[${command.choices.map(describeOptionChoice).join(', ')}]` : describeOptionChoices(command.choices)
  const action = `select ${choices} in ${describeLocator(command.locator)}`
  const found = await findOne(session, command.locator, `select ${choices} in`, call)
  if (!found.ok) return found
  const prepared = await awaitPlan(session, found.locator, command.choices, multiple, action, call)
  if (!prepared.ok) return prepared
  if (prepared.ready === undefined) return { ok: true, kind: 'select', changed: false, page: found.page }
  const { plan, want } = prepared.ready
  // A select forgets the keys typed into it a second after the last one, so no earlier key joins this type-ahead.
  if (plan.quietMs > 0) await call.pause(plan.quietMs)
  const watch = await startWatch(found.locator, call)
  // A plan belongs to the select in this document. Once a key has gone and the page sets off for another document,
  // Retest types no more, so no key reaches a select another document holds, even one the locator matches.
  let leaving = false
  const stopListening = session.navigation.onNavigation((navigation) => {
    if (navigation.document === 'new') leaving = true
  })
  const left = (): boolean => leaving || session.navigation.opening() !== undefined
  // What the select held as the last key's change arrived, as the watch heard it.
  const heldAt: { labels?: readonly string[]; count?: number } = {}
  let typed = false
  try {
    for (const [index, planned] of plan.keys.entries()) {
      if (index > 0 && left()) return keysLeft(found.page, action, { sent: index, of: plan.keys.length, held: heldAt.labels, want })
      const key: Key = plannedKey(planned)
      // What the select held as each key's change arrived is read at once, before the page can leave.
      const sent = await deliver(session, call, { recipe: command.locator, locator: found.locator, action: 'press' }, undefined, async () => {
        await call.within(sendKey(session.page.keyboard, key))
        await settleSelect(session, watch, heldAt, call)
      })
      const failure = await sentFailure(session, call, sent, { action, located: found.locator, renamed: [[`press the key on ${describeLocator(command.locator)}`, action]] })
      if (failure !== undefined) return { ok: false, failure: index === 0 ? failure : typedSome(failure, index, plan.keys.length) }
    }
    if (left()) return keysLeft(found.page, action, { sent: plan.keys.length, of: plan.keys.length, held: heldAt.labels, want })
    typed = true
  } finally {
    stopListening()
    if (!typed) await endWatch(session, watch)
  }
  // Every Space toggles one option, and a typed choice changes the select once at least, each with a change event.
  const changes = Math.max(1, plan.keys.filter((planned) => planned.key === 'Space' || planned.key === ' ').length)
  const last = await awaitSelection(found.locator, command.choices, call, async () => {
    const heard = await peekWatch(session, watch)
    // A page that went heard every change it was going to.
    if (heard === undefined) return { arrived: true, held: undefined }
    return { arrived: heard.changed >= changes, held: heard.changed >= changes ? heard.selections.at(-1) : undefined }
  }, want)
  await endWatch(session, watch)
  if (last === 'selected') return { ok: true, kind: 'select', changed: true, page: found.page }
  const after = last === 'lost' ? 'then no single select it matched still held the options asked for' : `the select holds ${last.length === 0 ? 'nothing' : last.map((label) => JSON.stringify(label)).join(', ')}`
  return { ok: false, failure: { class: 'not_actionable', message: `Could not ${action}: Retest typed the keys that choose it, and ${after}. Retest does not type again.`, details: { check: 'selection', inputSent: true } } }
}

// The page set off for another document after keys went. What the select held as the last of them arrived decides: a
// select that held the options asked for chose them.
function keysLeft(page: PageFacts, action: string, { sent, of, held, want }: { readonly sent: number; readonly of: number; readonly held: readonly string[] | undefined; readonly want: readonly string[] }): CommandResult {
  if (held !== undefined && sameLabels(held, want)) return { ok: true, kind: 'select', changed: true, page }
  const keys = sent === of ? 'the keys that choose it' : `${sent} of the ${of} keys that choose it`
  const heldSaid = held === undefined ? '' : `, and the select held ${held.length === 0 ? 'nothing' : held.map((label) => JSON.stringify(label)).join(', ')} as the last of them arrived`
  return {
    ok: false,
    failure: {
      class: 'not_actionable',
      message: `Could not ${action}: the page began to open another document after Retest typed ${keys}${heldSaid}. Retest typed no more.`,
      details: { check: 'selection', inputSent: true },
    },
  }
}

// What the watch heard so far, without ending it, or undefined when the page could not answer.
async function peekWatch(session: PageSession, token: string): Promise<Watched | undefined> {
  try {
    return await readInPlaywrightWorld({ page: session.page }, { read: 'heard', token }, watchedSchema, peekMs)
  } catch {
    return undefined
  }
}

// How long a read of what a key's change left may take: it races the page leaving.
const peekMs = 250

function sameLabels(held: readonly string[], want: readonly string[]): boolean {
  return held.length === want.length && want.every((label) => held.includes(label))
}

// Reads the select until it is ready for keys, or settles the choice: refused, as asked already, or out of time.
async function awaitPlan(session: PageSession, locator: Locator, choices: readonly OptionChoiceRecord[], multiple: boolean, action: string, call: Call): Promise<{ readonly ok: true; readonly ready: Extract<Prepared, { status: 'ready' }> | undefined } | { readonly ok: false; readonly failure: Failure }> {
  let last: Prepared | undefined
  for (let attempt = 0; ; attempt += 1) {
    const finalRead = call.deadline.reached
    const read = session.navigation.opening() === undefined ? await readSelect(locator, choices, multiple, call) : undefined
    if (read !== undefined) {
      switch (read.status) {
        case 'ready':
          return { ok: true, ready: read }
        case 'unchanged':
          return { ok: true, ready: undefined }
        case 'unsupported':
        case 'unreachable':
          return { ok: false, failure: unfit(action, 'select', { reason: read.status === 'unreachable' ? 'unreachable' : read.reason, element: read.element }) }
        case 'option':
          if (read.problem === 'ambiguous') return { ok: false, failure: ambiguousOption(action, choiceOf(choices, read.choice), read.count) }
          last = read
          break
        case 'blocked':
          last = read
          break
      }
    }
    if (finalRead) return { ok: false, failure: planFailure(action, last, choices, call.deadline.budgetMs) }
    await call.pause(nextPause(attempt))
  }
}

function readSelect(locator: Locator, choices: readonly OptionChoiceRecord[], multiple: boolean, call: Call) {
  return readOrNothing(locator, { read: 'select', choices, multiple }, selectSchema, call)
}

function planFailure(action: string, last: Prepared | undefined, choices: readonly OptionChoiceRecord[], waitedMs: number): Failure {
  if (last?.status === 'option') {
    const named = choiceOf(choices, last.choice)
    if (last.problem === 'missing') return { class: 'not_found', message: `Could not ${action}: no option matched ${named} within ${waitedMs} ms.`, details: { choice: named, waitedMs } }
    return { class: 'not_actionable', message: `Could not ${action} within ${waitedMs} ms: the option ${named} is disabled.`, details: { check: 'enabled', choice: named, waitedMs } }
  }
  if (last?.status === 'blocked') return notReady(action, last.check, last.covering, waitedMs)
  return notReady(action, 'attached', null, waitedMs)
}

function ambiguousOption(action: string, named: string, count: number): Failure {
  return { class: 'ambiguous', message: `Could not ${action}: ${count} options match ${named}, and each choice must match exactly one. Retest selected nothing.`, details: { choice: named, count } }
}

function choiceOf(choices: readonly OptionChoiceRecord[], index: number): string {
  const choice = choices[index]
  if (choice === undefined) throw new Error("Retest's selector engine named a choice the select was not given")
  return describeOptionChoice(choice)
}

// A planned key as Playwright's keyboard sends it: a named key, with the list's modifier when it must leave the
// selection alone, or a character of an option's label, a space included.
function plannedKey({ key, toggle }: { readonly key: string; readonly toggle: boolean }): Key {
  const held: ModifierName[] = toggle ? [listModifier] : []
  if (key === ' ' || key === 'Space') return { kind: 'named', name: 'Space', held }
  if (key === 'Home' || key === 'ArrowDown') return { kind: 'named', name: key, held }
  return { kind: 'character', character: key, shift: false, held }
}

// A key after the first could not go. The keys before it went, and may have changed the selection.
function typedSome(failure: Failure, sent: number, of: number): Failure {
  return { ...failure, message: `${failure.message} Retest had typed ${sent} of the ${of} keys that choose it.`, details: { ...failure.details, inputSent: true } }
}

// Retest never types again: a select that took the keys is read until it holds the options asked for, or the time
// runs out, and is judged only once its own changes have arrived (`changed`), so a page whose change puts another
// option back is read after it did. Gives 'selected', the labels the select held at the last read, or 'lost' when no
// single select was there.
async function awaitSelection(locator: Locator, choices: readonly OptionChoiceRecord[], call: Call, changed: () => Promise<{ readonly arrived: boolean; readonly held: readonly string[] | undefined }>, want: readonly string[]): Promise<'selected' | 'lost' | readonly string[]> {
  let last: 'lost' | readonly string[] = 'lost'
  for (let attempt = 0; ; attempt += 1) {
    const finalRead = call.deadline.reached
    const heard = await changed()
    const arrived = finalRead || heard.arrived
    const read = await readOrNothing(locator, { read: 'selection', choices }, selectionSchema, call)
    if (read?.status === 'selected' && arrived) return 'selected'
    // A select its own change took off the page held, as that change arrived, what it was asked to.
    const gone = read?.status === 'lost' || (read === undefined && (await countNow(locator, call)) === 0)
    if (gone && heard.held !== undefined && sameLabels(heard.held, want)) return 'selected'
    // A read the time cut short keeps the one before it.
    if (read !== undefined) last = read.status === 'lost' ? 'lost' : read.selected
    if (finalRead) return last
    await call.pause(nextPause(attempt))
  }
}

// After a select's key: reads what the select held as its input or change arrived, until one more arrives, the page
// sets off for another document, or `settleMs` pass. A navigation the key set off begins while the key is the input.
async function settleSelect(session: PageSession, watch: string, heldAt: { labels?: readonly string[]; count?: number }, call: Call): Promise<void> {
  const until = performance.now() + selectSettleMs
  for (;;) {
    const heard = await peekWatch(session, watch)
    if (heard === undefined) return
    const count = heard.selections.length
    const labels = heard.selections.at(-1)
    if (labels !== undefined && count > (heldAt.count ?? 0)) {
      heldAt.labels = labels
      heldAt.count = count
    }
    // The page set off for another document from the key's change, which has arrived by now: one more read, while the
    // document is still there.
    if (session.navigation.opening() !== undefined) {
      const last = await peekWatch(session, watch)
      const labels = last?.selections.at(-1)
      if (last !== undefined && labels !== undefined && last.selections.length > (heldAt.count ?? 0)) {
        heldAt.labels = labels
        heldAt.count = last.selections.length
      }
      return
    }
    if (performance.now() >= until || call.deadline.reached) return
    await call.pause(10)
  }
}

// How many elements the locator matches now, or -1 when the page could not say within the call's time.
async function countNow(locator: Locator, call: Call): Promise<number> {
  try {
    return await call.within(locator.count())
  } catch {
    return -1
  }
}

// How long a select's key waits, at most, for its change and for a navigation that change sets off.
const selectSettleMs = 50

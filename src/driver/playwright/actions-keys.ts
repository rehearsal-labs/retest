import type { BrowserCommand } from '../../browser/contract.ts'
import type { CommandResult } from '../../protocol/commands.ts'
import type { Failure } from '../../protocol/failures.ts'
import type { Key, ModifierName } from '../../protocol/keys.ts'
import type { LocatorRecipe } from '../../protocol/locator.ts'
import type { PressKey } from '../../protocol/press-keys.ts'
import type { OptionChoiceRecord } from '../../protocol/option-choices.ts'
import type { PageFacts } from '../../protocol/page-facts.ts'
import type { CallLimits } from './call.ts'
import type { Between, GuardTarget } from './guard.ts'
import type { ConsoleMessage, Locator, Page } from './library.ts'
import type { PageSession } from './session.ts'
import { randomUUID } from 'node:crypto'
import { pressProblem, readPressKey } from '../../protocol/press-keys.ts'
import { describeLocator } from '../../protocol/locator.ts'
import { describeOptionChoice, describeOptionChoices, optionChoicesProblem } from '../../protocol/option-choices.ts'
import { parse, s } from '../../protocol/schema.ts'
import { shorten } from '../../protocol/text.ts'
import { Call } from './call.ts'
import { afterInput, awaitReady, deliver, findOne, nextPause, pageFactsNow, pinnedGone, readOrNothing, readPageView, sentFailure, settleAfterInput, type AfterInput } from './actions.ts'
import { notReady, stillOpening, unfit } from './actions-failures.ts'
import { StoppedBetweenKeys, stoppedTyping, typeKeyByKey } from './actions-key-by-key.ts'
import { choiceReportPrefix } from './guard.ts'
import { playwrightCapabilities } from './capabilities.ts'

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
 * The key as Playwright's keyboard names it: its modifiers in the order the test wrote them, then the key. A letter in
 * a shortcut is its key's code, as `parseKey` reads it as the key whatever its case: Playwright's name for a lowercase
 * letter has no shifted form, so `Control+Shift+k` would type `k` with Shift held, where a keyboard types `K`. A
 * character no key of Playwright's US layout types, such as `é`, is undefined: Playwright types it as text.
 *
 * @example playwrightKey({ kind: 'named', name: 'Tab', held: ['Shift'] }) // 'Shift+Tab'
 * @example playwrightKey({ kind: 'character', character: 'k', shift: false, held: ['Control', 'Shift'] }) // 'Control+Shift+KeyK'
 * @example playwrightKey({ kind: 'character', character: 'é', shift: false, held: [] }) // undefined
 */
export function playwrightKey(key: Key): string | undefined {
  if (key.kind === 'named') return [...key.held, key.name].join('+')
  if (!usLayout.test(key.character)) return undefined
  const pressed = key.held.length > 0 && /^[a-z]$/.test(key.character) ? `Key${key.character.toUpperCase()}` : key.character
  return [...key.held, pressed].join('+')
}

// The characters Playwright's US layout has a key for: every printable ASCII character.
const usLayout = /^[\x20-\x7e]$/

/**
 * `press`: one key, with its modifiers, to the element the locator finds once it is visible, enabled and keeps the
 * focus, or without a locator to whatever holds the focus.
 */
export async function press(session: PageSession, command: Extract<BrowserCommand, { kind: 'press' }>, call: Call): Promise<CommandResult> {
  const problem = pressProblem(command)
  if (problem !== undefined) return { ok: false, failure: problem }
  // Lane D3: a key held down or let up, and text typed, on the page's keyboard (C-023).
  if (command.stroke !== undefined || command.typed !== undefined) return keysOnPage(session, pageKeysOf(command), call)
  const parsed = readPressKey(command.key)
  if (!parsed.ok) return parsed
  // Lane D3: every key Playwright names, and a delay before the release (C-022).
  const key: Pressing = { key: parsed.key, ...(command.delay === undefined ? {} : { delay: command.delay }) }
  const verb = `press ${shorten(command.key)}`
  if (command.locator === undefined) {
    const said = shorten(command.key)
    const pressing: PageKeys = { verb, past: `pressed ${said}`, arming: { action: 'press' }, renamed: [['press the key', verb], ['pressed the key', `pressed ${said}`]], parts: [command.key], send: (keyboard) => sendPressing(keyboard, key) }
    return keysOnPage(session, pressing, call)
  }
  const action = `${verb} on ${describeLocator(command.locator)}`
  const found = await findOne(session, command.locator, call)
  if (!found.ok) return found
  // R7: the runner's look found the element visible and enabled (lane C2), and the element it found is the one this
  // command is pinned to. Visible and enabled are judged again here, in the task that focuses it, just before the key
  // goes, since a page can disable or hide the element after the look (review finding 7); whether it keeps the focus is
  // known only here.
  const ready = await awaitReady(session, found.locator, action, { enabled: true, editable: false, hit: false, focus: true }, call, { key: true, recipe: command.locator })
  if (!ready.ok) return ready
  const named = describeLocator(command.locator)
  // A character no key types goes in as text, at the caret, so the guard is armed for text that keeps the field's own.
  const guarded = !key.key.every && playwrightKey(key.key.key) === undefined ? 'type' : 'press'
  const sent = await deliver(session, call, { recipe: command.locator, locator: found.locator, action: guarded }, undefined, () => keyThenSettle(session, key, call))
  const failure = await sentFailure(session, call, sent, { action, located: found.locator, renamed: [[`the key on ${named}`, `${shorten(command.key)} on ${named}`], [`fill ${named}`, action], [`type ${named}`, action]] })
  return failure === undefined ? { ok: true, kind: 'press', page: found.page } : { ok: false, failure }
}

/** A key `press` sends, and the milliseconds between its press and its release when the test gave them. */
type Pressing = { readonly key: PressKey; readonly delay?: number }

// One key, then a moment for a navigation the key set off, as Enter in a form does, to begin while the key is still
// the command's input.
async function keyThenSettle(session: PageSession, key: Pressing, call: Call): Promise<void> {
  await call.within(sendPressing(session.page.keyboard, key))
  await settleAfterInput(session, call)
}

// A key only this driver presses goes to Playwright's keyboard as the test wrote it.
function sendPressing(keyboard: Keyboard, { key, delay }: Pressing): Promise<void> {
  const held = delay === undefined ? {} : { delay }
  return key.every ? keyboard.press(key.written, held) : sendKey(keyboard, key.key, held)
}

/**
 * What goes to the page's keyboard: how a failure names it before and after it went, how the guard on input is armed
 * for it, the phrases of the guard's failures it renames, and its parts with the call to Playwright's keyboard for each:
 * one part for a key or text put in at once, one a character for text typed key by key (lane R3).
 */
type PageKeys = {
  readonly verb: string
  readonly past: string
  readonly arming: Pick<GuardTarget, 'action' | 'keyEvent'>
  readonly renamed: readonly (readonly [string, string])[]
  readonly parts: readonly string[]
  readonly send: (keyboard: Keyboard, part: string) => Promise<void>
}

// Lane D3 (C-023): keyboard.down() and keyboard.up() hold one key down or let it up, judged by the key's own event;
// keyboard.type() types text key by key and keyboard.insertText() puts it in at once, each judged as text. Text is named
// by its length alone, as a fill's record names it.
function pageKeysOf(command: Extract<BrowserCommand, { kind: 'press' }>): PageKeys {
  const said = shorten(command.key)
  const delay = command.delay === undefined ? {} : { delay: command.delay }
  if (command.stroke === 'down') {
    const verb = `hold ${said} down`
    return { verb, past: `held ${said} down`, arming: { action: 'press' }, renamed: [['press the key', verb], ['pressed the key', `held ${said} down`]], parts: [command.key], send: (keyboard) => keyboard.down(command.key) }
  }
  if (command.stroke === 'up') {
    const verb = `let ${said} up`
    return { verb, past: verb, arming: { action: 'press', keyEvent: 'keyup' }, renamed: [['press the key', verb], ['pressed the key', verb], ['the key arrived', 'its keyup arrived']], parts: [command.key], send: (keyboard) => keyboard.up(command.key) }
  }
  const characters = `${[...command.key].length} ${[...command.key].length === 1 ? 'character' : 'characters'}`
  const verb = command.typed === 'keys' ? `type ${characters}` : `put ${characters} in`
  const past = command.typed === 'keys' ? `typed ${characters}` : `put ${characters} in`
  const renamed: readonly (readonly [string, string])[] = [['fill the page with the text', verb], ['typed into the page', past], ['fill the page', verb]]
  // Typed key by key, each character goes on its own, so the typing stops at the character where the page left (lane R3).
  if (command.typed === 'keys') return { verb, past, arming: { action: 'type' }, renamed, parts: [...command.key], send: (keyboard, part) => keyboard.type(part, delay) }
  return { verb, past, arming: { action: 'type' }, renamed, parts: [command.key], send: (keyboard) => keyboard.insertText(command.key) }
}

// Keys for the page's keyboard go to whatever holds the focus, once no other document is on its way. A key the focus
// sends into a frame never reaches the page's own document, so what received it cannot be told.
async function keysOnPage(session: PageSession, { verb, past, arming, renamed, parts, send }: PageKeys, call: Call): Promise<CommandResult> {
  // One read first, so a navigation the page has already set off is heard of before Retest decides it is not opening one.
  await readPageView(session, call).catch(() => undefined)
  for (let attempt = 0; ; attempt += 1) {
    const opening = session.navigation.opening()
    if (opening === undefined) break
    if (call.deadline.reached) return { ok: false, failure: stillOpening(verb, arming.action === 'type' ? 'type' : 'press', opening, call.deadline.budgetMs) }
    await call.pause(nextPause(attempt))
  }
  const view = await readPageView(session, call)
  const page = await pageFactsNow(session, call)
  const sending = async (_limits: CallLimits, between: Between): Promise<void> => {
    await typeKeyByKey({ characters: parts, between, call, pauseMs: 0, send: (part) => call.within(send(session.page.keyboard, part)) })
    await settleAfterInput(session, call)
  }
  const sent = await deliver(session, call, { recipe: undefined, locator: undefined, ...arming }, undefined, sending)
  if (!sent.ok && 'error' in sent && sent.error instanceof StoppedBetweenKeys) return { ok: false, failure: stoppedTyping(sent.error, { into: undefined, text: { characters: parts.length } }) }
  const failure = await sentFailure(session, call, sent, { action: verb, located: undefined, renamed })
  if (failure !== undefined) return { ok: false, failure }
  if (view.frameFocus !== null) {
    return {
      ok: false,
      failure: {
        class: 'outcome_unknown',
        message: `Retest ${past}, but the key never reached the page's document, and the keyboard focus is on ${view.frameFocus}. Retest cannot tell what received the key.`,
        details: { focus: view.frameFocus },
      },
    }
  }
  return { ok: true, kind: 'press', page }
}

/**
 * Sends one key through Playwright's keyboard: pressed, or a character no key types put in as text, with `delay`
 * between its press and its release when given.
 */
function sendKey(keyboard: Keyboard, key: Key, held: { readonly delay?: number } = {}): Promise<void> {
  const named = playwrightKey(key)
  if (named !== undefined) return keyboard.press(named, held)
  if (key.kind === 'character' && key.held.length === 0) return keyboard.type(key.character, held)
  return Promise.reject(new Error(`Playwright's keyboard has no key for ${JSON.stringify(key.kind === 'character' ? key.character : key.name)} with modifiers.`))
}

const plannedKeySchema = s.object({ key: s.string(), toggle: s.boolean(), extend: s.optional(s.boolean()) })
const selectSchema = s.discriminatedUnion('status', [
  s.object({ status: s.literal('unsupported'), reason: s.enum(['select', 'multiple']), element: s.string() }),
  s.object({ status: s.literal('unreachable'), element: s.string() }),
  s.object({ status: s.literal('split'), element: s.string() }),
  s.object({ status: s.literal('option'), problem: s.enum(['ambiguous', 'missing', 'disabled']), choice: s.number({ integer: true, min: 0 }), count: s.number({ integer: true, min: 0 }) }),
  s.object({ status: s.literal('unchanged'), values: s.array(s.string()) }),
  s.object({ status: s.literal('blocked'), check: s.enum(['attached', 'visible', 'enabled', 'editable', 'stable', 'in-view', 'hit-target', 'focused']), covering: s.nullable(s.string()) }),
  s.object({ status: s.literal('ready'), plan: s.object({ quietMs: s.number({ min: 0 }), keys: s.array(plannedKeySchema) }), want: s.array(s.string()), values: s.array(s.string()) }),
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
  const method = command.method ?? 'select'
  const choices = multiple ? `[${command.choices.map((choice) => describeOptionChoice(choice, method)).join(', ')}]` : describeOptionChoices(command.choices, method)
  const action = `select ${choices} in ${describeLocator(command.locator)}`
  const found = await findOne(session, command.locator, call)
  if (!found.ok) return found
  const prepared = await awaitPlan(session, { locator: found.locator, recipe: command.locator }, command.choices, multiple, action, call)
  if (!prepared.ok) return prepared
  // Lane D3: the values of the options chosen, which selectOption alone answers with (C-020); select() answers as before.
  const values = [...prepared.values]
  const told = command.method === 'selectOption' ? { values } : {}
  if (prepared.ready === undefined) return { ok: true, kind: 'select', changed: false, ...told, page: found.page }
  const { plan, want } = prepared.ready
  // A select forgets the keys typed into it a second after the last one, so no earlier key joins this type-ahead.
  if (plan.quietMs > 0) await call.pause(plan.quietMs)
  // The guard on input reports what the select holds at each of its own input and change events (guard.ts), so what it
  // held as a key arrived is known even when its change sends the page to another document at once.
  const reports = new ChoiceReports(session)
  // A plan belongs to the select in this document. Once a key has gone and the page sets off for another document,
  // Retest types no more, so no key reaches a select another document holds, even one the locator matches.
  let leaving = false
  const stopListening = session.navigation.onNavigation((navigation) => {
    if (navigation.document === 'new') leaving = true
  })
  const left = (): boolean => leaving || session.navigation.opening() !== undefined
  try {
    for (const [index, planned] of plan.keys.entries()) {
      if (index > 0 && left()) return keysLeft(found.page, action, { sent: index, of: plan.keys.length, held: reports.held(), want, told })
      const key: Key = plannedKey(planned)
      const heard = reports.count()
      const target = { recipe: command.locator, locator: found.locator, action: 'press', reportChoice: reports.token } as const
      const lastKey = index === plan.keys.length - 1
      const keyed = index === 0 ? { call, stop: () => undefined } : untilLeaving(session, call)
      const sent = await deliver(session, keyed.call, target, undefined, async () => {
        await keyed.call.within(sendKey(session.page.keyboard, key))
        await reports.settle(heard, keyed.call, lastKey ? selectSettleMs : changeSettleMs)
      }).finally(keyed.stop)
      if (keyed.call !== call && keyed.call.guard !== undefined) call.noteGuard(keyed.call.guard)
      const failure = await sentFailure(session, keyed.call, sent, { action, located: found.locator, renamed: [[`press the key on ${describeLocator(command.locator)}`, action]] })
      // A key that could not go, or whose release landed in the next document, because the page set off for another
      // document, is that leaving. The select's own report after the key went says the key reached it.
      const reached = reports.count() > heard
      if (failure !== undefined && (index > 0 || reached) && (await leavingSoon(left, call))) return keysLeft(found.page, action, { sent: reached ? index + 1 : index, of: plan.keys.length, held: reports.held(), want, told })
      if (failure !== undefined) return { ok: false, failure: index === 0 ? failure : typedSome(failure, index, plan.keys.length) }
    }
    if (left()) return keysLeft(found.page, action, { sent: plan.keys.length, of: plan.keys.length, held: reports.held(), want, told })
    // Every Space toggles one option, and a typed choice changes the select once at least, each with a change event.
    const changes = Math.max(1, plan.keys.filter((planned) => planned.key === 'Space' || planned.key === ' ').length)
    // The select is read through the test's own locator as it finds it now: a page that draws it again on change shows
    // the choice in the select now in its place. Retest never types again, whatever it reads.
    const last = await awaitSelection(() => afterInput(session, command.locator, found.locator, call), command.choices, call, () => ({ arrived: reports.changes() >= changes, held: reports.changes() >= changes ? reports.held() : undefined }), want)
    if (last === 'selected') return { ok: true, kind: 'select', changed: true, ...told, page: found.page }
    if (last === 'unanswered') {
      const message = `Could not ${action}: Retest typed the keys that choose it, and the page did not answer whether the select it typed into is still there before the time ran out, so it cannot tell what it holds. Retest does not type again.`
      return { ok: false, failure: { class: 'outcome_unknown', message, details: { check: 'selection', inputSent: true } } }
    }
    const after = last === 'lost' ? 'then no single select it matched still held the options asked for' : `the select holds ${last.length === 0 ? 'nothing' : last.map((label) => JSON.stringify(label)).join(', ')}`
    return { ok: false, failure: { class: 'not_actionable', message: `Could not ${action}: Retest typed the keys that choose it, and ${after}. Retest does not type again.`, details: { check: 'selection', inputSent: true } } }
  } finally {
    stopListening()
    reports.stop()
  }
}

// A key after the first goes with a call of its own that ends as the page commits another document, so its wait for the
// select, in a document that may hold none, ends at once: Firefox can tell of the request the first key's change made
// after that key's settle, and the next key then waited its whole time on the next page (browser-navigation case 28).
function untilLeaving(session: PageSession, call: Call): { readonly call: Call; readonly stop: () => void } {
  const leaving = new AbortController()
  const stop = session.navigation.onNavigation((navigation) => {
    if (navigation.document === 'new') leaving.abort(new Error('The page set off for another document.'))
  })
  const signal = call.signal === undefined ? leaving.signal : AbortSignal.any([call.signal, leaving.signal])
  return { call: new Call({ timeoutMs: call.deadline.remainingMs, signal, ...(call.commandToken === undefined ? {} : { commandToken: call.commandToken }) }), stop }
}

/**
 * The reports the guard on input makes of one select for one `select`, as its console messages under the report's
 * token arrive in Retest's process: the options the select held at each of its own input and change events.
 */
class ChoiceReports {
  readonly token: string = randomUUID()
  readonly #prefix: string
  readonly #page: Page
  readonly #opening: () => boolean
  readonly #heard: { readonly event: string; readonly labels: readonly string[] }[] = []
  readonly #listener: (message: ConsoleMessage) => void

  constructor(session: PageSession) {
    this.#page = session.page
    this.#opening = () => session.navigation.opening() !== undefined
    this.#prefix = choiceReportPrefix(this.token)
    this.#listener = (message) => {
      const text = message.text()
      if (!text.startsWith(this.#prefix)) return
      const rest = text.slice(this.#prefix.length)
      const split = rest.indexOf(':')
      if (split <= 0) return
      let read: unknown
      try {
        read = JSON.parse(rest.slice(split + 1))
      } catch {
        return
      }
      const labels = parse(labelsSchema, read)
      if (labels.ok) this.#heard.push({ event: rest.slice(0, split), labels: labels.value })
    }
    this.#page.on('console', this.#listener)
  }

  /** How many reports arrived. */
  count(): number {
    return this.#heard.length
  }

  /** How many of the select's own change events were reported. */
  changes(): number {
    return this.#heard.filter((each) => each.event === 'change').length
  }

  /** What the select held at its latest reported event, or undefined before any. */
  held(): readonly string[] | undefined {
    return this.#heard.at(-1)?.labels
  }

  /**
   * Waits, within the call's time, until a report beyond the first `heard` arrives and the page has set off for another
   * document, or `waitMs` pass. A navigation the key's change sets off begins while the key is still the command's
   * input, and before a next key, so no key goes to a document on its way out.
   */
  async settle(heard: number, call: Call, waitMs: number): Promise<void> {
    const until = performance.now() + waitMs
    while (performance.now() < until && !call.deadline.reached) {
      if (this.#opening() && this.#heard.length > heard) return
      // A key that changed nothing sets nothing off; only a change can send the page on.
      if (this.#heard.length === heard && performance.now() > until - waitMs + selectSettleMs) return
      await call.pause(10)
    }
  }

  stop(): void {
    this.#page.off('console', this.#listener)
  }
}

const labelsSchema = s.array(s.string())

// How long a select's key waits, at most, for its change and for a navigation that change sets off; before a next key,
// once its change arrived, a little longer, since Firefox tells the request a navigation makes a moment after it.
const selectSettleMs = 50
const changeSettleMs = 150

// The page set off for another document after keys went. What the select held as the last of them arrived decides: a
// select that held the options asked for chose them.
function keysLeft(page: PageFacts, action: string, { sent, of, held, want, told }: { readonly sent: number; readonly of: number; readonly held: readonly string[] | undefined; readonly want: readonly string[]; readonly told: { readonly values?: string[] } }): CommandResult {
  if (held !== undefined && sameLabels(held, want)) return { ok: true, kind: 'select', changed: true, ...told, page }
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

function sameLabels(held: readonly string[], want: readonly string[]): boolean {
  return held.length === want.length && want.every((label) => held.includes(label))
}

// Reads the select until it is ready for keys, or settles the choice: refused, as asked already, or out of time.
async function awaitPlan(session: PageSession, { locator, recipe }: { readonly locator: Locator; readonly recipe: LocatorRecipe }, choices: readonly OptionChoiceRecord[], multiple: boolean, action: string, call: Call): Promise<{ readonly ok: true; readonly ready: Extract<Prepared, { status: 'ready' }> | undefined; readonly values: readonly string[] } | { readonly ok: false; readonly failure: Failure }> {
  let last: Prepared | undefined
  for (let attempt = 0; ; attempt += 1) {
    const finalRead = call.deadline.reached
    const opening = session.navigation.opening() !== undefined
    const read = opening ? undefined : await readSelect(locator, choices, multiple, call, session.engine === 'webkit')
    // A plan read that came as far as the focus focused the select, and the page heard it, whether it kept the focus or
    // not: a select replaced after it is not looked for and focused again (review 3, finding 5), as a field is not.
    if (read?.status === 'ready' || (read?.status === 'blocked' && read.check === 'focused')) call.noteFocus()
    // A pinned select the read no longer finds at its place may have been moved or replaced: the wait ends at once.
    const gone = read === undefined && !opening ? await pinnedGone(session, recipe, call) : undefined
    if (gone !== undefined) return { ok: false, failure: gone }
    if (read !== undefined) {
      switch (read.status) {
        case 'ready':
          // The plan read focused the select, so a select the page replaces now is not looked for and focused again
          // (review 3, finding 5): one focus, as a fill's.
          call.noteFocus()
          return { ok: true, ready: read, values: read.values }
        case 'unchanged':
          return { ok: true, ready: undefined, values: read.values }
        case 'unsupported':
          return { ok: false, failure: unfit(action, 'select', { reason: read.reason, element: read.element }, playwrightCapabilities(session.engine)) }
        case 'unreachable':
        case 'split':
          return { ok: false, failure: unfit(action, 'select', { reason: read.status, element: read.element }, playwrightCapabilities(session.engine)) }
        case 'option':
          if (read.problem === 'ambiguous') return { ok: false, failure: ambiguousOption(action, choiceOf(choices, read.choice), read.count) }
          last = read
          break
        case 'blocked':
          if (read.check === 'focused') call.noteFocus()
          last = read
          break
      }
    }
    if (finalRead) return { ok: false, failure: planFailure(action, last, choices, call.deadline.budgetMs) }
    await call.pause(nextPause(attempt))
  }
}

function readSelect(locator: Locator, choices: readonly OptionChoiceRecord[], multiple: boolean, call: Call, runs: boolean) {
  return readOrNothing(locator, { read: 'select', choices, multiple, runs }, selectSchema, call)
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
function plannedKey({ key, toggle, extend }: { readonly key: string; readonly toggle: boolean; readonly extend?: boolean }): Key {
  const held: ModifierName[] = toggle ? [listModifier] : extend === true ? ['Shift'] : []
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
// option back is read after it did. Gives 'selected', the labels the select held at the last read, 'lost' when no
// single select was there, or 'unanswered' when the time ran out on a round where the page did not answer whether the
// select the keys went to is still there.
async function awaitSelection(target: () => Promise<AfterInput>, choices: readonly OptionChoiceRecord[], call: Call, changed: () => { readonly arrived: boolean; readonly held: readonly string[] | undefined }, want: readonly string[]): Promise<'selected' | 'lost' | 'unanswered' | readonly string[]> {
  let last: 'lost' | readonly string[] = 'lost'
  for (let attempt = 0; ; attempt += 1) {
    const finalRead = call.deadline.reached
    const heard = changed()
    const arrived = finalRead || heard.arrived
    // Asked at each read: the select the keys went to while it is there, else the test's own locator (`afterInput`). A
    // round with no answer whether it is there reads nothing (review 3, finding 1).
    const at = await target()
    if (!('locator' in at)) {
      if (finalRead) return 'unanswered'
      await call.pause(nextPause(attempt))
      continue
    }
    const { locator } = at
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

// Whether the page sets off for another document within a moment, as Firefox tells a request a little after the change
// that made it.
async function leavingSoon(left: () => boolean, call: Call): Promise<boolean> {
  const until = performance.now() + leavingWaitMs
  while (!left() && performance.now() < until && !call.deadline.reached) await call.pause(10)
  return left()
}

const leavingWaitMs = 250

// How many elements the locator matches now, or -1 when the page could not say within the call's time.
async function countNow(locator: Locator, call: Call): Promise<number> {
  try {
    return await call.within(locator.count())
  } catch {
    return -1
  }
}


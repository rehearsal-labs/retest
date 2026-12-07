import type { BrowserCommand, KeyedRead, KeyedReading } from '../contract.ts'
import type { CommandResult, Observation, PageLookPart, PageObservation } from '../../protocol/commands.ts'
import type { Failure } from '../../protocol/failures.ts'
import type { LookFacts } from '../../protocol/look-facts.ts'
import type { FinderStep, InnerStep, LocatorDialect, LocatorRecipe, LocatorStep, TextMatch } from '../../protocol/locator.ts'
import type { PageFacts } from '../../protocol/page-facts.ts'
import type { EngineAnswer, EngineRead } from './finders-engine.ts'
import type { LookTarget } from './finders-look.ts'
import type { Edges } from './finders-viewport.ts'
import type { Locator } from './library.ts'
import type { FilterOptions, FinderScope, Located, LocatedStep, Matches, RoleFinderOptions, StepContext } from './locators.ts'
import type { PageSession } from './session.ts'
import { originAndPath } from '../../shared/page-url.ts'
import { nearRequestFor } from '../../shared/near-match.ts'
import { observedItemLimit } from '../../protocol/commands.ts'
import { errorMessage } from '../../protocol/failures.ts'
import { cssSelectorProblem, describeLocator, frameLocator, roleStateKeys, sameFramePath, testIdAttributeProblem, xpathProblem } from '../../protocol/locator.ts'
import { noLookFacts } from '../../protocol/look-facts.ts'
import { titleReadLimit } from '../../protocol/page-facts.ts'
import { isWebUrl } from '../../protocol/url.ts'
import { Call } from './call.ts'
import { connectionEnded, failureFromPlaywright, isBetweenDocuments, Refusal } from './errors.ts'
import { changeCountOf, noteChanges, waitAfter } from './finders-changes.ts'
import { lookEngineName, notePasswordsPart, visiblePart } from './finders-engine.ts'
import { selectorPattern } from './selector-patterns.ts'
import { movedRefusal, pinnedKey } from './finders-identity.ts'
import { enterFrames, firstEmptyStep, frameNavigationsOf, lookOnce, pageOfAnswer, unreadableSelector } from './finders-look.ts'
import { withBox } from './finders-reads.ts'
import { inViewRatio } from './finders-viewport.ts'
import { ownPartIn } from './joined-selector.ts'
import { testIdSelector } from './test-id-selector.ts'
import { buildStepList, buildSteps, locate } from './locators.ts'

// Lane B1, looks and finders: how one step of a recipe becomes a Playwright finder, frames, shadow roots, whole-text
// matching (R9), element identity, and the looks themselves.
//
// Finding is Playwright's: each step is one of Playwright's own finders, which look through open shadow roots on every
// engine but XPath, Playwright's `filter()`, `and()`, `or()` or a pick, and a frame on a recipe's path is Playwright's
// `contentFrame()`. Names and text match whole and case-sensitive unless the recipe says `exact: false` (R9), so every
// finder that takes text is given `exact`. Where Playwright has no `exact`, as for a filter's text, or compares an
// attribute as written, as for a placeholder, alt text or title, the text goes to Playwright as a pattern that reads it
// whole, case and all, with the ends trimmed and each run of spaces read as one (`spacedPattern`).
//
// A look reads the page once, in Playwright's own world, through Retest's look engine (finders-engine.ts): the count,
// each match's text and visibility, the one match's state and the page's address and title all come from one task of
// the page, and nothing the page replaces in its own world changes them. A look answers at once with the matches as
// they are now. It never waits for an element and never picks one of several; while the main frame is on its way to
// another document it reads nothing, and a read that a navigation began or ended during is read again.

/** How long a look waits between two tries while the page is between two documents. */
const retryPauseMs = 20

/**
 * The Playwright finder one step makes inside `scope`, before its pick. A name or text is matched whole and
 * case-sensitive unless the recipe says `exact: false` (R9); under Playwright's own dialect, a recipe from a test Retest
 * runs under `--playwright`, the default is Playwright's, a case-insensitive match on any part.
 *
 * @example stepFinder(page, { by: 'text', text: 'Saved' }, undefined) // page.getByText('Saved', { exact: true })
 */
export function stepFinder<L extends Matches<L>>(scope: FinderScope<L>, step: FinderStep, dialect: LocatorDialect | undefined): L {
  switch (step.by) {
    case 'testId':
      return testIdFinder(scope, step)
    case 'css':
    case 'xpath':
      return scope.locator(selectorOf(step))
    case 'role': {
      const options = roleOptions(step, dialect)
      return options === undefined ? scope.getByRole(step.role) : scope.getByRole(step.role, options)
    }
    case 'label':
      return withText(step.text, step.exact, dialect, (text, exact) => byLabel(scope, text, exact, dialect))
    case 'text':
      return withText(step.text, step.exact, dialect, (text, exact) => (exact === undefined ? scope.getByText(text) : scope.getByText(text, { exact })))
    case 'placeholder':
      if (dialect !== 'playwright' && typeof step.text === 'string') return scope.getByPlaceholder(spacedPattern(step.text, step.exact !== false))
      return withText(step.text, step.exact, dialect, (text, exact) => (exact === undefined ? scope.getByPlaceholder(text) : scope.getByPlaceholder(text, { exact })))
    case 'altText':
      if (dialect !== 'playwright' && typeof step.text === 'string') return scope.getByAltText(spacedPattern(step.text, step.exact !== false))
      return withText(step.text, step.exact, dialect, (text, exact) => (exact === undefined ? scope.getByAltText(text) : scope.getByAltText(text, { exact })))
    case 'title':
      if (dialect !== 'playwright' && typeof step.text === 'string') return scope.getByTitle(spacedPattern(step.text, step.exact !== false))
      return withText(step.text, step.exact, dialect, (text, exact) => (exact === undefined ? scope.getByTitle(text) : scope.getByTitle(text, { exact })))
  }
}

// Any label at all: Playwright tests a pattern against each label of an element, and an empty one matches every label.
const anyLabel = /(?:)/

/**
 * A label as Retest matches it (R9): Playwright's own label finder, and, matched whole or by a pattern, a form control
 * inside its own label, such as `<label>Size <select>…</select></label>`, whose label is read without the control's own
 * words. Playwright compares the whole text of such a label, the select's options included, so a whole match never
 * finds it; the control's name, which Playwright reads from its labels leaving the control's content out, holds the
 * label's words alone. A select and a text area are the
 * controls with words of their own. Under Playwright's dialect, and for a match on any part, Playwright's own finder
 * answers alone.
 *
 * @example byLabel(page, 'Size', true, undefined) // page.getByLabel('Size', { exact: true }).or(page.getByLabel(/(?:)/).and(page.getByRole('combobox', { name: 'Size', exact: true }).or(…)))
 */
function byLabel<L extends Matches<L>>(scope: FinderScope<L>, text: string | RegExp, exact: boolean | undefined, dialect: LocatorDialect | undefined): L {
  const own = exact === undefined ? scope.getByLabel(text) : scope.getByLabel(text, { exact })
  if (dialect === 'playwright' || exact === false) return own
  const name = exact === undefined ? { name: text } : { name: text, exact }
  const named = scope.getByRole('combobox', name).or(scope.getByRole('listbox', name)).or(scope.getByRole('textbox', name))
  return own.or(scope.getByLabel(anyLabel).and(named))
}

/**
 * The Playwright locator one step makes, before its pick: a finder inside `within`, what the step before kept, and any
 * other step on those matches themselves, `previous`. A pick step keeps them as they are, for its pick to choose from;
 * a filter, `and` and `or` work on them through Playwright's own calls, with the locators they hold built from
 * `context.root`.
 *
 * @example stepIn(page, undefined, { by: 'role', role: 'listitem' }, { dialect: undefined, root: page }) // page.getByRole('listitem')
 * @example stepIn(items, items, { by: 'filter', hasText: 'Milk' }, { dialect: undefined, root: page }) // items.filter({ hasText: /^\s*Milk\s*$/ })
 */
export function stepIn<L extends Matches<L>>(within: FinderScope<L>, previous: L | undefined, step: LocatorStep, context: StepContext<L>): L {
  switch (step.by) {
    case 'pick':
      return matchesOf(previous, step)
    case 'filter': {
      const options = filterOptions(step, context)
      const matches = matchesOf(previous, step)
      const filtered = Object.keys(options).length === 0 ? matches : matches.filter(options)
      return step.visible === undefined ? filtered : filtered.locator(visiblePart(step.visible))
    }
    case 'and':
      return matchesOf(previous, step).and(heldLocator(step.locator, context))
    case 'or':
      return matchesOf(previous, step).or(heldLocator(step.locator, context))
    default:
      return stepFinder(within, step, context.dialect)
  }
}

// A step that works on matches follows one that found them; `locatorProblem` refuses a recipe that starts otherwise.
function matchesOf<L>(previous: L | undefined, step: LocatorStep): L {
  if (previous === undefined) throw new Error(`A locator's ${step.by} step follows a step that found elements`)
  return previous
}

// The locator a step holds, built from the page: Playwright reads `has` and `hasNot` from each match, and `and` and `or`
// from the document the recipe finds in, so neither carries the frames on the recipe's path.
function heldLocator<L extends Matches<L>>(steps: readonly InnerStep[], context: StepContext<L>): L {
  return buildStepList(context.root, steps, context).locator
}

/**
 * What a filter step asks of Playwright's `filter()`. Playwright matches `hasText` and `hasNotText` as any part in any
 * case and has no `exact` for them, so under Retest's rules a string goes as `spacedPattern`, which reads the whole text,
 * case and all (R9); a pattern goes as it is, and under Playwright's dialect a string does too. `visible` is not
 * Playwright's to judge: `stepIn` keeps what the look engine reads as shown, or hidden (`visiblePart`), the fact
 * `toBeVisible` reads.
 *
 * @example filterOptions({ by: 'filter', hasText: 'Buy milk' }, { dialect: undefined, root: page }) // { hasText: /^\s*Buy\s+milk\s*$/ }
 */
export function filterOptions<L extends Matches<L>>(step: Extract<LocatorStep, { by: 'filter' }>, context: StepContext<L>): FilterOptions<L> {
  const text = (match: TextMatch): string | RegExp => {
    const read = textOf(match)
    return typeof read === 'string' && context.dialect !== 'playwright' ? spacedPattern(read, true) : read
  }
  return {
    ...(step.has === undefined ? {} : { has: heldLocator(step.has, context) }),
    ...(step.hasNot === undefined ? {} : { hasNot: heldLocator(step.hasNot, context) }),
    ...(step.hasText === undefined ? {} : { hasText: text(step.hasText) }),
    ...(step.hasNotText === undefined ? {} : { hasNotText: text(step.hasNotText) }),
  }
}

// A role's name and description, `exact` beside either that is text, and every state it asks for; none when it asks
// for nothing but its role.
function roleOptions(step: Extract<FinderStep, { by: 'role' }>, dialect: LocatorDialect | undefined): RoleFinderOptions | undefined {
  const name = step.name === undefined ? undefined : textOf(step.name)
  const description = step.description === undefined ? undefined : textOf(step.description)
  const options: RoleFinderOptions = {
    ...(name === undefined ? {} : { name }),
    ...(description === undefined ? {} : { description }),
    ...(typeof name === 'string' || typeof description === 'string' ? { exact: exactOf(step.exact, dialect) } : {}),
  }
  for (const key of roleStateKeys) {
    const value = step[key]
    if (key === 'level') {
      if (typeof value === 'number') options.level = value
      continue
    }
    if (typeof value === 'boolean') options[key] = value
  }
  return Object.keys(options).length === 0 ? undefined : options
}

/**
 * The Playwright selector a CSS or XPath step goes as: the test's own string, as the one CSS part or the one XPath part
 * the recipe's check read it as. This is the one place a test's string becomes a Playwright selector, so it is checked
 * again here: a string Playwright would read as anything more, such as another engine, Retest's own included, `>>` or
 * one of its own pseudo-classes, is refused by name and reaches no engine (phase review, finding 1).
 *
 * @example selectorOf({ by: 'xpath', selector: '//li' }) // 'xpath=//li'
 */
export function selectorOf(step: Extract<FinderStep, { by: 'css' | 'xpath' }>): string {
  const problem = step.by === 'css' ? cssSelectorProblem(step.selector) : xpathProblem(step.selector)
  if (problem !== undefined) throw new Refusal('A selector Playwright would read as more than CSS or XPath', ({ command }): Failure => ({ class: 'usage', message: `Could not ${command}: ${problem}` }))
  return step.by === 'css' ? step.selector : `xpath=${step.selector}`
}

/**
 * A placeholder as Retest matches text: the ends trimmed and each run of whitespace read as one space, whole and
 * case-sensitive, or with `exact: false` any part in any case. Playwright's own placeholder finder compares the attribute
 * as written, spaces and all, so the text is given to it as a pattern that reads spaces as Retest does.
 *
 * @example spacedPattern('Search everything', true) // /^\s*Search\s+everything\s*$/
 */
export function spacedPattern(text: string, exact: boolean): RegExp {
  const words = text.trim().split(/\s+/).map((word) => word.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&'))
  const joined = words.join('\\s+')
  return selectorPattern(exact ? new RegExp(`^\\s*${joined}\\s*$`) : new RegExp(joined, 'i'))
}

/**
 * Where a recipe's steps look: the page itself, or for a recipe with `frame`, the frame its path names, each frame
 * found by its element's recipe inside the frame before it and entered as Playwright's `contentFrame()`. Building it
 * asks the page nothing; a look checks each frame's element as it goes (`enterFrames`).
 *
 * @example frameScope(page, { by: 'text', text: 'Pay', frame: [{ by: 'css', selector: 'iframe#pay' }] }).scope // page.locator('iframe#pay').contentFrame()
 */
export function frameScope<L extends Matches<L>>(scope: FinderScope<L>, recipe: LocatorRecipe): { readonly ok: true; readonly scope: FinderScope<L> } | { readonly ok: false; readonly failure: Failure } {
  let within = scope
  for (const frame of recipe.frame ?? []) within = buildSteps(within, frameLocator(frame, recipe), scope).locator.contentFrame()
  return { ok: true, scope: within }
}

// A string is matched by `exact`, a pattern by its own flags.
function withText<L>(text: TextMatch, exact: boolean | undefined, dialect: LocatorDialect | undefined, find: (text: string | RegExp, exact: boolean | undefined) => L): L {
  const matched = textOf(text)
  return typeof matched === 'string' ? find(matched, exactOf(exact, dialect)) : find(matched, undefined)
}

// A test id by Playwright's own getByTestId for the default attribute, and by the selector it builds for one the config
// names (C-004). The attribute is checked again here, as a selector is in `selectorOf`, whatever made the recipe.
function testIdFinder<L extends Matches<L>>(scope: FinderScope<L>, step: Extract<FinderStep, { by: 'testId' }>): L {
  if (step.attribute === undefined) return scope.getByTestId(textOf(step.value))
  const problem = testIdAttributeProblem(step.attribute)
  if (problem !== undefined) throw new Refusal('A test id attribute that is not a plain name', ({ command }): Failure => ({ class: 'usage', message: `Could not ${command}: ${problem}` }))
  return scope.locator(testIdSelector(step.attribute, textOf(step.value)))
}

// Text goes to Playwright as it is, which quotes it; a pattern goes written so that none of its characters is one
// Playwright's splitter reads (selector-patterns.ts).
function textOf(text: TextMatch): string | RegExp {
  return typeof text === 'string' ? text : selectorPattern(new RegExp(text.pattern, text.flags))
}

// Retest's default is a whole, case-sensitive match; Playwright's dialect keeps Playwright's default of any part.
function exactOf(exact: boolean | undefined, dialect: LocatorDialect | undefined): boolean {
  return dialect === 'playwright' ? exact === true : exact !== false
}

/**
 * One look at a locator's matches, as the page answered it in one task, the page it read, and, for a look at the page's
 * own document, the page's change count as the look began.
 */
export type Look = { readonly observation: Observation; readonly page: PageFacts; readonly changes?: number }

/** One recipe a look reads, located. */
type Read = { readonly located: Extract<Located, { ok: true }>; readonly recipe: LocatorRecipe; readonly facts?: LookFacts | undefined; readonly near?: true | undefined }

/**
 * What one look at several recipes read: an observation and keys for each, the page, its change count, and for a look
 * inside frames the address of each frame's document it read on the way.
 */
type Looked = {
  readonly reads: readonly { readonly observation: Observation; readonly keys: readonly string[] }[]
  readonly page: PageFacts
  readonly changes?: number
  readonly documents?: readonly string[]
}

/**
 * Reads a located recipe's matches once, in one task of the page, with the page's address and title. Waits only while
 * the main frame is between two documents, within the call's time; a page still opening one when the time runs out
 * fails as a timeout that says so, and nothing was read. Inside a pinned command, a single match that is not the pinned
 * node refuses the command at once (`dispatchPinned`). A frame's element that matches several elements or holds no
 * frame, and a CSS selector the page cannot read, refuse the command at once, through the error it throws.
 */
export async function readLook(session: PageSession, located: { readonly locator: Locator; readonly steps: readonly LocatedStep[] }, recipe: LocatorRecipe, call: Call, facts?: LookFacts, near?: true): Promise<{ readonly ok: true; readonly look: Look } | { readonly ok: false; readonly failure: Failure }> {
  const pinned = pinnedKey(recipe)
  const looked = await lookAt(session, [{ located: { ok: true, ...located }, recipe, facts, near }], pinned !== undefined, `read ${describeLocator(recipe)}`, call)
  if (!looked.ok) return looked
  const [read] = looked.value.reads
  if (read === undefined) throw new Error('A look answered no read for its locator')
  if (pinned !== undefined && read.observation.count === 1 && read.keys[0] !== pinned) throw movedRefusal()
  const { page, changes } = looked.value
  return { ok: true, look: { observation: read.observation, page, ...(changes === undefined ? {} : { changes }) } }
}

/**
 * `observe` as the runner's look before an action takes it (review finding 7): the same look, keyed as a keyed read is,
 * so it also gives the key of each element it lists, to which the runner then pins the action (`dispatchPinned`).
 */
export async function observeKeyed(session: PageSession, recipe: LocatorRecipe, call: Call): Promise<{ readonly ok: true; readonly result: CommandResult; readonly keys: readonly string[] } | { readonly ok: false; readonly failure: Failure }> {
  const located = locate(session.page, recipe)
  if (!located.ok) return located
  const looked = await lookAt(session, [{ located, recipe }], true, `read ${describeLocator(recipe)}`, call)
  if (!looked.ok) return looked
  const [read] = looked.value.reads
  if (read === undefined) throw new Error('A look answered no read for its locator')
  const { page, changes } = looked.value
  return { ok: true, result: { ok: true, kind: 'observe', observation: read.observation, page, ...(changes === undefined ? {} : { changes }) }, keys: read.keys }
}

// One look at every recipe of `reads`, which share their frames, as `readLook` reads one: keyed when `keyed`.
async function lookAt(session: PageSession, reads: readonly Read[], keyed: boolean, described: string, call: Call): Promise<{ readonly ok: true; readonly value: Looked } | { readonly ok: false; readonly failure: Failure }> {
  const [first] = reads
  if (first === undefined) throw new Error('A look reads at least one locator')
  const framed = (first.recipe.frame ?? []).length > 0
  for (;;) {
    const opening = session.navigation.opening()
    if (opening !== undefined) {
      if (call.deadline.reached) return { ok: false, failure: unreadWhileOpening(described, opening, call) }
      await call.pause(retryPauseMs)
      continue
    }
    let navigated: string | undefined
    const stopListening = session.navigation.onNavigation((navigation) => {
      navigated = navigation.url
    })
    let value: Looked
    try {
      value = await readOnce(session, reads, framed, keyed, call)
    } catch (error) {
      stopListening()
      if (error instanceof Refusal) throw error
      const refused = await unreadableSelector(session.page, reads.map((read) => read.recipe), error, call)
      if (refused !== undefined) throw refused
      // A document that commits while the look runs takes the page's world with it; the look tries again in the new one.
      if (!isBetweenDocuments(error) || call.deadline.reached) throw error
      await call.pause(retryPauseMs)
      continue
    }
    stopListening()
    // A navigation that began or committed while the look ran may have let it read the document being left, so the look
    // is never returned: it reads again while time is left, and once the time is up it reads nothing.
    if (session.navigation.opening() !== undefined) continue
    if (navigated !== undefined) {
      if (call.deadline.reached) return { ok: false, failure: unreadWhileOpening(described, navigated, call) }
      continue
    }
    // A frame on the path that is on its way to another document holds the look as the main frame does.
    const leaving = value.documents === undefined ? undefined : frameNavigationsOf(session).openingIn(value.documents)
    if (leaving !== undefined) {
      if (call.deadline.reached) return { ok: false, failure: unreadWhileOpening(described, leaving, call) }
      await call.pause(retryPauseMs)
      continue
    }
    return { ok: true, value }
  }
}

async function readOnce(session: PageSession, reads: readonly Read[], framed: boolean, keyed: boolean, call: Call): Promise<Looked> {
  const [first] = reads
  if (first === undefined) throw new Error('A look reads at least one locator')
  let scope: FinderScope<Locator> = session.page
  let hidden = false
  let page: PageFacts | undefined
  let documents: string[] = []
  // For toBeInViewport, the part of the innermost frame's viewport a person could see (lane D2).
  let frameArea: Edges | undefined
  if (framed) {
    // Follows the page's frames from this look on, so a frame that sets off from now is known to the check below.
    frameNavigationsOf(session)
    const path = await enterFrames(session.page, first.recipe, call, { view: first.facts?.viewport === true })
    if (!path.found) {
      const unseen = (): { observation: Observation; keys: string[] } => ({ observation: { ...emptyObservation(), emptyStep: path.empty }, keys: [] })
      return { reads: reads.map(unseen), page: path.page ?? (await pageFacts(session, call)) }
    }
    scope = path.scope
    hidden = path.hidden
    page = path.page
    documents = [...path.documents]
    frameArea = path.window
  }
  await notePasswordFieldsInFrames(session)
  const targets: LookTarget[] = reads.map(({ located }) => ({ kept: located.steps.at(-1)?.kept ?? located.locator, steps: located.steps }))
  const answer = await lookOnce(scope, targets, { keyed, frameHidden: hidden, facts: noLookFacts(first.facts) ? undefined : first.facts, near: reads.length === 1 && first.near === true ? nearRequestFor(first.recipe) : undefined }, call)
  const observed: { observation: Observation; keys: readonly string[] }[] = []
  for (const [index, read] of answer.reads.entries()) {
    const target = targets[index]
    if (target === undefined) throw new Error('The look engine answered a read for no locator')
    const empty = read.count === 0 ? await firstEmptyStep(target.steps, call) : undefined
    observed.push({ observation: observationOf(read, empty === undefined ? {} : { emptyStep: empty }, frameArea), keys: read.keys ?? [] })
  }
  if (framed) return { reads: observed, page: page ?? (await pageFacts(session, call)), documents: [...documents, answer.page.href] }
  return { reads: observed, page: pageOfAnswer(answer), changes: noteChanges(session, answer) }
}

function observationOf(read: EngineRead, empty: Pick<Observation, 'emptyStep'>, frameArea: Edges | undefined): Observation {
  const { count, items, single } = read
  // Lanes D2 and D6: the facts a check or a read asked for, the one match's, each listed match's class attribute and
  // every match's text, and the part of the one match a person could see, its own document's part cut by the frames on
  // the way.
  const inView = single?.inView === undefined ? {} : { viewportRatio: inViewRatio(single.inView, frameArea) }
  const facts = { ...read.facts, ...single?.facts, ...inView, ...(read.classes === undefined ? {} : { classes: read.classes }) }
  return {
    count,
    visible: single?.visible ?? null,
    text: single?.text ?? null,
    value: single?.value ?? null,
    checked: single?.checked ?? null,
    enabled: single?.enabled ?? null,
    items,
    itemsTruncated: count > observedItemLimit,
    ...empty,
    ...(read.near === undefined || read.near.length === 0 ? {} : { near: read.near }),
    ...(single?.valueWithheld === undefined ? {} : { valueWithheld: single.valueWithheld }),
    ...(read.shownItems === undefined && single?.shownText === undefined ? {} : { textWithheld: { text: single?.shownText ?? single?.text ?? null, items: items.map((item, index) => read.shownItems?.[index] ?? item.text) } }),
    ...(Object.keys(facts).length === 0 ? {} : { facts }),
  }
}

// How long a frame is given to note its password fields before a look: a frame that does not answer by then, such as
// one between documents, is left as it is, and the look goes on.
const frameNoteMs = 500

/**
 * R1 (D143): before a look, every frame of the page notes its password fields in its own engine, so a field that a
 * button in another frame turns to text was noted while it was a password field. A page of one frame needs none, since
 * the look notes its own document. A frame that cannot answer is passed over. Each note's selector is held to lane D1's
 * check (joined-selector.ts) before anything is sent.
 */
async function notePasswordFieldsInFrames(session: PageSession): Promise<void> {
  const frames = session.page.frames()
  if (frames.length <= 1) return
  const notes = frames.map((frame) => ownPartIn(frame, lookEngineName, notePasswordsPart))
  await Promise.all(
    notes.map(async (noting) => {
      let timer: NodeJS.Timeout | undefined
      const late = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, frameNoteMs)
      })
      try {
        await Promise.race([noting.count().then(() => undefined, () => undefined), late])
      } finally {
        clearTimeout(timer)
      }
    }),
  )
}

function emptyObservation(): Observation {
  return { count: 0, visible: null, text: null, value: null, checked: null, enabled: null, items: [], itemsTruncated: false }
}

// The page's own address and title, as the look engine reads them in the page's document.
async function pageFacts(session: PageSession, call: Call): Promise<PageFacts> {
  return pageOfAnswer(await pageAnswer(session, call))
}

async function pageAnswer(session: PageSession, call: Call): Promise<EngineAnswer> {
  return lookOnce(session.page, [], {}, call)
}

/** `observe`: one look at a locator, after the wait `after` asks for. */
export async function observe(session: PageSession, command: Extract<BrowserCommand, { kind: 'observe' }>, call: Call): Promise<CommandResult> {
  const located = locate(session.page, command.locator)
  if (!located.ok) return located
  const waitedMs = await waitAfter(session, command.after, call)
  const read = await readLook(session, located, command.locator, call, command.facts, command.near)
  if (!read.ok) return read
  const { page, changes } = read.look
  // Lane D6: an element's box is measured by Playwright itself, right after the look that found it (finders-reads.ts).
  const observation = command.facts?.box === true ? await withBox(read.look.observation, located.locator, call) : read.look.observation
  return { ok: true, kind: 'observe', observation, page, ...(changes === undefined ? {} : { changes }), ...(waitedMs > 0 ? { waitedMs } : {}) }
}

/**
 * `observePage`: the page's whole address and its title, as the page has them, each read up to `titleReadLimit` code
 * units, in Playwright's own world in one task. While another document is on its way nothing is read, as for any look
 * (C-054): the look waits for that document, and fails once its time is up, naming the address it was opening.
 */
export async function observePage(session: PageSession, command: Extract<BrowserCommand, { kind: 'observePage' }>, call: Call): Promise<CommandResult> {
  const waitedMs = await waitAfter(session, command.after, call)
  const read = await readPageLook(session, call)
  if ('failure' in read) return { ok: false, failure: read.failure }
  const { href, hrefLength, title, titleLength } = read
  const cut: PageLookPart[] = [...(hrefLength > titleReadLimit ? ['url' as const] : []), ...(title !== null && titleLength > titleReadLimit ? ['title' as const] : [])]
  const observation: PageObservation = { url: href, title, ...(cut.length === 0 ? {} : { cut }) }
  const base = session.baseUrl === undefined ? null : URL.parse(session.baseUrl)
  const baseUrl = base === null || !isWebUrl(base) ? {} : { baseUrl: originAndPath(base) }
  const address = URL.parse(href)
  const shown = title === null || title === '' ? {} : { title }
  const page = address === null ? {} : { page: { url: originAndPath(address), ...shown } }
  const changes = changeCountOf(session).total
  return { ok: true, kind: 'observePage', observation, ...baseUrl, changes, ...(waitedMs > 0 ? { waitedMs } : {}), ...page }
}

type PageLook = { readonly href: string; readonly hrefLength: number; readonly title: string | null; readonly titleLength: number }

// The page's address and title from the look engine, read once no other document is on its way, or the failure of a
// look whose time ran out while one still was. A read a document took away is read again in the next.
async function readPageLook(session: PageSession, call: Call): Promise<PageLook | { readonly failure: Failure }> {
  for (;;) {
    const opening = session.navigation.opening()
    if (opening !== undefined) {
      if (call.deadline.reached) return { failure: unreadWhileOpening('read the page', opening, call) }
      await call.pause(retryPauseMs)
      continue
    }
    try {
      const answer = await pageAnswer(session, call)
      noteChanges(session, answer)
      if (session.navigation.opening() !== undefined) continue
      const { href, hrefLength, title, titleLength } = answer.page
      return { href, hrefLength, title, titleLength }
    } catch (error) {
      if (!isBetweenDocuments(error) || call.deadline.reached) throw error
      await call.pause(retryPauseMs)
    }
  }
}

/**
 * Element identity's keyed read: each locator's matches read as `observe` reads them, all in one task of the document
 * their frames lead to, and each element listed given the key the look engine keeps for that node in that document.
 * Locators in different frames are refused, since one task reads one document. Sends no input, and never throws for a
 * page problem: the answer carries the failure.
 */
export async function readElements(session: PageSession, locators: readonly LocatorRecipe[], timeoutMs: number, signal?: AbortSignal): Promise<KeyedReading> {
  const described = `read ${locators.map((locator) => describeLocator(locator)).join(' and ')}`
  let call: Call
  try {
    call = new Call({ timeoutMs, signal })
  } catch (error) {
    return { ok: false, failure: { class: 'usage', message: `Could not ${described}: ${errorMessage(error)}` } }
  }
  try {
    await session.navigation.settleTitles(call.deadline)
    signal?.throwIfAborted()
    const lost = session.lost()
    if (lost !== undefined) return { ok: false, failure: connectionEnded(described, false, lost) }
    const [first, ...rest] = locators
    if (first === undefined) return { ok: false, failure: { class: 'usage', message: 'A keyed read reads at least one locator.' } }
    if (!rest.every((locator) => sameFramePath(locator.frame, first.frame))) {
      return { ok: false, failure: { class: 'usage', message: `Could not ${described}: its locators are in different frames, and Retest reads them together in one document only.` } }
    }
    const reads: Read[] = []
    for (const recipe of locators) {
      const located = locate(session.page, recipe)
      if (!located.ok) return located
      reads.push({ located, recipe })
    }
    const looked = await lookAt(session, reads, true, described, call)
    if (!looked.ok) return looked
    const keyedReads: KeyedRead[] = looked.value.reads.map(({ observation, keys }) => ({ observation, keys }))
    return { ok: true, reads: keyedReads, page: looked.value.page }
  } catch (error) {
    return { ok: false, failure: failureFromPlaywright(error, { command: described, timeoutMs, inputSent: false, lost: session.lost(), signal }) }
  }
}

function unreadWhileOpening(command: string, opening: string, call: Call): Failure {
  const target = URL.parse(opening)
  const address = target === null ? opening : originAndPath(target)
  const budget = call.deadline.budgetMs
  return {
    class: 'timeout',
    message: `Could not ${command} within ${budget} ms: the page was still opening ${address}, so Retest read nothing.`,
    details: { check: 'navigation', url: address, waitedMs: budget },
  }
}

import type { BrowserCommand } from '../../browser/contract.ts'
import type { CommandResult, Observation, PageLookPart, PageObservation } from '../../protocol/commands.ts'
import type { Failure } from '../../protocol/failures.ts'
import type { EmptyStep, LocatorDialect, LocatorRecipe, LocatorStep, TextMatch } from '../../protocol/locator.ts'
import type { PageFacts } from '../../protocol/page-facts.ts'
import type { Call } from './call.ts'
import type { Locator } from './library.ts'
import type { FinderScope, LocatedStep } from './locators.ts'
import type { PageSession } from './session.ts'
import { pageFactsOf } from '../../browser/document-facts.ts'
import { originAndPath } from '../../browser/page-url.ts'
import { observedItemLimit } from '../../protocol/commands.ts'
import { describeLocator } from '../../protocol/locator.ts'
import { titleReadLimit } from '../../protocol/page-facts.ts'
import { parse, s } from '../../protocol/schema.ts'
import { isWebUrl } from '../../protocol/url.ts'
import { isBetweenDocuments } from './errors.ts'
import { locate } from './locators.ts'
import { notBuilt } from './not-built.ts'

// Lane B1, looks and finders: how one step of a recipe becomes a Playwright finder, frames, shadow roots, whole-text
// matching (R9), element identity, and the looks themselves. The foundation built the finders for every step kind and
// the look for one locator and for the page. Frames, the change count a look can wait on, and element identity are this
// lane's to build; element identity's two members, readElements and dispatchTo, are left off the page until then, so the
// agent sessions take the path they take on a driver without it.
//
// A look reads the page in one call, as the old drivers do, so the count, the text and the page's address all come from
// the same moment. The call runs through Locator.evaluateAll, which runs in the page's own world, where the page's
// scripts could change what Retest reads. The old Chromium driver reads in a world of its own. Probe A1 says where a
// look can run apart from the page on each engine; moving it there is this lane's.

/** How long a look waits between two tries while the page is between two documents. */
const retryPauseMs = 20

/**
 * The Playwright finder one step makes inside `scope`, before its pick. A name or text is matched whole and
 * case-sensitive unless the recipe says `exact: false` (R9); under Playwright's own dialect, a recipe from a test Retest
 * runs under `--playwright`, the default is Playwright's, a case-insensitive match on any part.
 *
 * @example stepFinder(page, { by: 'text', text: 'Saved' }, undefined) // page.getByText('Saved', { exact: true })
 */
export function stepFinder<L>(scope: FinderScope<L>, step: LocatorStep, dialect: LocatorDialect | undefined): L {
  switch (step.by) {
    case 'testId':
      return scope.getByTestId(step.value)
    case 'css':
      return scope.locator(step.selector)
    case 'role': {
      if (step.name === undefined) return scope.getByRole(step.role)
      const name = textOf(step.name)
      return typeof name === 'string' ? scope.getByRole(step.role, { name, exact: exactOf(step.exact, dialect) }) : scope.getByRole(step.role, { name })
    }
    case 'label':
      return withText(step.text, step.exact, dialect, (text, exact) => (exact === undefined ? scope.getByLabel(text) : scope.getByLabel(text, { exact })))
    case 'text':
      return withText(step.text, step.exact, dialect, (text, exact) => (exact === undefined ? scope.getByText(text) : scope.getByText(text, { exact })))
    case 'placeholder':
      return withText(step.text, step.exact, dialect, (text, exact) => (exact === undefined ? scope.getByPlaceholder(text) : scope.getByPlaceholder(text, { exact })))
  }
}

/**
 * Where a recipe's steps look: the page itself, or for a recipe with `frame`, the frame it names. Frames are not built
 * yet, so a recipe inside one is refused by name.
 */
export function frameScope<L>(scope: FinderScope<L>, recipe: LocatorRecipe): { readonly ok: true; readonly scope: FinderScope<L> } | { readonly ok: false; readonly failure: Failure } {
  if (recipe.frame !== undefined && recipe.frame.length > 0) return { ok: false, failure: notBuilt(`A locator inside a frame, ${describeLocator(recipe)},`) }
  return { ok: true, scope }
}

// A string is matched by `exact`, a pattern by its own flags.
function withText<L>(text: TextMatch, exact: boolean | undefined, dialect: LocatorDialect | undefined, find: (text: string | RegExp, exact: boolean | undefined) => L): L {
  const matched = textOf(text)
  return typeof matched === 'string' ? find(matched, exactOf(exact, dialect)) : find(matched, undefined)
}

function textOf(text: TextMatch): string | RegExp {
  return typeof text === 'string' ? text : new RegExp(text.pattern, text.flags)
}

// Retest's default is a whole, case-sensitive match; Playwright's dialect keeps Playwright's default of any part.
function exactOf(exact: boolean | undefined, dialect: LocatorDialect | undefined): boolean {
  return dialect === 'playwright' ? exact === true : exact !== false
}

// The look as the page answers it: the matches' count and first items, one match's state, and the page it read.
const lookSchema = s.object({
  count: s.number({ integer: true, min: 0 }),
  items: s.array(s.object({ text: s.string(), visible: s.boolean() })),
  single: s.nullable(
    s.object({
      visible: s.boolean(),
      text: s.string(),
      value: s.nullable(s.string()),
      checked: s.nullable(s.boolean()),
      enabled: s.boolean(),
    }),
  ),
  href: s.string(),
  title: s.string(),
})

/** One look at a locator's matches, as the page answered it in one call, and the page it read. */
export type Look = { readonly observation: Observation; readonly page: PageFacts }

// The look's function, which runs in the page. Retest compiles without the DOM's types, so it is text, as the old
// drivers' page scripts are. It reads what the old Chromium driver's look reads, in the same way: an element's text is
// that of its text nodes, outside script, style, template and noscript, then its open shadow root's.
const lookSource = String.raw`
  const { limit, titleLimit } = options
  const skipped = ['script', 'style', 'template', 'noscript']
  const childrenOf = (node) => (node instanceof Element && node.shadowRoot ? [...node.childNodes, ...node.shadowRoot.childNodes] : [...node.childNodes])
  const textOf = (element) => {
    let text = ''
    for (const child of childrenOf(element)) {
      if (child.nodeType === Node.TEXT_NODE) text += child.data
      else if (child instanceof Element && !skipped.includes(child.localName)) text += textOf(child)
    }
    return text
  }
  const isVisible = (element) => {
    if (typeof element.checkVisibility === 'function' && !element.checkVisibility()) return false
    if (getComputedStyle(element).visibility !== 'visible') return false
    const box = element.getBoundingClientRect()
    return box.width > 0 && box.height > 0
  }
  const parentOf = (node) => node.parentElement ?? (node.parentNode instanceof ShadowRoot ? node.parentNode.host : null)
  const isDisabled = (element) => {
    if (element.matches(':disabled')) return true
    for (let current = element; current instanceof Element; current = parentOf(current)) {
      const value = current.getAttribute('aria-disabled')
      if (value === 'true') return true
      if (value === 'false') return false
    }
    return false
  }
  const checkableRoles = ['checkbox', 'switch', 'menuitemcheckbox', 'radio', 'menuitemradio']
  const checkedOf = (element) => {
    if (element instanceof HTMLInputElement && (element.type === 'checkbox' || element.type === 'radio')) return element.checked
    const role = (element.getAttribute('role') ?? '').trim().split(/\s+/)[0]
    return checkableRoles.includes(role) ? element.getAttribute('aria-checked') === 'true' : null
  }
  const cut = (text) => {
    if (text.length <= titleLimit) return text
    const code = text.charCodeAt(titleLimit - 1)
    return text.slice(0, code >= 0xd800 && code <= 0xdbff ? titleLimit - 1 : titleLimit)
  }
  const items = elements.slice(0, limit).map((element) => ({ text: textOf(element), visible: isVisible(element) }))
  const facts = { href: location.href, title: cut(document.title) }
  if (elements.length !== 1) return { count: elements.length, items, single: null, ...facts }
  const element = elements[0]
  const isField = element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement
  const single = { visible: isVisible(element), text: textOf(element), value: isField ? element.value : null, checked: checkedOf(element), enabled: !isDisabled(element) }
  return { count: 1, items, single, ...facts }
`

type LookOptions = { readonly limit: number; readonly titleLimit: number }
type PageFunction = (elements: unknown[], options: LookOptions) => unknown

// Made once from its text. Playwright sends a function's own text to the page and calls it there with the matches.
const lookFunction = new Function('elements', 'options', lookSource) as PageFunction

/**
 * Reads a located recipe's matches once, in one call of the page, with the page's address and title from the same
 * moment. Waits only while the main frame is between two documents, within the call's time; a page still opening one
 * when the time runs out fails as a timeout that says so, and nothing was read.
 */
export async function readLook(session: PageSession, located: { readonly locator: Locator; readonly steps: readonly LocatedStep[] }, recipe: LocatorRecipe, call: Call): Promise<{ readonly ok: true; readonly look: Look } | { readonly ok: false; readonly failure: Failure }> {
  const described = `read ${describeLocator(recipe)}`
  for (;;) {
    const opening = session.navigation.opening()
    if (opening !== undefined) {
      if (call.deadline.reached) return { ok: false, failure: unreadWhileOpening(described, opening, call) }
      await call.pause(retryPauseMs)
      continue
    }
    try {
      const answer = await call.within(located.locator.evaluateAll(lookFunction, { limit: observedItemLimit, titleLimit: titleReadLimit }))
      const read = parse(lookSchema, answer)
      if (!read.ok) throw new Error(`The page answered a look Retest cannot read: ${read.issues.map((issue) => `${issue.path} ${issue.message}`).join('; ')}`)
      const { count, items, single, href, title } = read.value
      const empty = count === 0 ? await firstEmptyStep(located.steps, call) : undefined
      const emptyStep = empty === undefined ? {} : { emptyStep: empty }
      const observation: Observation = {
        count,
        visible: single?.visible ?? null,
        text: single?.text ?? null,
        value: single?.value ?? null,
        checked: single?.checked ?? null,
        enabled: single?.enabled ?? null,
        items,
        itemsTruncated: count > observedItemLimit,
        ...emptyStep,
      }
      return { ok: true, look: { observation, page: pageFactsOf({ href, title }) } }
    } catch (error) {
      // A document that commits while the look runs takes the page's world with it; the look tries again in the new one.
      if (!isBetweenDocuments(error) || call.deadline.reached) throw error
      await call.pause(retryPauseMs)
    }
  }
}

/** `observe`: one look at a locator, after the wait `after` asks for. */
export async function observe(session: PageSession, command: Extract<BrowserCommand, { kind: 'observe' }>, call: Call): Promise<CommandResult> {
  const located = locate(session.page, command.locator)
  if (!located.ok) return located
  const waitedMs = await waitAfter(command.after, call)
  const read = await readLook(session, located, command.locator, call)
  if (!read.ok) return read
  return { ok: true, kind: 'observe', observation: read.look.observation, page: read.look.page, ...(waitedMs > 0 ? { waitedMs } : {}) }
}

/**
 * `observePage`: the page's whole address and its title, as the page has them, each read up to `titleReadLimit` code
 * units; the title is null while another document is on its way.
 */
export async function observePage(session: PageSession, command: Extract<BrowserCommand, { kind: 'observePage' }>, call: Call): Promise<CommandResult> {
  const waitedMs = await waitAfter(command.after, call)
  const href = session.page.url()
  const opening = session.navigation.opening() !== undefined
  const title = opening ? null : await call.within(session.page.title())
  const cut: PageLookPart[] = [...(href.length > titleReadLimit ? ['url' as const] : []), ...(title !== null && title.length > titleReadLimit ? ['title' as const] : [])]
  const observation: PageObservation = { url: href.slice(0, titleReadLimit), title: title === null ? null : title.slice(0, titleReadLimit), ...(cut.length === 0 ? {} : { cut }) }
  const base = session.baseUrl === undefined ? null : URL.parse(session.baseUrl)
  const baseUrl = base === null || !isWebUrl(base) ? {} : { baseUrl: originAndPath(base) }
  const address = URL.parse(href)
  const shown = title === null || title === '' ? {} : { title: title.slice(0, titleReadLimit) }
  const page = address === null ? {} : { page: { url: originAndPath(address), ...shown } }
  return { ok: true, kind: 'observePage', observation, ...baseUrl, ...(waitedMs > 0 ? { waitedMs } : {}), ...page }
}

// A look that first waits for the page to change. This driver counts no changes yet, so it waits the time `after` gives
// in full, within the look's own time, and says how long.
async function waitAfter(after: { readonly changes: number; readonly waitMs: number } | undefined, call: Call): Promise<number> {
  if (after === undefined || after.waitMs <= 0) return 0
  const started = performance.now()
  await call.pause(after.waitMs)
  return Math.round(performance.now() - started)
}

// The first step of a recipe that kept no element, and how many it matched before its pick; none when that is the last
// step and it matched nothing, which the count of none already says, as the old drivers' looks leave it out.
async function firstEmptyStep(steps: readonly LocatedStep[], call: Call): Promise<EmptyStep | undefined> {
  for (const [index, step] of steps.entries()) {
    const kept = await call.within(step.kept.count())
    if (kept > 0) continue
    const matched = step.pick === undefined ? 0 : await call.within(step.matched.count())
    return index === steps.length - 1 && matched === 0 ? undefined : { step: index, matched }
  }
  return undefined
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

import type { Failure } from '../../protocol/failures.ts'
import type { EmptyStep, LocatorRecipe, LocatorStep } from '../../protocol/locator.ts'
import type { PageFacts } from '../../protocol/page-facts.ts'
import type { Call } from './call.ts'
import type { AnswerFlags, EngineAnswer } from './finders-engine.ts'
import type { Edges, FrameView } from './finders-viewport.ts'
import type { Frame, Locator, Page, Request } from './library.ts'
import type { FinderScope, LocatedStep } from './locators.ts'
import type { PageSession } from './session.ts'
import { pageFactsOf } from '../../browser/document-facts.ts'
import { describeFrames, describeStep, everyStep, frameLocator, stringLiteral, writtenXPath } from '../../protocol/locator.ts'
import { Refusal } from './errors.ts'
import { answerPart, collectPart, newRequest, readAnswer } from './finders-engine.ts'
import { frameWindow } from './finders-viewport.ts'
import { traceFrame } from './frame-trace.ts'
import { buildSteps } from './locators.ts'

// How a look reaches the page: the look engine's one call for a set of located recipes, the frames on a recipe's path
// found one document at a time, and the refusals a look makes before it reads anything. Every call here runs in
// Playwright's own world (finders-engine.ts); nothing evaluates in the page's world.

/** A recipe's elements as Playwright locates them: the last step's locator before any pin, and every step. */
export type LookTarget = { readonly kept: Locator; readonly steps: readonly LocatedStep[] }

/**
 * One call of the look engine: each target's elements noted in a group of its own, then every group read, with the
 * document's address, title and change count, in the same task of the page. `scope` is where the targets' steps start,
 * the page or a frame, whose document the answer reads.
 */
export async function lookOnce(scope: FinderScope<Locator>, targets: readonly LookTarget[], flags: AnswerFlags, call: Call): Promise<EngineAnswer> {
  const request = newRequest()
  const answer = scope.locator(answerPart(request, targets.length, flags))
  const collectors = targets.map((target, group) => target.kept.locator(collectPart(request, group)))
  // Playwright evaluates `a.or(b)` as a's parts, then b from the document, in one call: so each group is noted before
  // the answer reads it.
  const [first, ...rest] = collectors
  const joined = first === undefined ? answer : [...rest, answer].reduce((left, right) => left.or(right), first)
  const text = await call.within(joined.textContent({ timeout: call.deadline.commandTimeoutMs }))
  return readAnswer(text, targets.length)
}

/** A page's address and title as a look's answer read them. */
export function pageOfAnswer(answer: EngineAnswer): PageFacts {
  return pageFactsOf({ href: answer.page.href, title: answer.page.title })
}

/**
 * The frames on a recipe's path, entered one document at a time from the page: the scope its own steps look in, and
 * whether a frame on the way is hidden, so that nothing inside it reads as shown; or, when one of the frames is not
 * there, which one, as the empty step a look reports. `page` is the page's own address and title, read in the page's
 * document with the first frame's element. A frame's element that matches several elements, or one that holds no frame,
 * is refused at once, by a `Refusal` the command words. With `view`, for `toBeInViewport` (lane D2), each frame's element
 * is read for the part of the frame its parent shows, and `window` is the part of the innermost frame's viewport a person
 * could see, in that frame's own coordinates (finders-viewport.ts).
 */
export type FramePath =
  | {
      readonly found: true
      readonly scope: FinderScope<Locator>
      readonly hidden: boolean
      readonly page: PageFacts | undefined
      readonly documents: readonly string[]
      readonly window?: Edges | undefined
    }
  | { readonly found: false; readonly empty: EmptyStep; readonly page: PageFacts | undefined }

export async function enterFrames(page: Page, recipe: LocatorRecipe, call: Call, { view = false }: { readonly view?: boolean } = {}): Promise<FramePath> {
  const path = recipe.frame ?? []
  let scope: FinderScope<Locator> = page
  let hidden = false
  let shownPage: PageFacts | undefined
  // The address of each frame's document on the way, as the look of the frame inside it read it.
  const documents: string[] = []
  const views: FrameView[] = []
  for (const [place, frame] of path.entries()) {
    const built = buildSteps(scope, frameLocator(frame, recipe), page)
    const answer = await lookOnce(scope, [{ kept: built.locator, steps: built.steps }], { frameCheck: true, frameView: view }, call)
    if (place === 0) shownPage = pageOfAnswer(answer)
    else documents.push(answer.page.href)
    const [read] = answer.reads
    if (read === undefined) throw new Error('The look engine answered no read for a frame')
    const named = describeFrames(path.slice(0, place + 1), recipe.dialect).slice(0, -1)
    if (read.count === 0) {
      const empty = await firstEmptyStep(built.steps, call)
      const last = built.steps.length - 1
      return { found: false, empty: { frame: place, step: empty?.step ?? last, matched: empty?.matched ?? 0 }, page: shownPage }
    }
    if (read.count > 1) throw frameAmbiguous(named, place, read.count)
    const facts = read.frame
    if (facts === undefined) throw new Error('The look engine answered no frame facts for a frame')
    if (!facts.isFrame) throw notAFrame(named, place, facts.element)
    hidden ||= !facts.visible
    if (view) {
      if (facts.view === undefined) throw new Error('The look engine answered no view of a frame')
      views.push(facts.view)
    }
    scope = built.locator.contentFrame()
  }
  return { found: true, scope, hidden, page: shownPage, documents, ...(view ? { window: frameWindow(views) } : {}) }
}

/**
 * The navigations of a page's frames that are on their way, as Playwright tells them: from a frame's navigation request
 * until the frame commits a document, the request ends, or the frame goes. The main frame's are the navigation lane's.
 */
export class FrameNavigations {
  readonly #pending = new Map<Request, Frame>()
  // Navigations the guard heard a frame's document begin, by that document's address, until Playwright tells of their
  // request, the frame commits, or a short time passes.
  readonly #begun = new Map<string, { readonly url: string; readonly until: number; readonly frame?: Frame }>()

  constructor(page: Page, onListenerError: (error: unknown) => void) {
    const guarded = <T>(listener: (value: T) => void) => (value: T): void => {
      try {
        listener(value)
      } catch (error) {
        onListenerError(error)
      }
    }
    const ended = guarded((request: Request) => this.#pending.delete(request))
    // A response the frame has not committed yet: the frame commits its document a moment after its request finished,
    // and on a busy machine a look came in between and read the document it was leaving (browser-leaving-page on
    // macOS). Looks into that document wait until the frame commits, for a short time at most, as one that commits
    // nothing, such as an answer of no content or a download, never commits.
    const finished = guarded((request: Request) => {
      const frame = this.#pending.get(request)
      if (frame === undefined) return
      this.#pending.delete(request)
      traceFrame(`finished ${request.url()} in ${frame.url()}`)
      this.#begun.set(withoutFragment(frame.url()), { url: request.url(), until: performance.now() + begunWaitMs, frame })
    })
    const settled = guarded((frame: Frame) => {
      if (frame.parentFrame() !== null) traceFrame(`committed ${frame.url()}`)
      for (const [request, asked] of this.#pending) if (asked === frame) this.#pending.delete(request)
      this.#begun.delete(withoutFragment(frame.url()))
      for (const [document, begun] of this.#begun) if (begun.frame === frame) this.#begun.delete(document)
    })
    page.on('request', guarded((request: Request) => this.#requested(request)))
    page.on('requestfinished', finished)
    page.on('requestfailed', ended)
    page.on('framenavigated', settled)
    page.on('framedetached', settled)
  }

  /** The address a frame now showing one of `documents` is on its way to, or undefined while none is. */
  openingIn(documents: readonly string[]): string | undefined {
    const shown = new Set(documents.map(withoutFragment))
    for (const [request, frame] of this.#pending) if (shown.has(withoutFragment(frame.url()))) return request.url()
    for (const document of shown) {
      const begun = this.#begun.get(document)
      if (begun !== undefined && performance.now() < begun.until) return begun.url
    }
    return undefined
  }

  /**
   * The guard heard the document at `documentHref`, in a frame, begin a navigation to `url` during a command's input:
   * until Playwright tells of its request, or the frame commits, a look into that document waits, for a short time at
   * most, as it waits for a navigation it was told of.
   */
  begun(documentHref: string, url: string): void {
    traceFrame(`begun ${url} from ${documentHref}`)
    this.#begun.set(withoutFragment(documentHref), { url, until: performance.now() + begunWaitMs })
  }

  #requested(request: Request): void {
    if (!request.isNavigationRequest()) return
    let frame: Frame
    try {
      frame = request.frame()
    } catch {
      // A request with no frame, as a service worker's, opens no frame's document.
      return
    }
    if (frame.parentFrame() === null) return
    traceFrame(`request ${request.url()} in ${frame.url()}`)
    this.#pending.set(request, frame)
    this.#begun.delete(withoutFragment(frame.url()))
  }
}

// How long a navigation the guard heard a frame's document begin holds looks with no request told: the browser tells of
// its request within moments, so this bounds only a navigation the page dropped after the guard heard it.
const begunWaitMs = 2000

const frameNavigations = new WeakMap<PageSession, FrameNavigations>()

/**
 * The navigations of the page's frames, followed from the first look into a frame of the page on. A frame navigation
 * that set off before that look is not known.
 */
export function frameNavigationsOf(session: PageSession): FrameNavigations {
  const known = frameNavigations.get(session)
  if (known !== undefined) return known
  const made = new FrameNavigations(session.page, session.onListenerError)
  frameNavigations.set(session, made)
  return made
}

function withoutFragment(address: string): string {
  const hash = address.indexOf('#')
  return hash === -1 ? address : address.slice(0, hash)
}

/**
 * The first step of a recipe that kept no element, and how many it matched before its pick; none when that is the last
 * step and it matched nothing, which the count of none already says, as the old drivers' looks leave it out.
 */
export async function firstEmptyStep(steps: readonly LocatedStep[], call: Call): Promise<EmptyStep | undefined> {
  // A single step with no pick that matched nothing says no more than the count of none.
  const [only] = steps
  if (steps.length === 1 && only?.pick === undefined) return undefined
  for (const [index, step] of steps.entries()) {
    const kept = await call.within(step.kept.count())
    if (kept > 0) continue
    const matched = step.pick === undefined ? 0 : await call.within(step.matched.count())
    return index === steps.length - 1 && matched === 0 ? undefined : { step: index, matched }
  }
  return undefined
}

function frameAmbiguous(frame: string, place: number, count: number): Refusal {
  return new Refusal(`A frame's element matches ${count} elements`, ({ command }) => ({
    class: 'ambiguous',
    message: `Could not ${command}: ${frame} matches ${count} elements, and a frame's locator must match exactly one. Retest sent nothing.`,
    details: { frame: place, count },
  }))
}

function notAFrame(frame: string, place: number, element: string): Refusal {
  return new Refusal("A frame's element holds no frame", ({ command }) => ({
    class: 'usage',
    message: `Could not ${command}: ${frame} found ${element}, which is not a frame. frame() takes the locator of an <iframe> or a <frame>.`,
    details: { frame: place, element },
  }))
}

// The words Playwright 1.65.1 and the three engines use for a selector they cannot read: Playwright's own parser, or the
// browser's when Playwright hands it a part, as Chromium's and Firefox's "is not a valid selector" and WebKit's
// SyntaxError, "The string did not match the expected pattern". An XPath the browser cannot read is a SyntaxError on
// all three, and Chromium says it "is not a valid XPath expression".
const unreadableWords = /SyntaxError|is not a valid selector|is not a valid XPath expression|while parsing css selector|Error while parsing selector|Unexpected token/

type SelectorStep = Extract<LocatorStep, { by: 'css' | 'xpath' }>

/**
 * The refusal of a look whose CSS or XPath the page cannot read, naming the first such step it cannot, or undefined when
 * `error` is about something else. Each CSS and XPath step of the recipes, those of the locators they hold included, is
 * tried alone, in the page, to find the one; the selector is the test's own, so it is quoted.
 */
export async function unreadableSelector(page: Page, recipes: readonly LocatorRecipe[], error: unknown, call: Call): Promise<Refusal | undefined> {
  if (!unreadableWords.test(firstLine(error))) return undefined
  const steps = recipes.flatMap((recipe) => everyStep(recipe).flatMap((step) => (step.by === 'css' || step.by === 'xpath' ? [{ step, recipe }] : [])))
  const [first] = steps
  if (first === undefined) return undefined
  for (const candidate of steps) {
    try {
      await call.within(page.locator(selectorOf(candidate.step)).count())
    } catch (tried) {
      if (unreadableWords.test(firstLine(tried))) return unreadable(candidate.step, candidate.recipe)
    }
  }
  return unreadable(first.step, first.recipe)
}

function selectorOf(step: SelectorStep): string {
  return step.by === 'xpath' ? `xpath=${step.selector}` : step.selector
}

function unreadable(step: SelectorStep, recipe: LocatorRecipe): Refusal {
  const selector = describeStep(step, recipe.dialect)
  const kind = step.by === 'xpath' ? 'XPath' : 'CSS selector'
  const written = step.by === 'xpath' ? writtenXPath(step.selector) : step.selector
  const valid = step.by === 'xpath' ? 'is not a valid XPath expression' : 'is not a valid selector'
  return new Refusal(`A ${kind} the page cannot read`, ({ command }): Failure => ({
    class: 'usage',
    message: `Could not ${command}: the page cannot read the ${kind} in ${selector}. ${stringLiteral(written)} ${valid}.`,
    details: { selector },
  }))
}

function firstLine(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.split('\n')[0] ?? ''
}

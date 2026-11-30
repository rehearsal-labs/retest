import type { BrowserCommand } from '../../browser/contract.ts'
import type { PictureRequest, TakenPicture } from '../../browser/screenshot.ts'
import type { FrameSource } from '../../media/capture.ts'
import type { CommandResult } from '../../protocol/commands.ts'
import type { Failure } from '../../protocol/failures.ts'
import type { RecordIdentity } from '../../protocol/identity.ts'
import type { LayoutBox, LayoutLook, MeasuredElement } from '../../protocol/layout.ts'
import type { EmptyStep, LocatorRecipe } from '../../protocol/locator.ts'
import type { PageFacts } from '../../protocol/page-facts.ts'
import type { MeasuredPage, MeasuredTarget } from './capture-measure.ts'
import type { PageSession } from './session.ts'
import { pageFactsOf } from '../../browser/document-facts.ts'
import { originAndPath } from '../../browser/page-url.ts'
import { BrowserError } from '../../browser/browser-error.ts'
import { measureLayout } from '../../browser/layout.ts'
import { errorMessage } from '../../protocol/failures.ts'
import { layoutLimits } from '../../protocol/layout.ts'
import { describeLocator, sameFramePath } from '../../protocol/locator.ts'
import { Call } from './call.ts'
import { measurePage } from './capture-measure.ts'
import { pageFrameSource } from './capture-frames.ts'
import { connectionEnded, failureFromPlaywright, isBetweenDocuments } from './errors.ts'
import { noteChanges, waitAfter } from './finders-changes.ts'
import { changesPart, readAnswer } from './finders-engine.ts'
import { enterFrames, frameNavigationsOf } from './finders-look.ts'
import { locate } from './locators.ts'

// Lane B5, pictures and layout: the screenshot, the picture a screenshot check compares, the layout measure, and frame
// sources for the recorder and for live frames. Pictures are Playwright's own, on Chromium, Firefox and WebKit, at the
// device scale, with no style put in the page for them: no caret hidden and no animation stopped, so a picture is what
// the old Chromium driver took and stored baselines still compare. The layout measure and the clip of an element's
// picture are read in Playwright's utility world, where the page's own scripts cannot change them (capture-measure.ts).
// Nothing here takes a picture on its own: the runner asks for each one through the pixel policy, and no trace, video
// or action decoration of Playwright's own is ever started.

const retryPauseMs = 20

/** How every picture of this driver is taken: as the page shows it, nothing hidden or stopped for the picture. */
const asShown = { caret: 'initial', animations: 'allow', scale: 'device' } as const

/**
 * A PNG of the page's viewport within `timeoutMs`, at the page's device scale. Sends no input. A page that cannot be
 * pictured throws a `BrowserError` with the failure.
 */
export async function screenshot(session: PageSession, timeoutMs: number): Promise<Uint8Array> {
  const call = new Call({ timeoutMs })
  const command = 'take a screenshot'
  const lost = session.lost()
  if (lost !== undefined) throw new BrowserError(connectionEnded(command, false, lost))
  for (;;) {
    try {
      return await session.page.screenshot({ type: 'png', ...asShown, timeout: call.deadline.commandTimeoutMs })
    } catch (error) {
      // A page between two documents, as between a failed navigation and its error page, is pictured once the next is there.
      if (isBetweenDocuments(error) && !call.deadline.reached && session.lost() === undefined) {
        await call.pause(retryPauseMs)
        continue
      }
      throw new BrowserError(failureFromPlaywright(error, { command, timeoutMs, inputSent: false, lost: session.lost() }), { cause: error })
    }
  }
}

/**
 * The picture a screenshot check compares, on every engine: the viewport, or the one shown element `request.locator`
 * finds, clipped to its box widened to whole CSS pixels, at the page's own scale. An element must be the one match,
 * shown, and inside the viewport, since a picture of it never scrolls the page; otherwise no picture is taken and
 * `target` says why. The element and the device scale factor are read in Playwright's utility world. Sends no input.
 */
export async function takePicture(session: PageSession, request: PictureRequest, timeoutMs: number, signal?: AbortSignal): Promise<TakenPicture> {
  const { locator } = request
  const described = locator === undefined ? 'take a picture of the page' : `take a picture of ${describeLocator(locator)}`
  let call: Call
  try {
    call = new Call({ timeoutMs, signal })
  } catch (error) {
    return { ok: false, failure: { class: 'usage', message: `Could not ${described}: ${errorMessage(error)}` } }
  }
  const lost = session.lost()
  if (lost !== undefined) return { ok: false, failure: connectionEnded(described, false, lost) }
  // The picture's clip is measured in the page's own coordinates, which an element in a frame does not have.
  if (locator !== undefined && (locator.frame ?? []).length > 0) {
    return { ok: false, failure: { class: 'unsupported', message: `Could not ${described}: Retest does this in the page's own document only, not inside a frame yet, so it sent nothing.`, details: { inputSent: false } } }
  }
  try {
    if (locator === undefined) {
      const read = await readSettled(session, [], { words: false, every: false }, call)
      if (!read.ok) return read
      const png = await session.page.screenshot({ type: 'png', ...asShown, timeout: call.deadline.commandTimeoutMs })
      return { ok: true, png, scale: read.measured.viewport.scale }
    }
    const located = locate(session.page, locator)
    if (!located.ok) return located
    const read = await readSettled(session, [located], { words: false, every: false }, call)
    if (!read.ok) return read
    const { look, measured, page } = read
    const [found] = look.targets
    const empty = measured.emptySteps[0]
    const counted = found === undefined ? { count: 0 } : { count: found.count, ...(empty === undefined ? {} : { emptyStep: empty }) }
    const element = found?.element
    if (counted.count !== 1 || element === undefined) return { ok: true, target: counted, page }
    if (!element.shown) return { ok: true, target: { count: 1, refused: 'hidden' }, page }
    const clip = enclosing(element.box)
    if (clip.left < 0 || clip.top < 0 || clip.right > look.edge || clip.bottom > look.viewport.height) return { ok: true, target: { count: 1, refused: 'outside' }, page }
    // Playwright's clip of a page's picture is measured from the viewport's top left corner, as the box is.
    const box = { x: clip.left, y: clip.top, width: clip.right - clip.left, height: clip.bottom - clip.top }
    const png = await session.page.screenshot({ type: 'png', ...asShown, clip: box, timeout: call.deadline.commandTimeoutMs })
    return { ok: true, png, scale: measured.viewport.scale, clip, page }
  } catch (error) {
    return { ok: false, failure: failureFromPlaywright(error, { command: described, timeoutMs, inputSent: false, lost: session.lost(), signal: call.signal }) }
  }
}

/**
 * `observeLayout`, the measure the layout checks read, on every engine: each locator's box, the boxes around it, its
 * words when asked, and the page's width, in one read in Playwright's utility world, measured by the old Chromium
 * driver's own rules (`measureLayout`), after the wait `after` asks for: until the page's change count passes
 * `after.changes`, or `after.waitMs`, as every look of the driver waits (finders-changes.ts). It answers with the
 * page's change count, for the next look's wait. Sends no input.
 */
export async function observeLayout(session: PageSession, command: Extract<BrowserCommand, { kind: 'observeLayout' }>, call: Call): Promise<CommandResult> {
  const recipes = [command.locator, command.other, ...(command.also ?? [])].filter((recipe): recipe is LocatorRecipe => recipe !== undefined)
  const [first] = recipes
  // One read measures one document, so the elements a look compares must be in the same frame, or both in the page.
  if (first !== undefined && !recipes.every((recipe) => sameFramePath(recipe.frame, first.frame))) {
    const described = `measure ${describeLocator(first)}`
    return { ok: false, failure: { class: 'usage', message: `Could not ${described}: its locators are in different frames, and Retest reads them together in one document only.` } }
  }
  const located: MeasuredTarget[] = []
  for (const recipe of recipes) {
    const found = locate(session.page, recipe)
    if (!found.ok) return found
    located.push(found)
  }
  const waitedMs = await waitAfter(session, command.after, call)
  const changes = await countChanges(session, call)
  const framed = first !== undefined && (first.frame ?? []).length > 0 ? first : undefined
  const read = await readSettled(session, located, { words: command.words === true, every: command.every === true }, call, framed)
  if (!read.ok) return read
  const { look, measured, page } = read
  const targets = look.targets.slice(0, recipes.length).map((target, index) => {
    const empty = measured.emptySteps[index]
    const counted = target.count === 0 && empty !== undefined ? { ...target, emptyStep: empty } : target
    return measured.each === undefined ? counted : { ...counted, elements: eachOf(look, measured.each[index] ?? []) }
  })
  // A look at every match measures each one alone after the targets, so which holds which says nothing: it is left out.
  const { nesting: _nesting, ...measuredLook } = look
  const observation = measured.each === undefined ? { ...look, targets } : { ...measuredLook, targets }
  return { ok: true, kind: 'observeLayout', observation, page, ...(changes === undefined ? {} : { changes }), ...(waitedMs > 0 ? { waitedMs } : {}) }
}

// Lane D2: each match of a target, as the read measured it alone, in document order.
function eachOf(look: LayoutLook, places: readonly number[]): MeasuredElement[] {
  return places.flatMap((place) => {
    const element = look.targets[place]?.element
    return element === undefined ? [] : [element]
  })
}

// The page's change count, read in Playwright's own world just before the measure, which is its own read: a change
// between the two then counts as one after the measure, so the next look's wait never misses it. Undefined while the main
// frame is between two documents; the next look then waits on its own delays.
async function countChanges(session: PageSession, call: Call): Promise<number | undefined> {
  try {
    const text = await call.within(session.page.locator(changesPart).textContent({ timeout: call.deadline.commandTimeoutMs }))
    return noteChanges(session, readAnswer(text, 0))
  } catch (error) {
    if (isBetweenDocuments(error)) return undefined
    throw error
  }
}

/** A frame source of the page for the session `asked` names; `own` is the session the page was named as. */
export function frameSource(session: PageSession, own: RecordIdentity | undefined, asked: RecordIdentity): FrameSource {
  return pageFrameSource(session, own, asked)
}

type Read = { readonly ok: true; readonly look: LayoutLook; readonly measured: MeasuredPage; readonly page: PageFacts }

// One read of the page, taken once the main frame is not between two documents, again when a document commits as it
// runs, within the call's time. Targets in a frame, which `framed` names, are measured in the frame's own document,
// reached as a look reaches it: each frame on the way one match, and none on its way to another document.
async function readSettled(session: PageSession, targets: readonly MeasuredTarget[], { words, every }: { readonly words: boolean; readonly every: boolean }, call: Call, framed?: LocatorRecipe): Promise<Read | { readonly ok: false; readonly failure: Failure }> {
  for (;;) {
    const opening = session.navigation.opening()
    if (opening !== undefined) {
      if (call.deadline.reached) return { ok: false, failure: unreadWhileOpening(opening, call) }
      await call.pause(retryPauseMs)
      continue
    }
    try {
      const limits = { words, limit: layoutLimits.descendants, ...(every ? { eachMost: layoutLimits.eachMost } : {}) }
      if (framed === undefined) {
        const measured = await measurePage(session.page, targets, limits, call)
        return { ok: true, look: measureLayout(measured.reading, words), measured, page: pageFactsOf(measured.page) }
      }
      // Follows the page's frames from this read on, so a frame that sets off from now is known below.
      const navigations = frameNavigationsOf(session)
      const path = await enterFrames(session.page, framed, call)
      if (!path.found) return withoutFrame(await measurePage(session.page, [], limits, call), targets.length, path.empty, words, path.page)
      const measured = await measurePage(path.scope, targets, limits, call)
      const leaving = navigations.openingIn([...path.documents, measured.page.href])
      if (leaving !== undefined) {
        if (call.deadline.reached) return { ok: false, failure: unreadWhileOpening(leaving, call) }
        await call.pause(retryPauseMs)
        continue
      }
      const look = measureLayout(measured.reading, words)
      return { ok: true, look: path.hidden ? hiddenTargets(look) : look, measured, page: path.page ?? pageFactsOf(measured.page) }
    } catch (error) {
      // A document that commits as the read runs takes the page's worlds with it; the read is taken again in the new one.
      if (!isBetweenDocuments(error) || call.deadline.reached) throw error
      await call.pause(retryPauseMs)
    }
  }
}

// A read whose frame is not there: the page around it as it stands, and each target matched nothing, at the frame.
function withoutFrame(measured: MeasuredPage, count: number, empty: EmptyStep, words: boolean, page: PageFacts | undefined): Read {
  const look = { ...measureLayout(measured.reading, words), targets: Array.from({ length: count }, () => ({ count: 0 })) }
  return { ok: true, look, measured: { ...measured, emptySteps: Array.from({ length: count }, () => empty) }, page: page ?? pageFactsOf(measured.page) }
}

// Elements inside a frame the page hides are hidden too, as an element inside any hidden element is; the frame's own
// document cannot tell, so the look says so for it.
function hiddenTargets(look: LayoutLook): LayoutLook {
  return { ...look, targets: look.targets.map((target) => (target.element === undefined ? target : { ...target, element: { ...target.element, shown: false } })) }
}

// The smallest box of whole pixels around a box, a thousandth of a pixel of rounding forgiven each way.
function enclosing(box: LayoutBox): LayoutBox {
  return { left: Math.floor(box.left + 1e-3), top: Math.floor(box.top + 1e-3), right: Math.ceil(box.right - 1e-3), bottom: Math.ceil(box.bottom - 1e-3) }
}

function unreadWhileOpening(opening: string, call: Call): Failure {
  const target = URL.parse(opening)
  const address = target === null ? opening : originAndPath(target)
  const budget = call.deadline.budgetMs
  return {
    class: 'timeout',
    message: `Could not measure the page within ${budget} ms: the page was still opening ${address}, so Retest read nothing.`,
    details: { check: 'navigation', url: address, waitedMs: budget },
  }
}

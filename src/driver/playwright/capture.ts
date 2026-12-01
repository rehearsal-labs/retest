import type { BrowserCommand } from '../../browser/contract.ts'
import type { PictureRequest, TakenPicture } from '../../browser/screenshot.ts'
import type { FrameSource } from '../../media/capture.ts'
import type { CommandResult } from '../../protocol/commands.ts'
import type { Failure } from '../../protocol/failures.ts'
import type { RecordIdentity } from '../../protocol/identity.ts'
import type { LayoutBox, LayoutLook, MeasuredElement } from '../../protocol/layout.ts'
import type { EmptyStep, LocatorRecipe } from '../../protocol/locator.ts'
import type { PageFacts } from '../../protocol/page-facts.ts'
import type { ScreenshotTarget } from '../../protocol/screenshot.ts'
import type { MeasuredPage, MeasuredTarget } from './capture-measure.ts'
import type { PageSession } from './session.ts'
import { pageFactsOf } from '../../browser/document-facts.ts'
import { originAndPath } from '../../browser/page-url.ts'
import { BrowserError } from '../../browser/browser-error.ts'
import { measureLayout } from '../../browser/layout.ts'
import { errorMessage } from '../../protocol/failures.ts'
import { layoutLimits } from '../../protocol/layout.ts'
import { describeLocator, sameFramePath } from '../../protocol/locator.ts'
import { defaultMaskColor } from '../../protocol/screenshot.ts'
import { Call } from './call.ts'
import { measurePage } from './capture-measure.ts'
import { pageFrameSource } from './capture-frames.ts'
import { placedElement, within } from './pictures-frames.ts'
import { maskedPicture, paintMasks, stilled } from './pictures-mask.ts'
import { connectionEnded, failureFromPlaywright, isBetweenDocuments } from './errors.ts'
import { noteChanges, waitAfter } from './finders-changes.ts'
import { changesPart, readAnswer } from './finders-engine.ts'
import { enterFrames, frameNavigationsOf } from './finders-look.ts'
import { locate } from './locators.ts'

// Lane B5, pictures and layout: the screenshot, the picture a screenshot check compares, the layout measure, and frame
// sources for the recorder and for live frames. Pictures are Playwright's own, on Chromium, Firefox and WebKit. A
// screenshot is taken as the page shows it, at the device scale. The picture a screenshot check compares is taken as
// Playwright's `toHaveScreenshot` takes it (lane D7, C-060): animations stopped, the text caret hidden, at CSS scale,
// unless the check asks otherwise; an element is scrolled into view first (C-059), and masks are painted over it in
// Retest's own process (C-061, pictures-mask.ts). The layout measure, the clip of an element's picture and the boxes of
// its masks are read in Playwright's utility world, where the page's own scripts cannot change them (capture-measure.ts).
// Nothing here takes a picture on its own: the runner asks for each one through the pixel policy, and no trace, video
// or action decoration of Playwright's own is ever started.

const retryPauseMs = 20

/** How a screenshot of this driver is taken: as the page shows it, nothing hidden or stopped for the picture. */
const asShown = { caret: 'initial', animations: 'allow', scale: 'device' } as const

/**
 * How the picture a screenshot check compares is taken: as the check's options say, and as Playwright's
 * `toHaveScreenshot` takes it where they say nothing (C-060).
 *
 * @example comparedAs({ scale: 'device' }) // { animations: 'disabled', caret: 'hide', scale: 'device' }
 */
export function comparedAs(request: PictureRequest): { animations: 'disabled' | 'allow'; caret: 'hide' | 'initial'; scale: 'css' | 'device' } {
  return { animations: request.animations ?? 'disabled', caret: request.caret ?? 'hide', scale: request.scale ?? 'css' }
}

/**
 * A PNG of the page's viewport within `timeoutMs`, at the page's device scale. Sends no input. A page that cannot be
 * pictured throws a `BrowserError` with the failure. A Chromium page opening another document is pictured by Chrome's
 * own capture (C-062).
 */
export async function screenshot(session: PageSession, timeoutMs: number): Promise<Uint8Array> {
  const call = new Call({ timeoutMs })
  const command = 'take a screenshot'
  const lost = session.lost()
  if (lost !== undefined) throw new BrowserError(connectionEnded(command, false, lost))
  if (session.engine === 'chromium' && session.navigation.opening() !== undefined) return chromeCapture(session, call, timeoutMs)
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

// Lane G5, C-062: while a Chromium page opens another document, Playwright's screenshot first asks the page for its
// layout, which the page being left does not answer until the next document is there: no answer in 4000 ms, measured on
// Linux with Chrome 158, for as long as the server held the document. Chrome's own capture of its view answered in 14 ms
// then, so the picture is that capture: the viewport as shown, at the device scale, as `asShown` takes it. Firefox and
// WebKit answered Playwright's screenshot in 8 to 24 ms in the same state, so they keep it.
async function chromeCapture(session: PageSession, call: Call, timeoutMs: number): Promise<Uint8Array> {
  try {
    const chrome = await call.within(session.context.newCDPSession(session.page))
    try {
      const { data } = await call.within(chrome.send('Page.captureScreenshot', { format: 'png' }))
      return Buffer.from(data, 'base64')
    } finally {
      await chrome.detach().catch(() => undefined)
    }
  } catch (error) {
    throw new BrowserError(failureFromPlaywright(error, { command: 'take a screenshot', timeoutMs, inputSent: false, lost: session.lost() }), { cause: error })
  }
}

/**
 * The picture a screenshot check compares, on every engine: the viewport, or the one shown element `request.locator`
 * finds, clipped to its box widened to whole CSS pixels, taken as `comparedAs` says, with `request.mask`'s elements
 * painted over in `request.maskColor`. An element that runs past the viewport is scrolled into view first, as
 * Playwright's `locator.screenshot` scrolls it, and the picture says so (`scrolled`); one larger than the viewport, or
 * not the one shown match, gets no picture, and `target` says why. The element, the masks and the device scale factor
 * are read in Playwright's utility world. Sends no input. The picture's scale is 1 at CSS scale, and the device's at
 * the device's.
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
  const taken = comparedAs(request)
  const color = request.maskColor ?? defaultMaskColor
  const still = taken.animations === 'disabled'
  const masked = (request.mask ?? []).length > 0
  try {
    if (locator === undefined) {
      const read = await readSettled(session, [], { words: false, every: false }, call)
      if (!read.ok) return read
      const shot = await stilled(session, still && masked, call, () => maskedPicture(session, request.mask, call, () => session.page.screenshot({ type: 'png', ...taken, timeout: call.deadline.commandTimeoutMs })))
      if (!shot.ok) return shot
      const viewport = { left: 0, top: 0, right: read.look.viewport.width, bottom: read.look.viewport.height }
      return { ok: true, png: paintMasks(shot.png, shot.boxes, viewport, color), scale: pictureScale(taken, read.measured.viewport.scale) }
    }
    const located = locate(session.page, locator)
    if (!located.ok) return located
    // Review finding 4: the element is measured, scrolled to and masked with the page's animations stopped, as the
    // picture shows it, so its clip and the picture come from one moment.
    return await stilled(session, still, call, () => elementPicture(session, { located, request, taken, color }, call))
  } catch (error) {
    return { ok: false, failure: failureFromPlaywright(error, { command: described, timeoutMs, inputSent: false, lost: session.lost(), signal: call.signal }) }
  }
}

// The picture of the one shown element `located` finds, scrolled into view when it runs past the viewport (C-059),
// clipped to its box, with its masks painted over.
async function elementPicture(session: PageSession, options: { readonly located: MeasuredTarget; readonly request: PictureRequest; readonly taken: ReturnType<typeof comparedAs>; readonly color: string }, call: Call): Promise<TakenPicture> {
  const { located, request, taken, color } = options
  // C-037: an element inside a frame is measured by Playwright's own reads, in the top page's coordinates.
  const framed = (request.locator?.frame ?? []).length > 0
  const place = (): Promise<Placed | Unplaced> => (framed ? framedElementOf(session, located, call) : elementOf(session, located, call))
  const first = await place()
  if (!first.ok || 'target' in first) return first
  // C-059: an element that runs past the viewport is scrolled into view, as Playwright's locator.screenshot does.
  let element = first
  let scrolled = false
  if (first.outside) {
    if (first.larger) return { ok: true, target: { count: 1, refused: 'larger' }, page: first.page }
    await located.locator.scrollIntoViewIfNeeded({ timeout: call.deadline.commandTimeoutMs })
    scrolled = true
    const again = await place()
    if (!again.ok || 'target' in again) return again
    if (again.outside) return { ok: true, target: { count: 1, refused: again.larger ? 'larger' : 'outside' }, page: again.page }
    element = again
  }
  const { clip, page, scale } = element
  // Playwright's clip of a page's picture is measured from the viewport's top left corner, as the box is.
  const box = { x: clip.left, y: clip.top, width: clip.right - clip.left, height: clip.bottom - clip.top }
  const shot = await maskedPicture(session, request.mask, call, () => session.page.screenshot({ type: 'png', ...taken, clip: box, timeout: call.deadline.commandTimeoutMs }))
  if (!shot.ok) return shot
  return { ok: true, png: paintMasks(shot.png, shot.boxes, clip, color), scale: pictureScale(taken, scale), clip, page, ...(scrolled ? { scrolled: true } : {}) }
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

// A picture's pixels for each CSS pixel: one at CSS scale, the device's at the device's.
function pictureScale(taken: { scale: 'css' | 'device' }, device: number): number {
  return taken.scale === 'css' ? 1 : device
}

type Placed = { readonly ok: true; readonly clip: LayoutBox; readonly outside: boolean; readonly larger: boolean; readonly page: PageFacts; readonly scale: number }

type Unplaced = { readonly ok: true; readonly target: ScreenshotTarget; readonly page: PageFacts } | { readonly ok: false; readonly failure: Failure }

// The one shown element inside a frame a locator finds, its clip in the top page's coordinates, and whether it runs past
// the top viewport or any frame it is in, or is larger than one of them; or no such element: none, several, or one not
// shown (C-037). How many match and whether the one is shown are Playwright's own reads in the element's frame.
async function framedElementOf(session: PageSession, located: MeasuredTarget, call: Call): Promise<Placed | Unplaced> {
  const read = await readSettled(session, [], { words: false, every: false }, call)
  if (!read.ok) return read
  const { look, measured, page } = read
  const count = await call.within(located.locator.count())
  if (count !== 1) return { ok: true, target: { count }, page }
  const placed = await placedElement(located.locator, call)
  if (placed === 'gone') return { ok: true, target: { count: 0 }, page }
  if (placed === 'hidden') return { ok: true, target: { count: 1, refused: 'hidden' }, page }
  const clip = enclosing(placed.box)
  const regions = [{ left: 0, top: 0, right: look.edge, bottom: look.viewport.height }, ...placed.frames]
  const outside = !regions.every((region) => within(clip, region))
  const larger = regions.some((region) => clip.right - clip.left > region.right - region.left || clip.bottom - clip.top > region.bottom - region.top)
  return { ok: true, clip, outside, larger, page, scale: measured.viewport.scale }
}

// The one shown element a locator finds, its clip, and whether it runs past the viewport or is larger than it; or the
// look's answer when there is no such element: none, several, or one not shown.
async function elementOf(session: PageSession, located: MeasuredTarget, call: Call): Promise<Placed | Unplaced> {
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
  const outside = clip.left < 0 || clip.top < 0 || clip.right > look.edge || clip.bottom > look.viewport.height
  const larger = clip.right - clip.left > look.edge || clip.bottom - clip.top > look.viewport.height
  return { ok: true, clip, outside, larger, page, scale: measured.viewport.scale }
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

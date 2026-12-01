import type { BrowserCommand } from '../../browser/contract.ts'
import type { CommandResult } from '../../protocol/commands.ts'
import type { Failure } from '../../protocol/failures.ts'
import type { Call } from './call.ts'
import type { PageSession } from './session.ts'
import { wheelDelta, wheelUnits } from '../../browser/wheel-delta.ts'
import { describeLocator } from '../../protocol/locator.ts'
import { scrollProblem } from '../../protocol/scroll-delta.ts'
import { deliver, deliverUnguarded, findOne, nextPause, pageFactsNow, readPageView, sentFailure } from './actions.ts'
import { mobileWheel, noMobileWheel, stillOpening } from './actions-failures.ts'
import { playwrightCapabilities } from './capabilities.ts'
import { playwrightErrorText } from './errors.ts'
import { laidOutAsPhone } from './runtime-context.ts'

// Scroll: one turn of the mouse wheel, at the centre of the element, or of the viewport without one. The mouse first
// moves onto the element through Playwright's own hover, whose wait holds the element visible, still and uncovered, as
// a person's pointer would be on it; then the wheel turns once, so a covered element hears no wheel. The distance a
// test gives is in CSS pixels. Chromium before 158.0.8111.0 reads a wheel's distance in the viewport's own pixels, so a
// page zoomed out to fit, as a phone shows a page laid out wider than itself, would scroll less; that browser is sent the
// distance times the visual viewport's scale (src/browser/wheel-delta.ts, C-147). Playwright's own Chromium and every
// other engine read CSS pixels.

/** `scroll`: the wheel turned once by `x` and `y` CSS pixels, at the element's centre or the viewport's. */
export async function scroll(session: PageSession, command: Extract<BrowserCommand, { kind: 'scroll' }>, call: Call): Promise<CommandResult> {
  const problem = scrollProblem(command)
  if (problem !== undefined) return { ok: false, failure: problem }
  // Playwright's WebKit turns no wheel on a page laid out as a phone, and on macOS its mouse goes to the element's place
  // unzoomed on such a page zoomed out to fit, so the move before the wheel waited out its time there: the scroll is
  // refused before any input (lane G1, browser-frames on macOS).
  const described = command.locator === undefined ? 'scroll the page' : `scroll ${describeLocator(command.locator)}`
  if (session.engine === 'webkit' && laidOutAsPhone(session.context)) return { ok: false, failure: noMobileWheel(described, playwrightCapabilities(session.engine), false) }
  if (command.locator === undefined) return scrollPage(session, command, call)
  const action = described
  const found = await findOne(session, command.locator, call)
  if (!found.ok) return found
  const moved = await deliver(session, call, { recipe: command.locator, locator: found.locator, action: 'hover' }, 'hover', (limits) => found.locator.hover(limits))
  const hovered = `hover ${describeLocator(command.locator)}`
  const notMoved = await sentFailure(session, call, moved, { action, located: found.locator, renamed: [[hovered, action]] })
  if (notMoved !== undefined) return { ok: false, failure: notMoved }
  const failure = await turnWheel(session, command, call, action)
  return failure === undefined ? { ok: true, kind: 'scroll', page: found.page } : { ok: false, failure }
}

// The wheel at the centre of the viewport, once no other document is on its way, with the mouse moved there first.
async function scrollPage(session: PageSession, command: Extract<BrowserCommand, { kind: 'scroll' }>, call: Call): Promise<CommandResult> {
  const action = 'scroll the page'
  for (let attempt = 0; ; attempt += 1) {
    const opening = session.navigation.opening()
    if (opening === undefined) break
    if (call.deadline.reached) return { ok: false, failure: stillOpening(action, 'scroll', opening, call.deadline.budgetMs) }
    await call.pause(nextPause(attempt))
  }
  const view = await readPageView(session, call)
  // The guard on input takes a mouse that moves onto an element; one that moves to a point of the page is sent as it is.
  const moved = await deliverUnguarded(session, call, undefined, () => call.within(session.page.mouse.move(view.centre.x, view.centre.y)))
  const notMoved = await sentFailure(session, call, moved, { action, located: undefined })
  if (notMoved !== undefined) return { ok: false, failure: notMoved }
  const page = await pageFactsNow(session, call)
  const failure = await turnWheel(session, command, call, action)
  return failure === undefined ? { ok: true, kind: 'scroll', page } : { ok: false, failure }
}

// One wheel where the mouse is. The scale is read just before, as the page stands.
async function turnWheel(session: PageSession, command: { readonly x: number; readonly y: number }, call: Call, action: string): Promise<Failure | undefined> {
  const view = await readPageView(session, call)
  const delta = wheelDelta({ x: command.x, y: command.y }, view.scale, unitsOf(session))
  // The guard on input takes no wheel, so the wheel goes as it is, once the mouse is on the element.
  const sent = await deliverUnguarded(session, call, undefined, () => call.within(session.page.mouse.wheel(delta.x, delta.y)))
  // Playwright's WebKit refuses the wheel itself on a page laid out as a phone, so that is refused by name; the mouse
  // that moved onto the element before it went.
  const refused = !sent.ok && session.engine === 'webkit' ? mobileWheel(playwrightErrorText(sent.error), action, playwrightCapabilities(session.engine), call.inputSent) : undefined
  return refused ?? sentFailure(session, call, sent, { action, located: undefined })
}

// How the browser reads a wheel's distance. Only Chromium's builds differ, by their version.
function unitsOf(session: PageSession): 'css' | 'viewport' {
  if (session.engine !== 'chromium') return 'css'
  const version = session.context.browser()?.version()
  return version === undefined ? 'css' : wheelUnits({ product: 'Chrome', version })
}

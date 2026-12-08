import type { Page } from './library.ts'
import type { AddedCommand } from '../contract.ts'
import type { CommandResult } from '../../protocol/commands.ts'
import type { Failure } from '../../protocol/failures.ts'
import type { Call } from './call.ts'
import type { PageSession } from './session.ts'
import { pointerOptionsOf } from '../../protocol/pointer.ts'
import { ruleRefusal } from '../../protocol/rules.ts'
import { isPlainObject, jsonOf, s } from '../../protocol/schema.ts'
import { deliver, deliverUnguarded, pageFactsNow, sentFailure, thrownFailure } from './actions.ts'
import { readInPlaywrightWorld } from './actions-world.ts'
import { isTimeout, playwrightErrorText } from './errors.ts'

// Playwright's `page.mouse`, `page.clock`, `page.request`, cookies and storage, each one call into Playwright.
//
// R7: the mouse is real input at a point, with no element named. Before any input, Retest refuses a point outside the
// viewport, the same on every engine, and a press on a frame, whose document the guard is not armed in. A press goes
// through the guard on input, armed for the page's document, which records whether the press reached it; a point names
// no element, so no cover and no disabled element is judged. A move, a release and a wheel go unguarded, and say so.
// The clock and a request send no input; each is handed over, so a call that ran out of time is outcome unknown (R4).

type CallCommand<K extends 'mouse' | 'clock' | 'request' | 'storage'> = Extract<AddedCommand, { kind: K }>
type Point = { readonly x: number; readonly y: number }

// Where each page's mouse is, as the test's calls of page.mouse put it: a press with no point goes there.
const mousePoints = new WeakMap<object, Point>()

const pointViewSchema = s.object({ width: s.number(), height: s.number(), frame: s.nullable(s.string()) })

/** Moves, presses or turns the wheel of the page's mouse, as the test called it. */
export async function mouseCommand(session: PageSession, command: CallCommand<'mouse'>, call: Call, action: string): Promise<CommandResult> {
  const page = await pageFactsNow(session, call)
  const pressed = command.method === 'down' || command.method === 'click' || command.method === 'dblclick'
  // A press goes where the mouse is; a release and a wheel name no point.
  let point: Point | undefined = { x: command.x ?? 0, y: command.y ?? 0 }
  if (command.method === 'down') point = mousePoints.get(session.page) ?? { x: 0, y: 0 }
  if (command.method === 'up' || command.method === 'wheel') point = undefined
  if (point !== undefined) {
    const refused = await pointRefused(session, call, point, pressed, action)
    if (refused !== undefined) return { ok: false, failure: refused }
    mousePoints.set(session.page, point)
  }
  const send = (): Promise<void> => call.within(sendMouse(session.page.mouse, command))
  const sent = pressed ? await deliver(session, call, { recipe: undefined, locator: undefined, action: 'click' }, undefined, send) : await deliverUnguarded(session, call, undefined, send)
  if (!pressed) call.noteGuard({ stoppedEvents: 0, landedOn: undefined, inPlace: false })
  const failure = await sentFailure(session, call, sent, { action, located: undefined })
  return failure === undefined ? { ok: true, kind: 'mouse', page } : { ok: false, failure }
}

// R7: a point outside the viewport reaches no element, and a press on a frame reaches a document the guard is not armed
// in. Either is refused before any input.
async function pointRefused(session: PageSession, call: Call, { x, y }: Point, pressed: boolean, action: string): Promise<Failure | undefined> {
  const view = await call.within(readInPlaywrightWorld({ page: session.page }, { read: 'point', x, y }, pointViewSchema, call.deadline.commandTimeoutMs))
  const details = { inputSent: false }
  if (x < 0 || y < 0 || x >= view.width || y >= view.height) {
    const happened = `Could not ${action}: the point is outside the viewport, which is ${view.width} by ${view.height} CSS pixels. Retest sent nothing.`
    return ruleRefusal('R7', { class: 'not_actionable', happened, todo: 'Give a point inside the viewport.', details })
  }
  if (!pressed || view.frame === null) return undefined
  const happened = `Could not ${action}: the point is on a frame, ${view.frame}, where Retest's guard on input cannot judge a press. Retest sent nothing.`
  return ruleRefusal('R7', { class: 'not_actionable', happened, todo: "Find the element with a locator inside page.frameLocator(), and use that locator's click().", details })
}

function sendMouse(mouse: Page['mouse'], command: CallCommand<'mouse'>): Promise<void> {
  const { method, x = 0, y = 0, steps } = command
  if (method === 'move') return mouse.move(x, y, steps === undefined ? {} : { steps })
  if (method === 'wheel') return mouse.wheel(x, y)
  if (method === 'down' || method === 'up') return mouse[method](pointerOptionsOf(command))
  return mouse[method](x, y, pointerOptionsOf(command))
}

/** Installs the page's fake clock, sets its time or runs it, as the test called it. */
export async function clockCommand(session: PageSession, command: CallCommand<'clock'>, call: Call, action: string): Promise<CommandResult> {
  const run = clockCall(session.page.clock, command)
  if (run === undefined) return { ok: false, failure: { class: 'usage', message: `Could not ${action}: give the call a time.` } }
  return handedOver({ session, call, action }, run, () => ({ ok: true, kind: 'clock' }), ' Check the time given to the clock.')
}

function clockCall(clock: Page['clock'], { method, time }: CallCommand<'clock'>): (() => Promise<void>) | undefined {
  if (method === 'resume') return () => clock.resume()
  if (method === 'install') return () => clock.install(time === undefined ? {} : { time })
  if (time === undefined) return undefined
  return () => clock[method](time)
}

/**
 * Reads or sets the context's cookies and storage, or the page's local or session storage, as the test called it, with
 * the test's arguments, which Playwright checks. A clearCookies() filter's RegExp came as its pattern and flags. The
 * test's process reads and writes a state file, so the parent takes no path and touches no file.
 */
export async function storageCommand(session: PageSession, { method, args = '[]' }: CallCommand<'storage'>, call: Call, action: string): Promise<CommandResult> {
  const given = jsonOf(args, (_key, value: unknown) => (method === 'clearCookies' && isPlainObject(value) && typeof value['pattern'] === 'string' && typeof value['flags'] === 'string' ? new RegExp(value['pattern'], value['flags']) : value))
  if (!Array.isArray(given) || (method === 'setStorageState' && typeof given[0] === 'string')) return { ok: false, failure: { class: 'usage', message: `Could not ${action}: its arguments did not come as the test's process sends them.` } }
  if (method === 'storageState' && isPlainObject(given[0])) given[0] = { ...given[0], path: undefined }
  const [area, member = method] = method.split('.')
  const owner = area === 'localStorage' || area === 'sessionStorage' ? session.page[area] : session.context
  const answered = (value: unknown): CommandResult => ({ ok: true, kind: 'storage', ...(value === undefined ? {} : { value: JSON.stringify(value) }) })
  return handedOver({ session, call, action }, async () => Reflect.apply(Reflect.get(owner, member), owner, given), answered)
}

// A call handed over to Playwright. Playwright refuses an argument it cannot take, such as a clock time in the past,
// before it changes anything, so that fails as the test's usage, with the reason Playwright gave, which may be on its
// second line. A call out of time stays unknown (R4).
async function handedOver({ session, call, action }: { session: PageSession; call: Call; action: string }, work: () => Promise<unknown>, answered: (value: unknown) => CommandResult, todo = ''): Promise<CommandResult> {
  try {
    return answered(await call.handOver(() => call.within(work())))
  } catch (error) {
    const failure = await thrownFailure(session, call, error, action, undefined)
    if (failure.class !== 'outcome_unknown') return { ok: false, failure }
    const reason = playwrightErrorText(error instanceof Error ? new Error(error.message.replace(/^([^\n]*):\n/, '$1: ')) : error).replace(/\.$/, '')
    return { ok: false, failure: { class: 'usage', message: `Could not ${action}: ${reason}.${todo}` } }
  }
}

/** Sends a request from the page's context, with its cookies, and reads the whole response as text, with no cookie set. */
export async function requestCommand(session: PageSession, { method, url, options = {} }: CallCommand<'request'>, call: Call, action: string): Promise<CommandResult> {
  const target = URL.parse(url, session.baseUrl)
  if (target === null) return { ok: false, failure: { class: 'usage', message: `Could not ${action}: ${url} is not a full URL, and no baseUrl of the app makes it one. Set baseUrl on the app, or pass a full URL.` } }
  const { failOnStatusCode, secrets, ...given } = options
  try {
    const response = await call.handOver((limits) => call.within(session.context.request.fetch(target.href, { ...given, method, timeout: limits.timeout })))
    try {
      if (failOnStatusCode === true && !response.ok()) return { ok: false, failure: { class: 'not_actionable', message: `Could not ${action}: ${response.url().split(/[?#]/)[0]} answered ${response.status()} ${response.statusText()}.`, details: { inputSent: true } } }
      // A response's cookies stay in the context, where page.context().cookies() reads them, not in its headers.
      const headers = Object.fromEntries(Object.entries(response.headers()).filter(([name]) => name !== 'set-cookie' && name !== 'set-cookie2'))
      return { ok: true, kind: 'request', response: { url: response.url(), status: response.status(), statusText: response.statusText(), headers, body: await call.within(response.text()) } }
    } finally {
      await response.dispose()
    }
  } catch (error) {
    const failure = await thrownFailure(session, call, error, action, undefined)
    return { ok: false, failure: requestFailure(failure, error, { action, origin: target.origin, waitedMs: call.deadline.budgetMs }) }
  }
}

// A request that found no server sent nothing. One whose server did not answer in time may have taken effect (R4).
function requestFailure(failure: Failure, error: unknown, { action, origin, waitedMs }: { readonly action: string; readonly origin: string; readonly waitedMs: number }): Failure {
  if (/ECONNREFUSED|ENOTFOUND|EAI_AGAIN/.test(playwrightErrorText(error))) {
    return { class: 'not_actionable', message: `Could not ${action}: no server answered at ${origin}, so Retest sent nothing. Check that the server runs at that address.`, details: { inputSent: false } }
  }
  if (!isTimeout(error) || failure.details?.['inputSent'] !== true) return failure
  return { ...failure, message: `Retest began to ${action}, but the server did not answer within ${waitedMs} ms. The request may or may not have taken effect.` }
}

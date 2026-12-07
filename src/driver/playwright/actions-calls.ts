import type { Page } from './library.ts'
import type { AddedCommand } from '../contract.ts'
import type { CommandResult } from '../../protocol/commands.ts'
import type { SecretRef } from '../../protocol/secret.ts'
import type { Call } from './call.ts'
import type { PageSession } from './session.ts'
import { deliver, deliverUnguarded, pageFactsNow, sentFailure, thrownFailure } from './actions.ts'

// Part 4 of 0.7: Playwright's `page.mouse`, `page.clock` and `page.request`, each one call into Playwright.
//
// R7: the mouse is real input at a point, with no element named. A press goes through the guard on input, armed for
// the page's document, which records whether the press reached it. A move, a release and a wheel go as they are, as a
// scroll's move and wheel do; the guard judges a press by where it starts.
// The clock and a request send no input; each is handed over, so a call that ran out of time is outcome unknown (R4).

type Mouse = Page['mouse']
type Clock = Page['clock']
type CallCommand<K extends 'mouse' | 'clock' | 'request'> = Extract<AddedCommand, { kind: K }>

/** Moves, presses or turns the wheel of the page's mouse, as the test called it. */
export async function mouseCommand(session: PageSession, command: CallCommand<'mouse'>, call: Call, action: string): Promise<CommandResult> {
  const page = await pageFactsNow(session, call)
  const send = (): Promise<void> => call.within(sendMouse(session.page.mouse, command))
  const pressed = command.method === 'down' || command.method === 'click' || command.method === 'dblclick'
  const sent = pressed ? await deliver(session, call, { recipe: undefined, locator: undefined, action: 'click' }, undefined, send) : await deliverUnguarded(session, call, undefined, send)
  const failure = await sentFailure(session, call, sent, { action, located: undefined })
  return failure === undefined ? { ok: true, kind: 'mouse', page } : { ok: false, failure }
}

function sendMouse(mouse: Mouse, { method, x = 0, y = 0, button, clickCount, delay, steps }: CallCommand<'mouse'>): Promise<void> {
  const options = { ...(button === undefined ? {} : { button }), ...(clickCount === undefined ? {} : { clickCount }), ...(delay === undefined ? {} : { delay }) }
  switch (method) {
    case 'move':
      return mouse.move(x, y, steps === undefined ? {} : { steps })
    case 'down':
    case 'up':
      return mouse[method](options)
    case 'click':
    case 'dblclick':
      return mouse[method](x, y, options)
    case 'wheel':
      return mouse.wheel(x, y)
  }
}

/** Installs the page's fake clock, sets its time or runs it, as the test called it. */
export async function clockCommand(session: PageSession, command: CallCommand<'clock'>, call: Call, action: string): Promise<CommandResult> {
  const run = clockCall(session.page.clock, command)
  if (run === undefined) return { ok: false, failure: { class: 'usage', message: `Could not ${action}: page.clock.${command.method}() takes a time.` } }
  try {
    await call.handOver(() => call.within(run()))
    return { ok: true, kind: 'clock' }
  } catch (error) {
    return { ok: false, failure: await thrownFailure(session, call, error, action, undefined) }
  }
}

function clockCall(clock: Clock, { method, time }: CallCommand<'clock'>): (() => Promise<void>) | undefined {
  if (method === 'resume') return () => clock.resume()
  if (method === 'install') return () => clock.install(time === undefined ? {} : { time })
  if (time === undefined) return undefined
  return () => clock[method](time)
}

/**
 * Sends a request from the page's context, which shares the page's cookies, and reads the whole response as text, with
 * no `set-cookie` header. A relative address goes to the app's base URL, as `goto` does.
 */
export async function requestCommand(session: PageSession, { method, url, options = {} }: CallCommand<'request'>, call: Call, action: string): Promise<CommandResult> {
  try {
    const target = new URL(url, session.baseUrl).href
    const { data, form, headers, params, ...rest } = options
    const given = { ...(form === undefined ? {} : { form: plain(form) }), ...(headers === undefined ? {} : { headers: plain(headers) }), ...(params === undefined ? {} : { params: plain(params) }) }
    const sent = { ...rest, ...given, method, ...(data === undefined ? {} : { data: typeof data === 'string' ? data : JSON.parse(data.json) }) }
    const response = await call.handOver((limits) => call.within(session.context.request.fetch(target, { ...sent, timeout: limits.timeout })))
    try {
      // Cookies are credentials, so the test is never handed one the app sets.
      const headers = Object.fromEntries(Object.entries(response.headers()).filter(([name]) => name !== 'set-cookie'))
      const read = { url: response.url(), status: response.status(), statusText: response.statusText(), headers, headersArray: response.headersArray().filter(({ name }) => name.toLowerCase() !== 'set-cookie') }
      return { ok: true, kind: 'request', response: { ...read, body: await call.within(response.text()) } }
    } finally {
      await response.dispose()
    }
  } catch (error) {
    return { ok: false, failure: await thrownFailure(session, call, error, action, undefined) }
  }
}

// The runner puts each secret's value in before the command reaches the driver, so a name left here was never checked.
function plain(values: Record<string, string | SecretRef>): Record<string, string> {
  return Object.fromEntries(Object.entries(values).map(([name, value]) => [name, typeof value === 'string' ? value : unresolved(value.secret)]))
}

function unresolved(name: string): never {
  throw new TypeError(`Retest did not send the secret ${JSON.stringify(name)}, since no check of its address was made.`)
}

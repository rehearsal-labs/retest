import type { ApiResponseRecord } from '../protocol/commands.ts'
import type { PageTarget } from './app-page.ts'
import type { ApiRequest, ApiRequestOptions, ApiResponse, Clock, Mouse } from './page.ts'
import type { ActionCommand } from './test-run.ts'
import { pageCommandSchema } from '../protocol/commands.ts'
import { isPlainObject, parse } from '../protocol/schema.ts'
import { readCallOptions } from './call-options.ts'
import { misuse } from './misuse.ts'
import { Secret } from './secret.ts'

// Part 4 of 0.7: Playwright's `page.mouse`, `page.clock` and `page.request`. Each call is one action of the app's page,
// with the arguments the test gave, which the parent's driver hands to Playwright.

/** The page's mouse, at points of the viewport in CSS pixels. */
export function pageMouse(target: PageTarget): Mouse {
  const send = (method: string, given: object = {}): Promise<void> => sendCall(target, { kind: 'mouse', method, ...given })
  return {
    move: (x, y, options) => send('move', { x, y, ...options }),
    down: (options) => send('down', options),
    up: (options) => send('up', options),
    click: (x, y, options) => send('click', { x, y, ...options }),
    dblclick: (x, y, options) => send('dblclick', { x, y, ...options }),
    wheel: (x, y) => send('wheel', { x, y }),
  }
}

/** The page's fake clock, as Playwright's `page.clock`. */
export function pageClock(target: PageTarget): Clock {
  const send = (method: string, time?: number | string | Date): Promise<void> => sendCall(target, { kind: 'clock', method, time: time instanceof Date ? time.getTime() : time })
  return {
    install: (options) => send('install', options?.time),
    fastForward: (ticks) => send('fastForward', ticks),
    runFor: (ticks) => send('runFor', ticks),
    pauseAt: (time) => send('pauseAt', time),
    resume: () => send('resume'),
    setFixedTime: (time) => send('setFixedTime', time),
    setSystemTime: (time) => send('setSystemTime', time),
  }
}

/** Requests from the app's browser context, as Playwright's `page.request`. A secret goes in as its name. */
export function pageRequest({ run, app }: PageTarget): ApiRequest {
  const fetch = (url: string, options: ApiRequestOptions & { readonly method?: string } = {}): Promise<ApiResponse> => {
    const { method = 'GET', data, timeout, form, headers, params, ...rest } = options
    const named = (values: unknown): unknown => (isPlainObject(values) ? Object.fromEntries(Object.entries(values).map(([name, value]) => [name, value instanceof Secret ? { secret: value.name } : value])) : values)
    const sent = { ...rest, form: named(form), headers: named(headers), params: named(params), data: data === undefined || typeof data === 'string' ? data : { json: JSON.stringify(data) } }
    const command = checked({ run, app }, { kind: 'request', method: method.toUpperCase(), url, options: definedOf(sent) })
    const read = readCallOptions('page.request', timeout === undefined ? undefined : { timeout })
    return run.actionAnswered(app, command, { location: run.location(), read }, (result) => responseOf(result.kind === 'request' ? result.response : noResponse))
  }
  const as = (method: string) => (url: string, options?: ApiRequestOptions) => fetch(url, { ...options, method })
  return { fetch, get: as('GET'), post: as('POST'), put: as('PUT'), patch: as('PATCH'), delete: as('DELETE'), head: as('HEAD') }
}

// The runner fails any answer to a request but a response before it reaches here.
const noResponse: ApiResponseRecord = { url: '', status: 0, statusText: '', headers: {}, headersArray: [], body: '' }

function responseOf({ body, ...record }: ApiResponseRecord): ApiResponse {
  return {
    ok: () => record.status >= 200 && record.status <= 299,
    status: () => record.status,
    statusText: () => record.statusText,
    url: () => record.url,
    headers: () => ({ ...record.headers }),
    headersArray: () => record.headersArray.map((header) => ({ ...header })),
    text: () => Promise.resolve(body),
    json: async () => JSON.parse(body),
    dispose: () => Promise.resolve(),
  }
}

function sendCall(target: PageTarget, given: Record<string, unknown>): Promise<void> {
  return target.run.actionRead(target.app, checked(target, given), target.run.location(), { ok: true })
}

// A call's arguments are checked against its command's schema first, so a wrong one fails in the test's words.
function checked({ run }: PageTarget, given: Record<string, unknown>): ActionCommand {
  const read = parse(pageCommandSchema, definedOf(given))
  const called = `page.${String(given['kind'])}${given['kind'] === 'request' ? '' : `.${String(given['method'])}`}()`
  if (!read.ok) throw misuse(`${called} cannot take ${read.issues.map((issue) => `${issue.path} (${issue.message})`).join(', ')}.`, run)
  const command = read.value
  if (command.kind !== 'mouse' && command.kind !== 'clock' && command.kind !== 'request') throw misuse(`${called} is not a call Retest sends.`, run)
  return command
}

// The schema takes a key that is absent, never one that is present and undefined.
function definedOf(values: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined))
}

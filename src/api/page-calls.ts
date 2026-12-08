import type { ApiResponseRecord, storageMethods } from '../protocol/commands.ts'
import type { PageTarget } from './app-page.ts'
import type { ApiRequest, ApiRequestOptions, ApiResponse, BrowserContext, Clock, Mouse, WebStorage } from './page.ts'
import type { ActionCommand, TestRun } from './test-run.ts'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { describeCommand, pageCommandSchema } from '../protocol/commands.ts'
import { errorMessage } from '../protocol/failures.ts'
import { textPatternOf } from '../protocol/locator.ts'
import { ruleMessage } from '../protocol/rules.ts'
import { isPlainObject, jsonOf, parse } from '../protocol/schema.ts'
import { isMissingFile } from '../shared/error-code.ts'
import { readCallOptions } from './call-options.ts'
import { misuse } from './misuse.ts'
import { Secret } from './secret.ts'

// Playwright's `page.mouse`, `page.clock`, `page.request`, cookies and storage. Each call is one action of the app's
// page, with the arguments the test gave, which the parent's driver hands to Playwright.

/** The page's mouse, at points of the viewport in CSS pixels. */
export function pageMouse(target: PageTarget): Mouse {
  const send = (method: string, given: object = {}): Promise<void> => sendCall(target, `page.mouse.${method}`, { kind: 'mouse', method, ...given })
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
  const send = (method: string, time?: number | string | Date): Promise<void> => {
    if (time instanceof Date && Number.isNaN(time.getTime())) throw misuse(`page.clock.${method}() received an invalid Date. Check the date you passed.`, target.run)
    return sendCall(target, `page.clock.${method}`, { kind: 'clock', method, time: time instanceof Date ? time.getTime() : time })
  }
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

/** Requests from the app's browser context, as Playwright's `page.request`. A secret goes to the parent by its name. */
export function pageRequest({ run, app }: PageTarget): ApiRequest {
  const send = (called: string, url: string, options: (ApiRequestOptions & { readonly method?: string }) | null = {}): Promise<ApiResponse> => {
    const { method = 'GET', data, timeout, form, headers, params, ...rest } = options ?? {}
    const body = data === undefined || typeof data === 'string' ? data : JSON.stringify(data)
    // R1: a secret goes only where the runner checks its address, which data is not.
    if (body !== data && holdsSecret(data)) throw misuse(ruleMessage('R1', 'refused', { happened: `${called}() takes a secret only in headers, form or params, not in data.`, todo: 'Move the secret into headers, form or params.' }), run)
    const typed = body !== data && !Object.keys(headers ?? {}).some((name) => name.toLowerCase() === 'content-type')
    const parts = { form, headers: typed ? { ...headers, 'content-type': 'application/json' } : headers, params }
    const secrets = Object.entries(parts).flatMap(([part, values]) => Object.entries(values ?? {}).flatMap(([name, value]) => (value instanceof Secret ? [{ part, name, secret: value.name }] : [])))
    const plain = Object.fromEntries(Object.entries(parts).map(([part, values]) => [part, isPlainObject(values) ? Object.fromEntries(Object.entries(values).filter(([, value]) => !(value instanceof Secret))) : values]))
    // A method that is not text, from JavaScript, fails in the schema's words.
    const verb = typeof method === 'string' ? method.toUpperCase() : method
    const requestOptions = definedOf({ ...rest, ...plain, data: body, secrets: secrets.length === 0 ? undefined : secrets })
    const command = checked(run, called, { kind: 'request', method: verb, url, options: requestOptions })
    const read = readCallOptions(called, timeout === undefined ? undefined : { timeout })
    return run.actionAnswered(app, command, { location: run.location(), read }, (result) => {
      if (result.kind !== 'request') throw new Error(`Retest's runner answered ${called}() with no response.`)
      return responseOf(result.response, run)
    })
  }
  const as = (method: string) => (url: string, options?: ApiRequestOptions | null) => send(`page.request.${method.toLowerCase()}`, url, { ...options, method })
  return { fetch: (url, options) => send('page.request.fetch', url, options), get: as('GET'), post: as('POST'), put: as('PUT'), patch: as('PATCH'), delete: as('DELETE'), head: as('HEAD') }
}

/** The page's `localStorage` or `sessionStorage` for its current origin, as Playwright's. */
export function pageStorage(target: PageTarget, area: 'localStorage' | 'sessionStorage'): WebStorage {
  const call = (member: 'getItem' | 'setItem' | 'removeItem' | 'clear' | 'items') => <T>(...given: unknown[]): Promise<T> => storageCall(target, `${area}.${member}`, ...given)
  return { getItem: call('getItem'), setItem: call('setItem'), removeItem: call('removeItem'), clear: call('clear'), items: call('items') }
}

/**
 * A call of cookies or storage, with its arguments as JSON, a RegExp as its pattern and flags, answered with what
 * Playwright returned. Retest types a secret only into a field or a request, so a cookie or an item takes none.
 */
export function storageCall<T>({ run, app }: PageTarget, method: (typeof storageMethods)[number], ...given: unknown[]): Promise<T> {
  const args = JSON.stringify(given.slice(0, given.findLastIndex((each) => each !== undefined) + 1), (_key, value: unknown) => (value instanceof RegExp ? textPatternOf(value) : value))
  if (holdsSecret(given)) throw misuse(`${describeCommand({ kind: 'storage', method })} cannot take a secret(). Sign in once in test.setup(), and start the test from that state with { state }.`, run)
  return run.actionAnswered(app, { kind: 'storage', method, args }, { location: run.location(), read: { ok: true } }, (result) => (result.kind === 'storage' && result.value !== undefined ? JSON.parse(result.value) : undefined))
}

/** The context's state, as Playwright's. A `path` is written here, in the test's process, against the test's folder. */
export async function storageState(target: PageTarget, options?: Parameters<BrowserContext['storageState']>[0] | null): Promise<Awaited<ReturnType<BrowserContext['storageState']>>> {
  const state = await storageCall<Awaited<ReturnType<BrowserContext['storageState']>>>(target, 'storageState', options ?? undefined)
  if (options?.path === undefined || options.path === '') return state
  const file = resolve(target.run.callerFolder(target.run.location()), options.path)
  await mkdir(dirname(file), { recursive: true })
    .then(() => writeFile(file, JSON.stringify(state, undefined, 2)))
    .catch((error: unknown) => {
      throw misuse(`page.context().storageState() could not write ${options.path}: ${errorMessage(error)}.`, target.run)
    })
  return state
}

/** Sets the context's state, as Playwright's. A state file is read here, in the test's process, against its folder. */
export async function setStorageState(target: PageTarget, state: Parameters<BrowserContext['setStorageState']>[0]): Promise<void> {
  if (typeof state !== 'string') return storageCall(target, 'setStorageState', state)
  // A file that is not a state fails in a sentence that quotes none of it, since it may hold a cookie.
  const unread = (why: string) => misuse(`page.context().setStorageState() could not read ${state}: ${why}.`, target.run)
  const text = await readFile(resolve(target.run.callerFolder(target.run.location()), state), 'utf8').catch((error: unknown) => {
    throw unread(isMissingFile(error) ? 'the file is not there' : errorMessage(error))
  })
  const read = jsonOf(text)
  if (!isPlainObject(read)) throw unread(read === undefined ? 'the file is not JSON' : 'the file does not hold a state object')
  return storageCall(target, 'setStorageState', read)
}

// A response Retest's process read whole. A member of Playwright's that it leaves out fails in a sentence, not as a
// missing function.
function responseOf({ body, ...record }: ApiResponseRecord, run: TestRun): ApiResponse {
  const leftOut = (member: string, instead: string) => (): never => {
    throw misuse(`response.${member}() is not in Retest. ${instead}`, run)
  }
  const response: ApiResponse = {
    ok: () => record.status >= 200 && record.status <= 299,
    status: () => record.status,
    statusText: () => record.statusText,
    url: () => record.url,
    headers: () => ({ ...record.headers }),
    text: () => Promise.resolve(body),
    json: async () => JSON.parse(body),
    dispose: () => Promise.resolve(),
  }
  return Object.assign(response, { body: leftOut('body', 'Read the body with text() or json().'), headersArray: leftOut('headersArray', 'Read the headers with headers().') })
}

// Whether a value sent as JSON holds a secret at any depth. It went through JSON.stringify first, so it has no cycle.
function holdsSecret(value: unknown): boolean {
  return value instanceof Secret || (typeof value === 'object' && value !== null && Object.values(value).some(holdsSecret))
}

function sendCall(target: PageTarget, called: string, given: Record<string, unknown>): Promise<void> {
  return target.run.actionRead(target.app, checked(target.run, called, given), target.run.location(), { ok: true })
}

// A call's arguments are checked against its command's schema first, so a wrong one fails in the test's words.
function checked(run: TestRun, called: string, given: Record<string, unknown>): ActionCommand {
  const read = parse(pageCommandSchema, definedOf(given))
  if (read.ok && (read.value.kind === 'mouse' || read.value.kind === 'clock' || read.value.kind === 'request')) return read.value
  const problems = read.ok ? [] : read.issues.map((issue) => `${issue.path.replace(/^\$\.(options\.)?/, '')} (${issue.message})`)
  throw misuse(`${called}() cannot take ${problems.join(', ')}.`, run)
}

// The schema takes a key that is absent, never one that is present and undefined.
function definedOf(values: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined))
}

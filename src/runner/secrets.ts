import type { ResolvedFill } from '../browser/contract.ts'
import type { LoadedConfig, LoadedSecret } from '../config/loaded.ts'
import type { Failure } from '../protocol/failures.ts'
import type { LocatorRecipe } from '../protocol/locator.ts'
import type { ResolvedSecret } from './contract.ts'
import type { Redactor } from './redactor.ts'
import { waitBeforeRead } from '../assertions/wait-before-read.ts'
import { Deadline } from '../protocol/deadline.ts'
import { errorMessage, failure, failureSchema } from '../protocol/failures.ts'
import { isPlainObject, parse } from '../protocol/schema.ts'
import { originOf } from '../protocol/url.ts'
import { bounded } from './bounded.ts'

export type ResolvedSecrets = { ok: true; secrets: Map<string, ResolvedSecret> } | { ok: false; failure: Failure }

/** A `fill` of a secret, as the test file's process sends it: the secret's name, never its value. */
export type SecretFill = { kind: 'fill'; locator: LocatorRecipe; value: { secret: string } }

export type FillContext = {
  /** The page's origin and path, as it stands now. */
  pageUrl: string | undefined
  /**
   * Reads the page's origin and path again. Given, a fill that finds the page on no address yet, as an Electron app's
   * window can be before its first document commits, waits for one within its time; without it, such a page is refused
   * at once.
   */
  currentUrl?: () => string | undefined
  /** The origins of the base URLs of the test's apps. */
  appOrigins: readonly string[]
  /**
   * The bundle id of the native app the fill types into, as the installed app's Info.plist names it. A native app has
   * no address, so this id is its destination, and `pageUrl` and `appOrigins` play no part.
   */
  bundleId?: string
  /**
   * What the page belongs to: a web app, as when absent, or an Electron app. An Electron app shows whatever origin it
   * chooses, so on its window only the origins `secretOrigins` lists count, and `appOrigins` plays no part.
   */
  target?: 'web' | 'electron'
  timeoutMs: number
  /** Aborted, with a `Failure` as its reason, when the fill is stopped, as when its test is. */
  signal: AbortSignal
}

export type FillResolution = { ok: true; command: ResolvedFill } | { ok: false; failure: Failure }

/** What a filler needs of a redactor: to learn each value it reads, and to hide them in a problem it reports. */
export type SecretRedactor = Pick<Redactor, 'learn' | 'redact'>

/** The shortest value a secret may have. A shorter one would turn up inside ordinary text, which then could not be read. */
const minSecretLength = 4

// How often a fill waiting for the page's first address reads it again. The read asks the browser nothing.
const addressPauseMs = 20

/**
 * Reads each of the config's `env` sources once, now, from `env`, and keeps each function source to call on
 * every use. A variable that is missing, empty or too short to redact safely is a setup failure that names every
 * such secret, before any test runs. No message ever quotes a value.
 *
 * @example resolveSecrets(config, process.env)
 */
export function resolveSecrets(config: LoadedConfig, env: Readonly<Record<string, string | undefined>>): ResolvedSecrets {
  const resolved = new Map<string, ResolvedSecret>()
  const missing: string[] = []
  const short: string[] = []
  for (const [name, { source }] of config.secrets) {
    if ('read' in source) {
      resolved.set(name, { read: source.read })
      continue
    }
    const value = Object.hasOwn(env, source.env) ? env[source.env] : undefined
    if (value === undefined || value === '') missing.push(`The secret ${JSON.stringify(name)} reads ${source.env}, which is ${value === undefined ? 'not set' : 'empty'}.`)
    else if (value.length < minSecretLength) short.push(tooShort(name, source.env))
    else resolved.set(name, { value })
  }
  if (missing.length === 0 && short.length === 0) return { ok: true, secrets: resolved }
  const hint = missing.length === 0 ? [] : [`Set ${missing.length === 1 ? 'it' : 'them'} in the environment that runs Retest.`]
  return { ok: false, failure: failure('setup_failed', [...missing, ...hint, ...short].join(' ')) }
}

/**
 * The problem with secret values given ready, as a service that resolves its own secrets gives them: any shorter
 * than `minSecretLength`, which could not be redacted safely. A setup failure before any test runs.
 */
export function secretValuesProblem(secrets: ReadonlyMap<string, ResolvedSecret>): Failure | undefined {
  const short = [...secrets].flatMap(([name, secret]) => ('value' in secret && secret.value.length < minSecretLength ? [tooShort(name)] : []))
  return short.length === 0 ? undefined : failure('setup_failed', short.join(' '))
}

/**
 * The problem with a secret's value or source, read as a value from JSON would come, or undefined: it is exactly one of
 * `value`, text long enough to hide safely, and `read`, a function. The problem never quotes a value.
 *
 * @example secretShapeProblem('password', { value: 'abc' }) // 'The secret "password" is shorter than 4 characters, ...'
 */
export function secretShapeProblem(name: string, secret: unknown): string | undefined {
  const shape = 'expected { value } or { read }, and one of them alone'
  if (!isPlainObject(secret)) return shape
  const given = Object.keys(secret).filter((key) => secret[key] !== undefined)
  if (given.length === 1 && given[0] === 'read' && typeof secret['read'] === 'function') return undefined
  const value = secret['value']
  if (given.length !== 1 || given[0] !== 'value' || typeof value !== 'string') return shape
  return value.length < minSecretLength ? tooShort(name) : undefined
}

/**
 * A secret's value or source as a filler keeps it, once `secretShapeProblem` finds nothing wrong with it: a copy of its
 * value, or its source, called on the object the caller gave. Or the problem with it.
 *
 * @example readSecret('password', { value: 'hunter22' }) // { ok: true, secret: { value: 'hunter22' } }
 */
export function readSecret(name: string, secret: ResolvedSecret): { ok: true; secret: ResolvedSecret } | { ok: false; problem: string } {
  const problem = secretShapeProblem(name, secret)
  if (problem !== undefined) return { ok: false, problem }
  if ('read' in secret && typeof secret.read === 'function') {
    const source = secret
    return { ok: true, secret: { read: (context) => source.read(context) } }
  }
  return 'value' in secret ? { ok: true, secret: { value: secret.value } } : { ok: false, problem: 'expected { value } or { read }' }
}

/**
 * The environment variables `env` sources read. The test file's process never sees them.
 *
 * @example secretVariables(config.secrets) // ['TEST_PASSWORD']
 */
export function secretVariables(secrets: ReadonlyMap<string, LoadedSecret>): string[] {
  return [...secrets.values()].flatMap(({ source }) => ('env' in source ? [source.env] : []))
}

/**
 * Turns a secret fill into the text the page types. The page's origin is checked first, so a secret is never
 * read, let alone typed, for a page it does not belong to: the origins of the test's apps' base URLs, and the
 * ones `secretOrigins` lists for it. An Electron app's window takes only the ones `secretOrigins` lists, since
 * the app decides what origin its page shows. A page on no address yet is waited for within the fill's time, when
 * the fill can read the address again, and refused once that time is spent; a page on an address it may not take
 * is refused at once. The page checks its origin again as it types, since a page can move after its last
 * navigation was seen, so the fill carries the same origins. A native app's destination is its bundle id, which
 * `secretOrigins` must name exactly; no base URL stands for it. Every value read is taught to the redactor before
 * it goes anywhere. `hold` changes a secret while fills go on, as an agent host does when it learns one.
 */
export class SecretFiller {
  readonly #secrets: Map<string, ResolvedSecret>
  // Each secret's origins beyond the apps' base URLs, the only part of a declaration a fill reads.
  readonly #origins: Map<string, readonly string[]>
  readonly #redactor: SecretRedactor

  constructor(secrets: ReadonlyMap<string, ResolvedSecret>, declared: ReadonlyMap<string, LoadedSecret>, redactor: SecretRedactor) {
    this.#secrets = new Map(secrets)
    this.#origins = new Map([...declared].map(([name, { origins }]): [string, readonly string[]] => [name, origins]))
    this.#redactor = redactor
    for (const [name, secret] of secrets) if ('value' in secret && secret.value.length >= minSecretLength) redactor.learn(name, secret.value)
  }

  /**
   * Holds `secret` under `name` from now on, in place of the value or source it held, and `origins` as the origins
   * beyond the apps' base URLs it may be typed on, in place of those it had; a part left out stays as it was. A value is
   * taught to the redactor at once, and a source's when a fill reads it. Each fill reads what stands when it begins.
   */
  hold(name: string, change: { readonly secret?: ResolvedSecret; readonly origins?: readonly string[] }): void {
    const { secret, origins } = change
    if (secret !== undefined) {
      this.#secrets.set(name, secret)
      if ('value' in secret && secret.value.length >= minSecretLength) this.#redactor.learn(name, secret.value)
    }
    if (origins !== undefined) this.#origins.set(name, [...origins])
  }

  /** Holds no secret under `name` from now on, so no fill types it again. Its value stays known to the redactor. */
  drop(name: string): void {
    this.#secrets.delete(name)
    this.#origins.delete(name)
  }

  async resolve(command: SecretFill, context: FillContext): Promise<FillResolution> {
    const name = command.value.secret
    const secret = this.#secrets.get(name)
    if (secret === undefined) return refused('usage', `secret(${JSON.stringify(name)}) is not one of the config's secrets.`)
    if (context.bundleId !== undefined) return this.#resolveNative(command, secret, context.bundleId, context)
    const declared = this.#origins.get(name) ?? []
    const electron = context.target === 'electron'
    const allowedOrigins = electron ? [...new Set(declared.filter(isWebOrigin))] : [...new Set([...context.appOrigins, ...declared])]
    const located = await locateFill(context)
    if (located.kind === 'stopped') return { ok: false, failure: stoppedFill(name, context.signal.reason, 'waiting for the page to open an address for') }
    const { pageUrl } = located
    const origin = originOf(pageUrl)
    if (origin === undefined || !allowedOrigins.includes(origin)) {
      const refusal = { name, origin, allowed: allowedOrigins, schemeless: schemelessHost(declared, pageUrl) }
      return refused('not_actionable', electron ? wrongElectronOrigin(refusal) : wrongOrigin(refusal), { origin: origin ?? null })
    }
    const value = await this.#read(name, secret, located.context)
    if (typeof value !== 'string') return { ok: false, failure: value }
    return { ok: true, command: { kind: 'fill', locator: command.locator, value, secret: name, allowedOrigins } }
  }

  // The bundle id is checked before the value is read, as an origin is. The fill carries the one id it was checked
  // against, so the native page can refuse a fill that reaches another app.
  async #resolveNative(command: SecretFill, secret: ResolvedSecret, bundleId: string, context: FillContext): Promise<FillResolution> {
    const name = command.value.secret
    const declared = this.#origins.get(name) ?? []
    if (!declared.includes(bundleId)) return refused('not_actionable', wrongBundle(name, bundleId, declared), { bundleId })
    const value = await this.#read(name, secret, context)
    if (typeof value !== 'string') return { ok: false, failure: value }
    return { ok: true, command: { kind: 'fill', locator: command.locator, value, secret: name, allowedOrigins: [bundleId] } }
  }

  // A function source is told, through its signal, when Retest stops waiting for its value: the fill's time ran
  // out, or the fill was stopped.
  async #read(name: string, secret: ResolvedSecret, { timeoutMs, signal }: FillContext): Promise<string | Failure> {
    if ('value' in secret) return secret.value.length < minSecretLength ? failure('setup_failed', tooShort(name)) : secret.value
    const waiting = new AbortController()
    const stopped = Promise.withResolvers<void>()
    const stop = (): void => stopped.resolve()
    signal.addEventListener('abort', stop, { once: true })
    if (signal.aborted) stop()
    const reading = new Promise<string>((resolve) => resolve(secret.read({ signal: waiting.signal })))
    // A value that comes after Retest stopped waiting for it is still taught, since the app may show it next.
    void reading.then((value) => this.#learn(name, value), () => undefined)
    const read = await bounded(reading, timeoutMs, stopped.promise)
    signal.removeEventListener('abort', stop)
    if (read.status === 'stopped') {
      waiting.abort(new DOMException(`Retest stopped reading the secret ${JSON.stringify(name)}: its fill was stopped.`, 'AbortError'))
      return stoppedFill(name, signal.reason, 'reading')
    }
    if (read.status === 'timed_out') {
      waiting.abort(new DOMException(`Retest stopped reading the secret ${JSON.stringify(name)}: it took longer than ${timeoutMs} ms.`, 'TimeoutError'))
    }
    if (read.status === 'done' && typeof read.value === 'string' && read.value.length >= minSecretLength) {
      this.#learn(name, read.value)
      return read.value
    }
    if (read.status === 'done' && typeof read.value === 'string' && read.value !== '') return failure('setup_failed', tooShort(name))
    const problem = read.status === 'failed' ? errorMessage(read.error) : read.status === 'done' ? 'it gave no text' : `it took longer than ${timeoutMs} ms`
    return failure('setup_failed', `Retest could not read the secret ${JSON.stringify(name)}: ${this.#redactor.redact(problem)}`)
  }

  // A source gives what it gives: only text long enough to hide safely is a value.
  #learn(name: string, value: unknown): void {
    if (typeof value === 'string' && value.length >= minSecretLength) this.#redactor.learn(name, value)
  }
}

// A fill stopped while it waited, for the page's address or for its secret, ends as the reason it was stopped says, and
// types nothing.
function stoppedFill(name: string, reason: unknown, doing: string): Failure {
  const parsed = parse(failureSchema, reason)
  const cause = parsed.ok ? parsed.value : failure('interrupted', 'The fill was stopped.')
  const message = `${cause.message} Retest stopped ${doing} the secret ${JSON.stringify(name)}, and typed nothing.`
  return { class: cause.class, message, details: { ...cause.details, inputSent: false } }
}

/** The address a fill is checked against, with the time it has left, or that it was stopped while it waited for one. */
export type Located = { readonly kind: 'located'; readonly pageUrl: string | undefined; readonly context: FillContext } | { readonly kind: 'stopped' }

/**
 * The address a fill is checked against: the page's as it stands, or, for a page on no address yet that can be read
 * again, the first it opens within the fill's time, which leaves the rest of that time to reading the value.
 */
export async function locateFill(context: FillContext): Promise<Located> {
  const { currentUrl, signal } = context
  if (currentUrl === undefined || !openedNothing(context.pageUrl)) return { kind: 'located', pageUrl: context.pageUrl, context }
  const deadline = new Deadline(context.timeoutMs, { signal })
  let pageUrl = currentUrl()
  while (openedNothing(pageUrl) && !deadline.reached) {
    try {
      await waitBeforeRead(deadline, addressPauseMs)
    } catch (error) {
      if (signal.aborted) return { kind: 'stopped' }
      throw error
    }
    pageUrl = currentUrl()
  }
  return { kind: 'located', pageUrl, context: { ...context, timeoutMs: deadline.remainingMs } }
}

// A page that has opened no address: none read yet, or the empty document a new page or window starts on.
function openedNothing(address: string | undefined): boolean {
  return address === undefined || address === '' || URL.parse(address)?.protocol === 'about:'
}

function tooShort(name: string, variable?: string): string {
  const from = variable === undefined ? '' : `, read from ${variable},`
  return `The secret ${JSON.stringify(name)}${from} is shorter than ${minSecretLength} characters, too short to redact safely. Use a longer value.`
}

function refused(kind: Failure['class'], message: string, details?: Failure['details']): FillResolution {
  return { ok: false, failure: { ...failure(kind, message), ...(details === undefined ? {} : { details }) } }
}

type OriginRefusal = { name: string; origin: string | undefined; allowed: readonly string[]; schemeless: string | undefined }

function wrongOrigin({ name, origin, allowed, schemeless }: OriginRefusal): string {
  const where = origin === undefined ? 'the page has not opened a web address yet' : `the page is on ${origin}`
  const permitted = allowed.length === 0 ? 'no origin, since no app it uses has a base URL' : allowed.join(', ')
  return `Retest did not type the secret ${JSON.stringify(name)}: ${where}, and it may be typed only on ${permitted}. ${originAdvice(origin, schemeless)}`
}

function wrongElectronOrigin({ name, origin, allowed, schemeless }: OriginRefusal): string {
  const where = origin === undefined ? 'the window has not opened a web address yet' : `the window is on ${origin}`
  const permitted = allowed.length === 0 ? 'an origin secretOrigins lists for it, and it lists none' : `${allowed.join(', ')}, the origins secretOrigins lists for it`
  const reason = 'An Electron app shows whatever origin it chooses, so no base URL counts there.'
  return `Retest did not type the secret ${JSON.stringify(name)}: ${where}, and in an Electron app it may be typed only on ${permitted}. ${reason} ${originAdvice(origin, schemeless)}`
}

function originAdvice(origin: string | undefined, schemeless: string | undefined): string {
  if (origin === undefined || schemeless === undefined) return 'Add the origin to secretOrigins if it belongs there.'
  return `secretOrigins lists ${schemeless} without a scheme, which Retest reads as a native app's bundle id: write ${origin} if this page is where it belongs.`
}

// A config with a native app reads a dotted name without a scheme as a bundle id, since nothing in it tells one from a
// host name. Such a name that is the page's own host was most likely written for this page, without its scheme.
function schemelessHost(declared: readonly string[], pageUrl: string | undefined): string | undefined {
  const host = pageUrl === undefined ? undefined : URL.parse(pageUrl)?.hostname
  if (host === undefined || host === '') return undefined
  return declared.find((destination) => !isWebOrigin(destination) && destination.toLowerCase() === host)
}

function isWebOrigin(destination: string): boolean {
  return destination.includes('://')
}

// Only the bundle ids among a secret's destinations are named: a web origin can never be a native app's.
function wrongBundle(name: string, bundleId: string, declared: readonly string[]): string {
  const bundles = declared.filter((destination) => !isWebOrigin(destination))
  const permitted = bundles.length === 0 ? 'no native app, since secretOrigins names no bundle id for it' : bundles.join(', ')
  return `Retest did not type the secret ${JSON.stringify(name)}: the app is ${bundleId}, and it may be typed only into ${permitted}. Add the app's bundle id to secretOrigins if it belongs there.`
}

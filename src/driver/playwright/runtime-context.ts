import type { Emulation, NewPageOptions, WebEngine } from '../../browser/contract.ts'
import type { Failure } from '../../protocol/failures.ts'
import type { StorageState, StoredCookie } from '../../protocol/storage-state.ts'
import type { BrowserContext, BrowserContextOptions } from './library.ts'
import type { PageSession } from './session.ts'
import { BrowserError } from '../../browser/browser-error.ts'
import { playwrightDatabases, storedDatabases } from './browsers-state.ts'
import { Call } from './call.ts'
import { connectionEnded, failureFromPlaywright } from './errors.ts'
import { openingCapabilities, undeclared } from '../capabilities.ts'
import { playwrightCapabilities } from './capabilities.ts'

// Lane B7, a page's browser context: the screen it emulates and the sign-in state it starts from, as Playwright's
// context options, what of either the driver refuses, and saving the state again. Playwright applies both before the
// page loads anything: the screen to every document, and the state's cookies in the context and each origin's
// localStorage before that origin's own scripts run. Neither reading nor restoring the state sends the site a request.

/** A saved sign-in state as Playwright's context option takes it. */
type PlaywrightState = Exclude<NonNullable<BrowserContextOptions['storageState']>, string>
type PlaywrightCookie = PlaywrightState['cookies'][number]

/**
 * The options a page's new browser context is given for its screen and its saved state, from what the page was opened
 * with. A page with no emulation keeps Playwright's own screen, 1280 by 720.
 *
 * @example contextOptionsFor({ emulation: { viewport: { width: 412, height: 915 }, deviceScaleFactor: 2.625, touch: true, isMobile: true } })
 */
// The browser contexts made with a phone's layout (`isMobile`), whose pages and popups Playwright's WebKit turns no mouse
// wheel on.
const phoneLayouts = new WeakSet<BrowserContext>()

/** Notes that `context` was made with `options`, so its pages can be asked whether they are laid out as a phone. */
export function noteContextOptions(context: BrowserContext, options: BrowserContextOptions): void {
  if (options.isMobile === true) phoneLayouts.add(context)
}

/** Whether the pages of `context` are laid out as a phone, as the context was made. */
export function laidOutAsPhone(context: BrowserContext): boolean {
  return phoneLayouts.has(context)
}

export function contextOptionsFor(options: NewPageOptions): BrowserContextOptions {
  const state = options.storageState === undefined ? {} : { storageState: playwrightState(options.storageState) }
  return { ...screenOptions(options.emulation), ...state }
}

/**
 * Why a page cannot open on `engine` with these options, or undefined when it can: a screen the engine cannot emulate,
 * named, or a saved state that cannot be restored as it is.
 */
export function contextRefusal(options: NewPageOptions, engine: WebEngine): Failure | undefined {
  return screenRefusal(options.emulation, engine) ?? stateRefusal(options.storageState)
}

/**
 * Reads the context's cookies, and the localStorage and IndexedDB of each origin the page visited, within `timeoutMs`,
 * sending the site no request. What it returns holds session cookies: the caller keeps it in the run folder's states and
 * nowhere else. A page already lost fails as a lost session, having read nothing.
 */
export async function captureState(session: PageSession, timeoutMs: number): Promise<StorageState> {
  const command = 'save the sign-in state'
  const lost = session.lost()
  if (lost !== undefined) throw new BrowserError(connectionEnded(command, false, lost))
  const call = new Call({ timeoutMs })
  try {
    // Lane D5: IndexedDB with the rest (C-084).
    const saved = await call.within(session.context.storageState({ indexedDB: true }))
    return {
      cookies: saved.cookies.map(storedCookie),
      origins: saved.origins.map((stored) => {
        const databases = storedDatabases(stored)
        return { origin: stored.origin, localStorage: stored.localStorage.map(({ name, value }) => ({ name, value })), ...(databases === undefined ? {} : { indexedDB: databases }) }
      }),
    }
  } catch (error) {
    throw new BrowserError(failureFromPlaywright(error, { command, timeoutMs, inputSent: false, lost: session.lost() }), { cause: error })
  }
}

// Playwright's context options for a screen: the viewport, the pixel ratio, a touch screen, a mobile layout, and a
// user agent when the screen names one, which then replaces the browser's own in every request and in the page.
function screenOptions(emulation: Emulation | undefined): BrowserContextOptions {
  if (emulation === undefined) return {}
  const { viewport, deviceScaleFactor, touch, isMobile, userAgent } = emulation
  return { viewport: { width: viewport.width, height: viewport.height }, deviceScaleFactor, hasTouch: touch, isMobile, ...(userAgent === undefined ? {} : { userAgent }) }
}

// Playwright lays a page out as a phone's on Chromium and WebKit; on Firefox it takes the option and does nothing with
// it, so a phone's layout there would be a screen that only looks emulated. The engine's declaration leaves it out, and
// the runner refuses it before it gets here; this answers a caller that did not ask first.
function screenRefusal(emulation: Emulation | undefined, engine: WebEngine): Failure | undefined {
  return emulation === undefined ? undefined : undeclared(playwrightCapabilities(engine), openingCapabilities({ emulation }))
}

// A saved state names each origin it holds localStorage for as an http or https origin alone, and each cookie says
// its SameSite rule, which every state Retest saves does: a browser fills in a missing rule its own way.
function stateRefusal(state: StorageState | undefined): Failure | undefined {
  if (state === undefined) return undefined
  for (const { origin } of state.origins) {
    const parsed = URL.parse(origin)
    const isOrigin = parsed !== null && (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.origin === origin
    if (!isOrigin) return { class: 'setup_failed', message: `Could not restore the saved state: ${JSON.stringify(origin)} is not an http or https origin.` }
  }
  const unruled = state.cookies.find((cookie) => cookie.sameSite === undefined)
  if (unruled !== undefined) return { class: 'setup_failed', message: `Could not restore the saved state: the cookie ${JSON.stringify(unruled.name)} gives no SameSite rule. Save the state again with Retest.` }
  return undefined
}

function playwrightState(state: StorageState): PlaywrightState {
  return {
    cookies: state.cookies.flatMap((cookie): PlaywrightCookie[] => (cookie.sameSite === undefined ? [] : [{ ...cookie, sameSite: cookie.sameSite }])),
    origins: state.origins.map(playwrightOrigin),
  }
}

// Lane D5: an origin's IndexedDB goes back beside its localStorage. Playwright's types leave it out of a state, though
// Playwright restores it, so the origin is built whole first and handed over as the narrower type.
function playwrightOrigin({ origin, localStorage, indexedDB }: StorageState['origins'][number]): PlaywrightState['origins'][number] {
  const restored = { origin, localStorage: localStorage.map(({ name, value }) => ({ name, value })), ...(indexedDB === undefined ? {} : { indexedDB: playwrightDatabases(indexedDB) }) }
  return restored
}

// A cookie as Retest's saved state keeps it: the fields its schema knows, and nothing else Playwright reports.
function storedCookie(cookie: PlaywrightCookie): StoredCookie {
  const { name, value, domain, path, expires, httpOnly, secure, sameSite } = cookie
  return { name, value, domain, path, expires, httpOnly, secure, sameSite }
}

import type { Emulation, NewPageOptions, WebEngine } from '../../browser/contract.ts'
import type { CommandResult } from '../../protocol/commands.ts'
import type { ContextSettings } from '../../protocol/context-settings.ts'
import type { Failure } from '../../protocol/failures.ts'
import type { BrowserContextOptions } from './library.ts'
import type { PageSession } from './session.ts'
import { suggest } from '../../cli/suggest.ts'
import { Call } from './call.ts'
import { connectionEnded, failureFromPlaywright, playwrightErrorText } from './errors.ts'
import { loadPlaywright } from './library.ts'
import { notSupported } from '../capabilities.ts'
import { playwrightCapabilities } from './capabilities.ts'

// Lane D5, browsers and targets: a page's browser context settings beside its screen, proxy and saved state, by
// Playwright's names (C-082); Playwright's devices by name (C-076); and a new viewport size on an open page (C-163). A
// page with no viewport of its own keeps Playwright's, 1280 by 720, on every engine and whether it shows or not (C-077):
// nothing here sets one. HTTP credentials always go to one origin (R1), which the runner gives; a header, a client
// certificate, a HAR, a video or a trace of Playwright's is never asked for.

/**
 * Playwright's context options for the settings a page was opened with, each by Playwright's own name; none when it was
 * opened with none.
 *
 * @example browsersContextOptions({ context: { locale: 'de-DE', colorScheme: 'dark' } }) // { locale: 'de-DE', colorScheme: 'dark' }
 */
export function browsersContextOptions(options: NewPageOptions): BrowserContextOptions {
  const settings = options.context
  if (settings === undefined) return {}
  const { locale, timezoneId, geolocation, permissions, colorScheme, reducedMotion, forcedColors, screen, offline, serviceWorkers, httpCredentials } = settings
  return {
    ...(locale === undefined ? {} : { locale }),
    ...(timezoneId === undefined ? {} : { timezoneId }),
    ...(geolocation === undefined ? {} : { geolocation: { latitude: geolocation.latitude, longitude: geolocation.longitude, ...(geolocation.accuracy === undefined ? {} : { accuracy: geolocation.accuracy }) } }),
    ...(permissions === undefined ? {} : { permissions: [...permissions] }),
    ...(colorScheme === undefined ? {} : { colorScheme }),
    ...(reducedMotion === undefined ? {} : { reducedMotion }),
    ...(forcedColors === undefined ? {} : { forcedColors }),
    ...(screen === undefined ? {} : { screen: { width: screen.width, height: screen.height } }),
    ...(offline === undefined ? {} : { offline }),
    ...(serviceWorkers === undefined ? {} : { serviceWorkers }),
    ...(httpCredentials === undefined ? {} : { httpCredentials: credentialsOption(httpCredentials) }),
  }
}

/**
 * A failure the browser gave opening a page's context, read for the setting it names, or undefined when it names none
 * of them: an unknown permission, a language tag or a time zone the engine does not know. The message names the
 * setting, the engine and what to do.
 *
 * @example browsersOpenFailure(new Error('browser.newContext: Unknown permission: midi'), { permissions: ['midi'] }, 'webkit')?.details // { setting: 'permissions', capability: 'emulation', ... }
 */
export function browsersOpenFailure(error: unknown, settings: ContextSettings | undefined, engine: WebEngine): Failure | undefined {
  if (settings === undefined) return undefined
  const said = playwrightErrorText(error)
  const named = engineNames[engine]
  const permission = /Unknown permission: (\S+)/i.exec(said)?.[1]
  if (permission !== undefined && settings.permissions !== undefined) {
    return refusal(engine, 'permissions', `open the page with the permission ${JSON.stringify(permission)}, which ${named} does not know: ${said}`, 'Leave it out of permissions for this target.')
  }
  if (settings.timezoneId !== undefined && /time ?zone/i.test(said)) {
    return refusal(engine, 'timezoneId', `open the page in the time zone ${JSON.stringify(settings.timezoneId)}: ${said}`, 'Use a time zone from the IANA list, such as "Europe/Berlin".')
  }
  if (settings.locale !== undefined && /locale/i.test(said)) {
    return refusal(engine, 'locale', `open the page in the language ${JSON.stringify(settings.locale)}: ${said}`, 'Use a language tag such as "de-DE".')
  }
  return undefined
}

/**
 * The screen of one of Playwright's devices by its name, as the page emulates it, with the size `window.screen` reads,
 * or undefined when Playwright has no device of that name. Playwright's sizes and user agent hold, also for the four
 * names Retest's own table shares.
 *
 * @example await playwrightDevice('Pixel 7') // { emulation: { viewport: { width: 412, height: 839 }, deviceScaleFactor: 2.625, touch: true, isMobile: true, userAgent: '…' }, screen: { width: 412, height: 915 } }
 */
export async function playwrightDevice(name: string): Promise<PlaywrightDevice | undefined> {
  const { devices } = await loadPlaywright()
  const device = Object.hasOwn(devices, name) ? devices[name] : undefined
  if (device === undefined) return undefined
  const { viewport, deviceScaleFactor, hasTouch, isMobile, userAgent } = device
  const screen = screenOf(device)
  return {
    emulation: { viewport: { width: viewport.width, height: viewport.height }, deviceScaleFactor, touch: hasTouch, isMobile, userAgent },
    ...(screen === undefined ? {} : { screen }),
  }
}

// Playwright's table gives most phones a screen taller than their viewport, which a context made from the device takes,
// though its type does not declare it; it is read as numbers or not at all.
function screenOf(device: object): { readonly width: number; readonly height: number } | undefined {
  const screen: unknown = Reflect.get(device, 'screen')
  if (typeof screen !== 'object' || screen === null) return undefined
  const width: unknown = Reflect.get(screen, 'width')
  const height: unknown = Reflect.get(screen, 'height')
  return typeof width === 'number' && typeof height === 'number' ? { width, height } : undefined
}

/** One of Playwright's devices as a page emulates it: its screen, and the size `window.screen` reads, when it gives one. */
export type PlaywrightDevice = { readonly emulation: Emulation; readonly screen?: { readonly width: number; readonly height: number } }

/**
 * The name of Playwright's device closest to `name`, when it is close enough to be a typo, for a refusal that suggests it.
 *
 * @example await nearestDevice('Pixel 99') // 'Pixel 9'
 */
export async function nearestDevice(name: string): Promise<string | undefined> {
  const { devices } = await loadPlaywright()
  return suggest(name, Object.keys(devices))
}

/**
 * Changes the open page's viewport to `size` within `timeoutMs`, as Playwright's `page.setViewportSize` does: the width
 * and height alone. A resize is no input of a person's, so a failure says nothing went unless the browser had the call.
 */
export async function setViewportSize(session: PageSession, size: { readonly width: number; readonly height: number }, timeoutMs: number, signal?: AbortSignal): Promise<CommandResult> {
  const command = `change the viewport to ${size.width} by ${size.height}`
  const lost = session.lost()
  if (lost !== undefined) return { ok: false, failure: connectionEnded(command, false, lost) }
  const call = new Call({ timeoutMs, signal })
  try {
    await call.within(session.page.setViewportSize({ width: size.width, height: size.height }))
    return { ok: true, kind: 'setViewportSize' }
  } catch (error) {
    return { ok: false, failure: failureFromPlaywright(error, { command, timeoutMs, inputSent: false, lost: session.lost(), signal }) }
  }
}

const engineNames: Readonly<Record<WebEngine, string>> = { chromium: 'Chromium', firefox: 'Firefox', webkit: 'WebKit' }

// A context setting the engine refused: the one error of `emulation`, which the list files a page's settings under,
// naming the setting.
function refusal(engine: WebEngine, setting: string, cannot: string, instead: string): Failure {
  return notSupported(playwrightCapabilities(engine), { capability: 'emulation', cannot, instead, details: { setting } })
}

// Playwright sends the credentials to the one origin given, once a site there asks, and to no other site that asks.
// Playwright's `send` reaches only its own API requests, which Retest has none of, so it is never set.
function credentialsOption(credentials: NonNullable<ContextSettings['httpCredentials']>): { username: string; password: string; origin: string } {
  const { username, password, origin } = credentials
  return { username, password, origin }
}

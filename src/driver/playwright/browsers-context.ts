import type { Emulation, NewPageOptions, WebEngine } from '../../browser/contract.ts'
import type { CommandResult } from '../../protocol/commands.ts'
import type { ContextSettings } from '../../protocol/context-settings.ts'
import type { Failure } from '../../protocol/failures.ts'
import type { BrowserContextOptions } from './library.ts'
import type { PageSession } from './session.ts'
import { Call } from './call.ts'
import { connectionEnded, failureFromPlaywright, playwrightErrorText } from './errors.ts'
import { loadPlaywright } from './library.ts'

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
 * Why a page cannot open on `engine` with these settings, or undefined when it can: a setting Playwright takes and the
 * engine does nothing with, which would be a page that only looks set up. Each is named, with what to do.
 */
export function browsersRefusal(options: NewPageOptions, engine: WebEngine): Failure | undefined {
  const settings = options.context
  if (settings === undefined) return undefined
  return engineGaps(settings, engine)
}

/**
 * A failure the browser gave opening a page's context, read for the setting it names, or undefined when it names none
 * of them: an unknown permission, a language tag or a time zone the engine does not know. The message names the
 * setting, the engine and what to do.
 *
 * @example browsersOpenFailure(new Error('browser.newContext: Unknown permission: midi'), { permissions: ['midi'] }, 'webkit')?.details // { capability: 'permissions', ... }
 */
export function browsersOpenFailure(error: unknown, settings: ContextSettings | undefined, engine: WebEngine): Failure | undefined {
  if (settings === undefined) return undefined
  const said = playwrightErrorText(error)
  const named = engineNames[engine]
  const permission = /Unknown permission: (\S+)/i.exec(said)?.[1]
  if (permission !== undefined && settings.permissions !== undefined) {
    return refusal(`${named} on the Playwright driver does not know the permission ${JSON.stringify(permission)}, so the page did not open. Leave it out of permissions for this target: ${said}`, 'permissions', engine)
  }
  if (settings.timezoneId !== undefined && /time ?zone/i.test(said)) {
    return refusal(`${named} on the Playwright driver could not set the time zone ${JSON.stringify(settings.timezoneId)}, so the page did not open. Use a time zone from the IANA list, such as "Europe/Berlin": ${said}`, 'timezoneId', engine)
  }
  if (settings.locale !== undefined && /locale/i.test(said)) {
    return refusal(`${named} on the Playwright driver could not set the language ${JSON.stringify(settings.locale)}, so the page did not open. Use a language tag such as "de-DE": ${said}`, 'locale', engine)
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
 * The names of Playwright's devices nearest to `name`, for a refusal that suggests one: those that start with its first
 * word, at most five.
 *
 * @example await nearDevices('Pixel 99') // ['Pixel 2', 'Pixel 2 XL', ...]
 */
export async function nearDevices(name: string): Promise<string[]> {
  const { devices } = await loadPlaywright()
  const first = name.trim().split(/\s+/)[0]?.toLowerCase() ?? ''
  return Object.keys(devices).filter((device) => !device.endsWith(' landscape') && device.toLowerCase().startsWith(first)).slice(0, 5)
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

// Settings Playwright takes on an engine whose browser does nothing with them, as measured on Playwright 1.65.1.
// Each refusal is deleted once the engine honours its setting.
function engineGaps(settings: ContextSettings, engine: WebEngine): Failure | undefined {
  if (engine === 'webkit' && settings.forcedColors === 'active') {
    return refusal("WebKit on the Playwright driver does not show a page in forced colors, which Playwright does not support there. Leave out forcedColors for this WebKit target, or run it on Chromium or Firefox.", 'forcedColors', engine)
  }
  return undefined
}

function refusal(message: string, capability: string, engine: WebEngine): Failure {
  return { class: 'unsupported', message, details: { capability, driver: 'playwright', engine } }
}

// Playwright sends the credentials to the one origin given, once a site there asks, and to no other site that asks.
// Playwright's `send` reaches only its own API requests, which Retest has none of, so it is never set.
function credentialsOption(credentials: NonNullable<ContextSettings['httpCredentials']>): { username: string; password: string; origin: string } {
  const { username, password, origin } = credentials
  return { username, password, origin }
}

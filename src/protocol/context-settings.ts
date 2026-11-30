import { s, type Schema } from './schema.ts'

// What a page's browser context is set up with beyond its screen, its proxy and its saved state, as Playwright's context
// options name it: language and place, how the page is shown, the network, and the credentials a site asks for. The
// config gives these on a target; the runner reads each secret it names and hands the page the values, so this shape
// holds a password only in Retest's own process, on its way to the browser.

/** The colour scheme a page's `prefers-color-scheme` reads. */
export const colorSchemes = ['light', 'dark', 'no-preference'] as const
/** What a page's `prefers-reduced-motion` reads. */
export const reducedMotions = ['reduce', 'no-preference'] as const
/** What a page's `forced-colors` reads. */
export const forcedColorsModes = ['active', 'none'] as const
/** Whether a page's service workers may register. */
export const serviceWorkerModes = ['allow', 'block'] as const

export type ColorScheme = (typeof colorSchemes)[number]
export type ReducedMotion = (typeof reducedMotions)[number]
export type ForcedColorsMode = (typeof forcedColorsModes)[number]
export type ServiceWorkerMode = (typeof serviceWorkerModes)[number]

/** Where the page says it is, in degrees, and how sure it is, in metres. */
export type Geolocation = { readonly latitude: number; readonly longitude: number; readonly accuracy?: number }

/** A screen's size in CSS pixels, as `window.screen` reads it. */
export type ScreenSize = { readonly width: number; readonly height: number }

/**
 * HTTP credentials for one origin, as the browser answers a site that asks for a user name and password. `origin` is
 * the one origin they go to, never any other (R1): Retest always gives one.
 */
export type HttpCredentials = { readonly username: string; readonly password: string; readonly origin: string }

/**
 * The settings of a page's browser context besides its screen, proxy and saved state, each as Playwright names it. Every
 * one is absent unless the target sets it, and the page then keeps the browser's own.
 */
export type ContextSettings = {
  readonly locale?: string
  readonly timezoneId?: string
  readonly geolocation?: Geolocation
  readonly permissions?: readonly string[]
  readonly colorScheme?: ColorScheme
  readonly reducedMotion?: ReducedMotion
  readonly forcedColors?: ForcedColorsMode
  readonly screen?: ScreenSize
  readonly offline?: boolean
  readonly serviceWorkers?: ServiceWorkerMode
  readonly httpCredentials?: HttpCredentials
}

/** The names of the settings, in the order the docs list them. */
export const contextSettingNames = [
  'locale',
  'timezoneId',
  'geolocation',
  'permissions',
  'colorScheme',
  'reducedMotion',
  'forcedColors',
  'screen',
  'offline',
  'serviceWorkers',
  'httpCredentials',
] as const satisfies readonly (keyof ContextSettings)[]

export type ContextSettingName = (typeof contextSettingNames)[number]

/**
 * A target's browser context settings as an attempt's record keeps them: each as the config gives it, and each secret by
 * its name alone, never its value. The credentials' origin is there when the config names one.
 */
export type ContextRecord = {
  locale?: string
  timezoneId?: string
  geolocation?: { latitude: number; longitude: number; accuracy?: number }
  permissions?: string[]
  colorScheme?: ColorScheme
  reducedMotion?: ReducedMotion
  forcedColors?: ForcedColorsMode
  screen?: { width: number; height: number }
  offline?: boolean
  serviceWorkers?: ServiceWorkerMode
  httpCredentials?: { username: string | { secret: string }; password: { secret: string }; origin?: string }
}

const pixels = s.number({ integer: true, min: 1 })
const namedSecret = s.object({ secret: s.string() })

export const contextRecordSchema: Schema<ContextRecord> = s.object({
  locale: s.optional(s.string()),
  timezoneId: s.optional(s.string()),
  geolocation: s.optional(s.object({ latitude: s.number(), longitude: s.number(), accuracy: s.optional(s.number({ min: 0 })) })),
  permissions: s.optional(s.array(s.string())),
  colorScheme: s.optional(s.enum(colorSchemes)),
  reducedMotion: s.optional(s.enum(reducedMotions)),
  forcedColors: s.optional(s.enum(forcedColorsModes)),
  screen: s.optional(s.object({ width: pixels, height: pixels })),
  offline: s.optional(s.boolean()),
  serviceWorkers: s.optional(s.enum(serviceWorkerModes)),
  httpCredentials: s.optional(s.object({ username: s.union([s.string(), namedSecret]), password: namedSecret, origin: s.optional(s.string()) })),
})


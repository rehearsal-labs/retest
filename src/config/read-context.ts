import type { Path } from '../protocol/schema.ts'
import type { LoadedApp, LoadedContextSettings, LoadedHttpCredentials, LoadedSecret, LoadedSecretName } from './loaded.ts'
import type { Problems } from './problems.ts'
import { colorSchemes, forcedColorsModes, reducedMotions, serviceWorkerModes } from '../protocol/context-settings.ts'
import { isPlainObject, s } from '../protocol/schema.ts'
import { webDriverChoice } from '../driver/choice.ts'

// A target's browser context settings beside its screen and proxy, by Playwright's names: read from the config, checked,
// and kept with each secret by its name, which the runner reads when it opens a page. Playwright's options that would
// write what a test typed into a file Retest does not redact, or turn off a certificate check, are refused by name.

const pixels = s.number({ integer: true, min: 1 })
const namedSecret = s.object({ secret: s.string() })

/** The schema of each setting, spread into the schema of every browser target beside `headless` and `emulate`. */
export const contextSettingsShape = {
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
  httpCredentials: s.optional(
    s.object({
      username: s.union([s.string(), namedSecret]),
      password: namedSecret,
      origin: s.optional(s.string()),
    }),
  ),
}

/** The settings as the schema reads them, which `loadContextSettings` checks further. */
export type ParsedContextSettings = {
  readonly locale?: string | undefined
  readonly timezoneId?: string | undefined
  readonly geolocation?: { readonly latitude: number; readonly longitude: number; readonly accuracy?: number | undefined } | undefined
  readonly permissions?: readonly string[] | undefined
  readonly colorScheme?: (typeof colorSchemes)[number] | undefined
  readonly reducedMotion?: (typeof reducedMotions)[number] | undefined
  readonly forcedColors?: (typeof forcedColorsModes)[number] | undefined
  readonly screen?: { readonly width: number; readonly height: number } | undefined
  readonly offline?: boolean | undefined
  readonly serviceWorkers?: (typeof serviceWorkerModes)[number] | undefined
  readonly httpCredentials?: { readonly username: string | LoadedSecretName; readonly password: LoadedSecretName; readonly origin?: string | undefined } | undefined
}

// Why each of Playwright's options a target never takes is refused, said where the config names it.
const neverWritten = 'Retest keeps its own record of every step and request in the run folder'
const refusedKeys: Readonly<Record<string, string>> = {
  recordHar: `is refused: a HAR file keeps every request and answer, a typed secret among them, in a file Retest does not redact (R1). ${neverWritten}`,
  recordVideo: 'is refused: Playwright would record the page with nothing held back, a typed secret among it (R1). Set recording: { record: true } in the config, and Retest records the run with secrets held back',
  tracesDir: `is refused: Playwright's trace keeps what a test typed, a secret among it, in a file Retest does not redact (R1). ${neverWritten}`,
  tracing: `is refused: Playwright's trace keeps what a test typed, a secret among it, in a file Retest does not redact (R1). ${neverWritten}`,
  trace: `is refused: Playwright's trace keeps what a test typed, a secret among it, in a file Retest does not redact (R1). ${neverWritten}`,
  ignoreHTTPSErrors: 'is refused: Retest never ignores certificate errors (R1), since an app with a broken certificate would pass and a secret could reach a server nobody checked. Fix the certificate, or trust its authority on this machine',
  extraHTTPHeaders: 'is refused for now: Playwright sends extra headers to every site a page asks, and a secret may go only to the sites the config lets it go to (R1). Leave out extraHTTPHeaders',
  clientCertificates: 'is refused for now: Playwright answers with a client certificate through a proxy of its own that makes the browser accept every site\'s certificate, and Retest never ignores certificate errors (R1). Leave out clientCertificates',
}

/**
 * The target's own keys with each key Retest refuses by name taken out, after a problem for each that says why. The
 * schema then names any other key it does not know as unknown.
 *
 * @example withoutRefusedKeys({ recordHar: { path: 'a.har' }, headless: true }, ['apps', 'web'], problems) // { headless: true }
 */
export function withoutRefusedKeys(shape: Record<string, unknown>, path: Path, problems: Problems): Record<string, unknown> {
  const kept: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(shape)) {
    const refused = Object.hasOwn(refusedKeys, key) ? refusedKeys[key] : undefined
    if (refused === undefined) kept[key] = value
    else problems.add([...path, key], refused)
  }
  return kept
}

/**
 * The settings a target gives, checked, or undefined when it gives none. A language tag and a time zone are checked as
 * Node reads them; a place is in degrees; credentials go to one http or https origin, given as an origin alone.
 *
 * @example loadContextSettings({ locale: 'de-DE', timezoneId: 'Europe/Berlin' }, ['apps', 'web'], problems) // { locale: 'de-DE', timezoneId: 'Europe/Berlin' }
 */
export function loadContextSettings(parsed: ParsedContextSettings, path: Path, problems: Problems): LoadedContextSettings | undefined {
  const { locale, timezoneId, geolocation, permissions, colorScheme, reducedMotion, forcedColors, screen, offline, serviceWorkers, httpCredentials } = parsed
  if (locale !== undefined) checkLocale(locale, [...path, 'locale'], problems)
  if (timezoneId !== undefined) checkTimeZone(timezoneId, [...path, 'timezoneId'], problems)
  if (geolocation !== undefined) checkPlace(geolocation, [...path, 'geolocation'], problems)
  for (const [index, permission] of (permissions ?? []).entries()) problems.checkFilled([...path, 'permissions', index], permission, 'a permission such as "geolocation"')
  const credentials = httpCredentials === undefined ? undefined : loadCredentials(httpCredentials, [...path, 'httpCredentials'], problems)
  const settings: LoadedContextSettings = {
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
    ...(credentials === undefined ? {} : { httpCredentials: credentials }),
  }
  return Object.keys(settings).length === 0 ? undefined : settings
}

/**
 * Names every secret a target's credentials name that the config does not declare, where the target names it.
 *
 * @example checkContextSecrets(apps, entries, secrets, problems)
 */
export function checkContextSecrets(apps: ReadonlyMap<string, LoadedApp>, entries: unknown, secrets: ReadonlyMap<string, LoadedSecret>, problems: Problems): void {
  for (const [appName, app] of apps) {
    const entry = isPlainObject(entries) ? entries[appName] : undefined
    const standalone = !(isPlainObject(entry) && Object.hasOwn(entry, 'targets'))
    for (const [targetName, target] of app.targets) {
      const credentials = 'browser' in target && target.browser !== 'electron' ? target.context?.httpCredentials : undefined
      if (credentials === undefined) continue
      const path = [...(standalone ? ['apps', appName] : ['apps', appName, 'targets', targetName]), 'httpCredentials']
      for (const [key, value] of [['username', credentials.username], ['password', credentials.password]] as const) {
        if (typeof value === 'string' || secrets.has(value.secret)) continue
        problems.add([...path, key], `names the secret ${JSON.stringify(value.secret)}, which is not one of the config's secrets. Add it to secrets`)
      }
    }
  }
}

/**
 * Whether a device the config names may be one of Playwright's: only on the Playwright driver, which reads Playwright's
 * table when the page opens. Retest's own drivers know their four devices alone.
 *
 * @example playwrightDevicesAccepted({ RETEST_DRIVER: 'playwright' }) // true
 */
export function playwrightDevicesAccepted(environment: Readonly<Record<string, string | undefined>> = process.env): boolean {
  const choice = webDriverChoice(environment)
  return choice.ok && choice.driver === 'playwright'
}

function checkLocale(locale: string, path: Path, problems: Problems): void {
  try {
    if (Intl.getCanonicalLocales(locale).length === 1) return
  } catch {
    // Not a language tag; said below.
  }
  problems.add(path, `expected one language tag such as "de-DE", received ${JSON.stringify(locale)}`)
}

function checkTimeZone(zone: string, path: Path, problems: Problems): void {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone })
    if (zone !== '') return
  } catch {
    // Not a time zone; said below.
  }
  problems.add(path, `expected a time zone such as "Europe/Berlin", received ${JSON.stringify(zone)}`)
}

function checkPlace({ latitude, longitude }: { readonly latitude: number; readonly longitude: number }, path: Path, problems: Problems): void {
  if (!(latitude >= -90 && latitude <= 90)) problems.add([...path, 'latitude'], `expected degrees from -90 to 90, received ${latitude}`)
  if (!(longitude >= -180 && longitude <= 180)) problems.add([...path, 'longitude'], `expected degrees from -180 to 180, received ${longitude}`)
}

// The password is a secret by name, and the user name text or a secret. The origin is an http or https origin alone, so
// the credentials can go to that origin and nowhere else.
function loadCredentials(credentials: NonNullable<ParsedContextSettings['httpCredentials']>, path: Path, problems: Problems): LoadedHttpCredentials {
  const { username, password, origin } = credentials
  if (typeof username === 'string') problems.checkFilled([...path, 'username'], username, 'a user name')
  else problems.checkFilled([...path, 'username', 'secret'], username.secret, "a secret's name")
  problems.checkFilled([...path, 'password', 'secret'], password.secret, "a secret's name")
  if (origin !== undefined) {
    const parsed = URL.parse(origin)
    const isOrigin = parsed !== null && (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.origin === origin
    if (!isOrigin) problems.add([...path, 'origin'], `expected an http or https origin alone, such as "https://staging.example.com", received ${JSON.stringify(origin)}`)
  }
  return {
    username: typeof username === 'string' ? username : { secret: username.secret },
    password: { secret: password.secret },
    ...(origin === undefined ? {} : { origin }),
  }
}

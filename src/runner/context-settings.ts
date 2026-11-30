import type { LoadedContextSettings, LoadedSecretName } from '../config/loaded.ts'
import type { ContextSettings } from '../protocol/context-settings.ts'
import type { Failure } from '../protocol/failures.ts'
import { originOf } from '../protocol/url.ts'

// Lane D5: a target's browser context settings as a page opens with them, each secret read in Retest's own process for
// the page being opened, and never written: the test's process never sees the value, and the page's context gets it
// straight from the runner (R1). HTTP credentials go to one origin, which the secret's own rule must allow, as a fill's.

/** Reads a secret a setting names, for the one origin it goes to; `SecretFiller.settingValue` in secrets.ts. */
export type SettingSecret = (name: string, destination: { readonly origin: string; readonly appOrigins: readonly string[]; readonly setting: string }) => Promise<string | Failure>

/** What a page's settings are read with: its app and target, the app's base URL, the test's apps' origins, and the secrets. */
export type SettingsSource = {
  readonly app: string
  readonly target: string
  readonly baseUrl: string | undefined
  readonly appOrigins: readonly string[]
  readonly secret: SettingSecret
}

/**
 * The settings a page opens with, every secret read, or the failure that says why the page cannot open with them:
 * credentials with no origin to go to, or a secret that may not go there.
 *
 * @example await contextSettingsFor({ locale: 'de-DE' }, source) // { ok: true, settings: { locale: 'de-DE' } }
 */
export async function contextSettingsFor(loaded: LoadedContextSettings, source: SettingsSource): Promise<{ ok: true; settings: ContextSettings } | { ok: false; failure: Failure }> {
  const { httpCredentials, ...plain } = loaded
  if (httpCredentials === undefined) return { ok: true, settings: plain }
  const origin = httpCredentials.origin ?? originOf(source.baseUrl)
  if (origin === undefined) {
    const message = `The target ${source.target} of the app ${source.app} sets httpCredentials with no origin to send them to. Give httpCredentials an origin, or give the app a baseUrl.`
    return { ok: false, failure: { class: 'setup_failed', message, details: { app: source.app, target: source.target } } }
  }
  const read = (part: LoadedSecretName, key: string): Promise<string | Failure> => source.secret(part.secret, { origin, appOrigins: source.appOrigins, setting: `httpCredentials.${key}` })
  const password = await read(httpCredentials.password, 'password')
  if (typeof password !== 'string') return { ok: false, failure: password }
  const username = typeof httpCredentials.username === 'string' ? httpCredentials.username : await read(httpCredentials.username, 'username')
  if (typeof username !== 'string') return { ok: false, failure: username }
  return { ok: true, settings: { ...plain, httpCredentials: { username, password, origin } } }
}

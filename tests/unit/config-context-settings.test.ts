import type { LoadedConfig } from '../../src/config/loaded.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { chrome, chromium, defineConfig, env, firefox, webkit } from '../../src/config/define.ts'
import { validateConfig } from '../../src/config/validate.ts'

// Lane D5: a browser target's context settings by Playwright's names (C-082), Playwright's devices by name on the
// Playwright driver (C-076), and the options Retest refuses by name, read from a config.

const path = '/work/retest.config.ts'
const baseUrl = 'http://127.0.0.1:4173'

function loaded(value: unknown): LoadedConfig {
  const result = validateConfig(value, path)
  assert.ok(result.ok, result.ok ? '' : result.failure.message)
  return result.config
}

function problems(value: unknown): string[] {
  const result = validateConfig(value, path)
  assert.equal(result.ok, false, 'expected the config to be rejected')
  if (result.ok) return []
  const lines = result.failure.message.split('\n')
  return lines.length === 1 ? [lines[0]?.slice(`${path}: `.length) ?? ''] : lines.slice(1).map((line) => line.trim())
}

// The switch chooses which devices a name may be, so each case sets it, whichever driver the suite runs on.
function withDriver<T>(value: string, read: () => T): T {
  const before = process.env['RETEST_DRIVER']
  process.env['RETEST_DRIVER'] = value
  try {
    return read()
  } finally {
    if (before === undefined) delete process.env['RETEST_DRIVER']
    else process.env['RETEST_DRIVER'] = before
  }
}

function targetOf(config: LoadedConfig, app = 'web') {
  const target = config.apps.get(app)?.targets.values().next().value
  assert.ok(target !== undefined && 'browser' in target && target.browser !== 'electron')
  return target
}

describe('browser context settings', () => {
  test('every setting is read as the config gives it, and a target that sets none has none', () => {
    const config = loaded(
      defineConfig({
        apps: {
          web: chrome({
            baseUrl,
            locale: 'de-DE',
            timezoneId: 'Europe/Berlin',
            geolocation: { latitude: 52.52, longitude: 13.4, accuracy: 10 },
            permissions: ['geolocation', 'notifications'],
            colorScheme: 'dark',
            reducedMotion: 'reduce',
            forcedColors: 'active',
            screen: { width: 1920, height: 1080 },
            offline: true,
            serviceWorkers: 'block',
            httpCredentials: { username: 'staging', password: { secret: 'stagingPassword' }, origin: 'https://staging.example.com' },
          }),
          plain: chromium({ baseUrl }),
        },
        secrets: { stagingPassword: env('STAGING_PASSWORD') },
      }),
    )
    assert.deepEqual(targetOf(config).context, {
      locale: 'de-DE',
      timezoneId: 'Europe/Berlin',
      geolocation: { latitude: 52.52, longitude: 13.4, accuracy: 10 },
      permissions: ['geolocation', 'notifications'],
      colorScheme: 'dark',
      reducedMotion: 'reduce',
      forcedColors: 'active',
      screen: { width: 1920, height: 1080 },
      offline: true,
      serviceWorkers: 'block',
      httpCredentials: { username: 'staging', password: { secret: 'stagingPassword' }, origin: 'https://staging.example.com' },
    })
    assert.equal(targetOf(config, 'plain').context, undefined)
  })

  test('a target of an app with several targets, and Firefox and WebKit targets, take them too', () => {
    const config = loaded({
      apps: {
        web: { baseUrl, targets: { fox: firefox({ locale: 'fr-FR' }), kit: webkit({ colorScheme: 'light' }) } },
      },
    })
    const targets = config.apps.get('web')?.targets
    assert.deepEqual(targets?.get('fox'), { name: 'fox', headless: true, browser: 'firefox', context: { locale: 'fr-FR' } })
    assert.deepEqual(targets?.get('kit'), { name: 'kit', headless: true, browser: 'webkit', context: { colorScheme: 'light' } })
  })

  test('each value is checked, and every problem is named at its key', () => {
    assert.deepEqual(
      problems({
        apps: {
          web: {
            browser: 'chromium',
            locale: 'not a tag at all',
            timezoneId: 'Mars/Olympus',
            geolocation: { latitude: 91, longitude: -181 },
            permissions: [' '],
            colorScheme: 'sepia',
            screen: { width: 0, height: 10.5 },
            offline: 'yes',
          },
        },
      }),
      [
        'apps.web.colorScheme: expected one of "light", "dark", "no-preference", received "sepia"',
        'apps.web.screen.width: expected integer >= 1, received 0',
        'apps.web.screen.height: expected integer >= 1, received 10.5',
        'apps.web.offline: expected boolean, received "yes"',
      ],
    )
    assert.deepEqual(
      problems({ apps: { web: { browser: 'chromium', locale: 'not a tag at all', timezoneId: 'Mars/Olympus', geolocation: { latitude: 91, longitude: -181 }, permissions: [' '] } } }),
      [
        'apps.web.locale: expected one language tag such as "de-DE", received "not a tag at all"',
        'apps.web.timezoneId: expected a time zone such as "Europe/Berlin", received "Mars/Olympus"',
        'apps.web.geolocation.latitude: expected degrees from -90 to 90, received 91',
        'apps.web.geolocation.longitude: expected degrees from -180 to 180, received -181',
        'apps.web.permissions[0]: expected a permission such as "geolocation", received " "',
      ],
    )
  })

  test('HTTP credentials take the password only from a secret the config declares, and go to one origin alone', () => {
    assert.deepEqual(problems({ apps: { web: { browser: 'chromium', baseUrl, httpCredentials: { username: 'ada', password: 'hunter2' } } } }), [
      'apps.web.httpCredentials.password: expected object, received "hunter2"',
    ])
    assert.deepEqual(problems({ apps: { web: { browser: 'chromium', baseUrl, httpCredentials: { username: { secret: 'user' }, password: { secret: 'missing' }, origin: 'https://example.com/path' } } } }), [
      'apps.web.httpCredentials.origin: expected an http or https origin alone, such as "https://staging.example.com", received "https://example.com/path"',
      'apps.web.httpCredentials.username: names the secret "user", which is not one of the config\'s secrets. Add it to secrets',
      'apps.web.httpCredentials.password: names the secret "missing", which is not one of the config\'s secrets. Add it to secrets',
    ])
    assert.deepEqual(problems({ apps: { web: { browser: 'chromium', baseUrl, httpCredentials: { username: 'ada', password: { secret: 'basic' }, send: 'always' } } }, secrets: { basic: env('BASIC') } }), [
      'apps.web.httpCredentials.send: unknown key',
    ])
    const config = loaded({ apps: { web: { browser: 'chromium', baseUrl, httpCredentials: { username: { secret: 'user' }, password: { secret: 'basic' } } } }, secrets: { user: env('BASIC_USER'), basic: env('BASIC') } })
    assert.deepEqual(targetOf(config).context, { httpCredentials: { username: { secret: 'user' }, password: { secret: 'basic' } } })
  })

  test('Playwright options that write what a test typed into a file, ignore certificate errors, or send a secret anywhere are refused by name', () => {
    assert.deepEqual(
      problems({
        apps: {
          web: {
            browser: 'chrome',
            recordHar: { path: 'a.har' },
            recordVideo: { dir: 'videos' },
            tracesDir: 'traces',
            tracing: true,
            trace: 'on',
            ignoreHTTPSErrors: true,
            extraHTTPHeaders: { 'x-key': 'value' },
            clientCertificates: [],
            bypassCSP: true,
          },
        },
      }),
      [
        'apps.web.recordHar: is refused: a HAR file keeps every request and answer, a typed secret among them, in a file Retest does not redact (R1). Retest keeps its own record of every step and request in the run folder',
        'apps.web.recordVideo: is refused: Playwright would record the page with nothing held back, a typed secret among it (R1). Set recording: { record: true } in the config, and Retest records the run with secrets held back',
        "apps.web.tracesDir: is refused: Playwright's trace keeps what a test typed, a secret among it, in a file Retest does not redact (R1). Retest keeps its own record of every step and request in the run folder",
        "apps.web.tracing: is refused: Playwright's trace keeps what a test typed, a secret among it, in a file Retest does not redact (R1). Retest keeps its own record of every step and request in the run folder",
        "apps.web.trace: is refused: Playwright's trace keeps what a test typed, a secret among it, in a file Retest does not redact (R1). Retest keeps its own record of every step and request in the run folder",
        'apps.web.ignoreHTTPSErrors: is refused: Retest never ignores certificate errors (R1), since an app with a broken certificate would pass and a secret could reach a server nobody checked. Fix the certificate, or trust its authority on this machine',
        'apps.web.extraHTTPHeaders: is refused for now: Playwright sends extra headers to every site a page asks, and a secret may go only to the sites the config lets it go to (R1). Leave out extraHTTPHeaders',
        "apps.web.clientCertificates: is refused for now: Playwright answers with a client certificate through a proxy of its own that makes the browser accept every site's certificate, and Retest never ignores certificate errors (R1). Leave out clientCertificates",
        'apps.web.bypassCSP: bypassCSP is not in Retest.',
      ],
    )
  })

  test('an Electron target takes no context settings, and its keys read as they always have', () => {
    assert.deepEqual(problems({ apps: { desk: { browser: 'electron', executablePath: 'electron', appPath: 'app', locale: 'de-DE', recordHar: {} } } }), [
      'apps.desk.locale: unknown key',
      'apps.desk.recordHar: unknown key',
    ])
  })
})

describe('devices by name', () => {
  test("Retest's own drivers know their four devices and refuse any other name as before", () => {
    withDriver('', () => {
      assert.deepEqual(problems({ apps: { phone: { browser: 'chromium', emulate: 'Pixel 7' } } }), [
        'apps.phone.emulate: expected one of "Pixel 9", "Galaxy S24", "iPhone 17", "iPad Pro 11" or object, received "Pixel 7"',
      ])
      assert.deepEqual(problems({ apps: { phone: { browser: 'chromium', emulate: 7 } } }), [
        'apps.phone.emulate: expected one of "Pixel 9", "Galaxy S24", "iPhone 17", "iPad Pro 11" or object, received 7',
      ])
      assert.equal(targetOf(loaded({ apps: { phone: chromium({ emulate: 'iPhone 17' }) } }), 'phone').emulate, 'iPhone 17')
    })
  })

  test("on the Playwright driver a name of Playwright's devices is taken, and another is refused with the nearest one", () => {
    withDriver('playwright', () => {
      assert.equal(targetOf(loaded({ apps: { phone: chromium({ emulate: 'Pixel 7' }) } }), 'phone').emulate, 'Pixel 7')
      assert.equal(targetOf(loaded({ apps: { phone: chromium({ emulate: 'iPhone 17' }) } }), 'phone').emulate, 'iPhone 17')
      assert.deepEqual(problems({ apps: { phone: { browser: 'chromium', emulate: 'Pixel 99' } } }), ['apps.phone.emulate: expected one of Playwright\'s devices, such as "Pixel 7", or an object, received "Pixel 99". Did you mean "Pixel 9"?'])
      assert.deepEqual(problems({ apps: { phone: { browser: 'chromium', emulate: 7 } } }), ["apps.phone.emulate: expected one of Playwright's devices or object, received 7"])
    })
  })
})

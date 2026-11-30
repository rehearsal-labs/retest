import type { LoadedChromiumTarget } from '../../src/config/loaded.ts'
import type { Failure } from '../../src/protocol/failures.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { browsersContextOptions, browsersOpenFailure, browsersRefusal } from '../../src/driver/playwright/browsers-context.ts'
import { playwrightDatabases, storedDatabases } from '../../src/driver/playwright/browsers-state.ts'
import { installAdvice } from '../../src/driver/playwright/runtime.ts'
import { storageStateSchema } from '../../src/protocol/storage-state.ts'
import { parse } from '../../src/protocol/schema.ts'
import { contextSettingsFor } from '../../src/runner/context-settings.ts'
import { ownDriverRefusal } from '../../src/runner/target-drivers.ts'

// Lane D5 without a browser: how a target's settings become Playwright's context options, what Retest's own drivers
// refuse, how credentials reach a page, and how IndexedDB is kept in a saved state.

describe('context options', () => {
  test('each setting goes to Playwright by its own name, and the credentials always with their one origin', () => {
    const options = browsersContextOptions({
      context: {
        locale: 'de-DE',
        timezoneId: 'Europe/Berlin',
        geolocation: { latitude: 1, longitude: 2 },
        permissions: ['geolocation'],
        colorScheme: 'dark',
        reducedMotion: 'reduce',
        forcedColors: 'none',
        screen: { width: 800, height: 600 },
        offline: false,
        serviceWorkers: 'block',
        httpCredentials: { username: 'ada', password: 'pass-1234', origin: 'http://127.0.0.1:4173' },
      },
    })
    assert.deepEqual(options, {
      locale: 'de-DE',
      timezoneId: 'Europe/Berlin',
      geolocation: { latitude: 1, longitude: 2 },
      permissions: ['geolocation'],
      colorScheme: 'dark',
      reducedMotion: 'reduce',
      forcedColors: 'none',
      screen: { width: 800, height: 600 },
      offline: false,
      serviceWorkers: 'block',
      httpCredentials: { username: 'ada', password: 'pass-1234', origin: 'http://127.0.0.1:4173' },
    })
    assert.deepEqual(browsersContextOptions({}), {})
  })

  test('WebKit refuses forced colors by name, and every other engine takes them', () => {
    const forced = { context: { forcedColors: 'active' as const } }
    assert.deepEqual(browsersRefusal(forced, 'webkit'), {
      class: 'unsupported',
      message: 'WebKit on the Playwright driver does not show a page in forced colors, which Playwright does not support there. Leave out forcedColors for this WebKit target, or run it on Chromium or Firefox.',
      details: { capability: 'forcedColors', driver: 'playwright', engine: 'webkit' },
    })
    assert.equal(browsersRefusal(forced, 'chromium'), undefined)
    assert.equal(browsersRefusal(forced, 'firefox'), undefined)
    assert.equal(browsersRefusal({ context: { forcedColors: 'none' } }, 'webkit'), undefined)
  })

  test('a context the browser would not open for an unknown permission names it and the engine', () => {
    const failure = browsersOpenFailure(new Error('browser.newContext: Unknown permission: clipboard-read'), { permissions: ['clipboard-read'] }, 'firefox')
    assert.equal(failure?.class, 'unsupported')
    assert.deepEqual(failure?.details, { capability: 'permissions', driver: 'playwright', engine: 'firefox' })
    assert.match(failure?.message ?? '', /^Firefox on the Playwright driver does not know the permission "clipboard-read", so the page did not open\. Leave it out of permissions for this target: Unknown permission: clipboard-read$/)
    assert.equal(browsersOpenFailure(new Error('browser.newContext: something else'), { locale: 'de-DE' }, 'chromium'), undefined)
    assert.equal(browsersOpenFailure(new Error('browser.newContext: Unknown permission: x'), undefined, 'chromium'), undefined)
  })

  test('a browser that is not installed says how to install it, from the Playwright release Retest runs', () => {
    assert.equal(installAdvice('Firefox', undefined), 'Install it with npx playwright@1.65.1 install firefox.')
    assert.equal(installAdvice('Chromium', 'chrome-beta'), 'Install it with npx playwright@1.65.1 install chrome-beta.')
    assert.equal(installAdvice('Chromium', 'msedge-dev'), 'Install it with npx playwright@1.65.1 install msedge-dev.')
    assert.equal(installAdvice('Chromium', 'chrome-canary'), "Install it from Google's own download page; Playwright's installer does not install chrome-canary.")
    assert.equal(installAdvice('Chromium', 'msedge-canary'), "Install it from Microsoft's own download page; Playwright's installer does not install msedge-canary.")
  })
})

describe("what Retest's own drivers refuse", () => {
  const target: LoadedChromiumTarget = { name: 'chrome', browser: 'chrome', channel: 'stable', headless: true }

  test('a context setting is refused by its name before anything starts', () => {
    assert.deepEqual(ownDriverRefusal('web', { ...target, context: { timezoneId: 'Europe/Berlin' } }), {
      class: 'unsupported',
      message: 'The target chrome of the app web sets timezoneId, which only the Playwright driver takes. Run with RETEST_DRIVER=playwright, or leave out timezoneId.',
      details: { app: 'web', target: 'chrome', capability: 'timezoneId' },
    })
    assert.equal(ownDriverRefusal('web', { ...target, context: { httpCredentials: { username: 'a', password: { secret: 'b' } } } })?.details?.['capability'], 'httpCredentials')
  })

  test("a device outside Retest's own table is refused by name, and one of its four is not", () => {
    assert.deepEqual(ownDriverRefusal('web', { ...target, emulate: 'Pixel 7' }), {
      class: 'unsupported',
      message: 'The target chrome of the app web emulates "Pixel 7", one of Playwright\'s devices, which only the Playwright driver takes. Run with RETEST_DRIVER=playwright, or name one of Retest\'s own devices.',
      details: { app: 'web', target: 'chrome', capability: 'emulate' },
    })
    assert.equal(ownDriverRefusal('web', { ...target, emulate: 'Pixel 9' }), undefined)
    assert.equal(ownDriverRefusal('web', target), undefined)
  })
})

describe('credentials as a page opens', () => {
  const source = { app: 'web', target: 'chrome', baseUrl: 'http://127.0.0.1:4173/app', appOrigins: ['http://127.0.0.1:4173'] }
  const values = new Map([['basic', 'pass-1234'], ['user', 'ada-staging']])
  const asked: { name: string; origin: string; setting: string }[] = []
  const secret = async (name: string, destination: { readonly origin: string; readonly setting: string }): Promise<string | Failure> => {
    asked.push({ name, origin: destination.origin, setting: destination.setting })
    return values.get(name) ?? { class: 'usage', message: `no ${name}` }
  }

  test("the password and a user name by secret are read for the app's base URL's origin, and the rest passes as it is", async () => {
    asked.length = 0
    const resolved = await contextSettingsFor({ locale: 'de-DE', httpCredentials: { username: { secret: 'user' }, password: { secret: 'basic' } } }, { ...source, secret })
    assert.deepEqual(resolved, { ok: true, settings: { locale: 'de-DE', httpCredentials: { username: 'ada-staging', password: 'pass-1234', origin: 'http://127.0.0.1:4173' } } })
    assert.deepEqual(asked, [
      { name: 'basic', origin: 'http://127.0.0.1:4173', setting: 'httpCredentials.password' },
      { name: 'user', origin: 'http://127.0.0.1:4173', setting: 'httpCredentials.username' },
    ])
  })

  test('the origin the config names wins, and credentials with no origin to go to fail by name', async () => {
    const named = await contextSettingsFor({ httpCredentials: { username: 'ada', password: { secret: 'basic' }, origin: 'https://staging.example.com' } }, { ...source, secret })
    assert.deepEqual(named, { ok: true, settings: { httpCredentials: { username: 'ada', password: 'pass-1234', origin: 'https://staging.example.com' } } })
    const nowhere = await contextSettingsFor({ httpCredentials: { username: 'ada', password: { secret: 'basic' } } }, { ...source, baseUrl: undefined, secret })
    assert.deepEqual(nowhere, {
      ok: false,
      failure: { class: 'setup_failed', message: 'The target chrome of the app web sets httpCredentials with no origin to send them to. Give httpCredentials an origin, or give the app a baseUrl.', details: { app: 'web', target: 'chrome' } },
    })
  })

  test('a secret that may not go to the origin fails the page as the secret says, and nothing is read after it', async () => {
    const refused: Failure = { class: 'setup_failed', message: 'not there' }
    const resolved = await contextSettingsFor({ httpCredentials: { username: { secret: 'user' }, password: { secret: 'basic' } } }, { ...source, secret: async () => refused })
    assert.deepEqual(resolved, { ok: false, failure: refused })
  })
})

describe('IndexedDB in a saved state', () => {
  const playwrightOrigin = {
    origin: 'http://127.0.0.1:4173',
    localStorage: [],
    indexedDB: [
      {
        name: 'auth',
        version: 3,
        stores: [
          {
            name: 'tokens',
            autoIncrement: false,
            keyPath: 'id',
            records: [{ value: { id: 'session', token: 'abc' } }, { key: 7, valueEncoded: { d: '2026-11-30T00:00:00.000Z' } }],
            indexes: [{ name: 'byToken', keyPathArray: ['token', 'id'], multiEntry: false, unique: true }],
          },
        ],
      },
    ],
  }

  test('each record is kept as the JSON text Playwright gave, which the state schema reads, and goes back as it was', () => {
    const stored = storedDatabases(playwrightOrigin)
    assert.deepEqual(stored, [
      {
        name: 'auth',
        version: 3,
        stores: [
          {
            name: 'tokens',
            autoIncrement: false,
            keyPath: 'id',
            records: [{ value: '{"id":"session","token":"abc"}' }, { key: '7', valueEncoded: '{"d":"2026-11-30T00:00:00.000Z"}' }],
            indexes: [{ name: 'byToken', keyPathArray: ['token', 'id'], multiEntry: false, unique: true }],
          },
        ],
      },
    ])
    assert.ok(stored !== undefined)
    assert.equal(parse(storageStateSchema, { cookies: [], origins: [{ origin: playwrightOrigin.origin, localStorage: [], indexedDB: stored }] }).ok, true)
    assert.deepEqual(playwrightDatabases(stored), playwrightOrigin.indexedDB)
  })

  test('an origin with no IndexedDB part keeps none, and a shape Retest does not know fails by name', () => {
    assert.equal(storedDatabases({ origin: 'http://a.test', localStorage: [] }), undefined)
    assert.equal(storedDatabases({ origin: 'http://a.test', localStorage: [], indexedDB: [] }), undefined)
    assert.throws(() => storedDatabases({ indexedDB: [{ name: 'auth', version: -1, stores: [] }] }), { message: "Playwright gave the saved state's indexedDB[0].version as something other than a whole number, which Retest cannot keep." })
  })

  test('the state schema still refuses a key it does not know', () => {
    const parsed = parse(storageStateSchema, { cookies: [], origins: [{ origin: 'http://a.test', localStorage: [], indexedDB: [], opfs: [] }] })
    assert.equal(parsed.ok, false)
  })
})

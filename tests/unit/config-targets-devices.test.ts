import type { LoadedConfig, LoadedNativeTarget } from '../../src/config/loaded.ts'
import assert from 'node:assert/strict'
import { existsSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { after, describe, test } from 'node:test'
import { app, chrome, chromium, defineConfig, electron, env, firefox, webkit } from '../../src/config/define.ts'
import { deviceNames, emulationFor, isDeviceName } from '../../src/config/devices.ts'
import { agentDeviceTarget, describeAndroidDevice, nativeRuntimeKey } from '../../src/config/native-targets.ts'
import { playwrightDeviceNames } from '../../src/config/playwright-devices.ts'
import { validateConfig } from '../../src/config/validate.ts'
import { loadPlaywright } from '../../src/driver/playwright/library.ts'
import { resetPolicyFor } from '../../src/native/reset-policy.ts'
import { emulationSchema } from '../../src/protocol/emulation.ts'
import { parse } from '../../src/protocol/schema.ts'
import { attemptRefusal, targetDriver } from '../../src/runner/target-drivers.ts'
import { tempFolder } from '../support/temp-folder.ts'

const configPath = '/work/retest.config.ts'

function loaded(value: unknown, filePath = configPath): LoadedConfig {
  const result = validateConfig(value, filePath)
  assert.ok(result.ok, result.ok ? '' : result.failure.message)
  return result.config
}

/** Every problem the config has, as `key: message` lines. */
function problems(value: unknown, filePath = configPath): string[] {
  const result = validateConfig(value, filePath)
  assert.equal(result.ok, false, 'expected the config to be rejected')
  if (result.ok) return []
  assert.equal(result.failure.class, 'usage')
  const lines = result.failure.message.split('\n')
  return lines.length === 1 ? [lines[0]?.slice(`${filePath}: `.length) ?? ''] : lines.slice(1).map((line) => line.trim())
}

// The config shape for phones driven through agent-device: an iOS simulator target that opts in with
// `driver: 'agent-device'`, which keeps WebDriverAgent as the default, and an Android target, which runs through
// agent-device alone and names its device by name or by adb serial.
describe('agent-device targets', () => {
  const phone = { platform: 'ios-simulator', appPath: 'TaskPhone.app', device: 'iPhone 17', runtime: '26.5' }
  const android = { platform: 'android', appPath: 'app-debug.apk', package: 'dev.retest.fixtures.tasks', serial: 'emulator-5554' }

  function onlyNative(config: LoadedConfig, appName: string): LoadedNativeTarget {
    const target = [...(config.apps.get(appName)?.targets.values() ?? [])][0]
    assert.ok(target !== undefined && 'platform' in target)
    return target
  }

  describe('an iOS simulator target through agent-device', () => {
    test('WebDriverAgent stays the default, and naming it is the same as leaving it out', () => {
      for (const driver of [undefined, 'webdriveragent']) {
        const target = onlyNative(loaded({ apps: { phone: { ...phone, ...(driver === undefined ? {} : { driver }) } } }), 'phone')
        assert.equal(target.driver, undefined)
        assert.equal(agentDeviceTarget(target), undefined)
      }
    })

    test("driver: 'agent-device' opts in, and keeps the arguments", () => {
      const target = onlyNative(loaded({ apps: { phone: { ...phone, driver: 'agent-device', arguments: ['-reset'] } } }), 'phone')
      assert.deepEqual(target, { name: 'ios-simulator', platform: 'ios-simulator', appPath: resolve('/work/TaskPhone.app'), device: 'iPhone 17', runtime: '26.5', driver: 'agent-device', arguments: ['-reset'] })
      assert.equal(agentDeviceTarget(target)?.driver, 'agent-device')
      assert.equal(nativeRuntimeKey(target), 'iPhone 17 (26.5)')
      assert.equal(resetPolicyFor('ios-simulator', 'agent-device').contract.appData, 'reset')
      assert.match(resetPolicyFor('ios-simulator', 'agent-device').cleared.map((item) => item.how).join(' '), /agent-device's runner app/)
    })

    test('an environment and diagnostics are refused by name, since agent-device launches with arguments only', () => {
      const found = problems({ apps: { phone: { ...phone, driver: 'agent-device', environment: { MODE: 'test' }, diagnostics: { logs: 'none' } } } })
      assert.ok(found.some((line) => line.startsWith('apps.phone.environment:') && /arguments only/.test(line)), found.join('\n'))
      assert.ok(found.some((line) => line.startsWith('apps.phone.diagnostics:') && /keeps no app output/.test(line)), found.join('\n'))
    })

    test('another driver name is refused', () => {
      const found = problems({ apps: { phone: { ...phone, driver: 'appium' } } })
      assert.ok(found.some((line) => line.startsWith('apps.phone.driver')), found.join('\n'))
    })
  })

  describe('an Android target', () => {
    test('reads its APK, package and serial, and runs through agent-device', () => {
      const target = onlyNative(loaded({ apps: { tasks: android } }), 'tasks')
      assert.deepEqual(target, { name: 'android', platform: 'android', appPath: resolve('/work/app-debug.apk'), package: 'dev.retest.fixtures.tasks', device: { serial: 'emulator-5554' }, driver: 'agent-device' })
      assert.equal(nativeRuntimeKey(target), 'android serial emulator-5554')
      assert.equal(resetPolicyFor('android').contract.appData, 'reset')
      const driver = targetDriver('tasks', target, { native: true, platform: 'darwin' })
      assert.ok(driver.ok && driver.driver === 'android')
      // A driver name is accepted when it is the one Android has.
      assert.equal(onlyNative(loaded({ apps: { tasks: { ...android, driver: 'agent-device' } } }), 'tasks').driver, 'agent-device')
    })

    test('names its device by name instead', () => {
      const target = onlyNative(loaded({ apps: { tasks: { platform: 'android', appPath: 'app.apk', package: 'dev.retest.tasks', device: 'Pixel_9_API_36' } } }), 'tasks')
      assert.ok(target.platform === 'android')
      assert.deepEqual(target.device, { name: 'Pixel_9_API_36' })
      assert.equal(describeAndroidDevice(target.device), 'device Pixel_9_API_36')
    })

    test('a device named twice, or not at all, is refused', () => {
      assert.ok(problems({ apps: { tasks: { ...android, device: 'Pixel_9' } } }).some((line) => /names its device twice/.test(line)))
      const { serial: _serial, ...unnamed } = android
      assert.ok(problems({ apps: { tasks: unnamed } }).some((line) => /names no device/.test(line)))
    })

    test('a package that is not an application id is refused', () => {
      assert.ok(problems({ apps: { tasks: { ...android, package: 'tasks' } } }).some((line) => line.startsWith('apps.tasks.package:')))
      assert.ok(problems({ apps: { tasks: { ...android, package: '' } } }).some((line) => line.startsWith('apps.tasks.package:')))
    })

    test('launch arguments, an environment and diagnostics are refused by name', () => {
      const found = problems({ apps: { tasks: { ...android, arguments: ['--es', 'mode', 'test'], environment: { MODE: 'test' }, diagnostics: { logs: 'none' } } } })
      for (const key of ['arguments', 'environment', 'diagnostics']) assert.ok(found.some((line) => line.startsWith(`apps.tasks.${key}:`) && /not pass them through agent-device/.test(line)), found.join('\n'))
    })

    test('an app may not mix Android targets with iOS ones', () => {
      const found = problems({ apps: { phone: { targets: { ios: phone, android } } } })
      assert.ok(found.some((line) => /mixes iOS simulators and Android apps/.test(line)), found.join('\n'))
    })

    test('two apps of one test on one Android device are refused before anything starts', () => {
      const config = loaded({ apps: { tasks: android, notes: { ...android, package: 'dev.retest.fixtures.notes' } } })
      const refusal = attemptRefusal({ tasks: 'android', notes: 'android' }, config.apps, { platform: 'darwin' })
      assert.equal(refusal?.class, 'unsupported')
      assert.match(refusal?.message ?? '', /the Android serial emulator-5554/)
    })

    test('on Windows an Android target is refused at its setup, by its key', () => {
      const target = onlyNative(loaded({ apps: { tasks: android } }), 'tasks')
      const driver = targetDriver('tasks', target, { native: true, platform: 'win32' })
      assert.ok(!driver.ok)
      assert.match(driver.failure.message, /^apps\.tasks is an Android app/)
    })
  })
})

// Lane D5: a browser target's context settings by Playwright's names (C-082), Playwright's devices by name on the
// Playwright driver (C-076), and the options Retest refuses by name, read from a config.
describe('browser context settings and device names', () => {
  const baseUrl = 'http://127.0.0.1:4173'

  function targetOf(config: LoadedConfig, appName = 'web') {
    const target = config.apps.get(appName)?.targets.values().next().value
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

    test('headlessShell, which Chromium no longer needs, is refused by name in a config no type check reads', () => {
      assert.deepEqual(problems({ apps: { web: { browser: 'chromium', headlessShell: true } } }), [
        'apps.web.headlessShell: is no longer needed: Playwright picks the headless build of Chromium itself. Leave out headlessShell',
      ])
    })

    test('an Electron target takes no context settings, and its keys read as they always have', () => {
      assert.deepEqual(problems({ apps: { desk: { browser: 'electron', executablePath: 'electron', appPath: 'app', locale: 'de-DE', recordHar: {} } } }), [
        'apps.desk.locale: unknown key',
        'apps.desk.recordHar: unknown key',
      ])
    })
  })

  describe('devices by name', () => {
    test("a name of Playwright's devices is taken, and another is refused with the nearest one", () => {
      assert.equal(targetOf(loaded({ apps: { phone: chromium({ emulate: 'Pixel 7' }) } }), 'phone').emulate, 'Pixel 7')
      assert.equal(targetOf(loaded({ apps: { phone: chromium({ emulate: 'iPhone 17' }) } }), 'phone').emulate, 'iPhone 17')
      assert.equal(targetOf(loaded({ apps: { phone: chromium({ emulate: 'Galaxy S24' }) } }), 'phone').emulate, 'Galaxy S24')
      assert.deepEqual(problems({ apps: { phone: { browser: 'chromium', emulate: 'Pixel 99' } } }), ['apps.phone.emulate: expected one of Playwright\'s devices, such as "Pixel 7", or an object, received "Pixel 99". Did you mean "Pixel 9"?'])
      assert.deepEqual(problems({ apps: { phone: { browser: 'chromium', emulate: 7 } } }), ["apps.phone.emulate: expected one of Playwright's devices or object, received 7"])
    })
  })
})

describe('devices', () => {
  test('the table has the four devices the plan names', () => {
    assert.deepEqual([...deviceNames], ['Pixel 9', 'Galaxy S24', 'iPhone 17', 'iPad Pro 11'])
  })

  // TouchDeviceName is every device name; this keeps that type honest.
  test('every device has a touch screen and a mobile layout, in portrait', () => {
    for (const name of deviceNames) {
      const emulation = emulationFor(name, '154.0.7195.41')
      assert.equal(parse(emulationSchema, emulation).ok, true, name)
      assert.equal(emulation.touch, true, name)
      assert.equal(emulation.isMobile, true, name)
      assert.ok(emulation.viewport.height > emulation.viewport.width, name)
      assert.ok(emulation.deviceScaleFactor >= 1, name)
    }
  })

  test('an Android device says it runs the browser own major version of Chrome', () => {
    for (const name of ['Pixel 9', 'Galaxy S24'] as const) {
      assert.match(emulationFor(name, '154.0.7195.41').userAgent ?? '', /\(Linux; Android 10; K\).* Chrome\/154\.0\.0\.0 Mobile Safari\/537\.36$/)
    }
    assert.match(emulationFor('Pixel 9', '153').userAgent ?? '', /Chrome\/153\.0\.0\.0 /)
    assert.match(emulationFor('Pixel 9', 'unknown').userAgent ?? '', /Chrome\/unknown\.0\.0\.0 /)
  })

  test('an Apple device keeps its own Safari user agent', () => {
    assert.match(emulationFor('iPhone 17', '154.0.1.2').userAgent ?? '', /^Mozilla\/5\.0 \(iPhone; .* Mobile\/15E148 Safari\/604\.1$/)
    assert.match(emulationFor('iPad Pro 11', '154.0.1.2').userAgent ?? '', /^Mozilla\/5\.0 \(Macintosh; .* Safari\/605\.1\.15$/)
  })

  test('a screen of the config own is used as it is, and a copy is returned each time', () => {
    const own = { viewport: { width: 800, height: 600 }, deviceScaleFactor: 1, touch: false, isMobile: false }
    const emulation = emulationFor(own, '154.0.0.0')
    assert.deepEqual(emulation, own)
    assert.notEqual(emulation, own)
    assert.notEqual(emulation.viewport, own.viewport)
    assert.equal('userAgent' in emulation, false, 'without a user agent the browser keeps its own')
    const first = emulationFor('Pixel 9', '154')
    first.viewport.width = 1
    assert.equal(emulationFor('Pixel 9', '154').viewport.width, 412)
  })

  test('isDeviceName knows the table and nothing else', () => {
    assert.equal(isDeviceName('Pixel 9'), true)
    for (const name of ['pixel 9', 'Pixel 99', 'iPhone', '', 'constructor']) assert.equal(isDeviceName(name), false, name)
  })
})

// Lane D5 (C-076): the typed list of Playwright's devices is the table of the Playwright release Retest runs, so a
// config's device name is checked as it is written and as it loads, and Retest's own four names are among them.
describe('Playwright devices table', () => {
  test("the list of Playwright's devices is the table of the Playwright release Retest runs, in its order", async () => {
    const { devices } = await loadPlaywright()
    assert.deepEqual([...playwrightDeviceNames], Object.keys(devices))
  })

  test("Retest's own four devices are Playwright's too, so a name keeps working on the Playwright driver", () => {
    for (const name of deviceNames) assert.ok(playwrightDeviceNames.some((known) => known === name), name)
  })
})

describe('Electron targets', () => {
  const binary = 'electron/dist/Electron.app/Contents/MacOS/Electron'

  describe('electron(): an Electron app in the config', () => {
    test('names its browser, keeps every option and checks nothing at run time', () => {
      const target = electron({ executablePath: binary, appPath: 'desktop', args: ['--tasks=3'], userDataDir: 'data' })
      assert.deepEqual(target, { executablePath: binary, appPath: 'desktop', args: ['--tasks=3'], userDataDir: 'data', browser: 'electron' })
    })

    test('on its own, it is an app named after its browser, with every path absolute from the config folder', () => {
      const config = loaded(defineConfig({ apps: { desktop: electron({ executablePath: binary, appPath: '../apps/desktop' }) } }))
      assert.deepEqual([...(config.apps.get('desktop')?.targets.entries() ?? [])], [
        [
          'electron',
          {
            name: 'electron',
            browser: 'electron',
            executablePath: resolve('/work', binary),
            appPath: resolve('/apps/desktop'),
            args: [],
          },
        ],
      ])
      assert.equal(config.apps.get('desktop')?.baseUrl, undefined)
    })

    test("takes the app's arguments, a data folder and the app's start command", () => {
      const config = loaded(
        defineConfig({
          apps: {
            desktop: electron({
              executablePath: '/opt/Electron.app/Contents/MacOS/Electron',
              appPath: 'desktop/main.js',
              args: ['--tasks=3', '--theme', 'dark'],
              userDataDir: '.data/desktop',
              start: { command: 'node service.ts', ready: 'http://127.0.0.1:4100/' },
            }),
          },
        }),
      )
      const desktop = config.apps.get('desktop')
      assert.deepEqual(desktop?.targets.get('electron'), {
        name: 'electron',
        browser: 'electron',
        executablePath: resolve('/opt/Electron.app/Contents/MacOS/Electron'),
        appPath: resolve('/work/desktop/main.js'),
        args: ['--tasks=3', '--theme', 'dark'],
        userDataDir: resolve('/work/.data/desktop'),
      })
      assert.deepEqual(desktop?.start, { command: 'node service.ts', ready: 'http://127.0.0.1:4100/', cwd: resolve('/work') })
    })

    test('an app may hold several Electron targets, such as two builds of the same app', () => {
      const config = loaded({
        apps: {
          desktop: app({
            targets: {
              stable: electron({ executablePath: '/opt/stable/Electron', appPath: 'desktop' }),
              next: electron({ executablePath: '/opt/next/Electron', appPath: 'desktop' }),
            },
          }),
        },
      })
      assert.deepEqual([...(config.apps.get('desktop')?.targets.keys() ?? [])], ['stable', 'next'])
    })
  })

  describe('electron(): what the config refuses', () => {
    test('an address, on its own or on its app: the first window the app opens is the page', () => {
      const message = 'an Electron app has no address: the first window it opens is the page, so it takes no baseUrl'
      assert.deepEqual(problems({ apps: { desktop: { browser: 'electron', executablePath: binary, appPath: 'desktop', baseUrl: 'http://127.0.0.1:4173' } } }), [
        `apps.desktop.baseUrl: ${message}`,
      ])
      assert.deepEqual(problems({ apps: { desktop: { baseUrl: 'http://127.0.0.1:4173', targets: { electron: { browser: 'electron', executablePath: binary, appPath: 'desktop' } } } } }), [
        `apps.desktop.baseUrl: ${message}`,
      ])
    })

    test('an app that mixes Electron targets with browsers', () => {
      assert.deepEqual(problems({ apps: { tasks: app({ targets: { web: chromium(), desktop: electron({ executablePath: binary, appPath: 'desktop' }) } }) } }), [
        "apps.tasks.targets: mixes browsers and Electron apps. An app's targets are all of one kind: give each kind an app of its own",
      ])
    })

    test('browser settings, which an Electron app has no use for, and keys it does not know', () => {
      const message = problems({
        apps: {
          desktop: {
            browser: 'electron',
            executablePath: binary,
            appPath: 'desktop',
            headless: true,
            emulate: 'Pixel 9',
            viewport: { width: 800, height: 600 },
            proxy: { server: 'http://127.0.0.1:8080' },
            appPth: 'desktop',
          },
        },
      })
      assert.deepEqual(message.sort(), [
        'apps.desktop.appPth: unknown key',
        'apps.desktop.emulate: unknown key',
        'apps.desktop.headless: unknown key',
        'apps.desktop.proxy: unknown key',
        'apps.desktop.viewport: unknown key',
      ])
    })

    test('a missing or empty binary, app or data folder', () => {
      assert.deepEqual(problems({ apps: { desktop: { browser: 'electron', appPath: 'desktop' } } }), ['apps.desktop.executablePath: missing required key'])
      assert.deepEqual(problems({ apps: { desktop: { browser: 'electron', executablePath: binary } } }), ['apps.desktop.appPath: missing required key'])
      assert.deepEqual(problems({ apps: { desktop: { browser: 'electron', executablePath: ' ', appPath: '', userDataDir: '' } } }).sort(), [
        'apps.desktop.appPath: expected a path, received ""',
        'apps.desktop.executablePath: expected a path, received " "',
        'apps.desktop.userDataDir: expected a folder, received ""',
      ])
    })

    test('arguments that would take the debugging pipe or the data folder away from Retest, naming the switch alone', () => {
      const lines = problems({
        apps: {
          desktop: electron({
            executablePath: binary,
            appPath: 'desktop',
            args: ['--tasks=3', '--user-data-dir=/home/someone/.config/tasks', '--remote-debugging-port=9222', '-remote-debugging-pipe', '-user-data-dir'],
          }),
        },
      })
      assert.deepEqual(lines, [
        'apps.desktop.args[1]: Retest gives the app its data folder: set userDataDir instead of --user-data-dir',
        'apps.desktop.args[2]: Retest drives the app over a debugging pipe of its own, so the app takes no --remote-debugging-port',
        'apps.desktop.args[3]: Retest drives the app over a debugging pipe of its own, so the app takes no --remote-debugging-pipe',
        'apps.desktop.args[4]: Retest gives the app its data folder: set userDataDir instead of --user-data-dir',
      ])
      assert.equal(lines.join('\n').includes('/home/someone'), false, 'no message quotes the value an argument carries')
    })

    test("Chromium's logging switches in any form, which would copy the windows' console lines out, naming the switch alone", () => {
      const args = ['--enable-logging', '--enable-logging=file', '--enable-logging=stderr', '-enable-logging=/home/someone/app.log', '--log-file=/home/someone/app.log', '-log-file', '--tasks=3', 'enable-logging']
      const lines = problems({ apps: { desktop: electron({ executablePath: binary, appPath: 'desktop', args }) } })
      const message = (name: string): string => `Retest keeps Chromium's logging off in the app, as it keeps Electron's logging variables from it, so the app takes no ${name}`
      assert.deepEqual(lines, [
        `apps.desktop.args[0]: ${message('--enable-logging')}`,
        `apps.desktop.args[1]: ${message('--enable-logging')}`,
        `apps.desktop.args[2]: ${message('--enable-logging')}`,
        `apps.desktop.args[3]: ${message('--enable-logging')}`,
        `apps.desktop.args[4]: ${message('--log-file')}`,
        `apps.desktop.args[5]: ${message('--log-file')}`,
      ])
      assert.equal(lines.join('\n').includes('/home/someone'), false, 'no message quotes the value an argument carries')
    })

    test('switches that write a file Retest never redacts or open a port it does not guard, by family, naming the switch alone', () => {
      const families = {
        netLog: "Retest keeps the app's network log off, since it writes every request, the forms the app posts among them, or the keys that open them, to a file Retest never redacts",
        inspector: "Retest starts the app's inspector itself and keeps its address from every other program",
        origins: 'Retest drives the app over a debugging pipe of its own, and lets no page reach it',
        tracing: "Retest keeps Chromium's tracing off in the app, since a trace writes what the app does to a file Retest never redacts",
        crashes: "Retest keeps the app's crash dumps off, since a dump holds the app's memory, typed text among it, in a file Retest never redacts",
        cache: "Retest keeps the app's cache in the data folder it removes",
        diagnostics: "Retest keeps Node's diagnostic files from the app, since a heap snapshot or a report holds the app's memory in a file Retest never redacts",
      }
      const refused: readonly (readonly [string, keyof typeof families, string])[] = [
        ['--log-net-log=/home/someone/net.json', 'netLog', '--log-net-log'],
        ['--net-log-capture-mode=Everything', 'netLog', '--net-log-capture-mode'],
        ['-net-log-max-size=100', 'netLog', '--net-log-max-size'],
        ['--ssl-key-log-file=/home/someone/keys.log', 'netLog', '--ssl-key-log-file'],
        ['--inspect', 'inspector', '--inspect'],
        ['--inspect=9229', 'inspector', '--inspect'],
        ['--inspect-brk=0.0.0.0:9229', 'inspector', '--inspect-brk'],
        ['--inspect-port=9230', 'inspector', '--inspect-port'],
        ['--inspect-publish-uid=http', 'inspector', '--inspect-publish-uid'],
        ['--inspect_brk', 'inspector', '--inspect-brk'],
        ['--remote-allow-origins=*', 'origins', '--remote-allow-origins'],
        ['--trace-startup', 'tracing', '--trace-startup'],
        ['--trace-startup-file=/home/someone/trace.json', 'tracing', '--trace-startup-file'],
        ['--trace-shutdown-file=/home/someone/trace.json', 'tracing', '--trace-shutdown-file'],
        ['--trace-to-file', 'tracing', '--trace-to-file'],
        ['--enable-tracing=*', 'tracing', '--enable-tracing'],
        ['--trace-config-file=/home/someone/config.json', 'tracing', '--trace-config-file'],
        ['--crash-dumps-dir=/home/someone/dumps', 'crashes', '--crash-dumps-dir'],
        ['--enable-crash-reporter', 'crashes', '--enable-crash-reporter'],
        ['--full-memory-crash-report', 'crashes', '--full-memory-crash-report'],
        ['--disk-cache-dir=/home/someone/cache', 'cache', '--disk-cache-dir'],
        ['--diagnostic-dir=/home/someone/reports', 'diagnostics', '--diagnostic-dir'],
      ]
      const v8 = "Retest keeps V8's log and profiles off in the app, since they write what the app's code handles to a file Retest never redacts, so the app takes no --js-flags that turns one on"
      const writesThroughV8 = ['--js-flags=--logfile=/home/someone/v8.log --log-api', '--js-flags=--expose-gc --prof', '--js-flags=--perf_basic_prof', '--js-flags=--heap-snapshot-on-oom']
      const allowed = ['--tasks=3', '--js-flags=--expose-gc --max-old-space-size=512', '--js-flags=--no-log', '--trace-warnings', '--trace-deprecation', '--proxy-server=http://127.0.0.1:8080', '/home/someone/inspector-notes.txt', 'inspect']
      const args = [...refused.map(([argument]) => argument), ...writesThroughV8, ...allowed]
      const lines = problems({ apps: { desktop: electron({ executablePath: binary, appPath: 'desktop', args }) } })
      assert.deepEqual(lines, [
        ...refused.map(([, family, name], index) => `apps.desktop.args[${index}]: ${families[family]}, so the app takes no ${name}`),
        ...writesThroughV8.map((_, index) => `apps.desktop.args[${refused.length + index}]: ${v8}`),
      ])
      assert.equal(lines.join('\n').includes('/home/someone'), false, 'no message quotes the value an argument carries')
    })

    test('a switch written with a slash, which only Chromium on Windows reads as one, is refused there and is a path elsewhere', () => {
      const config = { apps: { desktop: electron({ executablePath: binary, appPath: 'desktop', args: ['/log-net-log=C:\\net.json', '/Inspect'] }) } }
      if (process.platform !== 'win32') {
        assert.ok(validateConfig(config, configPath).ok, 'a slash begins a path outside Windows')
        return
      }
      assert.deepEqual(problems(config), [
        "apps.desktop.args[0]: Retest keeps the app's network log off, since it writes every request, the forms the app posts among them, or the keys that open them, to a file Retest never redacts, so the app takes no --log-net-log",
        "apps.desktop.args[1]: Retest starts the app's inspector itself and keeps its address from every other program, so the app takes no --inspect",
      ])
    })

    test('two Electron targets that name one data folder, naming both, since each would wait on the other for the run', () => {
      const shared = { executablePath: binary, appPath: 'desktop', userDataDir: '.data/desktop' }
      assert.deepEqual(
        problems({
          apps: {
            desktop: electron(shared),
            builds: app({ targets: { stable: electron({ ...shared, executablePath: '/opt/stable/Electron' }), next: electron({ ...shared, userDataDir: './.data/desktop/' }) } }),
          },
        }),
        [
          'apps.builds.targets.stable.userDataDir: is also the data folder of apps.desktop: give each Electron target a folder of its own',
          'apps.builds.targets.next.userDataDir: is also the data folder of apps.desktop: give each Electron target a folder of its own',
        ],
      )
      // Folders named differently are told apart by their real paths and their disk's case rule, which the check reads from
      // the disk itself, so this config lives in a real folder rather than the made-up one above.
      const project = tempFolder('electron-folders-')
      const apart = validateConfig({ apps: { one: electron({ ...shared, userDataDir: 'one' }), two: electron({ ...shared, userDataDir: 'two' }), three: electron(shared) } }, join(project, 'retest.config.ts'))
      assert.ok(apart.ok, apart.ok ? '' : apart.failure.message)
      assert.equal(apart.config.apps.size, 3, 'folders of their own, or none named, are fine')
    })

    test('arguments that are not a list of strings', () => {
      assert.deepEqual(problems({ apps: { desktop: { browser: 'electron', executablePath: binary, appPath: 'desktop', args: '--tasks=3' } } }), [
        'apps.desktop.args: expected array, received "--tasks=3"',
      ])
    })
  })
})

// Where a native app's diagnostics come from, as the config declares them: its standard output by default, or none,
// and a network file with the client name its records give the app. One app owns a file and client in a run.
describe('native app diagnostics', () => {
  const folder = tempFolder('native-diagnostics-config-')
  after(() => rmSync(folder, { recursive: true, force: true }))
  const diagPath = join(folder, 'retest.config.ts')
  const phone = { platform: 'ios-simulator', appPath: 'build/TaskPhone.app', device: 'iPhone 17', runtime: '26.5' } as const
  const desk = { platform: 'macos', appPath: 'build/TaskDesk.app' } as const

  function target(config: LoadedConfig, appName: string, targetName: string): LoadedNativeTarget {
    const found = config.apps.get(appName)?.targets.get(targetName)
    assert.ok(found !== undefined && 'platform' in found, `${appName} has the native target ${targetName}`)
    return found
  }

  describe('a native app declares where its diagnostics come from', () => {
    test('a network file is read for the client it names, from a path relative to the config, and stdout is the default', () => {
      const config = loaded(defineConfig({ apps: { phone: { ...phone, diagnostics: { network: { path: 'service/network.jsonl', client: 'ios' } } } } }), diagPath)
      assert.deepEqual(target(config, 'phone', 'ios-simulator').diagnostics, { logs: 'stdout', network: { path: join(folder, 'service/network.jsonl'), client: 'ios' } })
    })

    test('an app that keeps no log says so, and one that declares nothing has no diagnostics, read as stdout and no network source', () => {
      const config = loaded(defineConfig({ apps: { quiet: { ...desk, diagnostics: { logs: 'none' } }, plain: desk } }), diagPath)
      assert.deepEqual(target(config, 'quiet', 'macos').diagnostics, { logs: 'none' })
      assert.equal(target(config, 'plain', 'macos').diagnostics, undefined)
    })

    test('each target of an app keeps its own declaration', () => {
      const config = loaded(defineConfig({ apps: { desk: app({ targets: { logged: { ...desk, diagnostics: { logs: 'stdout' } }, quiet: { ...desk, diagnostics: { logs: 'none', network: { path: '/var/service/network.jsonl', client: 'macos' } } } } }) } }), diagPath)
      assert.deepEqual(target(config, 'desk', 'logged').diagnostics, { logs: 'stdout' })
      assert.deepEqual(target(config, 'desk', 'quiet').diagnostics, { logs: 'none', network: { path: resolve(folder, '/var/service/network.jsonl'), client: 'macos' } })
    })

    test('a declaration of the wrong shape is refused by key, and so is one on a browser', () => {
      assert.deepEqual(problems({ apps: { phone: { ...phone, diagnostics: { logs: 'stderr' } } } }, diagPath), ['apps.phone.diagnostics.logs: expected one of "stdout", "none", received "stderr"'])
      assert.deepEqual(problems({ apps: { phone: { ...phone, diagnostics: { network: { path: 'network.jsonl', client: 'web' } } } } }, diagPath), ['apps.phone.diagnostics.network.client: expected one of "ios", "macos", received "web"'])
      assert.deepEqual(problems({ apps: { phone: { ...phone, diagnostics: { network: { path: '  ', client: 'ios' } } } } }, diagPath), ['apps.phone.diagnostics.network.path: expected a file, received "  "'])
      assert.deepEqual(problems({ apps: { phone: { ...phone, diagnostics: { network: { path: 'network.jsonl', client: 'ios', headers: true } } } } }, diagPath), ['apps.phone.diagnostics.network.headers: unknown key'])
      assert.deepEqual(problems({ apps: { phone: { ...phone, diagnostics: { network: 'network.jsonl' } } } }, diagPath), ['apps.phone.diagnostics.network: expected object, received "network.jsonl"'])
      assert.deepEqual(problems({ apps: { web: { browser: 'chromium', diagnostics: { logs: 'stdout' } } } }, diagPath), ['apps.web.diagnostics: unknown key'])
    })
  })

  describe('one app owns a network file and client', () => {
    const file = join(folder, 'network.jsonl')

    test('two apps that declare the same file and client are refused, naming both', () => {
      assert.deepEqual(problems(defineConfig({ apps: { phone: { ...phone, diagnostics: { network: { path: file, client: 'ios' } } }, tablet: { ...phone, device: 'iPad Air 11-inch (M3)', diagnostics: { network: { path: 'network.jsonl', client: 'ios' } } } } }), diagPath), [
        'apps.tablet.diagnostics.network: is also the network source of apps.phone.diagnostics.network for the client ios: the records cannot tell the two apps apart, so give each app a file or client of its own',
      ])
      assert.deepEqual(problems(defineConfig({ apps: { desk: { ...desk, diagnostics: { network: { path: file, client: 'macos' } } }, desk2: app({ targets: { mac: { ...desk, diagnostics: { network: { path: `${folder}/./network.jsonl`, client: 'macos' } } } } }) } }), diagPath), [
        'apps.desk2.targets.mac.diagnostics.network: is also the network source of apps.desk.diagnostics.network for the client macos: the records cannot tell the two apps apart, so give each app a file or client of its own',
      ])
    })

    test('two names for one file are one file, through a link and, on a disk that ignores case, in another case', () => {
      const declare = (other: string): ReturnType<typeof validateConfig> => validateConfig(defineConfig({ apps: { phone: { ...phone, diagnostics: { network: { path: file, client: 'ios' } } }, tablet: { ...phone, device: 'iPad Air 11-inch (M3)', diagnostics: { network: { path: other, client: 'ios' } } } } }), diagPath)
      const link = join(folder, 'linked')
      symlinkSync(folder, link)
      assert.equal(declare(join(link, 'network.jsonl')).ok, false, 'a link to the folder names the same file')
      // The case rule is the disk's own, so it is read the way the loader reads it: a file, and its name turned over.
      writeFileSync(join(folder, 'case-probe'), '')
      const ignoresCase = existsSync(join(folder, 'CASE-PROBE'))
      const turned = declare(join(folder, 'NETWORK.jsonl'))
      assert.equal(turned.ok, !ignoresCase, turned.ok ? 'accepted' : turned.failure.message)
    })

    test('one file read for two clients, or two files for one client, belongs to each app on its own', () => {
      loaded(defineConfig({ apps: { phone: { ...phone, diagnostics: { network: { path: file, client: 'ios' } } }, desk: { ...desk, diagnostics: { network: { path: file, client: 'macos' } } } } }), diagPath)
      loaded(defineConfig({ apps: { phone: { ...phone, diagnostics: { network: { path: file, client: 'ios' } } }, tablet: { ...phone, device: 'iPad Air 11-inch (M3)', diagnostics: { network: { path: join(folder, 'tablet.jsonl'), client: 'ios' } } } } }), diagPath)
    })

    test("an app's targets share one only when they cannot run at once: on the Mac, or on one simulator", () => {
      const network = { path: file, client: 'ios' } as const
      loaded(defineConfig({ apps: { desk: app({ targets: { plain: { ...desk, diagnostics: { network: { path: file, client: 'macos' } } }, reset: { ...desk, arguments: ['-reset'], diagnostics: { network: { path: file, client: 'macos' } } } } }) } }), diagPath)
      loaded(defineConfig({ apps: { phone: app({ targets: { plain: { ...phone, diagnostics: { network } }, reset: { ...phone, arguments: ['-reset'], diagnostics: { network } } } }) } }), diagPath)
      assert.deepEqual(problems(defineConfig({ apps: { phone: app({ targets: { iphone: { ...phone, diagnostics: { network } }, older: { ...phone, runtime: '26.4', diagnostics: { network } } } }) } }), diagPath), [
        'apps.phone.targets.older.diagnostics.network: is also the network source of apps.phone.targets.iphone.diagnostics.network for the client ios, on another simulator that can run at the same time: give each simulator a file or client of its own',
      ])
    })
  })
})

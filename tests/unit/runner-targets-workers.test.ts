import type { LoadedApp, LoadedConfig, LoadedTarget } from '../../src/config/loaded.ts'
import type { NativeTools } from '../../src/native/processes.ts'
import type { HostEvaluation } from '../../src/protocol/evaluation.ts'
import type { RetestEvent } from '../../src/protocol/events.ts'
import type { RunResult } from '../../src/protocol/result.ts'
import type { ProjectRecord } from '../support/project.ts'
import type { RunRecord } from '../support/run-harness.ts'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, writeFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { join, resolve } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { runChecks } from '../../src/cli/doctor/checks.ts'
import { buildPlatform } from '../../src/cli/install/builds.ts'
import { app, chromium } from '../../src/config/define.ts'
import { validateConfig } from '../../src/config/validate.ts'
import { testId } from '../../src/protocol/run-folder.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { createAgentReporter } from '../../src/reporters/agent.ts'
import { createHumanReporter } from '../../src/reporters/human.ts'
import { BrowserPool } from '../../src/runner/browser-pool.ts'
import { attemptRefusal, targetDriver } from '../../src/runner/target-drivers.ts'
import { collectionWorkers, defaultWorkers, mapInWorkers, runInWorkers } from '../../src/runner/workers.ts'
import { rebuildResult } from '../../src/store/rebuild-result.ts'
import { fakeLauncher } from '../support/fake-browser.ts'
import { unixOnly, windowsOnly } from '../support/platform-skip.ts'
import { runProject, tempProject } from '../support/project.ts'
import { eventsOfType, quickTimeouts, runSupportFiles, supportFile, testNamed } from '../support/run-harness.ts'
import { tempFolder } from '../support/temp-folder.ts'
import { fakeTools } from './native-fake-tools.ts'
import { capture, plain } from './reporters-fixtures.ts'

// A run of a native app: on Windows each native app is refused at its setup, by its key, before anything starts for it.
const nativeApps = { skip: unixOnly('Windows refuses a native app at its setup, before anything starts for it') }

describe('target drivers and doctor', () => {
  const path = '/work/retest.config.ts'

  // A WebKit target whose program is not there: its stand-in launch fails, as the driver's launch fails for a missing
  // program, and every other program launches.
  const noWebKitBuild = { launchFailsAt: (executablePath: string): string | undefined => (executablePath.endsWith('no-webkit-build') ? `No browser at ${executablePath}.` : undefined) }

  const firefox: LoadedTarget = { name: 'firefox', browser: 'firefox', headless: true }
  const webkit: LoadedTarget = { name: 'webkit', browser: 'webkit', headless: true, executablePath: '/opt/webkit/MiniBrowser' }
  const iphone: LoadedTarget = { name: 'iphone', platform: 'ios-simulator', appPath: '/work/build/Tasks.app', device: 'iPhone 17', runtime: '26.0' }
  const mac: LoadedTarget = { name: 'mac', platform: 'macos', appPath: '/work/build/Tasks.app' }
  const refused: [LoadedTarget, string, string][] = [
    [iphone, 'ios-simulator', 'Retest has no driver for iOS simulator apps yet, so it cannot start the target iphone of the app web.'],
    [mac, 'macos', 'Retest has no driver for macOS apps yet, so it cannot start the target mac of the app web.'],
  ]

  function loaded(value: unknown): LoadedConfig {
    const result = validateConfig(value, path)
    assert.ok(result.ok, result.ok ? '' : result.failure.message)
    return result.config
  }

  function problems(value: unknown): string {
    const result = validateConfig(value, path)
    assert.ok(!result.ok, 'expected the config to be rejected')
    assert.equal(result.failure.class, 'usage')
    return result.failure.message
  }

  describe('the driver a target needs', () => {
    test('Chromium, Chrome and Edge run on the Chromium driver', () => {
      for (const target of [
        { name: 'chromium', browser: 'chromium', headless: true },
        { name: 'chrome', browser: 'chrome', channel: 'stable', headless: true },
        { name: 'edge', browser: 'edge', channel: 'beta', headless: true },
      ] as const) {
        assert.deepEqual(targetDriver('web', target), { ok: true, driver: 'chromium', target })
      }
    })

    test('Firefox runs on the Firefox driver', () => {
      assert.deepEqual(targetDriver('web', firefox), { ok: true, driver: 'firefox', target: firefox })
    })

    test('WebKit runs on the WebKit driver', () => {
      assert.deepEqual(targetDriver('web', webkit), { ok: true, driver: 'webkit', target: webkit })
    })

    test('every target with no driver yet is refused at setup, naming its driver, its app and its target', () => {
      for (const [target, driver, message] of refused) {
        assert.deepEqual(targetDriver('web', target), { ok: false, failure: { class: 'setup_failed', message, details: { app: 'web', target: target.name, driver } } })
      }
    })

    test('the pool refuses such a target without launching anything, and keeps refusing it', async () => {
      const launched = fakeLauncher()
      const pool = new BrowserPool({
        launch: launched.launch,
        logFile: (appName, target) => `/logs/${appName}-${target}.log`,
        headless: true,
        named: true,
        timeouts: quickTimeouts,
        stopped: new Promise(() => {}),
        interruption: () => undefined,
        onStarted: () => {},
        onLost: () => {},
      })
      for (const [target, , message] of refused) {
        const web = { name: 'web', targets: new Map([[target.name, target]]) }
        pool.warm(web, target)
        for (const attempt of [1, 2]) {
          const ensured = await pool.ensure(web, target)
          assert.ok(!ensured.ok, `${target.name}, attempt ${attempt}`)
          assert.equal(ensured.failure.message, message)
        }
      }
      assert.deepEqual(launched.browsers, [], 'no browser stands in for a target with no driver')
      assert.deepEqual(pool.started, [])
    })
  })

  describe('the config accepts targets that have no driver yet', () => {
    test('Firefox and WebKit targets, and iOS simulator and macOS apps, with their paths made absolute', () => {
      const config = loaded({
        apps: {
          browsers: app({ baseUrl: 'http://127.0.0.1:4173', targets: { chromium: chromium(), firefox: { browser: 'firefox' }, webkit: { browser: 'webkit', executablePath: 'webkit/MiniBrowser', headless: false } } }),
          iphone: { platform: 'ios-simulator', appPath: 'build/Tasks.app', device: 'iPhone 17', runtime: '26.0' },
          mac: { platform: 'macos', appPath: 'build/Tasks.app', start: { command: 'node service.ts', ready: 'http://127.0.0.1:4100/' } },
        },
        defaultApp: 'browsers',
      })
      assert.deepEqual([...(config.apps.get('browsers')?.targets.values() ?? [])], [
        { name: 'chromium', headless: true, browser: 'chromium' },
        { name: 'firefox', headless: true, browser: 'firefox' },
        { name: 'webkit', headless: false, browser: 'webkit', executablePath: resolve('/work/webkit/MiniBrowser') },
      ])
      assert.deepEqual([...(config.apps.get('iphone')?.targets.entries() ?? [])], [
        ['ios-simulator', { name: 'ios-simulator', platform: 'ios-simulator', appPath: resolve('/work/build/Tasks.app'), device: 'iPhone 17', runtime: '26.0' }],
      ])
      assert.deepEqual([...(config.apps.get('mac')?.targets.entries() ?? [])], [['macos', { name: 'macos', platform: 'macos', appPath: resolve('/work/build/Tasks.app') }]])
      assert.deepEqual(config.apps.get('mac')?.start, { command: 'node service.ts', ready: 'http://127.0.0.1:4100/', cwd: resolve('/work') })
    })

    test('an app whose targets are of two kinds is refused, as is a native app with an address', () => {
      const iosTarget = { platform: 'ios-simulator', appPath: 'build/Tasks.app', device: 'iPhone 17', runtime: '26.0' } as const
      assert.match(
        problems({ apps: { tasks: app({ targets: { web: chromium(), phone: iosTarget } }) } }),
        /apps\.tasks\.targets: mixes browsers and iOS simulators\. An app's targets are all browsers, all iOS simulators, all macOS apps or all Android apps: give each kind an app of its own$/,
      )
      assert.match(problems({ apps: { mac: { platform: 'macos', appPath: 'build/Tasks.app', baseUrl: 'http://127.0.0.1:4173' } } }), /apps\.mac\.baseUrl: a native app has no address, so it takes no baseUrl$/)
      assert.match(problems({ apps: { phones: app({ baseUrl: 'http://127.0.0.1:4173', targets: { small: iosTarget } }) } }), /apps\.phones\.baseUrl: a native app has no address, so it takes no baseUrl$/)
    })

    test('a web app whose only target has a typo reports the typo alone, and nothing of its kind', () => {
      const typo = { apps: { web: { baseUrl: 'http://127.0.0.1:4173', targets: { chrome: { browser: 'chrome', headles: false } } } } }
      assert.equal(problems(typo), `${path}: apps.web.targets.chrome.headles: unknown key`)
    })

    test('a native target takes no browser settings, and needs its app, device and runtime', () => {
      const message = problems({
        apps: {
          mac: { platform: 'macos', appPath: 'build/Tasks.app', emulate: 'Pixel 9' },
          phone: { platform: 'ios-simulator', appPath: ' ', device: '', runtime: '26.0' },
          tablet: { platform: 'ios-simulator', appPath: 'build/Tasks.app', device: 'iPad Pro 11' },
          android: { platform: 'android', appPath: 'build/app.apk' },
          tv: { platform: 'tvos', appPath: 'build/app.app' },
        },
      })
      assert.match(message, /apps\.mac\.emulate: unknown key/)
      assert.match(message, /apps\.phone\.appPath: expected a path, received " "/)
      assert.match(message, /apps\.phone\.device: expected a device type such as "iPhone 17", received ""/)
      assert.match(message, /apps\.tablet\.runtime: missing required key/)
      // An Android target runs through agent-device and needs the package its APK installs; another platform is refused.
      assert.match(message, /apps\.android\.package: missing required key/)
      assert.match(message, /apps\.tv\.platform: expected one of "ios-simulator", "macos", "android", received "tvos"/)
    })
  })

  // WebKit runs on the Playwright driver, so its attempts are not refused at planning: one whose program is missing fails
  // its setup by name, as a native app with no bundle does, and nothing stands in for it.
  describe('a run refuses at planning each attempt whose target has no driver yet', async () => {
    const config = `import { chromium, defineConfig } from '@rehearsal-labs/retest'

export default defineConfig({
  apps: {
    web: chromium({ baseUrl: 'http://127.0.0.1:4173' }),
    webkit: { browser: 'webkit', executablePath: 'no-webkit-build', baseUrl: 'http://127.0.0.1:4173' },
    iphone: { platform: 'ios-simulator', appPath: 'build/Tasks.app', device: 'iPhone 17', runtime: '26.0' },
    mac: { platform: 'macos', appPath: 'build/Tasks.app' },
  },
  defaultApp: 'web',
})
`
    const tests = `import { expect, test } from '@rehearsal-labs/retest'

test('runs on Chromium', async ({ page }) => {
  await page.goto('/tasks')
  await expect(page.getByTestId('task-title')).toBeVisible()
})
for (const app of ['webkit', 'iphone', 'mac'] as const) {
  test(\`runs on \${app}\`, { apps: [app] }, async () => {})
}
`
    const root = tempProject({ 'retest.config.ts': config, 'tests/targets.retest.ts': tests })
    const record = await runProject(root, { files: ['tests/targets.retest.ts'], fake: noWebKitBuild })
    const results = record.result.files.flatMap((file) => file.tests)

    test('a WebKit attempt whose program is missing ends at its setup naming the path, before it starts, and the Chromium test runs', () => {
      assert.deepEqual(
        results.slice(0, 2).map((result) => [result.name, result.status, result.failure?.class]),
        [
          ['runs on Chromium', 'passed', undefined],
          ['runs on webkit', 'not_run', 'setup_failed'],
        ],
      )
      const webkitResult = results[1]
      assert.equal(webkitResult?.failure?.message, `No browser at ${join(root, 'no-webkit-build')}.`)
      const own = record.events.filter((event) => 'testId' in event && event.testId === webkitResult?.testId).map((event) => event.type)
      assert.deepEqual(own, ['test.finished'], 'the WebKit attempt ended at its setup, before it started')
      assert.equal(eventsOfType(record.events, 'browser.started').length, 1, 'only Chromium started; no browser stood in for WebKit')
    })

    // Native targets have a driver now: their attempts are not refused at planning. Each takes its lease, then starts its
    // app, which here fails because the project holds no app bundle.
    test('a native app is not refused at planning: it takes its lease and starts, and an app with no bundle fails its setup by name', nativeApps, () => {
      assert.deepEqual(
        results.slice(2).map((result) => [result.name, result.status, result.failure?.class]),
        [
          ['runs on iphone', 'not_run', 'setup_failed'],
          ['runs on mac', 'not_run', 'setup_failed'],
        ],
      )
      const [iphoneResult, macResult] = results.slice(2)
      assert.ok(iphoneResult?.failure?.message.startsWith(`Retest cannot read the app's Info.plist at ${join(root, 'build/Tasks.app/Info.plist')}: `), iphoneResult?.failure?.message)
      assert.ok(macResult?.failure?.message.startsWith(`Retest cannot read the app's Info.plist at ${join(root, 'build/Tasks.app/Contents/Info.plist')}: `), macResult?.failure?.message)
      for (const result of [iphoneResult, macResult]) {
        const own = record.events.filter((event) => 'testId' in event && event.testId === result?.testId).map((event) => event.type)
        assert.deepEqual(own, ['resource.acquired', 'lease.taken', 'test.finished'], `${result?.name} took its lease before it ended`)
      }
      assert.deepEqual(eventsOfType(record.events, 'native.started'), [], 'no app was started')
    })

    // On Windows, where the macOS and iOS drivers do not run, each native attempt is refused at planning by its key, as
    // WebKit is refused for its host, before its lease; the Chromium test runs.
    test('on Windows each native attempt is refused at planning by its key, before its lease, and the Chromium test runs', { skip: windowsOnly('the refusal reads the machine it runs on') }, () => {
      assert.deepEqual(
        results.map((result) => [result.name, result.status, result.failure?.message]),
        [
          ['runs on Chromium', 'passed', undefined],
          ['runs on webkit', 'not_run', `No browser at ${join(record.root, 'no-webkit-build')}.`],
          ['runs on iphone', 'not_run', 'apps.iphone is an iOS simulator app, which Retest runs only on a Mac with Xcode.'],
          ['runs on mac', 'not_run', 'apps.mac is a macOS app, which Retest runs only on a Mac.'],
        ],
      )
      for (const result of results.slice(2)) {
        const own = record.events.filter((event) => 'testId' in event && event.testId === result.testId).map((event) => event.type)
        assert.deepEqual(own, ['test.finished'], `${result.name} ended at planning, before its lease`)
      }
    })

    test('only Chromium launched, and the run is not a pass', () => {
      assert.equal(record.browsers.length, 1)
      assert.equal(record.result.exitCode, 2)
      assert.equal(record.result.status, 'error')
      assert.deepEqual(record.result.counts, { passed: 1, failed: 0, error: 0, notRun: 3, inconclusive: 0 })
    })
  })

  describe('a refused attempt starts nothing', () => {
    const writesStarted = `node -e "require(\\'node:fs\\').writeFileSync(\\'started\\', \\'\\')"`

    // A WebKit app's start command runs as a web app's does, beside the browser it asks for; here the server never answers,
    // and that is the failure, whatever became of the browser.
    test('a WebKit app’s start command runs as a web app’s does, and a server that never answers is the failure', async () => {
      const config = `import { defineConfig } from '@rehearsal-labs/retest'

export default defineConfig({
  apps: {
    webkit: { browser: 'webkit', executablePath: 'no-webkit-build', baseUrl: 'http://127.0.0.1:4173', start: { command: '${writesStarted}', ready: 'http://127.0.0.1:9/' } },
  },
})
`
      const tests = `import { test } from '@rehearsal-labs/retest'

test('syncs on WebKit', async () => {})
`
      const root = tempProject({ 'retest.config.ts': config, 'tests/webkit.retest.ts': tests })
      const record = await runProject(root, { files: ['tests/webkit.retest.ts'], fake: noWebKitBuild })
      const [result] = record.result.files.flatMap((file) => file.tests)
      assert.equal(result?.status, 'not_run')
      assert.match(result?.failure?.message ?? '', /^The server for webkit exited with exit code 0 before http:\/\/127\.0\.0\.1:9\/ answered\. Its output is in \S+\.log\.$/)
      assert.equal(existsSync(join(root, 'started')), true, 'the start command ran')
      assert.deepEqual(eventsOfType(record.events, 'test.started'), [], 'the test never started')
      assert.deepEqual([record.browsers.length, record.result.browser], [0, null])
    })

    // Native apps are no longer refused, so their start command runs as a web app's does: inside the attempt's lease,
    // before the app it serves, which does not start once its server fails.
    test('a native app’s start command runs inside its lease, before its app, and a server that never answers is the failure', nativeApps, async () => {
      const config = `import { defineConfig } from '@rehearsal-labs/retest'

export default defineConfig({
  apps: {
    mac: { platform: 'macos', appPath: 'build/Tasks.app', start: { command: '${writesStarted}', ready: 'http://127.0.0.1:9/' } },
  },
})
`
      const tests = `import { test } from '@rehearsal-labs/retest'

test('syncs on the Mac', async () => {})
`
      const root = tempProject({ 'retest.config.ts': config, 'tests/mac.retest.ts': tests })
      const record = await runProject(root, { files: ['tests/mac.retest.ts'] })
      const [result] = record.result.files.flatMap((file) => file.tests)
      assert.equal(result?.status, 'not_run')
      assert.match(result?.failure?.message ?? '', /^The server for mac exited with exit code 0 before http:\/\/127\.0\.0\.1:9\/ answered\. Its output is in \S+\.log\.$/)
      assert.equal(existsSync(join(root, 'started')), true, 'the start command ran')
      const types = record.events.map((event) => event.type)
      assert.ok(types.indexOf('lease.taken') >= 0 && types.indexOf('lease.taken') < types.indexOf('app.failed'), types.join(', '))
      assert.deepEqual(eventsOfType(record.events, 'native.started'), [], 'the app never started')
      assert.deepEqual([record.browsers.length, record.result.browser], [0, null])
    })

    // On Windows the macOS app is refused at planning, so the start command its app names is never run, and a web test of
    // the same config runs.
    test('on Windows a native app’s start command never runs: the app is refused by its key, and the web test beside it runs', { skip: windowsOnly('the refusal reads the machine it runs on') }, async () => {
      const config = `import { chromium, defineConfig } from '@rehearsal-labs/retest'

export default defineConfig({
  apps: {
    web: chromium({ baseUrl: 'http://127.0.0.1:4173', executablePath: '/fake/chromium' }),
    mac: { platform: 'macos', appPath: 'build/Tasks.app', start: { command: '${writesStarted}', ready: 'http://127.0.0.1:9/' } },
  },
  defaultApp: 'web',
})
`
      const tests = `import { expect, test } from '@rehearsal-labs/retest'

test('runs on Chromium', async ({ page }) => {
  await page.goto('/tasks')
  await expect(page.getByTestId('task-title')).toBeVisible()
})
test('syncs on the Mac', { apps: ['mac'] }, async () => {})
`
      const root = tempProject({ 'retest.config.ts': config, 'tests/mac.retest.ts': tests })
      const record = await runProject(root, { files: ['tests/mac.retest.ts'] })
      const results = record.result.files.flatMap((file) => file.tests)
      assert.deepEqual(results.map((result) => [result.name, result.status, result.failure?.class, result.failure?.message]), [
        ['runs on Chromium', 'passed', undefined, undefined],
        ['syncs on the Mac', 'not_run', 'setup_failed', 'apps.mac is a macOS app, which Retest runs only on a Mac.'],
      ])
      assert.equal(existsSync(join(root, 'started')), false, 'the start command never ran')
      const macTest = testNamed(record.result, 'syncs on the Mac')
      const own = record.events.filter((event) => 'testId' in event && event.testId === macTest.testId).map((event) => event.type)
      assert.deepEqual(own, ['test.finished'], 'nothing started for it, not even its lease')
      assert.deepEqual(eventsOfType(record.events, 'app.started'), [], 'no app server started')
      assert.deepEqual(eventsOfType(record.events, 'native.started'), [])
    })

    // A test on a web app and a WebKit app readies each in the order the test names them: here Chromium, then WebKit, whose
    // missing program keeps the test from running; the browser launched for the web app is closed.
    test('a test on a web app and a WebKit app whose program is missing readies Chromium, fails at WebKit, and closes the browser it launched', async () => {
      const config = `import { chromium, defineConfig } from '@rehearsal-labs/retest'

export default defineConfig({
  apps: { web: chromium({ baseUrl: 'http://127.0.0.1:4173' }), webkit: { browser: 'webkit', executablePath: 'no-webkit-build', baseUrl: 'http://127.0.0.1:4173' } },
  defaultApp: 'web',
})
`
      const tests = `import { test } from '@rehearsal-labs/retest'

test('creates on Chromium, checks on WebKit', { apps: ['web', 'webkit'] }, async () => {})
`
      const root = tempProject({ 'retest.config.ts': config, 'tests/mixed.retest.ts': tests })
      const record = await runProject(root, { files: ['tests/mixed.retest.ts'], fake: noWebKitBuild })
      const [result] = record.result.files.flatMap((file) => file.tests)
      assert.equal(result?.status, 'not_run')
      assert.equal(result?.failure?.message, `No browser at ${join(root, 'no-webkit-build')}.`)
      assert.deepEqual(eventsOfType(record.events, 'test.started'), [], 'the test never started')
      assert.equal(record.browsers.length, 1, 'only Chromium launched; nothing stood in for WebKit')
      assert.equal(record.browsers[0]?.closed, true, 'the browser launched for the web app was closed')
    })

    // A native app has a driver now, so a test on a web app and a native app takes its lease and makes each app ready in
    // the order the test names them: here Chromium, then the Mac app, whose missing bundle keeps the test from running.
    test('a test on a web app and a native app takes its lease, then readies each app in turn, and closes the browser it launched', nativeApps, async () => {
      const config = `import { chromium, defineConfig } from '@rehearsal-labs/retest'

export default defineConfig({
  apps: { web: chromium({ baseUrl: 'http://127.0.0.1:4173' }), mac: { platform: 'macos', appPath: 'build/Tasks.app' } },
  defaultApp: 'web',
})
`
      const tests = `import { test } from '@rehearsal-labs/retest'

test('creates on the web, checks on the Mac', { apps: ['web', 'mac'] }, async () => {})
`
      const root = tempProject({ 'retest.config.ts': config, 'tests/mixed.retest.ts': tests })
      const record = await runProject(root, { files: ['tests/mixed.retest.ts'] })
      const [result] = record.result.files.flatMap((file) => file.tests)
      assert.equal(result?.status, 'not_run')
      assert.ok(result?.failure?.message.startsWith(`Retest cannot read the app's Info.plist at ${join(root, 'build/Tasks.app/Contents/Info.plist')}: `), result?.failure?.message)
      const types = record.events.map((event) => event.type)
      assert.ok(types.indexOf('lease.taken') >= 0 && types.indexOf('lease.taken') < types.indexOf('browser.started'), types.join(', '))
      assert.deepEqual([types.includes('test.started'), types.includes('native.started')], [false, false])
      assert.equal(record.browsers.length, 1)
      assert.equal(record.browsers[0]?.closed, true, 'the browser launched for the web app was closed')
    })

    // A WebKit target's attempts are real attempts of their own target and take that target's share of the browsers; a
    // WebKit target whose program is missing launches none of them, and Chromium's tests still pass in theirs.
    test('a WebKit target whose program is missing takes its own share of the browsers, launches none, and Chromium’s tests still pass', async () => {
      const config = `import { chromium, defineConfig } from '@rehearsal-labs/retest'

export default defineConfig({
  apps: { web: chromium({ baseUrl: 'http://127.0.0.1:4173' }), webkit: { browser: 'webkit', executablePath: 'no-webkit-build', baseUrl: 'http://127.0.0.1:4173' } },
  defaultApp: 'web',
})
`
      const tests = `import { expect, test } from '@rehearsal-labs/retest'

test('runs on Chromium', async ({ page }) => {
  await page.goto('/tasks')
  await expect(page.getByTestId('task-title')).toBeVisible()
})
for (const name of ['one', 'two', 'three']) test(\`runs on WebKit \${name}\`, { apps: ['webkit'] }, async () => {})
`
      const root = tempProject({ 'retest.config.ts': config, 'tests/a.retest.ts': tests, 'tests/b.retest.ts': tests })
      const record = await runProject(root, { files: ['tests/a.retest.ts', 'tests/b.retest.ts'], workers: 2, browsers: 2, fake: noWebKitBuild })
      const results = record.result.files.flatMap((file) => file.tests)
      assert.deepEqual(results.filter((result) => result.status === 'passed').map((result) => result.name), ['runs on Chromium', 'runs on Chromium'])
      assert.deepEqual(new Set(results.filter((result) => result.status !== 'passed').map((result) => result.failure?.class)), new Set(['setup_failed']))
      assert.equal(results.filter((result) => result.status === 'not_run').length, 6)
      // Of the two browsers, WebKit's attempts earn one, which never launches, and Chromium's tests share the other.
      assert.equal(record.browsers.length, 1, 'Chromium launched its share of the browsers, and no browser stood in for WebKit')
      assert.equal(eventsOfType(record.events, 'browser.started').length, 1)
    })
  })

  describe('a setup only refused tests need', () => {
    const config = `import { chromium, defineConfig, env } from '@rehearsal-labs/retest'

export default defineConfig({
  apps: {
    web: chromium({
      baseUrl: 'http://127.0.0.1:4173',
      start: { command: 'node -e "require(\\'node:fs\\').writeFileSync(\\'started\\', \\'\\')"', ready: 'http://127.0.0.1:9/' },
    }),
    webkit: { browser: 'webkit', executablePath: 'no-webkit-build', baseUrl: 'http://127.0.0.1:4173' },
    mac: { platform: 'macos', appPath: 'build/Tasks.app' },
  },
  defaultApp: 'web',
  secrets: { password: env('TASK_APP_PASSWORD') },
  states: ['signed-in'],
})
`
    const setup = `import { expect, secret, test } from '@rehearsal-labs/retest'

test.setup('signed-in', { apps: ['web'] }, async ({ web }) => {
  await web.goto('/login')
  await web.getByTestId('task-title').fill(secret('password'))
  await expect(web.getByTestId('missing')).toBeVisible()
})
`
    const sync = `import { test } from '@rehearsal-labs/retest'

test('syncs', { apps: ['web', 'webkit'], state: { web: 'signed-in' } }, async () => {})
`
    const syncOnMac = `import { test } from '@rehearsal-labs/retest'

test('syncs on the Mac', { apps: ['web', 'mac'], state: { web: 'signed-in' } }, async () => {})
`

    // WebKit is not refused, so a test on Chromium and WebKit needs its setup as one on a native app does: the setup
    // starts its server, which here never answers, so the setup and the test that needs it do not run.
    test('runs for a test on Chromium and WebKit, which is not refused', async () => {
      const root = tempProject({ 'retest.config.ts': config, 'tests/setup.retest.ts': setup, 'tests/sync.retest.ts': sync })
      const record = await runProject(root, {
        files: ['tests/setup.retest.ts', 'tests/sync.retest.ts'],
        selection: { grep: 'syncs' },
        env: { TASK_APP_PASSWORD: 'hunter2-long-enough' },
      })
      const results = record.result.files.flatMap((file) => file.tests)
      assert.deepEqual(results.map((result) => [result.name, result.status]), [['signed-in', 'not_run'], ['syncs', 'not_run']])
      assert.match(results[0]?.failure?.message ?? '', /^The server for web exited with exit code 0 before http:\/\/127\.0\.0\.1:9\/ answered\./)
      assert.match(results[1]?.failure?.message ?? '', /^Not run: the setup "signed-in" did not pass on chromium\. The server for web exited/)
      assert.equal(existsSync(join(root, 'started')), true, 'the setup asked for its app server')
      assert.deepEqual(eventsOfType(record.events, 'test.started'), [], 'neither started')
    })

    // A native app is not refused, so a test on one needs its setup like any other: the setup starts its server, which here
    // never answers, so the setup and the test that needs it do not run.
    test('runs for a test on a native app, which is not refused', nativeApps, async () => {
      const root = tempProject({ 'retest.config.ts': config, 'tests/setup.retest.ts': setup, 'tests/sync.retest.ts': syncOnMac })
      const record = await runProject(root, {
        files: ['tests/setup.retest.ts', 'tests/sync.retest.ts'],
        selection: { grep: 'syncs' },
        env: { TASK_APP_PASSWORD: 'hunter2-long-enough' },
      })
      const results = record.result.files.flatMap((file) => file.tests)
      assert.deepEqual(results.map((result) => [result.name, result.status]), [['signed-in', 'not_run'], ['syncs on the Mac', 'not_run']])
      assert.match(results[0]?.failure?.message ?? '', /^The server for web exited with exit code 0 before http:\/\/127\.0\.0\.1:9\/ answered\./)
      assert.match(results[1]?.failure?.message ?? '', /^Not run: the setup "signed-in" did not pass on chromium\. The server for web exited/)
      assert.equal(existsSync(join(root, 'started')), true, 'the setup asked for its app server')
      assert.deepEqual(eventsOfType(record.events, 'native.started'), [], 'the Mac app never started')
    })

    test('still starts when the selection chose it for itself', async () => {
      const root = tempProject({ 'retest.config.ts': config, 'tests/setup.retest.ts': setup, 'tests/sync.retest.ts': sync })
      const record = await runProject(root, { files: ['tests/setup.retest.ts', 'tests/sync.retest.ts'], env: { TASK_APP_PASSWORD: 'hunter2-long-enough' } })
      const names = record.result.files.flatMap((file) => file.tests).map((result) => result.name)
      assert.deepEqual(names.sort(), ['signed-in', 'syncs'])
      assert.equal(existsSync(join(root, 'started')), true, 'the setup asked for its app server')
    })
  })

  // An iOS simulator or macOS target has the driver a run gives it, so doctor reads the executor that driver needs from
  // Retest's cache under HOME, as a run finds it, and starts nothing; a target no driver can start is refused as a run
  // refuses it. A valid executor build is not written here: its licence files must carry the pinned upstream texts, which
  // only a real build has, so that row is held by builds-doctor-native.test.ts with stand-in pins.
  describe('doctor', () => {
    const config = (): LoadedConfig => loaded({
      apps: {
        web: app({ targets: { chromium: chromium({ executablePath: '/fake/chromium' }), webkit: { browser: 'webkit' } } }),
        iphone: { platform: 'ios-simulator', appPath: 'build/Tasks.app', device: 'iPhone 17', runtime: '26.0' },
        mac: { platform: 'macos', appPath: 'build/Tasks.app' },
      },
    })

    async function doctor(env: Readonly<Record<string, string>>, tools?: NativeTools): Promise<{ readonly rows: [string, string, boolean, string, string][]; readonly launches: number }> {
      // Each browser's page hears doctor's probe: its click lands, and the probe's page shows the title it sets.
      const launched = fakeLauncher({ answer: (command) => (command.kind === 'click' ? { ok: true, kind: 'click' } : undefined), titles: { '/': 'heard' } })
      const checks = await runChecks(config(), {
        ...(tools === undefined ? {} : { tools }),
        dependencies: {
          launchBrowser: (options, timeoutMs) => launched.launch({ ...options, executablePath: options.executablePath ?? `/fake/${options.engine}` }, timeoutMs),
          probeReady: async () => true,
          startAppServer: () => Promise.reject(new Error('no server is started')),
          env,
          signal: new AbortController().signal,
        },
        timeouts: defaultTimeouts,
        logFolder: '/tmp/retest-doctor-unused',
      })
      return { rows: checks.map(({ group, subject, ok, text, fix }) => [group, subject, ok, ok ? '' : text, fix ?? '']), launches: launched.browsers.length }
    }

    test('reads an iOS simulator and a macOS target from an empty executor cache under HOME, with the command that builds each, and launches the Chromium and WebKit targets alone', { skip: buildPlatform() === 'mac-arm64' ? false : `unverified here: the executors are pinned for macOS arm64, and this machine is ${process.platform} ${process.arch}` }, async (t) => {
      const home = tempFolder('retest-doctor-home-')
      const { rows, launches } = await doctor({ HOME: home }, (await fakeTools(t)).tools)
      assert.deepEqual(rows, [
        ['web', 'chromium()', true, '', ''],
        ['web', "{ browser: 'webkit' }", true, '', ''],
        ['iphone', "{ platform: 'ios-simulator', device: 'iPhone 17', runtime: '26.0' }", false, "WebDriverAgent 16.13.6 is not built in Retest's cache", 'Run npx retest install webdriveragent to build it from its pinned commit; otherwise the first run builds it.'],
        ['mac', "{ platform: 'macos' }", false, "WebDriverAgentMac (appium-mac2-driver) 4.3.6 is not built in Retest's cache", 'Run npx retest install mac2 to build it from its pinned commit; otherwise the first run builds it.'],
        ['macos', 'Screen Recording', true, '', ''],
      ])
      assert.equal(launches, 2, 'the Chromium and WebKit targets launched, and no native one')
      assert.deepEqual(readdirSync(home), [], 'doctor built, installed and wrote nothing under HOME')
    })

    test('says a native target has no executor cache to read when HOME is not set, and starts nothing', nativeApps, async (t) => {
      const { rows, launches } = await doctor({}, (await fakeTools(t)).tools)
      assert.deepEqual(rows.filter(([group]) => group === 'iphone' || group === 'mac'), [
        ['iphone', "{ platform: 'ios-simulator', device: 'iPhone 17', runtime: '26.0' }", false, 'HOME is not set to an absolute folder, so Retest has no cache to read the WebDriverAgent 16.13.6 build from.', ''],
        ['mac', "{ platform: 'macos' }", false, 'HOME is not set to an absolute folder, so Retest has no cache to read the WebDriverAgentMac (appium-mac2-driver) 4.3.6 build from.', ''],
      ])
      assert.equal(launches, 2, 'the Chromium and WebKit targets launched, and no native one')
    })

    test('on Windows gives each native target the refusal a run gives it, reads no executor and launches the browser targets alone', { skip: windowsOnly('the refusal reads the machine it runs on') }, async () => {
      const { rows, launches } = await doctor({})
      assert.deepEqual(rows.filter(([group]) => group === 'iphone' || group === 'mac'), [
        ['iphone', "{ platform: 'ios-simulator', device: 'iPhone 17', runtime: '26.0' }", false, 'apps.iphone is an iOS simulator app, which Retest runs only on a Mac with Xcode.', ''],
        ['mac', "{ platform: 'macos' }", false, 'apps.mac is a macOS app, which Retest runs only on a Mac.', ''],
      ])
      assert.equal(launches, 2, 'the Chromium and WebKit targets launched, and no native one')
    })
  })
})

// What the run refuses for an attempt by name at planning, before any server starts, browser launches or native runtime
// starts for it: two apps of one test on one native runtime, and a setup whose app cannot save its state.
describe('planning refusals', () => {
  function loadedApp(name: string, targets: Record<string, LoadedTarget>): LoadedApp {
    return { name, targets: new Map(Object.entries(targets)) }
  }

  const desk = loadedApp('desk', { macos: { name: 'macos', platform: 'macos', appPath: '/fixture/TaskDesk.app' } })
  const notes = loadedApp('notes', { macos: { name: 'macos', platform: 'macos', appPath: '/fixture/Notes.app' } })
  const phone = loadedApp('phone', { ios: { name: 'ios', platform: 'ios-simulator', appPath: '/fixture/TaskPhone.app', device: 'iPhone 17', runtime: '26.5' } })
  const tablet = loadedApp('tablet', {
    same: { name: 'same', platform: 'ios-simulator', appPath: '/fixture/TaskPad.app', device: 'iPhone 17', runtime: '26.5' },
    other: { name: 'other', platform: 'ios-simulator', appPath: '/fixture/TaskPad.app', device: 'iPad Air', runtime: '26.5' },
  })
  const desktop = loadedApp('desktop', { electron: { name: 'electron', browser: 'electron', executablePath: '/opt/Electron.app/Contents/MacOS/Electron', appPath: '/work/desktop', args: [] } })
  const web = loadedApp('web', { chromium: { name: 'chromium', browser: 'chromium', headless: true } })
  const apps = new Map([desk, notes, phone, tablet, desktop, web].map((each) => [each.name, each]))
  // These are planned as on a Mac, where native apps run; Windows refuses each native app first, as its own case shows.
  const onMac = { platform: 'darwin' } as const

  describe('an attempt refused at planning', () => {
    test('two macOS apps of one test share the one desktop, which drives one app per test', () => {
      const refused = attemptRefusal({ desk: 'macos', notes: 'macos' }, apps, onMac)
      assert.equal(refused?.class, 'unsupported')
      assert.equal(refused?.message, "Not run: the apps desk and notes of this test both run on this Mac's desktop, and Retest drives one app there per test. Use one macOS app in a test.")
    })

    test('two iOS apps on one simulator device type and runtime are refused; on two device types they are not', () => {
      assert.match(attemptRefusal({ phone: 'ios', tablet: 'same' }, apps, onMac)?.message ?? '', /^Not run: the apps phone and tablet of this test both run on one iPhone 17 simulator on iOS 26\.5/)
      assert.equal(attemptRefusal({ phone: 'ios', tablet: 'other' }, apps, onMac), undefined)
    })

    test('one native app beside web apps, and one of each native kind, are not refused', () => {
      assert.equal(attemptRefusal({ phone: 'ios', web: 'chromium', desk: 'macos' }, apps, onMac), undefined)
    })

    test('on Windows each native app is refused at its setup by its key, one sentence, and a web app is not', () => {
      const onWindows = { platform: 'win32' } as const
      assert.deepEqual(attemptRefusal({ desk: 'macos' }, apps, onWindows), { class: 'setup_failed', message: 'apps.desk is a macOS app, which Retest runs only on a Mac.', details: { app: 'desk', target: 'macos', driver: 'macos' } })
      assert.equal(attemptRefusal({ phone: 'ios' }, apps, onWindows)?.message, 'apps.phone.targets.ios is an iOS simulator app, which Retest runs only on a Mac with Xcode.')
      assert.equal(attemptRefusal({ web: 'chromium', desk: 'macos' }, apps, onWindows)?.message, 'apps.desk is a macOS app, which Retest runs only on a Mac.')
      assert.equal(attemptRefusal({ desk: 'macos', notes: 'macos' }, apps, onWindows)?.message, 'apps.desk is a macOS app, which Retest runs only on a Mac.', 'the app is refused before any runtime is shared')
      assert.equal(attemptRefusal({ web: 'chromium' }, apps, onWindows), undefined)
      assert.equal(attemptRefusal({ desktop: 'electron' }, apps, onWindows), undefined)
    })

    test('a setup on an Electron app or a native app is refused, since neither can save a browser state; on a browser it is not', () => {
      assert.match(attemptRefusal({ desktop: 'electron' }, apps, { setup: true, ...onMac })?.message ?? '', /^Not run: a setup saves a sign-in state from its app's browser storage, and the Electron app desktop keeps its own storage\./)
      assert.match(attemptRefusal({ phone: 'ios' }, apps, { setup: true, ...onMac })?.message ?? '', /the native app phone has no browser storage\.$/)
      assert.equal(attemptRefusal({ desktop: 'electron' }, apps, onMac), undefined, 'an ordinary test on Electron runs')
      assert.equal(attemptRefusal({ web: 'chromium' }, apps, { setup: true, ...onMac }), undefined)
    })
  })

  describe('in a run', () => {
    test('a test of two macOS apps is not run, by name, and nothing starts for it', nativeApps, async () => {
      const config = `import { defineConfig } from '@rehearsal-labs/retest'
export default defineConfig({ apps: { desk: { platform: 'macos', appPath: '/fixture/TaskDesk.app' }, notes: { platform: 'macos', appPath: '/fixture/Notes.app' } } })
`
      const tests = `import { test } from '@rehearsal-labs/retest'
test('uses two desktop apps', { apps: ['desk', 'notes'] }, async () => {})
`
      const record = await runProject(tempProject({ 'retest.config.ts': config, 'tests/a.retest.ts': tests }), { files: ['tests/a.retest.ts'] })
      const result = testNamed(record.result, 'uses two desktop apps')
      assert.deepEqual([result.status, result.failure?.class], ['not_run', 'unsupported'])
      assert.match(result.failure?.message ?? '', /the apps desk and notes of this test both run on this Mac's desktop/)
      assert.deepEqual(eventsOfType(record.events, 'resource.acquired'), [], 'it took no lease')
      assert.deepEqual(eventsOfType(record.events, 'native.started'), [])
    })

    test('a setup on an Electron app is refused before its body runs, and the test that starts from its state is not run', async () => {
      const config = `import { defineConfig, electron } from '@rehearsal-labs/retest'
export default defineConfig({ apps: { desktop: electron({ executablePath: '/opt/Electron.app/Contents/MacOS/Electron', appPath: '/work/desktop' }) } })
`
      const tests = `import { test } from '@rehearsal-labs/retest'
test.setup('signed in', async () => {
  throw new Error('the body of a refused setup never runs')
})
test('starts signed in', { state: 'signed in' }, async () => {})
`
      const record = await runProject(tempProject({ 'retest.config.ts': config, 'tests/a.retest.ts': tests }), { files: ['tests/a.retest.ts'] })
      const setup = testNamed(record.result, 'signed in')
      assert.deepEqual([setup.status, setup.failure?.class], ['not_run', 'unsupported'])
      assert.match(setup.failure?.message ?? '', /the Electron app desktop keeps its own storage/)
      assert.deepEqual(eventsOfType(record.events, 'test.started'), [], 'no body started')
      assert.equal(testNamed(record.result, 'starts signed in').status, 'not_run')
    })
  })
})

describe('test controls in a run', () => {
  const config = `import { chromium, defineConfig } from '@rehearsal-labs/retest'
export default defineConfig({
  apps: { web: chromium({ baseUrl: 'http://127.0.0.1:4173', executablePath: '/fake/chromium' }) },
  locks: ['inbox', 'account'],
})
`

  // A passing test that opens its page and checks a value, so it needs nothing of the page's contents.
  const passes = (name: string): string => `test('${name}', async () => {
  expect(1).toBe(1)
})`

  function human(events: readonly RetestEvent[], result: RunResult): string {
    const stdout = capture()
    const reporter = createHumanReporter({ stdout, stderr: capture(), color: false, runFolder: 'run' })
    for (const event of events) reporter.onEvent(event)
    reporter.onRunEnd(result)
    return plain(stdout.text)
  }

  function agent(events: readonly RetestEvent[], result: RunResult): string {
    const stdout = capture()
    const reporter = createAgentReporter({ stdout, runFolder: 'run' })
    for (const event of events) reporter.onEvent(event)
    reporter.onRunEnd(result)
    return stdout.text
  }

  describe('a run with skipped tests', () => {
    const skipping = `import { expect, test } from '@rehearsal-labs/retest'
${passes('runs')}
test.skip('waits for a fix', async ({ page }) => {
  await expect(page.getByTestId('never-there')).toBeVisible()
})
test.describe.skip('archive', (test) => {
  ${passes('archives')}
  test.describe('bulk', (test) => {
    ${passes('archives all')}
  })
})
`

    test('a skipped test is its own status, never a pass, and starts nothing', async () => {
      const record = await runProject(tempProject({ 'retest.config.ts': config, 'tests/a.retest.ts': skipping }), { files: ['tests/a.retest.ts'], strict: false })
      const { result, events } = record
      assert.equal(result.exitCode, 0)
      assert.equal(result.status, 'passed')
      assert.equal(result.complete, true)
      assert.deepEqual(result.counts, { passed: 1, failed: 0, error: 0, notRun: 0, inconclusive: 0, skipped: 3 })
      const statuses = result.files.flatMap((file) => file.tests).map((each) => [each.name, each.status, each.durationMs, each.assertionCount])
      assert.deepEqual(statuses, [
        ['runs', 'passed', statuses[0]?.[2], 1],
        ['waits for a fix', 'skipped', 0, 0],
        ['archives', 'skipped', 0, 0],
        ['archives all', 'skipped', 0, 0],
      ])
      const skippedIds = new Set(result.files.flatMap((file) => file.tests).filter((each) => each.status === 'skipped').map((each) => each.testId))
      assert.deepEqual(eventsOfType(events, 'test.started').filter((event) => skippedIds.has(event.testId)), [], 'no skipped test started')
      assert.deepEqual(
        eventsOfType(events, 'test.finished').filter((event) => skippedIds.has(event.testId)).map((event) => [event.status, event.failure]),
        [
          ['skipped', undefined],
          ['skipped', undefined],
          ['skipped', undefined],
        ],
      )
      const listed = eventsOfType(events, 'collection.completed')[0]?.tests.map((each) => [each.name, each.skip])
      assert.deepEqual(listed, [
        ['runs', undefined],
        ['waits for a fix', true],
        ['archives', true],
        ['archives all', true],
      ])
      assert.equal(record.browsers.flatMap((browser) => browser.pages).length, 1, 'only the test that ran opened a page')
      assert.deepEqual(rebuildResult(events).counts, result.counts, 'a run folder without its result reads the same counts')

      const report = human(events, result)
      assert.match(report, /○ waits for a fix {2}skipped/)
      assert.match(report, /○ archive › bulk › archives all {2}skipped/)
      assert.match(report, /Tests +1 passed with a warning · 3 skipped/)
      assert.match(agent(events, result), /^retest: 1 passed with a warning, 3 skipped \(4\) in [^,]+, exit 0\n/)
    })

    test('a run whose every selected test is skipped checked nothing, and exits 2 saying so', async () => {
      const record = await runProject(tempProject({ 'retest.config.ts': config, 'tests/a.retest.ts': skipping }), {
        files: ['tests/a.retest.ts'],
        selection: { grep: 'archive' },
      })
      assert.equal(record.result.exitCode, 2)
      assert.deepEqual(record.result.failure, { class: 'usage', message: 'Every selected test is skipped, so no test ran.' })
      assert.deepEqual(record.result.counts, { passed: 0, failed: 0, error: 0, notRun: 0, inconclusive: 0, skipped: 2 })
      assert.equal(record.browsers.length, 0, 'no browser started for skipped tests')
    })
  })

  describe('a run with test.only', () => {
    const files = {
      'retest.config.ts': config,
      'tests/a.retest.ts': `import { expect, test } from '@rehearsal-labs/retest'
test.only('focused', async () => {
  expect(1).toBe(1)
})
${passes('left out')}
`,
      'tests/b.retest.ts': `import { expect, test } from '@rehearsal-labs/retest'
${passes('also left out')}
test.describe.only('block', (test) => {
  ${passes('inside the block')}
})
`,
    }

    test('keeps only the marked tests in every file, and the events, result and reports say the run was narrowed', async () => {
      const record = await runProject(tempProject(files), { files: ['tests/a.retest.ts', 'tests/b.retest.ts'], strict: false })
      const { result, events } = record
      assert.equal(result.exitCode, 0, JSON.stringify(result.failure))
      assert.deepEqual(result.files.flatMap((file) => file.tests).map((each) => [each.name, each.status]), [
        ['focused', 'passed'],
        ['inside the block', 'passed'],
      ])
      // A declaration's column is where its call's last name starts, as for every test and block.
      const narrowed = { only: [{ file: 'tests/a.retest.ts', line: 2, column: 6 }, { file: 'tests/b.retest.ts', line: 5, column: 15 }], kept: 2, collected: 4 }
      assert.deepEqual(result.narrowed, narrowed)
      const [event] = eventsOfType(events, 'run.narrowed')
      assert.deepEqual(event === undefined ? undefined : { only: event.only, kept: event.kept, collected: event.collected }, narrowed)
      assert.deepEqual(rebuildResult(events).narrowed, narrowed, 'a run folder without its result still says it was narrowed')
      const warning = 'test.only at tests/a.retest.ts:2 and tests/b.retest.ts:5 keeps 2 of 4 tests, so the run checks less than the suite.'
      const report = human(events, result)
      assert.ok(report.includes(`! ${warning}`), report)
      assert.match(report, /Exit +0 · narrowed by test\.only/)
      const short = agent(events, result)
      assert.match(short, /^retest: 2 passed with a warning \(2\) in [^,]+, exit 0, narrowed by test\.only\nwarning: 2 tests passed with a warning\. Retest does not accept these tests as proof\.\nwarning: test\.only at /)
      assert.ok(short.includes(`warning: ${warning}\n`))
    })

    test('a run that forbids it fails before any test runs, naming each place, and starts no browser', async () => {
      const record = await runProject(tempProject(files), {
        files: ['tests/a.retest.ts', 'tests/b.retest.ts'],
        forbidOnly: 'CI is set: remove test.only, or pass --allow-only to run it anyway.',
      })
      const { result, events } = record
      assert.equal(result.exitCode, 2)
      assert.equal(result.failure?.class, 'usage')
      assert.equal(
        result.failure?.message,
        'test.only leaves out the rest of the suite, and this run refuses it: tests/a.retest.ts:2, tests/b.retest.ts:5. CI is set: remove test.only, or pass --allow-only to run it anyway.',
      )
      assert.equal(result.narrowed, undefined)
      assert.deepEqual(eventsOfType(events, 'test.started'), [])
      assert.deepEqual(eventsOfType(events, 'run.narrowed'), [])
      assert.equal(record.browsers.length, 0)
      assert.equal(result.counts.passed + result.counts.failed, 0)
    })

    test('without only in the files, a run that forbids it runs as usual', async () => {
      const record = await runProject(tempProject({ 'retest.config.ts': config, 'tests/a.retest.ts': `import { expect, test } from '@rehearsal-labs/retest'\n${passes('plain')}\n` }), {
        files: ['tests/a.retest.ts'],
        forbidOnly: 'CI is set.',
        strict: false,
      })
      assert.equal(record.result.exitCode, 0)
    })
  })

  describe('locks in a run', () => {
    // The tests signal through files in the project, so each wait is decided by the order of events, not by timing: a
    // holder keeps its lock until the unit test releases it, and a waiter asks only once the holder holds.
    const signals = `import { existsSync, writeFileSync } from 'node:fs'
const signal = (name) => new URL(\`../signals/\${name}\`, import.meta.url)
const raise = (name) => writeFileSync(signal(name), '')
const waitFor = async (name) => {
  while (!existsSync(signal(name))) await new Promise((resolve) => setTimeout(resolve, 20))
}
`
    const testFile = (body: string): string => `import { expect, test } from '@rehearsal-labs/retest'\n${signals}\n${body}\n`

    async function waitForFile(path: string): Promise<void> {
      const end = performance.now() + 20_000
      while (!existsSync(path)) {
        assert.ok(performance.now() < end, `${path} appeared`)
        await delay(20)
      }
    }

    test('two tests that hold one lock never run at the same time across workers, and the waiter records its wait', async () => {
      const files = {
        'retest.config.ts': config,
        'signals/.keep': '',
        'tests/a.retest.ts': testFile(`test('first holder', { locks: ['inbox'], timeout: 20000 }, async () => {
  raise('held')
  await waitFor('release')
  expect(1).toBe(1)
})`),
        'tests/b.retest.ts': testFile(`test('waits until the inbox is held', { timeout: 20000 }, async () => {
  await waitFor('held')
  raise('second-ready')
  expect(1).toBe(1)
})
test('second holder', { locks: ['inbox'] }, async () => {
  expect(1).toBe(1)
})`),
        'tests/c.retest.ts': testFile(`test('other lock', { locks: ['account'], timeout: 20000 }, async () => {
  await waitFor('held')
  raise('other-done')
  expect(1).toBe(1)
})`),
      }
      const root = tempProject(files)
      // One browser for the three workers: three fake browsers starting at once can hold the first holder's grant past the
      // millisecond, and the report would then show a wait it did not have to make.
      const running = runProject(root, { files: ['tests/a.retest.ts', 'tests/b.retest.ts', 'tests/c.retest.ts'], workers: 3, browsers: 1, strict: false })
      await Promise.all([waitForFile(join(root, 'signals/other-done')), waitForFile(join(root, 'signals/second-ready'))])
      // The second holder asks for the inbox right after second-ready; hold it long enough to record a clear wait.
      await delay(250)
      writeFileSync(join(root, 'signals/release'), '')
      const { result, events } = await running
      assert.equal(result.exitCode, 0, JSON.stringify(result.failure))
      const acquired = eventsOfType(events, 'lock.acquired')
      assert.deepEqual(acquired.map((event) => event.locks).sort(), [['account'], ['inbox'], ['inbox']])
      const held = (name: string): { from: number; to: number; waitedMs: number; heldBy: string[] | undefined } => {
        const id = testNamed(result, name).testId
        const lock = acquired.find((event) => event.testId === id)
        const finished = eventsOfType(events, 'test.finished').find((event) => event.testId === id)
        assert.ok(lock !== undefined && finished !== undefined)
        return { from: lock.elapsedMs, to: finished.elapsedMs, waitedMs: lock.waitedMs, heldBy: lock.heldBy }
      }
      const first = held('first holder')
      const second = held('second holder')
      assert.ok(second.from >= first.to, `the second holder took the inbox at ${second.from} ms, after the first ended at ${first.to} ms`)
      assert.ok(second.waitedMs > 0, `the second holder waited ${second.waitedMs} ms`)
      assert.deepEqual(second.heldBy, [testNamed(result, 'first holder').testId])
      const other = held('other lock')
      assert.ok(other.to < first.to, 'a test that holds another lock ran and ended while the first held the inbox')
      const report = human(events, result)
      // Each test checks only values, so each passed with R2's warning, which follows the lock it held.
      assert.match(report, /second holder {2}(\d+ ms|[\d.]+s) {2}passed with a warning\n {6}holds lock inbox, after waiting (\d+ ms|[\d.]+s)\n/, 'the human report shows the wait under the test')
      assert.match(report, /first holder {2}(\d+ ms|[\d.]+s) {2}passed with a warning\n {6}holds lock inbox\n {6}Warning: R2 must-check\n/, 'a test that did not wait shows only the lock it held')
    })

    test('a test is not charged for the time it waits for a lock', async () => {
      const budgetMs = 500
      const files = {
        'retest.config.ts': config,
        'signals/.keep': '',
        'tests/a.retest.ts': testFile(`test('long holder', { locks: ['inbox'], timeout: 20000 }, async () => {
  raise('held')
  await waitFor('release')
  expect(1).toBe(1)
})`),
        'tests/b.retest.ts': testFile(`test('waits until the inbox is held', { timeout: 20000 }, async () => {
  await waitFor('held')
  raise('second-ready')
  expect(1).toBe(1)
})
test('short budget', { locks: ['inbox'], timeout: ${budgetMs} }, async () => {
  expect(1).toBe(1)
})`),
      }
      const root = tempProject(files)
      const running = runProject(root, { files: ['tests/a.retest.ts', 'tests/b.retest.ts'], workers: 2, strict: false })
      await waitForFile(join(root, 'signals/second-ready'))
      // Wait well past the waiter's budget once the preceding test finished and it is queuing for the lock.
      await delay(budgetMs + 350)
      writeFileSync(join(root, 'signals/release'), '')
      const record = await running
      assert.equal(record.result.exitCode, 0, JSON.stringify(record.result.failure))
      const short = testNamed(record.result, 'short budget')
      assert.equal(short.status, 'passed')
      const wait = eventsOfType(record.events, 'lock.acquired').find((event) => event.testId === short.testId)
      assert.ok(wait !== undefined && wait.waitedMs > budgetMs, `the test waited ${wait?.waitedMs} ms, longer than its ${budgetMs} ms budget, and passed`)
      assert.ok(short.durationMs < budgetMs, `its own time was ${short.durationMs} ms`)
    })
  })

  describe('per-call timeouts in a run', () => {
    test('a call that sets its own time fails within it, and its event records the time it set', async () => {
      const files = {
        'retest.config.ts': config,
        'tests/a.retest.ts': `import { expect, test } from '@rehearsal-labs/retest'
test('gives up early', async ({ page }) => {
  await page.getByTestId('missing').click({ timeout: 150 })
})
test('lengthens its time', async ({ page }) => {
  await page.getByTestId('save-task').click({ timeout: 60000 })
  await expect(page.getByTestId('save-task')).toBeVisible()
})
`,
      }
      const record = await runProject(tempProject(files), { files: ['tests/a.retest.ts'], timeouts: { action: 500 } })
      const early = testNamed(record.result, 'gives up early')
      assert.equal(early.status, 'failed')
      assert.equal(early.failure?.class, 'not_found')
      assert.equal(early.failure?.message, "getByTestId('missing') matched no element in 150 ms.")
      const failed = eventsOfType(record.events, 'action.failed')
      assert.deepEqual(failed.map((event) => [event.command, event.timeoutMs]), [['click', 150]])
      // C-169: a longer timeout is the call's own, cut only to what the test has left.
      const completed = eventsOfType(record.events, 'action.completed').filter((event) => event.testId === testNamed(record.result, 'lengthens its time').testId)
      assert.deepEqual(completed.map((event) => [event.command, event.callTimeoutMs]), [['click', 60000]])
      assert.ok(completed.every((event) => event.timeoutMs !== undefined && event.timeoutMs > 500), 'a longer timeout is given past the action budget')
      assert.match(human(record.events, record.result), /Waited +[\d.]+ (ms|s) for click, limit 150 ms set by the call/)
    })
  })
})

// Through the real runner and test file processes, with the fake browser: a check the host requires cannot be waived
// by test code that skips its test, and result.json says the same as a result rebuilt from the events.
describe('skipped host checks and narrowed rebuilds', () => {
  const fakeJudge = fileURLToPath(new URL('../support/fake-evaluator.ts', import.meta.url))
  const keyVariable = 'RETEST_UNIT_SKIPPED_JUDGE_KEY'

  before(() => {
    process.env[keyVariable] = 'sk-unit-skipped-7c2d'
  })
  after(() => {
    delete process.env[keyVariable]
  })

  const config = `import { chromium, defineConfig, env } from '@rehearsal-labs/retest'
export default defineConfig({
  apps: { web: chromium({ baseUrl: 'http://127.0.0.1:4173', executablePath: '/fake/chromium' }) },
  evaluation: {
    judges: { fake: { adapter: ${JSON.stringify(fakeJudge)}, credentials: { apiKey: env('${keyVariable}') }, options: { tag: 'skipped' }, accepts: ['text'] } },
    defaultJudge: 'fake',
  },
})
`

  const file = 'tests/a.retest.ts'
  const tests = `import { expect, test } from '@rehearsal-labs/retest'
test('runs', async () => {
  expect(1).toBe(1)
})
test.skip('skipped by the test', async () => {
  expect(1).toBe(1)
})
`
  const runs = testId(file, 'runs')
  const skipped = testId(file, 'skipped by the test')

  function project(): string {
    return tempProject({ 'retest.config.ts': config, [file]: tests })
  }

  function reports(record: ProjectRecord): { human: string; agent: string } {
    const human = capture()
    const agent = capture()
    const reporters = [createHumanReporter({ stdout: human, stderr: capture(), color: false, runFolder: 'run' }), createAgentReporter({ stdout: agent, runFolder: 'run' })]
    for (const event of record.events) for (const reporter of reporters) reporter.onEvent(event)
    for (const reporter of reporters) reporter.onRunEnd(record.result)
    return { human: plain(human.text), agent: agent.text }
  }

  /** Checks the run cannot pass because of the check, and that every record of the run says so. */
  function assertRefused(record: ProjectRecord, message: string): void {
    const { result, events } = record
    assert.equal(result.exitCode, 2)
    assert.equal(result.status, 'error')
    assert.equal(result.complete, false)
    assert.equal(result.failure?.class, 'host_check_failed')
    assert.equal(result.failure?.message, message)
    const finished = eventsOfType(events, 'run.finished')[0]
    assert.deepEqual([finished?.exitCode, finished?.failure?.message], [2, message])
    assert.equal(rebuildResult(events).failure?.message.startsWith(message), true, 'a result rebuilt from the events keeps the failure')
    assert.equal(testNamed(result, 'skipped by the test').status, 'skipped', 'the test keeps its own status')
    assert.equal(testNamed(result, 'runs').status, 'passed')
    const { human, agent } = reports(record)
    assert.ok(human.includes(message), human)
    assert.ok(agent.includes(`run failed: host_check_failed ${message}`), agent)
    // A test whose only checks are a value and the host's AI check passes with R2's warning; one a host check read is clean.
    assert.match(agent, /^retest: 1 passed(?: with a warning)?, 1 skipped \(2\) in [^,]+, exit 2, incomplete/)
  }

  describe('a check the host requires of a skipped test', () => {
    test('a host check keyed to the test fails the run, exit 2, and the check stays not run', async () => {
      const record = await runProject(project(), {
        files: [file],
        hostChecks: { [skipped]: [{ kind: 'text', name: 'saved banner', text: 'Saved' }], [runs]: [{ kind: 'text', text: 'never read here', absent: true }] },
      })
      const message = `"${skipped}" is skipped, so the host's text check "saved banner" on web was not made. Test code cannot skip a check the host requires, so the run cannot pass.`
      assertRefused(record, message)
      assert.deepEqual(testNamed(record.result, 'skipped by the test').hostChecks?.map((each) => each.status), ['not_run'])
      assert.equal(record.result.failure?.location?.line, 5)
    })

    test('a required AI check the host keys to the test fails the run the same way', async () => {
      const check: HostEvaluation = { id: 'banner-saved', criteria: { pass: 'The banner says the task was saved.' }, evidence: { text: 'Saved' } }
      const record = await runProject(project(), { files: [file], hostEvaluations: { [skipped]: [check] } })
      const message = `"${skipped}" is skipped, so the host's AI check "banner-saved" was not made. Test code cannot skip a check the host requires, so the run cannot pass.`
      assertRefused(record, message)
      assert.deepEqual(testNamed(record.result, 'skipped by the test').evaluations?.map((each) => [each.checkId, each.mode, each.verdict]), [['banner-saved', 'required', 'not_run']])
    })

    test("a file's check whose only chosen test is skipped fails the run, though the file's other test ran elsewhere", async () => {
      const record = await runProject(project(), {
        files: [file],
        selection: { grep: 'skipped' },
        hostChecks: { [file]: [{ kind: 'address', origin: 'http://127.0.0.1:4173', path: '/' }] },
      })
      const message = `"${skipped}" is skipped, so the host's address check on web was not made. Test code cannot skip a check the host requires, so the run cannot pass.`
      assert.equal(record.result.exitCode, 2)
      assert.equal(record.result.failure?.class, 'host_check_failed')
      assert.equal(record.result.failure?.message, message)
      assert.deepEqual(record.result.files.flatMap((each) => each.tests).map((each) => [each.name, each.status]), [['skipped by the test', 'skipped']])
    })

    test('a skipped test the host keys nothing to leaves the run passing', async () => {
      const record = await runProject(project(), { files: [file], hostChecks: { [runs]: [{ kind: 'text', text: 'never read here', absent: true }] } })
      assert.equal(record.result.exitCode, 0, JSON.stringify(record.result.failure))
    })
  })

  describe('result.json and a result rebuilt from the events', () => {
    const marked = `import { expect, test } from '@rehearsal-labs/retest'
test('ordinary', async () => {
  expect(1).toBe(1)
})
test.skip('skipped', async () => {
  expect(1).toBe(1)
})
test.only('focused', async () => {
  expect(1).toBe(1)
})
test.describe.only('block', (test) => {
  test.skip('skipped inside', async () => {
    expect(1).toBe(1)
  })
  test('runs inside', async () => {
    expect(1).toBe(1)
  })
})
`
    const plainSource = `import { expect, test } from '@rehearsal-labs/retest'
test('in another file', async () => {
  expect(1).toBe(1)
})
`
    const markedProject = (): string => tempProject({ 'retest.config.ts': config, 'tests/a.retest.ts': marked, 'tests/b.retest.ts': plainSource })
    const files = ['tests/a.retest.ts', 'tests/b.retest.ts']

    function assertAgree(result: RunResult, events: readonly RetestEvent[]): void {
      const rebuilt = rebuildResult(events)
      assert.deepEqual(rebuilt.files, result.files, 'the rebuilt result lists the same tests, in the same order, the same way')
      assert.deepEqual(rebuilt.counts, result.counts)
      assert.deepEqual(rebuilt.narrowed, result.narrowed)
    }

    test('agree for a run narrowed by test.only, with skipped tests, in declaration order', async () => {
      const { result, events } = await runProject(markedProject(), { files, strict: false })
      assert.equal(result.exitCode, 0, JSON.stringify(result.failure))
      assert.deepEqual(result.files.map((each) => each.tests.map((eachTest) => [eachTest.name, eachTest.status])), [
        [
          ['focused', 'passed'],
          ['skipped inside', 'skipped'],
          ['runs inside', 'passed'],
        ],
        [],
      ])
      assertAgree(result, events)
    })

    test('agree for a run that refused test.only, which lists every test as not run, each skipped one as skipped', async () => {
      const { result, events } = await runProject(markedProject(), { files, forbidOnly: 'CI is set.' })
      assert.equal(result.exitCode, 2)
      assert.equal(result.narrowed, undefined)
      assert.deepEqual(result.files.map((each) => each.tests.map((eachTest) => [eachTest.name, eachTest.status])), [
        [
          ['ordinary', 'not_run'],
          ['skipped', 'skipped'],
          ['focused', 'not_run'],
          ['skipped inside', 'skipped'],
          ['runs inside', 'not_run'],
        ],
        [['in another file', 'not_run']],
      ])
      assertAgree(result, events)
    })
  })
})

describe('test files on workers', () => {
  const files = ['passing.retest.ts', 'passing-too.retest.ts']

  /** The position of a file's first event of a type in the run's events. */
  function firstIndex(record: RunRecord, type: 'test.started' | 'test.finished', file: string): number {
    return record.events.findIndex((event) => event.type === type && 'testId' in event && event.testId.startsWith(`${supportFile(file)} >`))
  }

  test('two workers run two files at the same time, sharing one browser, and every test passes', async () => {
    // One browser, as the run asks: by default each worker would have its own.
    const record = await runSupportFiles(files, { workers: 2, browsers: 1, fake: { saveDelayMs: 250 }, timeouts: { assertion: 1500 } })
    assert.equal(record.result.exitCode, 0, JSON.stringify(record.result.counts))
    assert.deepEqual(record.result.counts, { passed: 5, failed: 0, error: 0, notRun: 0, inconclusive: 0 })
    assert.equal(record.browsers.length, 1, 'one browser for both files')
    assert.equal(eventsOfType(record.events, 'run.started')[0]?.options.workers, 2)
    // The second file's first test starts while the first file's first test is still saving.
    assert.ok(firstIndex(record, 'test.started', 'passing-too.retest.ts') < firstIndex(record, 'test.finished', 'passing.retest.ts'), 'the files overlapped')
    assert.deepEqual(record.result.files.map((file) => [file.file, file.collection, file.tests.length]), [
      [supportFile('passing.retest.ts'), 'ok', 3],
      [supportFile('passing-too.retest.ts'), 'ok', 2],
    ])
  })

  test('two workers on two browsers: each file keeps to its own, every browser is an event, and the result lists the target once', async () => {
    const record = await runSupportFiles(files, { workers: 2, browsers: 2, fake: { saveDelayMs: 100 } })
    assert.equal(record.result.exitCode, 0, JSON.stringify(record.result.counts))
    assert.equal(record.browsers.length, 2)
    assert.ok(record.browsers.every((browser) => browser.closed && browser.pages.length > 0), 'both browsers ran tests and were closed')
    assert.equal(eventsOfType(record.events, 'run.started')[0]?.options.browsers, 2)
    // Each worker's browser launches once its test holds its lease, so either may start first: the first browser of the
    // target says how many there are, and the other its number, in whichever order they started.
    const browsers = eventsOfType(record.events, 'browser.started').map((event) => [event.instances, event.instance])
    assert.equal(browsers.length, 2)
    assert.deepEqual(new Set(browsers.map((pair) => JSON.stringify(pair))), new Set([JSON.stringify([2, undefined]), JSON.stringify([undefined, 2])]))
    assert.deepEqual(record.result.browser, { product: 'FakeChromium', version: '140.0.0.0', executablePath: '/fake/chromium' })
  })

  test('browsers are never more than the workers or the files: one file runs in one browser, whatever was asked', async () => {
    const record = await runSupportFiles(['passing.retest.ts'], { workers: 4, browsers: 4, fake: { saveDelayMs: 50 } })
    assert.equal(record.result.exitCode, 0)
    assert.equal(record.browsers.length, 1)
    assert.deepEqual(eventsOfType(record.events, 'browser.started').map((event) => [event.instances, event.instance]), [[undefined, undefined]])
  })

  test('one worker runs the files one after another, as before', async () => {
    const record = await runSupportFiles(files, { workers: 1, fake: { saveDelayMs: 100 } })
    assert.equal(record.result.exitCode, 0)
    assert.equal(eventsOfType(record.events, 'run.started')[0]?.options.workers, 1)
    const lastOfFirst = record.events.map((event) => event.type === 'test.finished' && 'testId' in event && event.testId.startsWith(`${supportFile('passing.retest.ts')} >`)).lastIndexOf(true)
    assert.ok(firstIndex(record, 'test.started', 'passing-too.retest.ts') > lastOfFirst, 'the second file waited for the first')
  })
})

describe('worker pool helpers', () => {
  describe('runInWorkers', () => {
    test('runs every item in order of start, at most the given number at a time', async () => {
      let running = 0
      let most = 0
      const started: number[] = []
      await runInWorkers([1, 2, 3, 4, 5], 2, async (item) => {
        started.push(item)
        running += 1
        most = Math.max(most, running)
        await delay(item === 1 ? 40 : 10)
        running -= 1
      })
      assert.deepEqual(started, [1, 2, 3, 4, 5])
      assert.equal(most, 2)
      assert.equal(running, 0)
    })

    test('one worker runs the items one after another, and no worker is idle for an empty list', async () => {
      const order: string[] = []
      await runInWorkers(['a', 'b'], 1, async (item) => {
        order.push(`${item} start`)
        await delay(5)
        order.push(`${item} end`)
      })
      assert.deepEqual(order, ['a start', 'a end', 'b start', 'b end'])
      await runInWorkers([], 4, () => Promise.reject(new Error('never called')))
    })

    test('waits for every item even after one fails, then throws the first failure', async () => {
      const done: number[] = []
      await assert.rejects(
        runInWorkers([1, 2, 3], 2, async (item) => {
          await delay(item * 5)
          if (item === 1) throw new Error('first')
          done.push(item)
        }),
        /first/,
      )
      assert.deepEqual(done, [2, 3])
    })

    test('refuses a worker count that is not a whole number from 1', async () => {
      await assert.rejects(runInWorkers([1], 0, () => Promise.resolve()), /workers must be a whole number from 1, received 0/)
      await assert.rejects(runInWorkers([1], 1.5, () => Promise.resolve()), /received 1\.5/)
    })
  })

  describe('mapInWorkers', () => {
    test('gives the results in the order of the items when later items end first, at most the given number at a time', async () => {
      let running = 0
      let most = 0
      const results = await mapInWorkers([30, 5, 20, 1], 3, async (waitMs) => {
        running += 1
        most = Math.max(most, running)
        await delay(waitMs)
        running -= 1
        return `waited ${waitMs}`
      })
      assert.deepEqual(results, ['waited 30', 'waited 5', 'waited 20', 'waited 1'])
      assert.equal(most, 3)
    })

    test('waits for every item even after one fails, then throws the first failure', async () => {
      const done: number[] = []
      await assert.rejects(
        mapInWorkers([1, 2, 3], 2, async (item) => {
          await delay(item * 5)
          if (item === 1) throw new Error('first')
          done.push(item)
          return item
        }),
        /first/,
      )
      assert.deepEqual(done, [2, 3])
    })
  })

  describe('collectionWorkers', () => {
    test('is one for each core whatever the workers a run names, and the workers when they are more', () => {
      const cores = availableParallelism()
      assert.equal(collectionWorkers(1), cores)
      assert.equal(collectionWorkers(undefined), cores)
      assert.equal(collectionWorkers(cores + 3), cores + 3)
      assert.ok(collectionWorkers(undefined) >= defaultWorkers())
    })
  })

  describe('defaultWorkers', () => {
    test('is at least one, and never more than the machine has cores', () => {
      const workers = defaultWorkers()
      assert.ok(Number.isInteger(workers) && workers >= 1, `${workers}`)
    })
  })
})

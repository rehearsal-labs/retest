import type { DriverDeclaration } from '../../src/driver/capabilities.ts'
import type { BrowserCommand, DispatchedCommand, NewPageOptions, OwnedPage, PageNavigation, PageReading, SessionIdentity, WebRuntimeIdentity, WebSession } from '../../src/browser/contract.ts'
import type { ElectronLaunchOptions, ElectronRuntime } from '../../src/browser/electron.ts'
import type { LoadedApp, LoadedElectronTarget, LoadedTarget } from '../../src/config/loaded.ts'
import type { DiagnosticCollection } from '../../src/diagnostics/observations.ts'
import type { CommandResult } from '../../src/protocol/commands.ts'
import type { RetestEvent } from '../../src/protocol/events.ts'
import type { StorageState } from '../../src/protocol/storage-state.ts'
import type { StartedTarget } from '../../src/runner/browser-pool.ts'
import type { PagesContext } from '../../src/runner/test-pages.ts'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises'
import { basename, join, sep } from 'node:path'
import { describe, test } from 'node:test'
import { BrowserError } from '../../src/browser/browser-error.ts'
import { LaunchError } from '../../src/browser/contract.ts'
import { ElectronLaunchError, readElectronVersion } from '../../src/browser/electron.ts'
import { profilePrefix } from '../../src/browser/profiles.ts'
import { configFileName, loadConfig } from '../../src/config/load.ts'
import { AttemptDiagnostics } from '../../src/diagnostics/attempt.ts'
import { defaultDiagnosticsPolicy } from '../../src/diagnostics/policy.ts'
import { playwrightElectronCapabilities } from '../../src/driver/playwright/capabilities.ts'
import { launchElectron } from '../../src/driver/playwright/electron.ts'
import { Deadline } from '../../src/protocol/deadline.ts'
import { canonicalJson } from '../../src/protocol/execution.ts'
import { slug } from '../../src/protocol/run-folder.ts'
import { variantKey } from '../../src/protocol/variant.ts'
import { describeBrowser, describeVariant, variantLabel } from '../../src/reporters/targets.ts'
import { BrowserPool } from '../../src/runner/browser-pool.ts'
import { Redactor } from '../../src/runner/redactor.ts'
import { RunSession } from '../../src/runner/run-session.ts'
import { resolveSecrets } from '../../src/runner/secrets.ts'
import { attemptRefusal, targetDriver } from '../../src/runner/target-drivers.ts'
import { openPage, saveState } from '../../src/runner/test-pages.ts'
import { sha256Hex } from '../../src/shared/sha256.ts'
import { RunStore } from '../../src/store/run-store.ts'
import { FakeBrowser, fakeLauncher } from '../support/fake-browser.ts'
import { unixOnly } from '../support/platform-skip.ts'
import { fakeExecutable, tempProject } from '../support/project.ts'
import { newRunFolder, quickTimeouts, readEvents } from '../support/run-harness.ts'
import { windowsStandIn } from '../support/stand-in-program.ts'
import { tempFolder } from '../support/temp-folder.ts'
import { escapePattern } from './builds-fixtures.ts'

const desktopTarget: LoadedElectronTarget = {
  name: 'electron',
  browser: 'electron',
  executablePath: '/opt/Electron.app/Contents/MacOS/Electron',
  appPath: '/work/desktop',
  args: ['--tasks=3'],
}
const desktop: LoadedApp = { name: 'desktop', targets: new Map<string, LoadedTarget>([['electron', desktopTarget]]) }
const versions = { version: '44.5.1', chromium: '152.0.7977.130' }

async function scratch(t: TestContext): Promise<string> {
  const folder = tempFolder('electron-')
  t.after(() => rm(folder, { recursive: true, force: true }))
  return folder
}

describe('the driver an Electron target needs', () => {
  test("an Electron target runs on the Playwright driver's Electron launch, and no attempt is refused for it", () => {
    assert.deepEqual(targetDriver('desktop', desktopTarget), { ok: true, driver: 'electron', target: desktopTarget })
    const web: LoadedApp = { name: 'web', targets: new Map<string, LoadedTarget>([['chromium', { name: 'chromium', browser: 'chromium', headless: true }]]) }
    assert.equal(attemptRefusal({ desktop: 'electron', web: 'chromium' }, new Map([['desktop', desktop], ['web', web]])), undefined)
  })
})

describe('launching an Electron binary', () => {
  test('a binary or app that is not there is refused before anything starts', async (t) => {
    const folder = await scratch(t)
    const app = join(folder, 'desktop')
    await mkdir(app)
    await writeFile(join(app, 'package.json'), '{}\n')
    const bundle = join(folder, 'Electron.app')
    await mkdir(join(bundle, 'Contents', 'MacOS'), { recursive: true })
    const empty = join(folder, 'empty')
    await mkdir(empty)
    const executable = join(folder, 'Electron')
    await writeFile(executable, '#!/bin/sh\nexit 0\n')
    await chmod(executable, 0o755)
    const options = (executablePath: string, appPath: string): ElectronLaunchOptions => ({
      executablePath,
      appPath,
      args: [],
      userDataDir: join(folder, 'user-data'),
      windowsFile: join(folder, 'windows.json'),
      logFile: join(folder, 'electron.log'),
      app: 'desktop',
      target: 'electron',
      launch: 1,
    })
    // Paths are written as this system writes them, and on Windows Electron's own binary is electron.exe.
    const separator = escapePattern(sep)
    const give = process.platform === 'win32' ? "Give the Electron binary: electron\\.exe in Electron's own build\\." : 'Give the Electron binary, inside Electron\\.app on macOS: Electron\\.app/Contents/MacOS/Electron\\.'
    const refusals: [ElectronLaunchOptions, RegExp][] = [
      [options(join(folder, 'missing'), app), new RegExp(`^No Electron binary at .*${separator}missing\\. ${give}$`)],
      [options(bundle, app), new RegExp(`Electron\\.app is a folder\\. Give the executable inside it: .*Electron\\.app${separator}Contents${separator}MacOS${separator}Electron for Electron's own build\\.$`)],
      [options(executable, join(folder, 'nowhere')), new RegExp(`^No Electron app at .*${separator}nowhere: give the app's folder, which holds its package\\.json, or its entry file\\.$`)],
      [options(executable, empty), /empty holds no package\.json or index\.js, so Electron would not find an app in it\.$/],
    ]
    for (const [given, message] of refusals) {
      await assert.rejects(launchElectron(given, 5000), (error: unknown) => error instanceof LaunchError && message.test(error.message))
    }
    assert.equal(existsSync(join(folder, 'user-data')), false, 'nothing was started or made for a refused launch')
    assert.equal(existsSync(join(folder, 'electron.log')), false)
  })

  test('a binary that may not run is refused before anything starts', { skip: unixOnly('a Windows file has no execute bits, so any file there may be started') }, async (t) => {
    const folder = await scratch(t)
    const app = join(folder, 'desktop')
    await mkdir(app)
    await writeFile(join(app, 'package.json'), '{}\n')
    const notExecutable = join(folder, 'plain')
    await writeFile(notExecutable, '')
    const given: ElectronLaunchOptions = { executablePath: notExecutable, appPath: app, args: [], userDataDir: join(folder, 'user-data'), windowsFile: join(folder, 'windows.json'), logFile: join(folder, 'electron.log'), app: 'desktop', target: 'electron', launch: 1 }
    await assert.rejects(launchElectron(given, 5000), (error: unknown) => error instanceof LaunchError && /plain is not executable\. Allow it to run, or give another Electron binary\.$/.test(error.message))
    assert.equal(existsSync(join(folder, 'user-data')), false, 'nothing was started or made for a refused launch')
  })

  test("reads the release from the framework's bundle, the version file, or the user agent, and refuses a binary none of them names", async (t) => {
    const folder = await scratch(t)
    const bundleBinary = join(folder, 'Tasks.app', 'Contents', 'MacOS', 'Tasks')
    const resources = join(folder, 'Tasks.app', 'Contents', 'Frameworks', 'Electron Framework.framework', 'Resources')
    await mkdir(resources, { recursive: true })
    await writeFile(join(resources, 'Info.plist'), '<plist><dict><key>CFBundleName</key><string>Electron Framework</string><key>CFBundleVersion</key>\n\t<string>44.5.1</string></dict></plist>\n')
    const linuxBinary = join(folder, 'dist', 'electron')
    await mkdir(join(folder, 'dist'))
    await writeFile(join(folder, 'dist', 'version'), '43.0.2\n')
    const chrome = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.7977.130 Safari/537.36'
    const packaged = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) tasks/1.4.0 Chrome/150.0.0.0 Electron/42.1.0 Safari/537.36'
    assert.equal(await readElectronVersion(bundleBinary, chrome), '44.5.1')
    assert.equal(await readElectronVersion(linuxBinary, chrome), '43.0.2')
    assert.equal(await readElectronVersion(join(folder, 'packaged', 'tasks'), packaged), '42.1.0')
    assert.equal(await readElectronVersion(join(folder, 'chrome', 'Google Chrome'), chrome), undefined)
  })
})

/** An Electron app as the pool holds it, which records how it was launched and can be lost. Its page is the fake task app. */
class FakeElectron implements ElectronRuntime {
  readonly capabilities: DriverDeclaration = playwrightElectronCapabilities
  readonly product = 'Electron'
  readonly version = versions.version
  readonly userAgent = `Mozilla/5.0 tasks/1.0.0 Chrome/${versions.chromium} Electron/${versions.version} Safari/537.36`
  readonly electron = versions
  readonly options: ElectronLaunchOptions
  readonly pid: number
  readonly executablePath: string
  connected = true
  closeRequested = false
  readonly #listeners = new Set<(reason: string) => void>()
  readonly #window: FakeBrowser
  readonly #gone = Promise.withResolvers<void>()
  readonly gone: Promise<void> = this.#gone.promise

  constructor(options: ElectronLaunchOptions, pid: number) {
    this.options = options
    this.pid = pid
    this.executablePath = options.executablePath
    this.#window = new FakeBrowser({}, { executablePath: options.executablePath, logFile: options.logFile, headless: false }, pid)
  }

  get identity(): WebRuntimeIdentity {
    return { kind: 'web', engine: 'chromium', product: this.product, version: this.version, executablePath: this.executablePath, processIds: [this.pid] }
  }

  newPage(options: NewPageOptions, timeoutMs: number): Promise<OwnedPage> {
    return this.#window.newPage(options, timeoutMs)
  }

  onDisconnect(listener: (reason: string) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  async close(): Promise<void> {
    this.closeRequested = true
    this.lose('Retest quit the Electron app')
    this.exit()
  }

  /** The pipe closes: the app is no longer reachable, though its processes may still be exiting. */
  lose(reason: string): void {
    if (!this.connected) return
    this.connected = false
    for (const listener of this.#listeners) listener(reason)
  }

  /** The last of the app's processes has gone. */
  exit(): void {
    this.#gone.resolve()
  }
}

function launchOptionsOf(app: string): ElectronLaunchOptions {
  return { executablePath: desktopTarget.executablePath, appPath: desktopTarget.appPath, args: [], windowsFile: '/run/windows.json', logFile: '/run/electron.log', app, target: 'electron', launch: 1 }
}

type PoolSetup = { fails?: (launch: number) => string | undefined; launchError?: (launch: number) => Error | undefined; setupMs?: number; target?: LoadedElectronTarget }

function electronPool(setup: PoolSetup = {}) {
  const apps: FakeElectron[] = []
  const announced: StartedTarget[] = []
  const lost: [FakeElectron | undefined, string][] = []
  const browsers = fakeLauncher()
  const executables: string[] = []
  const target = setup.target ?? desktopTarget
  const app: LoadedApp = { name: 'desktop', targets: new Map<string, LoadedTarget>([[target.name, target]]) }
  const pool = new BrowserPool({
    launch: browsers.launch,
    findExecutable: async (found) => {
      executables.push(found.name)
      return { ok: true, path: '/fake/chromium' }
    },
    logFile: (appName, targetName) => `/run/logs/browser-${appName}-${targetName}.log`,
    headless: true,
    named: true,
    timeouts: { ...quickTimeouts, setup: setup.setupMs ?? quickTimeouts.setup },
    stopped: new Promise(() => {}),
    interruption: () => undefined,
    onStarted: (started) => void announced.push(started),
    onLost: (browser, reason) => void lost.push([apps.find((entry) => entry === browser), reason]),
    hiddenVariables: ['RETEST_JUDGE_KEY'],
    launchElectron: async (options) => {
      const launchError = setup.launchError?.(options.launch)
      if (launchError !== undefined) throw launchError
      const problem = setup.fails?.(options.launch)
      if (problem !== undefined) throw new LaunchError(problem)
      const started = new FakeElectron(options, 7000 + options.launch)
      apps.push(started)
      return started
    },
  })
  return { pool, app, target, apps, announced, lost, browsers: browsers.browsers, executables }
}

describe('the pool and an Electron target', () => {
  test('a rejected cleanup proof keeps the folder held and is reported when the pool closes', async () => {
    const gone = Promise.withResolvers<void>()
    const shared: LoadedElectronTarget = { ...desktopTarget, userDataDir: '/home/tester/.tasks-data' }
    const { pool, app, target } = electronPool({ target: shared, launchError: () => new ElectronLaunchError('The app opened no window.', gone.promise, []) })
    const opened = await pool.ensure(app, target)
    assert.ok(!opened.ok)
    let free = false
    void pool.folderSettled(shared.userDataDir ?? '').then(() => { free = true })
    gone.reject(new Error('Reading the owned process after cleanup failed.'))
    await assert.rejects(pool.close(), /Reading the owned process after cleanup failed/)
    assert.equal(free, false)
  })

  test('a rejected later launch holds its data folder until its owned processes are actually gone', async () => {
    const gone = Promise.withResolvers<void>()
    const shared: LoadedElectronTarget = { ...desktopTarget, userDataDir: '/home/tester/.tasks-data' }
    const { pool, app, target, apps } = electronPool({ target: shared, setupMs: 1000, launchError: (launch) => launch === 2 ? new ElectronLaunchError('The app opened no window. Cleaning up also failed.', gone.promise, ['The app is still running.']) : undefined })
    const first = await pool.ensure(app, target)
    assert.ok(first.ok)
    await first.value.browser.close(100)
    const failed = await pool.ensure(app, target)
    assert.ok(!failed.ok)
    assert.equal(failed.failure.class, 'cleanup_failed')
    const waiting = pool.ensure(app, target)
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(apps.length, 1)
    let free = false
    void pool.folderSettled(shared.userDataDir ?? '').then(() => { free = true })
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(free, false)
    gone.resolve()
    assert.ok((await waiting).ok)
    assert.deepEqual(apps.map(({ options }) => options.launch), [1, 3])
    await pool.close()
  })
  test('the first launch is the setup, every later test gets a launch of its own, and each launch is told', async () => {
    const { pool, app, target, apps, announced, browsers, executables } = electronPool()
    pool.warm(app, target)
    const first = await pool.ensure(app, target)
    assert.ok(first.ok)
    assert.equal(apps.length, 1, 'the first test gets the app the setup launched')
    const second = await pool.ensure(app, target, 3)
    assert.ok(second.ok)
    assert.equal(apps.length, 2)
    assert.notEqual(first.value.browser, second.value.browser)
    assert.deepEqual(second.value.runtime, { kind: 'web', engine: 'chromium', product: 'Electron', version: '44.5.1', executablePath: target.executablePath, processIds: [7002] })

    const folder = join('/run', 'electron', slug(variantKey({ desktop: 'electron' })))
    assert.deepEqual(
      apps.map(({ options }) => options),
      [1, 2].map((launch) => ({
        executablePath: target.executablePath,
        appPath: target.appPath,
        args: ['--tasks=3'],
        windowsFile: join(folder, String(launch), 'windows.json'),
        logFile: '/run/logs/browser-desktop-electron.log',
        app: 'desktop',
        target: 'electron',
        launch,
        hiddenVariables: ['RETEST_JUDGE_KEY'],
      })),
    )
    const info = { product: 'Electron', version: '44.5.1', executablePath: target.executablePath, app: 'desktop', target: { name: 'electron', electron: versions } }
    assert.deepEqual(announced, [
      { info, userAgent: apps[0]?.userAgent, pid: 7001, engine: 'chromium' },
      { info, userAgent: apps[1]?.userAgent, pid: 7002, instance: 2, engine: 'chromium' },
    ])
    assert.deepEqual(pool.started, [announced[0]], 'the result lists the target once')
    assert.deepEqual([browsers.length, executables.length], [0, 0], 'no browser stands in, and no browser executable is looked for')
    assert.equal(pool.connected(first.value.browser), true)
  })

  test('a first launch that fails refuses every test of the target, and is not tried again', async () => {
    const { pool, app, target, apps } = electronPool({ fails: () => 'No Electron binary at /opt/Electron.app/Contents/MacOS/Electron.' })
    pool.warm(app, target)
    for (const attempt of [1, 2]) {
      const ensured = await pool.ensure(app, target)
      assert.ok(!ensured.ok, `attempt ${attempt}`)
      assert.deepEqual(ensured.failure, { class: 'setup_failed', message: 'No Electron binary at /opt/Electron.app/Contents/MacOS/Electron.' })
    }
    assert.equal(apps.length, 0)
  })

  test('a later launch that fails fails only its own test, and the next test launches again', async () => {
    const { pool, app, target, apps } = electronPool({ fails: (launch) => (launch === 2 ? 'The Electron app opened no window within 2000 ms.' : undefined) })
    assert.ok((await pool.ensure(app, target)).ok)
    const failed = await pool.ensure(app, target)
    assert.ok(!failed.ok)
    assert.equal(failed.failure.message, 'The Electron app opened no window within 2000 ms.')
    assert.ok((await pool.ensure(app, target)).ok)
    assert.deepEqual(apps.map(({ options }) => options.launch), [1, 3])
  })

  test("an app lost during a test is that test's loss alone, an app Retest quit is no loss, and the next test gets a new app", async () => {
    const { pool, app, target, apps, lost } = electronPool()
    const first = await pool.ensure(app, target)
    assert.ok(first.ok)
    apps[0]?.lose('the Electron app ended with signal SIGSEGV')
    assert.deepEqual(lost, [[apps[0], 'the Electron app ended with signal SIGSEGV']])
    assert.equal(pool.connected(first.value.browser), false)
    const second = await pool.ensure(app, target)
    assert.ok(second.ok)
    await second.value.browser.close(1000)
    assert.equal(lost.length, 1, 'quitting the app at the end of its test is not a loss')
    assert.ok((await pool.ensure(app, target)).ok)
    assert.equal(apps.length, 3)
  })

  test('closing the pool quits every app, a spare one included, and launches nothing afterwards', async () => {
    const { pool, app, target, apps } = electronPool()
    assert.ok((await pool.ensure(app, target)).ok)
    assert.ok((await pool.ensure(app, target)).ok)
    await pool.close()
    assert.deepEqual(apps.map((started) => started.closeRequested), [true, true])
    const after = await pool.ensure(app, target)
    assert.ok(!after.ok)
    assert.equal(apps.length, 2)
  })

  test('launches on a data folder the config named take turns: the next waits for the app before it to go', async () => {
    const shared: LoadedElectronTarget = { ...desktopTarget, userDataDir: '/home/tester/.tasks-data' }
    const { pool, app, target, apps } = electronPool({ target: shared, setupMs: 300 })
    const first = await pool.ensure(app, target)
    assert.ok(first.ok)
    const waiting = pool.ensure(app, target)
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(apps.length, 1, 'the second launch waits while the first app runs on the folder')
    apps[0]?.lose('Retest quit the Electron app')
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(apps.length, 1, 'and while the first app is still exiting, though its pipe has closed')
    apps[0]?.exit()
    const second = await waiting
    assert.ok(second.ok)
    assert.deepEqual(apps.map(({ options }) => options.userDataDir), ['/home/tester/.tasks-data', '/home/tester/.tasks-data'])

    const refused = await pool.ensure(app, target)
    assert.ok(!refused.ok, 'a folder still held when the setup budget runs out is refused by name')
    assert.match(refused.failure.message, /^Another test's launch of the Electron app desktop still held its data folder \/home\/tester\/\.tasks-data after 300 ms\. The folder holds one running app at a time/)
    assert.equal(apps.length, 2)
  })
})

describe('how reports name an Electron target', () => {
  const electronInfo = { product: 'Electron', version: '44.5.1', executablePath: desktopTarget.executablePath, app: 'desktop', target: { name: 'electron', electron: versions } }
  const browsers = new Map([['desktop=electron', electronInfo]])

  test('the browser line gives the Electron release and the Chromium it embeds', () => {
    assert.equal(describeBrowser(electronInfo), 'Electron 44.5.1 · Chromium 152.0.7977.130')
  })

  test('a test line and a failure card always name an Electron target, though its app has one target', () => {
    assert.equal(variantLabel({ desktop: 'electron' }, { browsers, apps: new Map([['desktop', new Set(['electron'])]]) }), 'desktop=electron (Electron)')
    assert.equal(describeVariant({ desktop: 'electron', web: 'chromium' }, { browsers }), 'desktop=electron (Electron), web=chromium')
  })
})

describe('the execution record of an attempt on an Electron app', () => {
  const tests = `import { expect, test } from '@rehearsal-labs/retest'

test('reads the app', async ({ page }) => {
  await expect(page.getByTestId('saved-task')).toHaveText('')
})
`

  // A whole run on the fake task app, as the replay tests run one, with every Electron launch a fake.
  async function recordedRun(target: string): Promise<RetestEvent[]> {
    const root = tempProject({
      'retest.config.ts': `import { defineConfig, electron } from '@rehearsal-labs/retest'\nexport default defineConfig({ apps: { desktop: electron(${target}) } })\n`,
      'tests/desktop.retest.ts': tests,
    })
    const loaded = await loadConfig(join(root, configFileName))
    assert.ok(loaded.ok, loaded.ok ? '' : loaded.failure.message)
    const secrets = resolveSecrets(loaded.config, {})
    assert.ok(secrets.ok)
    const folder = newRunFolder()
    const store = RunStore.create(folder)
    const options = { files: ['tests/desktop.retest.ts'], rootDir: root, apps: { kind: 'config' as const, config: loaded.config, secrets: secrets.secrets }, timeouts: quickTimeouts, outputDir: folder, headless: true, workers: 1, signal: new AbortController().signal }
    const launchApp = async (launched: ElectronLaunchOptions) => new FakeElectron(launched, 7000 + launched.launch)
    try {
      const result = await new RunSession({ options, reporters: [], launch: fakeLauncher().launch, findExecutable: fakeExecutable, store, launchElectron: launchApp }).run()
      assert.equal(result.exitCode, 0, JSON.stringify(result.files))
    } finally {
      store.close()
    }
    return readEvents(folder).events
  }

  function executionOf(events: readonly RetestEvent[]) {
    const started = events.find((event) => event.type === 'test.started')
    assert.ok(started?.type === 'test.started' && started.execution !== undefined, 'the attempt recorded what it ran')
    return started.execution
  }

  test('says the app started from the data folder its target names, never fresh, and records its arguments', async () => {
    const execution = executionOf(await recordedRun(`{ executablePath: '/opt/Electron', appPath: 'desktop', args: ['--tasks=3'], userDataDir: '.data/desktop' }`))
    assert.deepEqual(execution.startingState, [{ app: 'desktop', browserStorage: 'reused', backendData: 'unavailable' }])
    assert.deepEqual(execution.configuration.settings.apps, { desktop: { target: 'electron', kind: 'web', browser: 'electron', args: { count: 1, sha256: sha256Hex(canonicalJson(['--tasks=3'])) } } })
    assert.equal(JSON.stringify(execution).includes('--tasks=3'), false, 'no argument is written as it was given')
    assert.deepEqual(execution.sessions.map(({ engine, product, version }) => ({ engine, product, version })), [{ engine: 'chromium', product: 'Electron', version: '44.5.1' }])
  })

  test('says a launch in a folder of its own started fresh', async () => {
    const execution = executionOf(await recordedRun(`{ executablePath: '/opt/Electron', appPath: 'desktop' }`))
    assert.deepEqual(execution.startingState, [{ app: 'desktop', browserStorage: 'fresh', backendData: 'unavailable' }])
    assert.deepEqual(execution.configuration.settings.apps, { desktop: { target: 'electron', kind: 'web', browser: 'electron' } })
  })
})

describe('what an Electron app does not do is refused as unsupported', () => {
  class RefusingElectron extends FakeElectron {
    override newPage(): Promise<OwnedPage> {
      return Promise.reject(new BrowserError({ class: 'unsupported', message: 'The Electron app desktop keeps its own storage, so Retest cannot restore a saved sign-in state into it.' }))
    }
  }

  function pagesContext(t: TestContext): PagesContext {
    const folder = newRunFolder()
    const store = RunStore.create(folder)
    t.after(() => store.close())
    return {
      store,
      timeouts: quickTimeouts,
      stopped: new Promise(() => {}),
      interruption: () => undefined,
      connected: () => true,
      release: () => {},
      named: true,
      emit: () => {},
      redact: (text) => text,
      testId: 'tests/desktop.retest.ts > signs in',
      attemptId: 'k3v9q0x2mb',
    }
  }

  test('a page the app cannot give with the options asked of it', async (t) => {
    const opened = await openPage(pagesContext(t), new RefusingElectron(launchOptionsOf('desktop'), 7001), { storageState: { cookies: [], origins: [] } })
    assert.ok(!opened.ok)
    assert.equal(opened.failure.class, 'unsupported')
    // The driver does not declare a saved state, so the runner refuses it before the app is asked.
    assert.equal(opened.failure.message, "Not supported: savedState\nRetest's own driver of an Electron app cannot save or restore a sign-in state in an app that keeps its own storage.\nSet userDataDir to keep the app's data from one launch to the next.")
    assert.deepEqual(opened.failure.details, { capability: 'savedState', driver: 'retest', drives: 'electron', inputSent: false })
  })

  test("a setup's sign-in state the app cannot give", async (t) => {
    const { page } = electronPage()
    const app = new FakeElectron(launchOptionsOf('desktop'), 7001)
    const session: SessionIdentity = { sessionId: 'k3v9q0x2mb:desktop', owner: { runId: 'run', testId: 'tests/desktop.retest.ts > signs in', attemptId: 'k3v9q0x2mb', app: 'desktop' }, runtime: app.identity }
    const unsaved = await saveState(pagesContext(t), { app: 'desktop', page, browser: app, touch: false, session }, 'signed-in', 'electron')
    assert.equal(unsaved?.class, 'unsupported')
    assert.equal(unsaved?.message, "Not supported: savedState\nRetest's own driver of an Electron app cannot save or restore a sign-in state in an app that keeps its own storage.\nSet userDataDir to keep the app's data from one launch to the next.")
  })
})

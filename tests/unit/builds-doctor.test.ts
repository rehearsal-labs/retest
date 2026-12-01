import type { ArchivePin, BuildPin } from '../../src/cli/install/builds.ts'
import type { LoadedConfig } from '../../src/config/loaded.ts'
import assert from 'node:assert/strict'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { buildPlatform, installedExecutablePath } from '../../src/cli/install/builds.ts'
import { runChecks } from '../../src/cli/doctor/checks.ts'
import { checkBuilds } from '../../src/cli/install/doctor-rows.ts'
import { app, chrome, chromium, electron } from '../../src/config/define.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { sha256Hex } from '../../src/shared/sha256.ts'
import { tempFolder } from '../support/temp-folder.ts'
import { homeEnvironment, installStandIn, standInPin, temporaryCache } from './builds-fixtures.ts'
import { fakeBrowser, loadedConfig } from './cli-fixtures.ts'
import { fakeTools } from './native-fake-tools.ts'

// The builds rows of doctor read the cache and nothing else: the global fetch fails the test if anything reaches for
// the network.
let fetches = 0
const realFetch = globalThis.fetch
beforeEach(() => {
  fetches = 0
  globalThis.fetch = async () => {
    fetches += 1
    throw new Error('doctor must not touch the network')
  }
})
afterEach(() => {
  globalThis.fetch = realFetch
  assert.equal(fetches, 0, 'nothing was fetched')
})

const project = tempFolder('retest-doctor-builds-')
const archive = { size: 7, sha256: sha256Hex('stand-in archive') }

// A stand-in Electron pin on macOS arm64, so the rows can be shown on any machine. The browsers are Playwright's, and
// get no row.
function pinsFor(): BuildPin[] {
  return [standInPin({ sha256: archive.sha256 }, { engine: 'electron', title: 'Electron' })]
}

function rows(config: LoadedConfig, env: Record<string, string>, pins = pinsFor(), driven?: () => boolean) {
  return checkBuilds(config, env, { pins, platform: 'mac-arm64', ...(driven === undefined ? {} : { driven }) })
}

function electronPin(pins: readonly BuildPin[]): ArchivePin {
  const [pin] = pins
  assert.ok(pin?.kind === 'archive')
  return pin
}

describe("doctor's builds rows", () => {
  test('name the Electron build Retest installed that a target runs, with its version and checksum', async () => {
    const { home, folders } = temporaryCache()
    const pins = pinsFor()
    const pin = electronPin(pins)
    const { folder } = await installStandIn(folders, pin, archive)
    const executablePath = installedExecutablePath(folder, pin)
    const config = loadedConfig(project, { apps: { desk: electron({ executablePath, appPath: '/work/app' }) } })
    assert.deepEqual(await rows(config, homeEnvironment(home), pins), [
      { group: 'builds', subject: 'electron', ok: true, text: `Electron 1.0.0, installed by Retest · sha256 ${archive.sha256.slice(0, 12)}`, detail: executablePath },
    ])
    assert.deepEqual(await rows(config, {}, pins), [], 'without a home folder there is no cache to read')
  })

  test('say a configured path wins over an installed build, and say nothing of one when none is installed', async () => {
    const { home, folders } = temporaryCache()
    const elsewhere = join(tempFolder('retest-own-electron-'), 'Electron')
    await writeFile(elsewhere, 'an Electron of my own')
    const config = loadedConfig(project, { apps: { desk: electron({ executablePath: elsewhere, appPath: '/work/app' }) } })
    assert.deepEqual(await rows(config, homeEnvironment(home)), [], 'nothing installed, nothing to say')
    const pins = pinsFor()
    await installStandIn(folders, electronPin(pins), archive)
    assert.deepEqual(await rows(config, homeEnvironment(home), pins), [{ group: 'builds', subject: 'electron', ok: true, text: 'found at a configured path, which wins over the installed Electron 1.0.0', detail: elsewhere }])
    const missingPath = loadedConfig(project, { apps: { desk: electron({ executablePath: '/nonexistent/Electron', appPath: '/work/app' }) } })
    assert.deepEqual(await rows(missingPath, homeEnvironment(home), pins), [], "a path with nothing at it is left to the target's own row")
  })

  test('name what no longer matches in an installed build a target runs, with the fix', async () => {
    const { home, folders } = temporaryCache()
    const pins = pinsFor()
    const pin = electronPin(pins)
    const { folder } = await installStandIn(folders, pin, archive)
    await rm(join(folder, 'build/LICENSE'))
    const config = loadedConfig(project, { apps: { desk: electron({ executablePath: installedExecutablePath(folder, pin), appPath: '/work/app' }) } })
    const [row] = await rows(config, homeEnvironment(home), pins)
    assert.equal(row?.ok, false)
    assert.match(row?.text ?? '', /^Electron 1\.0\.0 in .+ does not match its record: .+LICENSE is missing\.$/)
    assert.equal(row?.fix, `Remove ${folder} and run npx retest install electron again.`)
  })

  test('never call a build of a pin install refuses installed', async () => {
    const { home, folders } = temporaryCache()
    // The folder holds every file its record names, as a hand-filled cache can; the pin is one install refuses.
    const refused = standInPin({}, { engine: 'electron', title: 'Electron' })
    const { folder } = await installStandIn(folders, refused, archive)
    const executablePath = installedExecutablePath(folder, refused)
    const config = loadedConfig(project, { apps: { desk: electron({ executablePath, appPath: '/work/app' }) } })
    const checks = await rows(config, homeEnvironment(home), [refused])
    assert.deepEqual(checks, [{ group: 'builds', subject: 'electron', ok: true, text: `found at a configured path in ${folder}, which holds a build Retest does not install and never checked`, detail: executablePath }])
  })

  test("give no row to a browser, which is Playwright's, or to a target doctor refuses", async () => {
    const { home } = temporaryCache()
    const browsers = loadedConfig(project, { apps: { web: app({ targets: { chromium: chromium(), chrome: chrome(), beta: chrome({ channel: 'beta' }), firefox: { browser: 'firefox' }, webkit: { browser: 'webkit' } } }) } })
    assert.deepEqual(await rows(browsers, homeEnvironment(home), pinsFor(), () => true), [])
    const desk = loadedConfig(project, { apps: { desk: electron({ executablePath: '/opt/Electron', appPath: '/work/app' }) } })
    assert.deepEqual(await rows(desk, homeEnvironment(home), pinsFor(), () => false), [], 'a target with no driver is refused by its own row, and nothing is added for it')
  })

  test('check a native target as a run drives it, by the executor build in the cache, and start nothing', async (t) => {
    if (buildPlatform() !== 'mac-arm64') {
      t.skip(`unverified here: the executors are pinned for macOS arm64, and this machine is ${process.platform} ${process.arch}`)
      return
    }
    const { home } = temporaryCache()
    // The apps are there, so each row is about its executor, which this home's cache does not hold.
    const appPath = join(tempFolder('retest-native-app-'), 'Tasks.app')
    await mkdir(join(appPath, 'Contents'), { recursive: true })
    const config = loadedConfig(project, {
      apps: {
        phone: { platform: 'ios-simulator', appPath, device: 'iPhone 17', runtime: '26.0' },
        desk: { platform: 'macos', appPath },
      },
    })
    const launched: (string | undefined)[] = []
    const fake = await fakeTools(t)
    const checks = await runChecks(config, {
      tools: fake.tools,
      dependencies: {
        launchBrowser: async (options) => {
          launched.push(options.executablePath)
          return fakeBrowser(options.executablePath)
        },
        probeReady: async () => true,
        startAppServer: () => Promise.reject(new Error('no server is started')),
        env: homeEnvironment(home),
        signal: new AbortController().signal,
      },
      timeouts: defaultTimeouts,
      logFolder: join(project, '.retest', 'doctor'),
    })
    assert.deepEqual(checks, [
      { group: 'phone', subject: "{ platform: 'ios-simulator', device: 'iPhone 17', runtime: '26.0' }", ok: false, text: "WebDriverAgent 16.13.6 is not built in Retest's cache", fix: 'Run npx retest install webdriveragent to build it from its pinned commit; otherwise the first run builds it.' },
      { group: 'desk', subject: "{ platform: 'macos' }", ok: false, text: "WebDriverAgentMac (appium-mac2-driver) 4.3.6 is not built in Retest's cache", fix: 'Run npx retest install mac2 to build it from its pinned commit; otherwise the first run builds it.' },
      { group: 'macos', subject: 'Screen Recording', ok: true, text: "on for the terminal or agent that runs Retest, which the capture of a macOS app's window needs" },
    ])
    assert.deepEqual(launched, [], 'nothing was started')
  })

  test('add nothing to a doctor run whose targets use no pinned build, and fetch nothing', async () => {
    const { home } = temporaryCache()
    const config = loadedConfig(project, { apps: { web: chrome() } })
    const checks = await runChecks(config, {
      dependencies: {
        launchBrowser: async (options) => fakeBrowser(options.executablePath),
        probeReady: async () => true,
        startAppServer: () => Promise.reject(new Error('no server is started')),
        env: homeEnvironment(home),
        signal: new AbortController().signal,
      },
      timeouts: defaultTimeouts,
      logFolder: join(project, '.retest', 'doctor'),
    })
    assert.deepEqual(checks.map((check) => check.group), ['web'])

  })
})

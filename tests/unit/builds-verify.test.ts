import type { BuildPin } from '../../src/cli/install/builds.ts'
import type { LoadedNativeTarget } from '../../src/config/loaded.ts'
import type { ExecutorBuild } from '../../src/native/executors.ts'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { chmod, lstat, mkdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { runChecks } from '../../src/cli/doctor/checks.ts'
import { buildEngines, buildFolder, buildPlatform, cacheFolders, cacheVariable, describePin, describePlatform, environmentVariable, findPin, inspectBuild, inspectBuilds, pinnedBuilds, pinRefusal, recordFile, unpinnedMessage } from '../../src/cli/install/builds.ts'
import { checkNativeTarget, checkScreenRecording } from '../../src/cli/install/doctor-rows.ts'
import { chrome, chromium } from '../../src/config/define.ts'
import { checkXcode, folderChecksum, nativePins, pinKey } from '../../src/native/executors.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { sha256Hex } from '../../src/shared/sha256.ts'
import { unixOnly } from '../support/platform-skip.ts'
import { tempFolder } from '../support/temp-folder.ts'
import { escapePattern, homeEnvironment, standInExecutorPin, temporaryCache, writeEntries, writeExecutorStandIn } from './builds-fixtures.ts'
import { fakeBrowser, loadedConfig } from './cli-fixtures.ts'
import { fakeTools } from './native-fake-tools.ts'

// The browsers are Playwright's, which its installer installs; Retest pins the two native executors.
describe('the pinned builds', () => {
  const hex = /^[0-9a-f]{64}$/

  test('pin the native executors on macOS arm64, and nothing on Windows x64 or Linux x64', () => {
    assert.deepEqual(buildEngines, ['webdriveragent', 'mac2'])
    for (const engine of buildEngines) assert.ok(findPin(engine, 'mac-arm64') !== undefined, `${engine} has a macOS arm64 pin`)
    assert.deepEqual(pinnedBuilds.filter((pin) => pin.platform !== 'mac-arm64'), [])
    for (const engine of buildEngines) assert.equal(findPin(engine, 'win-x64'), undefined, `${engine} is not pinned for Windows`)
    assert.equal(unpinnedMessage('mac2', 'win-x64'), 'Retest pins no mac2 build for Windows x64.')
    assert.equal(unpinnedMessage('webdriveragent', 'linux-x64'), 'Retest pins no webdriveragent build for Linux x64.')
    const keys = pinnedBuilds.map((pin) => `${pin.engine} ${pin.platform}`)
    assert.equal(new Set(keys).size, keys.length, 'one pin per engine and platform')
  })

  test('hold every checksum as 64 lowercase hex digits, and every licence path inside the build', () => {
    for (const pin of pinnedBuilds) {
      for (const file of pin.licences.files) {
        if (file.sha256 !== undefined) assert.match(file.sha256, hex, describePin(pin))
        assert.ok(!file.path.startsWith('/') && !file.path.split('/').includes('..'), file.path)
        assert.ok(file.title.length > 0 && file.licence.length > 0, file.path)
      }
    }
  })

  test('a notice a build is published without refuses the pin by installed file name', () => {
    const pin = findPin('webdriveragent', 'mac-arm64')
    assert.ok(pin !== undefined)
    const [first, ...rest] = pin.licences.files
    assert.ok(first !== undefined)
    const refusal = pinRefusal({ ...pin, licences: { inspected: true, files: [{ ...first, published: false }, ...rest] } })
    assert.deepEqual(refusal?.missing.map((file) => file.path), [first.path])
    assert.match(refusal?.message ?? '', new RegExp(`is published without these licence notices: ${escapePattern(`${first.path} (${first.title})`)}`))
  })

  test('take the native executors from the executor pin, with the licence files their build step copies', () => {
    for (const engine of ['webdriveragent', 'mac2'] as const) {
      const pin = findPin(engine, 'mac-arm64')
      const native = nativePins.executors[engine]
      assert.ok(pin !== undefined)
      assert.deepEqual([pin.version, pin.commit, pin.repository, pin.xcode], [native.version, native.commit, native.repository, nativePins.toolchain.xcode])
      const expected = [...native.licenses.map((license) => license.copiedAs), ...native.headerNotices.map((notice) => notice.copiedAs), ...(engine === 'mac2' ? ['appium-mac2-driver-FACEBOOK-BSD-NOTICE.txt'] : [])]
      assert.deepEqual(pin.licences.files.map((file) => basename(file.path)), expected)
      for (const license of native.licenses) assert.equal(pin.licences.files.find((file) => file.path === `licenses/${license.copiedAs}`)?.sha256, license.sha256)
      const folders = { browsers: '/cache/retest/browsers', executors: '/cache/retest/native-executors' }
      assert.equal(buildFolder(folders, pin), join('/cache/retest/native-executors', `${engine}-${native.version}-${pinKey(native, nativePins.toolchain, 'arm64')}`))
      assert.equal(pinRefusal(pin), undefined)
    }
  })
})

describe('the cache', () => {
  test('lives under the user cache folder of each system', () => {
    assert.deepEqual(cacheFolders({ HOME: '/Users/ada' }, 'darwin'), { browsers: '/Users/ada/Library/Caches/retest/browsers', executors: '/Users/ada/Library/Caches/retest/native-executors' })
    assert.deepEqual(cacheFolders({ HOME: '/home/ada' }, 'linux'), { browsers: '/home/ada/.cache/retest/browsers', executors: '/home/ada/.cache/retest/native-executors' })
    assert.equal(cacheFolders({ HOME: '/home/ada', XDG_CACHE_HOME: '/var/cache/ada' }, 'linux')?.browsers, '/var/cache/ada/retest/browsers')
    assert.equal(cacheFolders({ HOME: '/home/ada', XDG_CACHE_HOME: 'relative/cache' }, 'linux')?.browsers, '/home/ada/.cache/retest/browsers', 'a relative XDG_CACHE_HOME is ignored, as the specification says')
    assert.equal(cacheFolders({ HOME: '/Users/ada', XDG_CACHE_HOME: '/elsewhere' }, 'darwin')?.browsers, '/Users/ada/Library/Caches/retest/browsers')
    assert.equal(cacheFolders({}, 'darwin'), undefined)
    assert.equal(cacheFolders({ HOME: 'relative' }, 'linux'), undefined)
    assert.deepEqual(cacheFolders({ LOCALAPPDATA: 'C:\\Users\\ada\\AppData\\Local' }, 'win32'), { browsers: 'C:\\Users\\ada\\AppData\\Local\\retest\\browsers', executors: 'C:\\Users\\ada\\AppData\\Local\\retest\\native-executors' })
    assert.equal(cacheFolders({ LocalAppData: 'D:\\Profiles\\ada' }, 'win32')?.browsers, 'D:\\Profiles\\ada\\retest\\browsers', 'Windows reads a variable by any spelling of its name')
    assert.equal(cacheFolders({ HOME: 'C:\\Users\\ada' }, 'win32'), undefined, 'Windows keeps caches under the local application data, not HOME')
    assert.equal(cacheFolders({ LOCALAPPDATA: 'AppData\\Local' }, 'win32'), undefined)
    assert.equal(cacheFolders({ LocalAppData: '/home/ada' }, 'linux'), undefined, 'names differ by case on macOS and Linux')
    assert.deepEqual([cacheVariable('win32'), cacheVariable('darwin'), cacheVariable('linux')], ['LOCALAPPDATA', 'HOME', 'HOME'])
  })

  test('reads an environment variable by its exact name, and on Windows by any spelling of it', () => {
    assert.equal(environmentVariable({ ProgramFiles: 'C:\\Program Files' }, 'PROGRAMFILES', 'win32'), 'C:\\Program Files')
    assert.equal(environmentVariable({ PROGRAMFILES: 'C:\\Program Files', ProgramFiles: 'D:\\Programs' }, 'ProgramFiles', 'win32'), 'D:\\Programs', 'the exact spelling wins')
    assert.equal(environmentVariable({ ProgramFiles: '/opt' }, 'PROGRAMFILES', 'linux'), undefined)
    assert.equal(environmentVariable({}, 'HOME', 'win32'), undefined)
  })

  test('knows the three platforms it pins for, and names each', () => {
    assert.equal(buildPlatform('darwin', 'arm64'), 'mac-arm64')
    assert.equal(buildPlatform('linux', 'x64'), 'linux-x64')
    assert.equal(buildPlatform('win32', 'x64'), 'win-x64')
    assert.equal(buildPlatform('darwin', 'x64'), undefined)
    assert.equal(buildPlatform('linux', 'arm64'), undefined)
    assert.equal(buildPlatform('win32', 'arm64'), undefined, 'Windows on Arm is not pinned')
    assert.deepEqual([describePlatform('mac-arm64'), describePlatform('linux-x64'), describePlatform('win-x64')], ['macOS arm64', 'Linux x64', 'Windows x64'])
  })
})

// Every inspection and doctor row reads files only. The global fetch is replaced by one that fails the test,
// so any reading that reached for the network would show here.
describe('build records, cache inspection, and doctor checks', () => {
  let fetches = 0
  const realFetch = globalThis.fetch
  beforeEach(() => {
    fetches = 0
    globalThis.fetch = async () => {
      fetches += 1
      throw new Error('inspection and doctor must not touch the network')
    }
  })
  afterEach(() => {
    globalThis.fetch = realFetch
    assert.equal(fetches, 0, 'nothing was fetched')
  })

  const noFifos = unixOnly('a Windows file system has no FIFOs')

  describe('inspecting the cache', () => {
    const pin = findPin('mac2', 'mac-arm64') ?? assert.fail('a mac2 pin')

    test('a pin with no folder is missing', async () => {
      const { folders } = temporaryCache()
      assert.deepEqual(await inspectBuild(pin, folders), { pin, folder: buildFolder(folders, pin), state: 'missing', problems: [] })
    })

    test('something other than a folder where a build belongs is damaged', async () => {
      const { folders } = temporaryCache()
      await mkdir(folders.executors, { recursive: true })
      await writeFile(buildFolder(folders, pin), 'a file')
      const inspection = await inspectBuild(pin, folders)
      assert.equal(inspection.state, 'damaged')
      assert.match(inspection.problems.join('\n'), /is not a folder\./)
    })

    test('lists every pin of a platform, and no other', async () => {
      const { folders } = temporaryCache()
      assert.deepEqual((await inspectBuilds('mac-arm64', folders)).map((inspection) => [inspection.pin.engine, inspection.state]), [['webdriveragent', 'missing'], ['mac2', 'missing']])
      assert.deepEqual(await inspectBuilds('linux-x64', folders), [])
    })
  })

  describe('inspecting a native executor build', () => {
    const real = findPin('webdriveragent', 'mac-arm64')
    assert.ok(real !== undefined)
    // The real pin's folder and commit, with licence files of the test's own, since only the real build has the texts.
    const pin: BuildPin = {
      ...real,
      licences: {
        inspected: true,
        files: [
          { path: 'licenses/Stand-in-LICENSE.txt', title: 'a licence text', licence: 'BSD-3-Clause', sha256: sha256Hex('licence text\n'), published: true },
          { path: 'licenses/Stand-in-NOTICE.txt', title: 'a header notice', licence: 'Apache-2.0', published: true },
        ],
      },
    }

    async function writeExecutorBuild(folders: { browsers: string; executors: string }, change: Partial<ExecutorBuild> = {}): Promise<{ folder: string; build: ExecutorBuild }> {
      const folder = buildFolder(folders, pin)
      const products = join(folder, 'derived/Build/Products/Debug-iphonesimulator')
      await writeEntries(folder, {
        'licenses/Stand-in-LICENSE.txt': 'licence text\n',
        'licenses/Stand-in-NOTICE.txt': 'header notice\n',
        'derived/Build/Products/Debug-iphonesimulator/WebDriverAgentRunner-Runner.app/runner': 'runner',
        'derived/Build/Products/runner.xctestrun': 'xctestrun',
      })
      const build: ExecutorBuild = {
        schemaVersion: 1,
        executor: 'webdriveragent',
        version: pin.version,
        commit: pin.commit,
        key: 'key',
        xcode: pin.xcode,
        sdk: 'iphonesimulator26.5',
        architecture: 'arm64',
        origin: 'built',
        derivedDataPath: join(folder, 'derived'),
        xctestrun: join(folder, 'derived/Build/Products/runner.xctestrun'),
        products,
        productsSha256: await folderChecksum(products),
        xctestrunSha256: sha256Hex('xctestrun'),
        recordedAt: '2026-10-03T19:01:55.011Z',
        licenses: [{ path: join(folder, 'licenses/Stand-in-LICENSE.txt'), spdx: 'BSD-3-Clause', sha256: sha256Hex('licence text\n') }],
        notices: [{ path: join(folder, 'licenses/Stand-in-NOTICE.txt'), sha256: sha256Hex('header notice\n'), files: 1 }],
        ...change,
      }
      await writeFile(join(folder, 'build.json'), JSON.stringify(build))
      return { folder, build }
    }

    test('is installed when its record names the pin and its licence files are there as recorded', async () => {
      const { folders } = temporaryCache()
      const { folder, build } = await writeExecutorBuild(folders)
      const inspection = await inspectBuild(pin, folders, { verify: true })
      assert.deepEqual(inspection, { pin, folder, state: 'installed', problems: [], sha256: build.productsSha256, installedAt: build.recordedAt })
    })

    test('is damaged by another commit, another Xcode, a missing notice or changed products', async () => {
      const commit = temporaryCache()
      await writeExecutorBuild(commit.folders, { commit: '0000000000000000000000000000000000000000' })
      assert.match((await inspectBuild(pin, commit.folders)).problems.join('\n'), /not the pinned 9d1d17ddb59e6097ddc3324b23ca9f4174507b12\./)
      const xcode = temporaryCache()
      await writeExecutorBuild(xcode.folders, { xcode: { version: '26.4', build: '17E1' } })
      assert.match((await inspectBuild(pin, xcode.folders)).problems.join('\n'), /built with Xcode build 17E1, not the pinned 17F42\./)
      const notice = temporaryCache()
      const { folder } = await writeExecutorBuild(notice.folders)
      await rm(join(folder, 'licenses/Stand-in-NOTICE.txt'))
      assert.match((await inspectBuild(pin, notice.folders)).problems.join('\n'), /Stand-in-NOTICE\.txt is missing\./)
      const products = temporaryCache()
      const written = await writeExecutorBuild(products.folders)
      await writeFile(join(written.build.products, 'WebDriverAgentRunner-Runner.app/runner'), 'rebuilt')
      assert.equal((await inspectBuild(pin, products.folders)).state, 'installed', 'products are read only by a full check')
      assert.match((await inspectBuild(pin, products.folders, { verify: true })).problems.join('\n'), /Its products at .+ read as [0-9a-f]{64}, not the recorded [0-9a-f]{64}\./)
    })

    test('is damaged at once by a link where its record belongs, never following it', async () => {
      const linked = temporaryCache()
      const written = await writeExecutorBuild(linked.folders)
      const elsewhere = join(tempFolder('retest-elsewhere-'), 'build.json')
      await rename(join(written.folder, 'build.json'), elsewhere)
      await symlink(elsewhere, join(written.folder, 'build.json'))
      const link = await inspectBuild(pin, linked.folders)
      assert.equal(link.state, 'damaged')
      assert.deepEqual(link.problems, ['Its build.json cannot be read: it is a link, not a file.'])
    })

    test('is damaged at once by a FIFO where its record belongs, never waiting on it', { timeout: 10_000, skip: noFifos }, async () => {
      const piped = temporaryCache()
      const { folder } = await writeExecutorBuild(piped.folders)
      await rm(join(folder, 'build.json'))
      assert.equal(spawnSync('/usr/bin/mkfifo', [join(folder, 'build.json')]).status, 0)
      const fifo = await inspectBuild(pin, piped.folders)
      assert.equal(fifo.state, 'damaged')
      assert.deepEqual(fifo.problems, ['Its build.json cannot be read: it is a FIFO, not a file.'])
    })

    test('is damaged by a record Retest did not write, and by one past the size of any record it writes, which is not read', async () => {
      const { folders } = temporaryCache()
      const { folder, build } = await writeExecutorBuild(folders)
      const record = join(folder, recordFile)
      for (const text of ['[]', '{not json']) {
        await writeFile(record, text)
        const unreadable = await inspectBuild(pin, folders, { verify: true })
        assert.equal(unreadable.state, 'damaged', text)
        assert.match(unreadable.problems.join('\n'), text === '[]' ? /^Its build\.json cannot be read: it is not a build record Retest wrote \(.+\)\.$/ : /^Its build\.json cannot be read: .+\.$/, text)
      }
      // Still the build's own record, padded past the size of any record Retest writes; refused before it is read.
      await writeFile(record, `${JSON.stringify(build)}${' '.repeat(1024 * 1024)}`)
      const oversized = await inspectBuild(pin, folders)
      assert.equal(oversized.state, 'damaged')
      assert.match(oversized.problems.join('\n'), /^Its build\.json cannot be read: it is \d+ bytes, more than the 1048576 a record Retest writes may take\.$/)
    })

    test('is damaged by a changed licence file, naming the file and both checksums', async () => {
      const { folders } = temporaryCache()
      const { folder } = await writeExecutorBuild(folders)
      const licence = join(folder, 'licenses/Stand-in-LICENSE.txt')
      await writeFile(licence, 'another licence\n')
      const inspection = await inspectBuild(pin, folders)
      assert.equal(inspection.state, 'damaged')
      assert.deepEqual(inspection.problems, [`${licence} has SHA-256 ${sha256Hex('another licence\n')}, not the ${sha256Hex('licence text\n')} recorded at install.`])
    })

    test('is damaged at once by a link put where a licence file was, never following it, even to a file with the same bytes', async () => {
      const { folders } = temporaryCache()
      const { folder } = await writeExecutorBuild(folders)
      const elsewhere = join(tempFolder('retest-elsewhere-'), 'Stand-in-LICENSE.txt')
      await writeFile(elsewhere, 'licence text\n')
      const licence = join(folder, 'licenses/Stand-in-LICENSE.txt')
      await rm(licence)
      await symlink(elsewhere, licence)
      const inspection = await inspectBuild(pin, folders)
      assert.equal(inspection.state, 'damaged')
      assert.deepEqual(inspection.problems, [`${licence} is a link, not a file.`])
    })

    test('is damaged at once by a FIFO where a licence file belongs, never waiting on it', { timeout: 10_000, skip: noFifos }, async () => {
      const { folders } = temporaryCache()
      const { folder } = await writeExecutorBuild(folders)
      const licence = join(folder, 'licenses/Stand-in-LICENSE.txt')
      await rm(licence)
      assert.equal(spawnSync('/usr/bin/mkfifo', [licence]).status, 0)
      const inspection = await inspectBuild(pin, folders)
      assert.equal(inspection.state, 'damaged')
      assert.deepEqual(inspection.problems, [`${licence} is a FIFO, not a file.`])
    })

    test('a full check finds a file with a set-id bit, a FIFO and a socket in its products, naming each, and reads none of them', { timeout: 10_000, skip: unixOnly('a Windows file system has no FIFOs, sockets in folders or set-id bits') }, async () => {
      const { folders } = temporaryCache()
      const { build } = await writeExecutorBuild(folders)
      const app = join(build.products, 'WebDriverAgentRunner-Runner.app')
      const runner = join(app, 'runner')
      const fullCheck = async (): Promise<readonly string[]> => {
        assert.equal((await inspectBuild(pin, folders)).state, 'installed', 'only a full check walks the products')
        const inspection = await inspectBuild(pin, folders, { verify: true })
        assert.equal(inspection.state, 'damaged')
        return inspection.problems
      }
      const fromBuild = (sentences: string): string[] => [`The build at ${build.products} ${sentences}`]
      const setIdSentence = 'holds files that would run as their owner or group: WebDriverAgentRunner-Runner.app/runner.'
      // Permissions are not part of the products checksum, so only the walk sees the bit.
      for (const [mode, bit] of [[0o4755, 'set-user-id'], [0o2755, 'set-group-id']] as const) {
        await chmod(runner, mode)
        assert.equal((await lstat(runner)).mode & 0o7777, mode, `the file system kept the ${bit} bit`)
        assert.deepEqual(await fullCheck(), fromBuild(setIdSentence), bit)
      }
      const pipe = join(app, 'pipe')
      assert.equal(spawnSync('/usr/bin/mkfifo', [pipe]).status, 0, 'mkfifo made the FIFO')
      assert.deepEqual(await fullCheck(), fromBuild(`holds entries that are not files, folders or links: WebDriverAgentRunner-Runner.app/pipe (a FIFO). It ${setIdSentence}`))
      await chmod(runner, 0o644)
      await rm(pipe)
      // A socket's path must be short, so it is made in the temporary folder and moved into the build.
      const short = join(tmpdir(), `rt-${process.pid}.sock`)
      const listening = createServer()
      await new Promise<void>((resolve) => listening.listen(short, resolve))
      try {
        await rename(short, join(app, 'control'))
        assert.deepEqual(await fullCheck(), fromBuild('holds entries that are not files, folders or links: WebDriverAgentRunner-Runner.app/control (a socket).'))
      } finally {
        await new Promise<void>((resolve) => listening.close(() => resolve()))
      }
    })

    test('is never installed for a pin retest install refuses, whatever its record and files say', async () => {
      const { folders } = temporaryCache()
      const { folder } = await writeExecutorBuild(folders)
      const refused: BuildPin = { ...pin, licences: { inspected: true, files: pin.licences.files.map((file) => ({ ...file, published: false })) } }
      for (const verify of [false, true]) {
        const inspection = await inspectBuild(refused, folders, { verify })
        assert.equal(inspection.state, 'unverifiable', `verify: ${verify}`)
        assert.equal(inspection.sha256, undefined)
        assert.match(inspection.problems.join('\n'), /^Retest does not install WebDriverAgent .+, so nothing in .+ was installed or checked by Retest: .+ is published without these licence notices/)
      }
      await rm(join(folder, recordFile))
      assert.equal((await inspectBuild(refused, folders)).state, 'unverifiable', 'with or without a record')
    })
  })

  describe("doctor's rows for native targets", () => {
    const project = tempFolder('retest-doctor-builds-')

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

  // The row doctor gives a native target, from the executor build recorded in the cache and nothing else. The real pins'
  // folders and commits, with licence files of the test's own, since only a real build has the real texts.
  describe('native doctor checks', () => {
    // An app bundle is a folder; the row checks only that it is there.
    const appPath = join(tempFolder('retest-native-app-'), 'Tasks.app')
    mkdirSync(join(appPath, 'Contents'), { recursive: true })
    const iphone: LoadedNativeTarget = { name: 'ios-simulator', platform: 'ios-simulator', appPath, device: 'iPhone 17', runtime: '26.0' }
    const mac: LoadedNativeTarget = { name: 'macos', platform: 'macos', appPath }

    describe("doctor's row for a native target", () => {
      const fakeShells = { skip: unixOnly('the fake Xcode tools are shell scripts') }

      test('names the executor built in the cache and the app, says it starts nothing, and names a damaged one with its fix', fakeShells, async (t) => {
        const { home, folders } = temporaryCache()
        const pin = standInExecutorPin('mac2')
        const options = { platform: 'mac-arm64' as const, pins: [pin], tools: (await fakeTools(t)).tools }
        const request = { app: 'desk', subject: "{ platform: 'macos' }", target: mac, env: homeEnvironment(home) }
        assert.deepEqual(await checkNativeTarget(request, options), { group: 'desk', subject: "{ platform: 'macos' }", ok: false, text: "WebDriverAgentMac (appium-mac2-driver) 4.3.6 is not built in Retest's cache", fix: 'Run npx retest install mac2 to build it from its pinned commit; otherwise the first run builds it.' })
        const folder = await writeExecutorStandIn(folders, pin)
        const products = await folderChecksum(join(folder, 'derived/Build/Products/Debug'))
        assert.deepEqual(await checkNativeTarget(request, options), { group: 'desk', subject: "{ platform: 'macos' }", ok: true, text: `WebDriverAgentMac (appium-mac2-driver) 4.3.6 built in Retest's cache · products sha256 ${products.slice(0, 12)}, and the app is there; doctor starts neither`, detail: folder })
        const elsewhere = join(tempFolder('retest-native-app-'), 'Gone.app')
        assert.deepEqual(await checkNativeTarget({ ...request, target: { ...mac, appPath: elsewhere } }, options), { group: 'desk', subject: "{ platform: 'macos' }", ok: false, text: `No app at ${elsewhere}, the path appPath gives.`, fix: 'Build the app there, or change the path.' })
        await rm(join(folder, 'licenses/Stand-in-LICENSE.txt'))
        assert.deepEqual(await checkNativeTarget(request, options), { group: 'desk', subject: "{ platform: 'macos' }", ok: false, text: `WebDriverAgentMac (appium-mac2-driver) 4.3.6 in ${folder} does not match its record: ${join(folder, 'licenses/Stand-in-LICENSE.txt')} is missing.`, fix: `Remove ${folder} and run npx retest install mac2 again; a macOS runner built again needs its permissions granted again.` })
      })

      test('reads WebDriverAgent for an iOS simulator app, and says why there is nothing to read without a cache or a pin', fakeShells, async (t) => {
        const { home, folders } = temporaryCache()
        const pin = standInExecutorPin('webdriveragent')
        const request = { app: 'phone', subject: 'phone', target: iphone, env: homeEnvironment(home) }
        const folder = await writeExecutorStandIn(folders, pin)
        const row = await checkNativeTarget(request, { platform: 'mac-arm64', pins: [pin], tools: (await fakeTools(t)).tools })
        assert.equal(row.ok, true)
        assert.equal(row.detail, folder)
        assert.match(row.text, /^WebDriverAgent 16\.13\.6 built in Retest's cache/)
        assert.deepEqual(await checkNativeTarget({ ...request, env: {} }, { platform: 'mac-arm64', pins: [pin] }), { group: 'phone', subject: 'phone', ok: false, text: `${cacheVariable()} is not set to an absolute folder, so Retest has no cache to read the WebDriverAgent 16.13.6 build from.` })
        assert.deepEqual(await checkNativeTarget(request, { platform: 'linux-x64', pins: [pin] }), { group: 'phone', subject: 'phone', ok: false, text: 'Retest builds the webdriveragent executor only on macOS arm64, and this machine is Linux x64, so the target ios-simulator of the app phone cannot start.' })
      })

      test('refuses an Xcode the run refuses, in the run\'s words, though the executor is built', fakeShells, async (t) => {
        const { home, folders } = temporaryCache()
        const fake = await fakeTools(t)
        await fake.configure({ xcodeBuild: '28A100' })
        for (const [engine, target] of [['webdriveragent', iphone], ['mac2', mac]] as const) {
          const refusal = await checkXcode(fake.tools, nativePins.toolchain, engine)
          assert.match(refusal.ok ? '' : refusal.failure.message, /this Mac has Xcode 26\.5 \(28A100\)\..+ Install Xcode .+ and select it with xcode-select\.$/)
          const pin = standInExecutorPin(engine)
          await writeExecutorStandIn(folders, pin)
          const request = { app: 'app', subject: 'app', target, env: homeEnvironment(home) }
          assert.deepEqual(await checkNativeTarget(request, { platform: 'mac-arm64', pins: [pin], tools: fake.tools }), { group: 'app', subject: 'app', ok: false, text: refusal.ok ? '' : refusal.failure.message })
        }
      })
    })

    describe("doctor's Screen Recording row", () => {
      const darwinOnly = { skip: process.platform === 'darwin' ? false : 'the row is read only on a Mac' }
      const grant = 'macOS grants it in System Settings, Privacy & Security, Screen & System Audio Recording, and that app may need a relaunch.'

      test('says whether the terminal or agent that runs Retest may record the screen, for a config with a macOS app', darwinOnly, async (t) => {
        const fake = await fakeTools(t)
        const config = loadedConfig(tempFolder('retest-doctor-screen-'), { apps: { desk: { platform: 'macos', appPath }, phone: { platform: 'ios-simulator', appPath, device: 'iPhone 17', runtime: '26.0' } } })
        const row = { group: 'macos', subject: 'Screen Recording' }
        await fake.configure({ screenRecording: 'on' })
        assert.deepEqual(await checkScreenRecording(config, { tools: fake.tools }), [{ ...row, ok: true, text: "on for the terminal or agent that runs Retest, which the capture of a macOS app's window needs" }])
        await fake.configure({ screenRecording: 'off' })
        assert.deepEqual(await checkScreenRecording(config, { tools: fake.tools }), [{ ...row, ok: false, text: "Screen Recording is off for the terminal or agent that runs Retest, so Retest cannot capture a macOS app's window.", fix: grant }])
        await fake.configure({ screenRecording: 'unreadable' })
        assert.deepEqual(await checkScreenRecording(config, { tools: fake.tools }), [{ ...row, ok: false, text: 'Retest could not read whether the terminal or agent that runs Retest may record the screen (osascript ended with exit code 1: execution error: Error: the CoreGraphics bridge did not answer (-2700)).', fix: grant }])
        const asked = (await fake.calls()).filter((call) => call.tool === 'osascript')
        assert.equal(asked.length, 3)
        assert.ok(asked.every((call) => call.args.join(' ').includes('CGPreflightScreenCaptureAccess')), 'only the preflight is read, never a capture')
      })

      test('is not read for a config whose apps are an iOS simulator app and a browser', darwinOnly, async (t) => {
        const fake = await fakeTools(t)
        const config = loadedConfig(tempFolder('retest-doctor-screen-'), { apps: { phone: { platform: 'ios-simulator', appPath, device: 'iPhone 17', runtime: '26.0' }, web: chromium() } })
        assert.deepEqual(await checkScreenRecording(config, { tools: fake.tools }), [])
        assert.deepEqual(await fake.calls(), [])
      })
    })
  })
})

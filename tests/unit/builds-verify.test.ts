import type { ArchivePin, BuildEngine, BuildPin, SourcePin } from '../../src/cli/install/builds.ts'
import type { LoadedConfig, LoadedNativeTarget } from '../../src/config/loaded.ts'
import type { ExecutorBuild } from '../../src/native/executors.ts'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { chmod, lstat, mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { runChecks } from '../../src/cli/doctor/checks.ts'
import { buildEngines, buildFolder, buildPlatform, cacheFolders, cacheVariable, describePin, describePlatform, environmentVariable, findPin, inspectBuild, inspectBuilds, installedExecutablePath, pinnedBuilds, pinRefusal, readInstalledRecord, recordFile, treeFolder, unpinnedMessage } from '../../src/cli/install/builds.ts'
import { checkBuilds, checkNativeTarget, checkScreenRecording } from '../../src/cli/install/doctor-rows.ts'
import { app, chrome, chromium, electron } from '../../src/config/define.ts'
import { folderChecksum, nativePins, pinKey } from '../../src/native/executors.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { sha256Hex } from '../../src/shared/sha256.ts'
import { unixOnly } from '../support/platform-skip.ts'
import { tempFolder } from '../support/temp-folder.ts'
import { escapePattern, homeEnvironment, installStandIn, standInLicence, standInPin, temporaryCache, writeEntries } from './builds-fixtures.ts'
import { fakeBrowser, loadedConfig } from './cli-fixtures.ts'
import { fakeTools } from './native-fake-tools.ts'

// The browsers are Playwright's, which its installer installs; Retest pins Electron and the two native executors.
describe('the pinned builds', () => {
  const hex = /^[0-9a-f]{64}$/

  function sha256sOf(pin: BuildPin): string[] {
    const licences = pin.licences.inspected ? pin.licences.files.flatMap((file) => (file.sha256 === undefined ? [] : [file.sha256])) : []
    if (pin.kind === 'source') return licences
    return [
      ...(pin.archive.sha256 === undefined ? [] : [pin.archive.sha256]),
      ...(pin.executable.sha256 === undefined ? [] : [pin.executable.sha256]),
      ...(pin.treeSha256 === undefined ? [] : [pin.treeSha256]),
      ...pin.files.map((file) => file.sha256),
      ...licences,
    ]
  }

  test('pin Electron and the native executors on macOS arm64, Electron alone on Windows x64, and nothing on Linux x64', () => {
    assert.deepEqual(buildEngines, ['electron', 'webdriveragent', 'mac2'])
    for (const engine of buildEngines) assert.ok(findPin(engine, 'mac-arm64') !== undefined, `${engine} has a macOS arm64 pin`)
    assert.deepEqual(pinnedBuilds.filter((pin) => pin.platform === 'win-x64').map((pin) => pin.engine), ['electron'])
    assert.deepEqual(pinnedBuilds.filter((pin) => pin.platform === 'linux-x64'), [])
    for (const engine of ['webdriveragent', 'mac2'] satisfies BuildEngine[]) assert.equal(findPin(engine, 'win-x64'), undefined, `${engine} is not pinned for Windows`)
    assert.equal(unpinnedMessage('mac2', 'win-x64'), 'Retest pins no mac2 build for Windows x64.')
    assert.equal(unpinnedMessage('electron', 'linux-x64'), 'Retest pins no electron build for Linux x64.')
    const keys = pinnedBuilds.map((pin) => `${pin.engine} ${pin.platform}`)
    assert.equal(new Set(keys).size, keys.length, 'one pin per engine and platform')
  })

  test('make the two Electron pins installable from one release, with measured checksums and the notices they carry', () => {
    const expected = {
      'mac-arm64': { url: 'https://github.com/electron/electron/releases/download/v44.5.1/electron-v44.5.1-darwin-arm64.zip', size: 130_259_261, sha256: '1d75703019bb16461ae65f3081d7e6f5c0b11e901d0ccb5c343bcf7bcdd6435c', executable: 'Electron.app/Contents/MacOS/Electron' },
      'win-x64': { url: 'https://github.com/electron/electron/releases/download/v44.5.1/electron-v44.5.1-win32-x64.zip', size: 157_998_329, sha256: '9b382492dcfee91f8f9e92c91f7972550a1b95d2299cac72279dab33a600d7db', executable: 'electron.exe' },
    } as const
    for (const [platform, facts] of Object.entries(expected)) {
      const pin = findPin('electron', platform === 'mac-arm64' ? 'mac-arm64' : 'win-x64')
      assert.ok(pin?.kind === 'archive' && pin.licences.inspected, `Electron has a ${platform} archive pin`)
      assert.equal(pinRefusal(pin), undefined, `Electron for ${platform} can be installed`)
      assert.deepEqual([pin.version, pin.archive.format, pin.archive.url, pin.archive.size, pin.archive.sha256], ['44.5.1', 'zip', facts.url, facts.size, facts.sha256], platform)
      assert.equal(pin.executable.path, facts.executable)
      assert.deepEqual(pin.licences.files.map((file) => file.path), ['LICENSE', 'LICENSES.chromium.html'])
      assert.ok(pin.licences.files.every((file) => file.published), 'Electron carries its own notices')
      assert.equal(installedExecutablePath(join('/cache', 'browsers', 'build-folder'), pin), join('/cache', 'browsers', 'build-folder', 'build', ...facts.executable.split('/')))
    }
    const electronPin = findPin('electron', 'win-x64')
    assert.equal(electronPin?.kind === 'archive' ? electronPin.treeSha256 : undefined, '0a50669f7461801821ab9d01ee2193748d36f45b6235bcfd648ed9a44a175e30', 'the tree checksum read on Windows')
  })

  test("fetch each archive from its publisher's own address, over https", () => {
    for (const pin of pinnedBuilds) {
      if (pin.kind !== 'archive') continue
      const url = new URL(pin.archive.url)
      assert.equal(url.protocol, 'https:', pin.archive.url)
      assert.equal(url.host, 'github.com', pin.archive.url)
      if (pin.archive.checksums !== undefined) assert.equal(new URL(pin.archive.checksums).protocol, 'https:')
      assert.ok(pin.provenance.length > 0, `${describePin(pin)} says where its facts come from`)
    }
  })

  test('hold every checksum as 64 lowercase hex digits, and every licence path inside the build', () => {
    for (const pin of pinnedBuilds) {
      for (const sha256 of sha256sOf(pin)) assert.match(sha256, hex, describePin(pin))
      if (!pin.licences.inspected) continue
      for (const file of pin.licences.files) {
        assert.ok(!file.path.startsWith('/') && !file.path.split('/').includes('..'), file.path)
        assert.ok(file.title.length > 0 && file.licence.length > 0, file.path)
      }
    }
  })

  test('a notice a build is published without refuses the pin by installed file name', () => {
    const electronPin = findPin('electron', 'mac-arm64')
    assert.ok(electronPin?.kind === 'archive' && electronPin.licences.inspected)
    const files = electronPin.licences.files.map((file) => (file.path === 'LICENSE' ? { ...file, published: false } : file))
    const refusal = pinRefusal({ ...electronPin, licences: { inspected: true, files } })
    assert.deepEqual(refusal?.missing.map((file) => file.path), ['LICENSE'])
    assert.match(refusal?.message ?? '', /is published without these licence notices: LICENSE \(Electron's licence\)/)
  })

  test('take the native executors from the executor pin, with the licence files their build step copies', () => {
    for (const engine of ['webdriveragent', 'mac2'] as const) {
      const pin = findPin(engine, 'mac-arm64')
      const native = nativePins.executors[engine]
      assert.ok(pin?.kind === 'source')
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

  test('names an archive build folder after its engine, version and platform', () => {
    const folders = { browsers: '/cache/retest/browsers', executors: '/cache/retest/native-executors' }
    const macPin = findPin('electron', 'mac-arm64')
    const windowsPin = findPin('electron', 'win-x64')
    assert.ok(macPin !== undefined && windowsPin !== undefined)
    assert.equal(buildFolder(folders, macPin), join('/cache/retest/browsers', 'electron-44.5.1-mac-arm64'))
    assert.equal(buildFolder(folders, windowsPin), join('/cache/retest/browsers', 'electron-44.5.1-win-x64'))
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

// Every inspection and doctor builds row reads files only. The global fetch is replaced by one that fails the test,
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

  describe('the record of an installed build', () => {
    test('is read back as written, and one Retest did not write is named unreadable', async () => {
      const { folders } = temporaryCache()
      const pin = standInPin()
      const { folder, record } = await installStandIn(folders, pin)
      assert.deepEqual(await readInstalledRecord(folder), { kind: 'found', record })
      await writeFile(join(folder, recordFile), '{"schemaVersion":1,"engine":"netscape"}')
      const unreadable = await readInstalledRecord(folder)
      assert.equal(unreadable.kind, 'unreadable')
      assert.match(unreadable.kind === 'unreadable' ? unreadable.problem : '', /^it is not a record retest install wrote \(.*engine/)
      await writeFile(join(folder, recordFile), '{not json')
      assert.equal((await readInstalledRecord(folder)).kind, 'unreadable')
      await rm(join(folder, recordFile))
      assert.deepEqual(await readInstalledRecord(folder), { kind: 'missing' })
    })

    test('records the checksum, the pin and each licence file it found', async () => {
      const { folders } = temporaryCache()
      const pin = standInPin({ sha256: sha256Hex('archive') })
      const { folder, record } = await installStandIn(folders, pin, { size: 7, sha256: sha256Hex('archive') })
      const saved: unknown = JSON.parse(await readFile(join(folder, recordFile), 'utf8'))
      assert.deepEqual(saved, record)
      assert.equal(record.archive.sha256, pin.archive.sha256)
      assert.deepEqual([record.engine, record.version, record.platform, record.source], ['electron', '1.0.0', 'mac-arm64', pin.archive.url])
      assert.deepEqual(record.licences, [{ path: 'LICENSE', licence: 'MIT', sha256: pin.licences.inspected ? pin.licences.files[0]?.sha256 : '' }])
      assert.equal(record.tree.sha256, await folderChecksum(join(folder, treeFolder)))
    })
  })

  describe('inspecting the cache', () => {
    test('a pin with no folder is missing', async () => {
      const { folders } = temporaryCache()
      const pin = standInPin()
      assert.deepEqual(await inspectBuild(pin, folders), { pin, folder: buildFolder(folders, pin), state: 'missing', problems: [] })
    })

    test('a build that matches its record is installed, with its executable and checksum', async () => {
      const { folders } = temporaryCache()
      const pin = standInPin({ sha256: sha256Hex('archive') })
      const { folder } = await installStandIn(folders, pin, { size: 7, sha256: sha256Hex('archive') })
      const inspection = await inspectBuild(pin, folders)
      assert.equal(inspection.state, 'installed', inspection.problems.join('\n'))
      assert.equal(inspection.executablePath, join(folder, 'build', 'Stand-in.app/Contents/MacOS/stand-in'))
      assert.equal(inspection.executablePath, installedExecutablePath(folder, pin))
      assert.equal(inspection.sha256, sha256Hex('archive'))
      assert.equal(inspection.installedAt, '2026-10-05T00:00:00.000Z')
      assert.equal((await inspectBuild(pin, folders, { verify: true })).state, 'installed')
    })

    // A problem names a file by its path on disk, written as this system writes it.
    const licencePath = escapePattern(join('build', 'LICENSE'))
    const breaks: [string, (folder: string) => Promise<void>, RegExp, (string | false)?][] = [
      ['a changed executable', (folder) => writeFile(join(folder, 'build/Stand-in.app/Contents/MacOS/stand-in'), '#!/bin/sh\necho changed\n'), /stand-in has SHA-256 [0-9a-f]{64}, not the [0-9a-f]{64} recorded at install\./],
      ['an executable that cannot run', (folder) => chmod(join(folder, 'build/Stand-in.app/Contents/MacOS/stand-in'), 0o644), /stand-in cannot be executed\./, unixOnly('a Windows file has no execute bits to take away')],
      ['a licence file removed', (folder) => rm(join(folder, 'build/LICENSE')), new RegExp(`${licencePath} is missing\\.`)],
      ['a changed licence file', (folder) => writeFile(join(folder, 'build/LICENSE'), 'another licence\n'), new RegExp(`${licencePath} has SHA-256`)],
      ['a pinned file removed', (folder) => rm(join(folder, 'build/protocol.json')), /protocol\.json is missing\./],
      ['no record', (folder) => rm(join(folder, recordFile)), /holds no build\.json, so nothing records what is in it\./],
      ['an unreadable record', (folder) => writeFile(join(folder, recordFile), '[]'), /Its build\.json cannot be read: it is not a record retest install wrote/],
    ]
    for (const [what, damage, problem, skip = false] of breaks) {
      test(`${what} makes the build damaged, and says what`, { skip }, async () => {
        const { folders } = temporaryCache()
        const pin = standInPin({ sha256: sha256Hex('archive') })
        const { folder } = await installStandIn(folders, pin)
        await damage(folder)
        const inspection = await inspectBuild(pin, folders)
        assert.equal(inspection.state, 'damaged')
        assert.match(inspection.problems.join('\n'), problem)
        assert.equal(inspection.executablePath, undefined, 'a damaged build offers no executable')
      })
    }

    test('a build installed from another archive, or recorded without a licence the pin names, is damaged', async () => {
      const { folders } = temporaryCache()
      const installed = standInPin({ sha256: sha256Hex('archive') })
      await installStandIn(folders, installed, { size: 7, sha256: sha256Hex('archive') })
      const repinned = standInPin({ sha256: sha256Hex('another archive') })
      assert.match((await inspectBuild(repinned, folders)).problems.join('\n'), /installed from an archive with SHA-256 [0-9a-f]{64}, not the pinned [0-9a-f]{64}\./)
      const moreLicences = standInPin({ sha256: sha256Hex('archive') }, { licences: { inspected: true, files: [...(installed.licences.inspected ? installed.licences.files : []), { path: 'NOTICE', title: 'a notice added to the pin', licence: 'MIT', published: true }] } })
      assert.match((await inspectBuild(moreLicences, folders)).problems.join('\n'), /Its record lists no NOTICE \(a notice added to the pin\)\./)
      const otherExecutable = standInPin({ sha256: sha256Hex('archive') }, { executable: { path: 'Stand-in.app/Contents/MacOS/stand-in', sha256: sha256Hex('another binary') } })
      assert.match((await inspectBuild(otherExecutable, folders)).problems.join('\n'), /Its record holds the executable with SHA-256 [0-9a-f]{64}, not the pinned [0-9a-f]{64}\./)
    })

    test('a full check reads every file again, and finds a change no pinned file shows', async () => {
      const { folders } = temporaryCache()
      const pin = standInPin({ sha256: sha256Hex('archive') })
      const { folder } = await installStandIn(folders, pin)
      await writeFile(join(folder, 'build/Stand-in.app/Contents/Resources/readme.txt'), 'changed after install\n')
      assert.equal((await inspectBuild(pin, folders)).state, 'installed', 'the quick reading checks only what the pin names')
      const verified = await inspectBuild(pin, folders, { verify: true })
      assert.equal(verified.state, 'damaged')
      assert.match(verified.problems.join('\n'), /Its files read as [0-9a-f]{64}, not the [0-9a-f]{64} recorded at install\./)
    })

    test('something other than a folder where a build belongs is damaged', async () => {
      const { folders } = temporaryCache()
      const pin = standInPin({ sha256: sha256Hex('archive') })
      await mkdir(folders.browsers, { recursive: true })
      await writeFile(buildFolder(folders, pin), 'a file')
      const inspection = await inspectBuild(pin, folders)
      assert.equal(inspection.state, 'damaged')
      assert.match(inspection.problems.join('\n'), /is not a folder\./)
    })

    test('lists every pin of a platform, and no other', async () => {
      const { folders } = temporaryCache()
      const mac = standInPin()
      const linux = standInPin({}, { platform: 'linux-x64' })
      const pins: BuildPin[] = [mac, linux]
      assert.deepEqual((await inspectBuilds('linux-x64', folders, {}, pins)).map((inspection) => [inspection.pin.platform, inspection.state]), [['linux-x64', 'missing']])
    })
  })

  describe('what inspection holds against the pin, not the record', () => {
    test('a folder for a pin retest install refuses is never installed, whatever its record and files say, and offers no executable', async () => {
      const { folders } = temporaryCache()
      // Every file the record names is there as recorded; only the pin has no archive checksum, so no install of
      // Retest's could have put it there.
      const unpinned = standInPin()
      const { folder } = await installStandIn(folders, unpinned)
      for (const verify of [false, true]) {
        const inspection = await inspectBuild(unpinned, folders, { verify })
        assert.equal(inspection.state, 'unverifiable', `verify: ${verify}`)
        assert.equal(inspection.executablePath, undefined)
        assert.equal(inspection.sha256, undefined)
        assert.match(inspection.problems.join('\n'), new RegExp(`^Retest does not install Stand-in 1\\.0\\.0, so nothing in .+ was installed or checked by Retest: No checksum is pinned for the archive`))
      }
      const withoutNotices = standInPin({ sha256: sha256Hex('archive') }, { licences: { inspected: true, files: [{ path: 'LICENSE', title: 'the licence of the stand-in', licence: 'MIT', sha256: sha256Hex(standInLicence), published: false }] } })
      assert.equal((await inspectBuild(withoutNotices, folders)).state, 'unverifiable', 'nor is one published without its notices')
      await rm(join(folder, recordFile))
      assert.equal((await inspectBuild(unpinned, folders)).state, 'unverifiable', 'with or without a record')
    })

    test("the record's tree checksum must be the pin's, and a full check reads the files against the pin", async () => {
      const { folders } = temporaryCache()
      const plain = standInPin({ sha256: sha256Hex('archive') })
      const { folder } = await installStandIn(folders, plain)
      const root = join(folder, treeFolder)
      const pin = standInPin({ sha256: sha256Hex('archive') }, { treeSha256: await folderChecksum(root) })
      assert.equal((await inspectBuild(pin, folders, { verify: true })).state, 'installed')
      // A change the record is rewritten to match: the record agrees with the files, the pin does not.
      await writeFile(join(root, 'Stand-in.app/Contents/Resources/readme.txt'), 'changed after install\n')
      const record: unknown = JSON.parse(await readFile(join(folder, recordFile), 'utf8'))
      assert.ok(typeof record === 'object' && record !== null)
      await writeFile(join(folder, recordFile), JSON.stringify({ ...record, tree: { sha256: await folderChecksum(root) } }))
      const quick = await inspectBuild(pin, folders)
      assert.equal(quick.state, 'damaged')
      assert.match(quick.problems.join('\n'), /Its record holds the tree checksum [0-9a-f]{64}, not the pinned [0-9a-f]{64}\./)
      const verified = await inspectBuild(pin, folders, { verify: true })
      assert.equal(verified.state, 'damaged')
    })

    test('a full check finds a file given a set-id bit and a FIFO put into the build, which the tree checksum passes over', { skip: unixOnly('a Windows file system has no FIFOs or set-id bits') }, async () => {
      const { folders } = temporaryCache()
      const pin = standInPin({ sha256: sha256Hex('archive') })
      const { folder } = await installStandIn(folders, pin)
      const readme = join(folder, 'build/Stand-in.app/Contents/Resources/readme.txt')
      await chmod(readme, 0o4755)
      assert.equal((await lstat(readme)).mode & 0o4000, 0o4000, 'the file system kept the bit')
      const setId = await inspectBuild(pin, folders, { verify: true })
      assert.equal(setId.state, 'damaged')
      assert.deepEqual(setId.problems, ['It holds files that would run as their owner or group: Stand-in.app/Contents/Resources/readme.txt.'])
      await chmod(readme, 0o644)
      assert.equal(spawnSync('/usr/bin/mkfifo', [join(folder, 'build/Stand-in.app/Contents/Resources/pipe')]).status, 0)
      const fifo = await inspectBuild(pin, folders, { verify: true })
      assert.equal(fifo.state, 'damaged')
      assert.deepEqual(fifo.problems, ['It holds entries that are not files, folders or links: Stand-in.app/Contents/Resources/pipe (a FIFO).'])
    })

    test('a FIFO where a licence belongs makes the build damaged at once, without waiting on it', { timeout: 10_000, skip: noFifos }, async () => {
      const { folders } = temporaryCache()
      const pin = standInPin({ sha256: sha256Hex('archive') })
      const { folder } = await installStandIn(folders, pin)
      const licence = join(folder, 'build/LICENSE')
      await rm(licence)
      assert.equal(spawnSync('/usr/bin/mkfifo', [licence]).status, 0)
      const inspection = await inspectBuild(pin, folders)
      assert.equal(inspection.state, 'damaged')
      assert.deepEqual(inspection.problems, [`${licence} is a FIFO, not a file.`])
    })

    test('a link put where a pinned file was is never followed, even to a file with the same bytes', async () => {
      const { folders } = temporaryCache()
      const pin = standInPin({ sha256: sha256Hex('archive') })
      const { folder } = await installStandIn(folders, pin)
      const elsewhere = join(tempFolder('retest-elsewhere-'), 'LICENSE')
      await writeFile(elsewhere, standInLicence)
      const licence = join(folder, 'build/LICENSE')
      await rm(licence)
      await symlink(elsewhere, licence)
      const inspection = await inspectBuild(pin, folders)
      assert.equal(inspection.state, 'damaged')
      assert.deepEqual(inspection.problems, [`${licence} is a link, not a file.`])
    })

    test('a link or an oversized file where the record belongs makes the build damaged, and the link is never followed', async () => {
      const { folders } = temporaryCache()
      const pin = standInPin({ sha256: sha256Hex('archive') })
      const { folder } = await installStandIn(folders, pin)
      const record = join(folder, recordFile)
      // The record the link leads to is the build's own, word for word, so only following it could make the build installed.
      const elsewhere = join(tempFolder('retest-elsewhere-'), recordFile)
      await rename(record, elsewhere)
      await symlink(elsewhere, record)
      const linked = await inspectBuild(pin, folders)
      assert.equal(linked.state, 'damaged')
      assert.deepEqual(linked.problems, ['Its build.json cannot be read: it is a link, not a file.'])
      await rm(record)
      // Still the build's own record, padded past the size of any record Retest writes; refused before it is read.
      await writeFile(record, `${await readFile(elsewhere, 'utf8')}${' '.repeat(1024 * 1024)}`)
      const oversized = await inspectBuild(pin, folders)
      assert.equal(oversized.state, 'damaged')
      assert.match(oversized.problems.join('\n'), /^Its build\.json cannot be read: it is \d+ bytes, more than the 1048576 a record Retest writes may take\.$/)
    })

    test('a FIFO where the record belongs makes the build damaged at once, without waiting on it', { timeout: 10_000, skip: noFifos }, async () => {
      const { folders } = temporaryCache()
      const pin = standInPin({ sha256: sha256Hex('archive') })
      const { folder } = await installStandIn(folders, pin)
      await rm(join(folder, recordFile))
      assert.equal(spawnSync('/usr/bin/mkfifo', [join(folder, recordFile)]).status, 0)
      const inspection = await inspectBuild(pin, folders)
      assert.equal(inspection.state, 'damaged')
      assert.deepEqual(inspection.problems, ['Its build.json cannot be read: it is a FIFO, not a file.'])
    })
  })

  describe('inspecting a native executor build', () => {
    const real = findPin('webdriveragent', 'mac-arm64')
    assert.ok(real?.kind === 'source')
    // The real pin's folder and commit, with licence files of the test's own, since only the real build has the texts.
    const pin: SourcePin = {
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
  })

  describe("doctor's builds rows", () => {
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

  // The row doctor gives a native target, from the executor build recorded in the cache and nothing else. The real pins'
  // folders and commits, with licence files of the test's own, since only a real build has the real texts.
  describe('native doctor checks', () => {
    // An app bundle is a folder; the row checks only that it is there.
    const appPath = join(tempFolder('retest-native-app-'), 'Tasks.app')
    mkdirSync(join(appPath, 'Contents'), { recursive: true })
    const iphone: LoadedNativeTarget = { name: 'ios-simulator', platform: 'ios-simulator', appPath, device: 'iPhone 17', runtime: '26.0' }
    const mac: LoadedNativeTarget = { name: 'macos', platform: 'macos', appPath }

    function standIn(engine: 'webdriveragent' | 'mac2'): SourcePin {
      const real = findPin(engine, 'mac-arm64')
      assert.ok(real?.kind === 'source')
      return { ...real, licences: { inspected: true, files: [{ path: 'licenses/Stand-in-LICENSE.txt', title: 'a licence text', licence: 'BSD-3-Clause', sha256: sha256Hex('licence text\n'), published: true }] } }
    }

    async function writeBuild(folders: { browsers: string; executors: string }, pin: SourcePin): Promise<string> {
      const folder = buildFolder(folders, pin)
      await writeEntries(folder, { 'licenses/Stand-in-LICENSE.txt': 'licence text\n', 'derived/Build/Products/Debug/Runner.app/runner': 'runner', 'derived/Build/Products/runner.xctestrun': 'xctestrun' })
      const products = join(folder, 'derived/Build/Products/Debug')
      const build: ExecutorBuild = {
        schemaVersion: 1,
        executor: pin.engine,
        version: pin.version,
        commit: pin.commit,
        key: 'key',
        xcode: pin.xcode,
        sdk: 'macosx26.5',
        architecture: 'arm64',
        origin: 'built',
        derivedDataPath: join(folder, 'derived'),
        xctestrun: join(folder, 'derived/Build/Products/runner.xctestrun'),
        products,
        productsSha256: await folderChecksum(products),
        xctestrunSha256: sha256Hex('xctestrun'),
        recordedAt: '2026-10-03T19:01:55.011Z',
        licenses: [{ path: join(folder, 'licenses/Stand-in-LICENSE.txt'), spdx: 'BSD-3-Clause', sha256: sha256Hex('licence text\n') }],
        notices: [],
      }
      await writeFile(join(folder, 'build.json'), JSON.stringify(build))
      return folder
    }

    describe("doctor's row for a native target", () => {
      test('names the executor built in the cache and the app, says it starts nothing, and names a damaged one with its fix', async () => {
        const { home, folders } = temporaryCache()
        const pin = standIn('mac2')
        const options = { platform: 'mac-arm64' as const, pins: [pin] }
        const request = { app: 'desk', subject: "{ platform: 'macos' }", target: mac, env: homeEnvironment(home) }
        assert.deepEqual(await checkNativeTarget(request, options), { group: 'desk', subject: "{ platform: 'macos' }", ok: false, text: "WebDriverAgentMac (appium-mac2-driver) 4.3.6 is not built in Retest's cache", fix: 'Run npx retest install mac2 to build it from its pinned commit; otherwise the first run builds it.' })
        const folder = await writeBuild(folders, pin)
        const products = await folderChecksum(join(folder, 'derived/Build/Products/Debug'))
        assert.deepEqual(await checkNativeTarget(request, options), { group: 'desk', subject: "{ platform: 'macos' }", ok: true, text: `WebDriverAgentMac (appium-mac2-driver) 4.3.6 built in Retest's cache · products sha256 ${products.slice(0, 12)}, and the app is there; doctor starts neither`, detail: folder })
        const elsewhere = join(tempFolder('retest-native-app-'), 'Gone.app')
        assert.deepEqual(await checkNativeTarget({ ...request, target: { ...mac, appPath: elsewhere } }, options), { group: 'desk', subject: "{ platform: 'macos' }", ok: false, text: `No app at ${elsewhere}, the path appPath gives.`, fix: 'Build the app there, or change the path.' })
        await rm(join(folder, 'licenses/Stand-in-LICENSE.txt'))
        assert.deepEqual(await checkNativeTarget(request, options), { group: 'desk', subject: "{ platform: 'macos' }", ok: false, text: `WebDriverAgentMac (appium-mac2-driver) 4.3.6 in ${folder} does not match its record: ${join(folder, 'licenses/Stand-in-LICENSE.txt')} is missing.`, fix: `Remove ${folder} and run npx retest install mac2 again; a macOS runner built again needs its permissions granted again.` })
      })

      test('reads WebDriverAgent for an iOS simulator app, and says why there is nothing to read without a cache or a pin', async () => {
        const { home, folders } = temporaryCache()
        const pin = standIn('webdriveragent')
        const request = { app: 'phone', subject: 'phone', target: iphone, env: homeEnvironment(home) }
        const folder = await writeBuild(folders, pin)
        const row = await checkNativeTarget(request, { platform: 'mac-arm64', pins: [pin] })
        assert.equal(row.ok, true)
        assert.equal(row.detail, folder)
        assert.match(row.text, /^WebDriverAgent 16\.13\.6 built in Retest's cache/)
        assert.deepEqual(await checkNativeTarget({ ...request, env: {} }, { platform: 'mac-arm64', pins: [pin] }), { group: 'phone', subject: 'phone', ok: false, text: `${cacheVariable()} is not set to an absolute folder, so Retest has no cache to read the WebDriverAgent 16.13.6 build from.` })
        assert.deepEqual(await checkNativeTarget(request, { platform: 'linux-x64', pins: [pin] }), { group: 'phone', subject: 'phone', ok: false, text: 'Retest builds the webdriveragent executor only on macOS arm64, and this machine is Linux x64, so the target ios-simulator of the app phone cannot start.' })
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

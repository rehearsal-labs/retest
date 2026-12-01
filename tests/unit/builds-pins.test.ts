import type { BuildEngine, BuildPin } from '../../src/cli/install/builds.ts'
import assert from 'node:assert/strict'
import { basename, join } from 'node:path'
import { describe, test } from 'node:test'
import { buildEngines, buildFolder, buildPlatform, cacheFolders, cacheVariable, describePin, describePlatform, environmentVariable, findPin, installedExecutablePath, pinnedBuilds, pinRefusal, unpinnedMessage } from '../../src/cli/install/builds.ts'
import { nativePins, pinKey } from '../../src/native/executors.ts'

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

// The browsers are Playwright's, which its installer installs; Retest pins Electron and the two native executors.
describe('the pinned builds', () => {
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
    const electron = findPin('electron', 'win-x64')
    assert.equal(electron?.kind === 'archive' ? electron.treeSha256 : undefined, '0a50669f7461801821ab9d01ee2193748d36f45b6235bcfd648ed9a44a175e30', 'the tree checksum read on Windows')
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
    const electron = findPin('electron', 'mac-arm64')
    assert.ok(electron?.kind === 'archive' && electron.licences.inspected)
    const files = electron.licences.files.map((file) => (file.path === 'LICENSE' ? { ...file, published: false } : file))
    const refusal = pinRefusal({ ...electron, licences: { inspected: true, files } })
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
    const electron = findPin('electron', 'mac-arm64')
    const windows = findPin('electron', 'win-x64')
    assert.ok(electron !== undefined && windows !== undefined)
    assert.equal(buildFolder(folders, electron), join('/cache/retest/browsers', 'electron-44.5.1-mac-arm64'))
    assert.equal(buildFolder(folders, windows), join('/cache/retest/browsers', 'electron-44.5.1-win-x64'))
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

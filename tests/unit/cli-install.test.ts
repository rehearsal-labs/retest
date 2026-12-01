import type { Server } from 'node:http'
import type { TestContext } from 'node:test'
import type { BuildInspection, PinnedLicences } from '../../src/cli/install/builds.ts'
import assert from 'node:assert/strict'
import { existsSync, readdirSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { after, afterEach, before, beforeEach, describe, test } from 'node:test'
import { buildFolder, buildPlatform, cacheFolders, cacheVariable, findPin } from '../../src/cli/install/builds.ts'
import { describeBrowserInstall, installerOf } from '../../src/cli/install/browser-install.ts'
import { describeResult } from '../../src/cli/install/report.ts'
import { createStyle } from '../../src/reporters/style.ts'
import { tempFolder } from '../support/temp-folder.ts'
import { unpinnedBuilds } from '../support/unpinned-host.ts'
import { homeEnvironment, listeningPort } from './builds-fixtures.ts'
import { fakeCli } from './cli-fixtures.ts'

// `retest install` through the command line with a home folder of its own. Real downloads never happen here: the
// global fetch fails the test unless a case points the mirror at the stand-in server on this machine.
const cwd = tempFolder('retest-install-cwd-')
let fetches = 0
let allowFetch = false
const realFetch = globalThis.fetch
beforeEach(() => {
  fetches = 0
  allowFetch = false
  globalThis.fetch = async (input, init) => {
    fetches += 1
    if (!allowFetch) throw new Error('this case must not touch the network')
    return realFetch(input, init)
  }
})
afterEach(() => {
  globalThis.fetch = realFetch
})

const requests: string[] = []
let server: Server
let mirror = ''
before(async () => {
  server = createServer((request, response) => {
    requests.push(request.url ?? '')
    response.setHeader('content-length', '11')
    response.end('not a build')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  mirror = `http://127.0.0.1:${listeningPort(server)}`
})
after(async () => {
  server.closeAllConnections()
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

async function install(args: string[], env: Record<string, string> = homeEnvironment(tempFolder('retest-install-home-')), signal?: AbortSignal) {
  const fake = fakeCli({ cwd, env, ...(signal === undefined ? {} : { signal }) })
  const code = await fake.cli(['install', ...args])
  return { code, stdout: fake.stdout.text, stderr: fake.stderr.text }
}

// The pins differ by machine; the cases that read the macOS arm64 pins are skipped by name elsewhere.
function onMac(t: TestContext): boolean {
  if (buildPlatform() === 'mac-arm64') return true
  t.skip(`unverified here: these cases read the macOS arm64 pins, and this machine is ${process.platform} ${process.arch}`)
  return false
}

describe('retest install', () => {
  test('documents its engines, the cache, and the mirror variable', async () => {
    const fake = fakeCli({ cwd })
    assert.equal(await fake.cli(['help', 'install']), 0)
    const help = fake.stdout.text
    assert.match(help, /^Usage\n {2}retest install \[engine\.\.\.\] \| --list \[options\]\n/)
    assert.match(help, /Installs each browser named, chromium, firefox, webkit, chrome or msedge, with the installer of Playwright 1\.65\.1,\nthe release Retest drives, where that installer puts it\. With no engine named, installs chromium\./)
    assert.match(help, /Engines: chromium, firefox, webkit, chrome, msedge, electron, webdriveragent, mac2, media, supervisor\./)
    assert.match(help, /--with-deps +With a browser, install the system libraries it needs too/)
    assert.match(help, /RETEST_DOWNLOAD_MIRROR names a mirror/)
    assert.match(help, /run, doctor and --list never download/)
    const general = fakeCli({ cwd })
    await general.cli(['--help'])
    assert.match(general.stdout.text, /\n {2}install \[engine\.\.\.\] +Install the browsers and pinned builds a run needs, or list what this machine holds\n/)
  })

  test('names the engines it knows, and keeps --with-deps to a browser and --verify and --json to --list', { skip: unpinnedBuilds }, async () => {
    const typo = await install(['firefx'])
    assert.equal(typo.code, 2)
    assert.match(typo.stderr, /Unknown engine firefx\. Did you mean firefox\?/)
    const unknown = await install(['safari'])
    assert.match(unknown.stderr, /Unknown engine safari\. The engines are chromium, firefox, webkit, chrome, msedge, electron, webdriveragent, mac2, media and supervisor\./)
    assert.match((await install(['electron', '--json'])).stderr, /--verify and --json go with --list\./)
    assert.match((await install(['--list', 'electron'])).stderr, /--list takes no engines, received electron\./)
    assert.match((await install(['electron', '--with-deps'])).stderr, /--with-deps goes with a browser to install\./)
    assert.match((await install(['--list', '--with-deps'])).stderr, /--with-deps goes with a browser to install\./)
    assert.equal(fetches, 0)
  })

  test("says how a browser's install through Playwright's installer ended, in the columns of the others", () => {
    const style = createStyle(false)
    assert.equal(describeBrowserInstall('firefox', { ok: true }, style, 17), "  ✓ firefox          Playwright's Firefox, from Playwright 1.65.1's installer, installed\n")
    assert.equal(describeBrowserInstall('msedge', { ok: true }, style, 17), "  ✓ msedge           Microsoft Edge, from Playwright 1.65.1's installer, installed\n")
    assert.equal(describeBrowserInstall('chrome', { ok: false, message: "Playwright's installer exited with code 1: ERROR: Failed to install chrome", stopped: false }, style, 17), "  ✗ chrome           Playwright's installer exited with code 1: ERROR: Failed to install chrome\n")
  })

  // A machine with no pins is refused for that before its cache folder is looked for.
  test('refuses a HOME, or on Windows a LOCALAPPDATA, that is not an absolute folder, which leaves no cache folder', { skip: unpinnedBuilds }, async () => {
    const homeless = await install(['--list'], {})
    assert.equal(homeless.code, 2)
    assert.match(homeless.stderr, new RegExp(`${cacheVariable()} is not set to an absolute folder, so Retest has no cache folder to install into or read\\.`))
    assert.equal(fetches, 0)
  })

  test('lists every pin for this machine and what the cache holds, downloading nothing', async (t) => {
    if (!onMac(t)) return
    const home = tempFolder('retest-install-home-')
    const listed = await install(['--list'], { ...homeEnvironment(home), NO_COLOR: '1' })
    assert.equal(listed.code, 0, listed.stderr)
    const lines = listed.stdout.split('\n').map((line) => line.trim().replaceAll(/ {2,}/g, ' | '))
    assert.ok(lines.includes(`Pinned builds for macOS arm64, in ${join(home, 'Library/Caches/retest')}`), listed.stdout)
    assert.ok(lines.includes('electron | Electron 44.5.1 | - not installed · npx retest install electron'), listed.stdout)
    assert.ok(lines.includes('MIT and BSD, notices kept with the build'), listed.stdout)
    assert.doesNotMatch(listed.stdout, /Licence licenses\/|SHA-256|Source https:|Patches https:|chromium|firefox|webkit/)
    for (const line of [
      'webdriveragent | WebDriverAgent 16.13.6 | - not installed · npx retest install webdriveragent',
      'mac2 | WebDriverAgentMac (appium-mac2-driver) 4.3.6 | - not installed · npx retest install mac2',
    ]) assert.ok(lines.includes(line), `${line}:\n${listed.stdout}`)
    assert.ok(lines.includes('Nothing was downloaded.'))
    assert.equal(fetches, 0)
    assert.equal(existsSync(join(home, 'Library')), false, 'listing makes no folder')
  })

  test('lists as JSON, with each pin, its state and how it is installed or why not', async (t) => {
    if (!onMac(t)) return
    const listed = await install(['--list', '--json'])
    assert.equal(listed.code, 0)
    const document = JSON.parse(listed.stdout) as { schemaVersion: number; platform: string; builds: { engine: string; state: string; pinnedSha256: string | null; licences?: PinnedLicences; install: { command?: string; refused?: string; missingNotices?: string[] } }[] }
    assert.equal(document.schemaVersion, 1)
    assert.equal(document.platform, 'mac-arm64')
    assert.deepEqual(document.builds.map((build) => [build.engine, build.state]), [['electron', 'missing'], ['webdriveragent', 'missing'], ['mac2', 'missing'], ['media', 'missing']])
    const byEngine = new Map(document.builds.map((build) => [build.engine, build]))
    assert.deepEqual(byEngine.get('electron')?.install, { command: 'npx retest install electron' })
    assert.equal(byEngine.get('electron')?.pinnedSha256, '1d75703019bb16461ae65f3081d7e6f5c0b11e901d0ccb5c343bcf7bcdd6435c')
    const electron = findPin('electron', 'mac-arm64')
    assert.ok(electron?.kind === 'archive' && electron.licences.inspected)
    assert.deepEqual(byEngine.get('electron')?.licences, electron.licences)
    assert.equal(fetches, 0)
  })

  test('marks a build folder that holds no record as not matching, and exits 2', async (t) => {
    if (!onMac(t)) return
    const home = tempFolder('retest-install-home-')
    const folders = cacheFolders(homeEnvironment(home))
    const pin = findPin('electron', 'mac-arm64')
    assert.ok(folders !== undefined && pin !== undefined)
    await mkdir(buildFolder(folders, pin), { recursive: true })
    const listed = await install(['--list'], { ...homeEnvironment(home), NO_COLOR: '1' })
    assert.equal(listed.code, 2)
    assert.match(listed.stdout, /electron +Electron 44\.5\.1 +✗ not as recorded in .+electron-44\.5\.1-mac-arm64\n +.+ holds no build\.json, so nothing records what is in it\.\n +Remove the folder and run npx retest install electron again\./)
    assert.match(listed.stdout, /One build does not match its record\./)
    const refused = await install(['electron'], { ...homeEnvironment(home), NO_COLOR: '1' })
    assert.equal(refused.code, 2)
    assert.match(refused.stdout, /✗ electron +Electron 44\.5\.1 is in .+, but not as recorded: .+ Remove .+ and run the install again\./)
    assert.equal(fetches, 0)
  })

  test('downloads Electron from a mirror only when asked, and stops at a size that is not the pinned one', async (t) => {
    if (!onMac(t)) return
    allowFetch = true
    const home = tempFolder('retest-install-home-')
    const before = requests.length
    const result = await install(['electron'], { ...homeEnvironment(home), NO_COLOR: '1', RETEST_DOWNLOAD_MIRROR: mirror })
    assert.equal(result.code, 2)
    assert.deepEqual(requests.slice(before), ['/github.com/electron/electron/releases/download/v44.5.1/electron-v44.5.1-darwin-arm64.zip'])
    assert.ok(result.stdout.includes(`  Downloading Electron 44.5.1 for macOS arm64 from ${mirror}/github.com/electron/electron/releases/download/v44.5.1/electron-v44.5.1-darwin-arm64.zip (124.2 MiB)\n`), result.stdout)
    assert.ok(result.stdout.includes(`✗ electron         127.0.0.1:${new URL(mirror).port} offers 11 bytes, and the pinned archive is 130259261 bytes. Nothing was installed.`), result.stdout)
    const browsers = join(home, 'Library/Caches/retest/browsers')
    assert.deepEqual(readdirSync(join(browsers, 'downloads')), [], 'no partial archive is left')
    assert.deepEqual(readdirSync(browsers).sort(), ['downloads'])
  })

  test('rejects a hand-written cache record that disagrees with the archive pin, and exits 2', async (t) => {
    if (!onMac(t)) return
    const home = tempFolder('retest-install-home-')
    const folders = cacheFolders(homeEnvironment(home))
    const pin = findPin('electron', 'mac-arm64')
    assert.ok(folders !== undefined && pin?.kind === 'archive')
    const folder = buildFolder(folders, pin)
    // A hand-written record that claims everything, as the review's hand-filled cache did.
    await mkdir(join(folder, 'build'), { recursive: true })
    await writeFile(join(folder, 'build.json'), JSON.stringify({ schemaVersion: 1, engine: 'electron', version: pin.version, platform: 'mac-arm64', source: pin.archive.url, fetchedFrom: 'hand', archive: { size: 1, sha256: 'not-an-archive' }, executable: { path: pin.executable.path, sha256: pin.executable.sha256 }, files: [], licences: [], tree: { sha256: 'x' }, installedAt: '2026-10-05T00:00:00.000Z', installedBy: 'hand' }))
    for (const args of [['--list'], ['--list', '--verify']]) {
      const listed = await install(args, { ...homeEnvironment(home), NO_COLOR: '1' })
      assert.equal(listed.code, 2, args.join(' '))
      const lines = listed.stdout.split('\n').map((line) => line.trim().replaceAll(/ {2,}/g, ' | '))
      assert.ok(lines.includes(`electron | Electron 44.5.1 | ✗ not as recorded in ${folder}`), listed.stdout)
      assert.ok(lines.includes('Remove the folder and run npx retest install electron again.'), listed.stdout)
      assert.ok(lines.includes(`It was installed from an archive with SHA-256 not-an-archive, not the pinned ${pin.archive.sha256}.`), listed.stdout)
      assert.ok(lines.includes('One build does not match its record.'), listed.stdout)
      assert.ok(!/electron .*✓/.test(listed.stdout), 'it is never listed as installed')
    }
    const document = JSON.parse((await install(['--list', '--json'], homeEnvironment(home))).stdout) as { builds: { engine: string; state: string; executablePath?: string }[] }
    const electron = document.builds.find((build) => build.engine === 'electron')
    assert.deepEqual([electron?.state, electron?.executablePath], ['damaged', undefined])
    assert.equal(fetches, 0)
  })

  test('refuses a mirror with a query or a fragment by name, before anything is fetched, and never prints it back', { skip: unpinnedBuilds }, async () => {
    for (const [given, named] of [['https://mirror.example.com/?token=mirror-secret', 'a query'], ['https://mirror.example.com/builds#mirror-secret', 'a fragment'], ['https://mirror.example.com/?', 'a query']] as const) {
      const result = await install(['electron'], { ...homeEnvironment(tempFolder('retest-install-home-')), RETEST_DOWNLOAD_MIRROR: given })
      assert.equal(result.code, 2, given)
      assert.match(result.stderr, new RegExp(`^error: RETEST_DOWNLOAD_MIRROR carries ${named}, which Retest neither sends to a mirror nor records\\. Give the mirror's address without it\\.`), given)
      assert.ok(!result.stderr.includes('mirror-secret') && !result.stdout.includes('mirror-secret'), 'the mirror is not printed back')
    }
    assert.equal(fetches, 0)
  })

  test('refuses a mirror that is not https or this machine, before anything is fetched', { skip: unpinnedBuilds }, async () => {
    for (const given of ['http://mirror.example.com', 'ftp://127.0.0.1', 'https://user:password@mirror.example.com', 'not an address']) {
      const result = await install(['electron'], { ...homeEnvironment(tempFolder('retest-install-home-')), RETEST_DOWNLOAD_MIRROR: given })
      assert.equal(result.code, 2, given)
      assert.match(result.stderr, /^error: RETEST_DOWNLOAD_MIRROR/, given)
      assert.ok(!result.stderr.includes('password'), 'the mirror is not printed back with its credentials')
    }
    assert.equal(fetches, 0)
  })

  test('says how a target runs the Electron build it installed', () => {
    const style = createStyle(false)
    const installed = (engine: 'electron'): string => {
      const pin = findPin(engine, 'mac-arm64')
      assert.ok(pin?.kind === 'archive')
      const inspection: BuildInspection = { pin, folder: `/cache/${engine}`, state: 'installed', problems: [], executablePath: `/cache/${engine}/build/${pin.executable.path}`, sha256: 'a'.repeat(64) }
      return describeResult(engine, { ok: true, action: 'installed', inspection }, style).trimEnd().split('\n').at(-1)?.trim() ?? ''
    }
    assert.equal(installed('electron'), 'An electron() target runs it once its executablePath names this path.')
  })

  test('exits as interrupted when stopped before it starts', { skip: unpinnedBuilds }, async () => {
    const controller = new AbortController()
    controller.abort()
    const result = await install(['electron'], homeEnvironment(tempFolder('retest-install-home-')), controller.signal)
    assert.equal(result.code, 130)
    assert.equal(fetches, 0)
  })
})

describe("Playwright's installer", () => {
  test('is the command of the playwright package at the release Retest drives, and another release is refused by name', () => {
    const manifest = '/app/node_modules/playwright/package.json'
    assert.equal(installerOf(manifest, { version: '1.65.1', bin: { playwright: 'cli.js' } }), join('/app/node_modules/playwright', 'cli.js'))
    assert.throws(() => installerOf(manifest, { version: '1.64.0', bin: { playwright: 'cli.js' } }), {
      message: `${manifest} is the playwright package at release 1.64.0, and Retest drives release 1.65.1, whose browsers another release's installer does not install`,
    })
    assert.throws(() => installerOf(manifest, { bin: { playwright: 'cli.js' } }), /at no release it names/)
  })
})

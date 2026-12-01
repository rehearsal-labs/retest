import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { ArchivePin, CacheFolders } from '../../src/browser/builds.ts'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { chmod, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { buildFolder, buildPlatform, cacheFolders, describePin, findPin, inspectBuild, installedExecutablePath, readInstalledRecord } from '../../src/browser/builds.ts'
import { archivePath, installArchive, installLockPath } from '../../src/cli/install/install-archive.ts'
import { takeInstallLock } from '../../src/cli/install/lock.ts'
import { systemUnpackTools, unpackArchive } from '../../src/cli/install/unpack.ts'
import { sha256Hex } from '../../src/shared/sha256.ts'
import { isArray, isPlainObject } from '../../src/protocol/schema.ts'
import { tempFolder } from '../support/temp-folder.ts'
import { repositoryRoot, runCli, writeFiles, writeProject } from './cli-harness.ts'

// No unpack here leaves anything behind for it to report.
function noReport(line: string): void {
  assert.fail(`The unpack reported: ${line}`)
}

// `retest install` against a stand-in archive server this test runs on 127.0.0.1: the Electron 44.5.1 archive from its
// proof cache, and small stand-in builds made here. Publisher archives are local fixtures; nothing is fetched from a
// publisher. The checks unpack with the system's own ditto, so they run on macOS arm64 and are skipped by name
// elsewhere. Their Windows twins, further down, unpack with Windows' own tar.exe and run on Windows x64.

const electronArchive = process.env['RETEST_TEST_ELECTRON_ARCHIVE'] ?? join(homedir(), 'Library/Caches/retest-proofs/electron/44.5.1/electron-v44.5.1-darwin-arm64.zip')
const electronRoute = '/github.com/electron/electron/releases/download/v44.5.1/electron-v44.5.1-darwin-arm64.zip'
const unverified = buildPlatform() === 'mac-arm64' ? false : `unverified: the install checks unpack with macOS's ditto, and this machine is ${process.platform} ${process.arch}`

type Route = (request: IncomingMessage, response: ServerResponse) => void
const routes = new Map<string, Route>()
const requests: string[] = []
// Mount points and stand-in images belong to this worker, so earlier files' folders cannot satisfy or fail cleanup.
const inheritedTmpdir = process.env['TMPDIR']
const ownedTemporaryRoot = tempFolder('retest-install-tmp-')
process.env['TMPDIR'] = ownedTemporaryRoot
after(() => {
  if (inheritedTmpdir === undefined) delete process.env['TMPDIR']
  else process.env['TMPDIR'] = inheritedTmpdir
})
let server: Server
let mirror = ''

before(async () => {
  server = createServer((request, response) => {
    requests.push(request.url ?? '')
    const route = routes.get(request.url ?? '')
    if (route === undefined) {
      response.statusCode = 404
      response.end()
      return
    }
    route(request, response)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  mirror = `http://127.0.0.1:${listeningPort(server)}`
})
after(async () => {
  server.closeAllConnections()
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

function serveFile(route: string, path: string): void {
  routes.set(route, (_request, response) => {
    response.setHeader('content-length', String(statSync(path).size))
    createReadStream(path).pipe(response)
  })
}

function requestsSince(start: number): string[] {
  return requests.slice(start)
}

function lines(text: string): string[] {
  return text.split('\n').map((line) => line.trim().replaceAll(/ {2,}/g, ' | '))
}

describe('installing the pinned Electron from a stand-in mirror', { skip: unverified }, () => {
  const pin = findPin('electron', 'mac-arm64')
  assert.ok(pin?.kind === 'archive')
  const home = tempFolder('retest-install-home-')
  const folders = cacheFolders({ HOME: home }) ?? assert.fail('a cache under the test home')
  const env = { HOME: home, NO_COLOR: '1', RETEST_DOWNLOAD_MIRROR: '' }
  const executable = installedExecutablePath(buildFolder(folders, pin), pin)

  before(() => {
    assert.ok(existsSync(electronArchive), `The Electron 44.5.1 archive is not at ${electronArchive}. Set RETEST_TEST_ELECTRON_ARCHIVE to it.`)
    serveFile(electronRoute, electronArchive)
    env.RETEST_DOWNLOAD_MIRROR = mirror
  })

  test('downloads it once asked, checks its size and SHA-256, unpacks it, checks its notices and records it', async (t) => {
    const start = requests.length
    const installed = await runCli(t, ['install', 'electron'], { env })
    assert.equal(installed.exit.code, 0, `${installed.stdout}\n${installed.stderr}`)
    assert.deepEqual(requestsSince(start), [electronRoute])
    const printed = lines(installed.stdout)
    assert.ok(printed.includes(`Downloading Electron 44.5.1 for macOS arm64 from ${mirror}${electronRoute} (124.2 MiB)`), installed.stdout)
    assert.ok(printed.includes('Verified: 130259261 bytes, SHA-256 1d75703019bb16461ae65f3081d7e6f5c0b11e901d0ccb5c343bcf7bcdd6435c'), installed.stdout)
    assert.ok(printed.includes('✓ electron | Electron 44.5.1 installed'), installed.stdout)
    assert.ok(printed.includes(executable), installed.stdout)
    assert.ok(printed.includes('archive SHA-256 1d75703019bb16461ae65f3081d7e6f5c0b11e901d0ccb5c343bcf7bcdd6435c'), installed.stdout)
    const reading = await readInstalledRecord(buildFolder(folders, pin))
    assert.ok(reading.kind === 'found', 'the record is one retest install wrote')
    const { record } = reading
    assert.deepEqual(record.archive, { size: 130_259_261, sha256: pin.archive.sha256 })
    assert.equal(record.fetchedFrom, `${mirror}${electronRoute}`)
    assert.equal(record.source, pin.archive.url)
    assert.equal(record.tree.sha256, pin.treeSha256, 'the unpacked build reads as the one the Electron proof unpacked')
    assert.deepEqual(record.executable, { path: 'Electron.app/Contents/MacOS/Electron', sha256: 'ca7e3290800255f5018160cff99cf6ecc58eae299c66148de1374a70e2715c83' })
    assert.deepEqual(record.licences.map((licence) => [licence.path, licence.sha256]), [['LICENSE', '5154e165bd6c2cc0cfbcd8916498c7abab0497923bafcd5cb07673fe8480087d'], ['LICENSES.chromium.html', 'a62dabd1c6ef1327365b2a3fdffb806222684a746dcb8f4afd1c1f690eba5535']])
    assert.deepEqual(readdirSync(join(folders.browsers, 'downloads')), [], 'the archive is deleted once the build is recorded')
    assert.deepEqual(readdirSync(folders.browsers).sort(), ['downloads', 'electron-44.5.1-mac-arm64'], 'no staging folder is left')
    assert.deepEqual(lockState(installLockPath(folders, pin)), { generation: 1, released: true }, 'the install took the lock in the cache\'s locks folder and let it go')
    const lock = await takeInstallLock(installLockPath(folders, pin))
    assert.ok(lock.ok, 'the install lock was let go')
    await lock.release()
    assert.equal(statSync(executable).mode & 0o111, 0o111, 'the binary keeps its execute bits')
  })

  test('lists it as installed, verifies every file against its record, and leaves it alone when asked again', async (t) => {
    const listed = await runCli(t, ['install', '--list', '--json'], { env })
    assert.equal(listed.exit.code, 0, listed.stderr)
    const document = JSON.parse(listed.stdout) as { builds: { engine: string; state: string; sha256?: string; executablePath?: string }[] }
    const electron = document.builds.find((build) => build.engine === 'electron')
    assert.deepEqual([electron?.state, electron?.sha256, electron?.executablePath], ['installed', pin.archive.sha256, executable])
    const verified = await runCli(t, ['install', '--list', '--verify'], { env })
    assert.equal(verified.exit.code, 0, verified.stdout)
    assert.ok(lines(verified.stdout).some((line) => line.startsWith('electron | Electron 44.5.1 | ✓ installed · archive SHA-256 1d75703019bb')), verified.stdout)
    const start = requests.length
    const again = await runCli(t, ['install', 'electron'], { env })
    assert.equal(again.exit.code, 0)
    assert.ok(lines(again.stdout).includes('✓ electron | Electron 44.5.1 was already installed'), again.stdout)
    assert.deepEqual(requestsSince(start), [], 'nothing is fetched for a build installed as recorded')
  })

  test('shows doctor the installed build an electron() target runs, and nothing is fetched', async (t) => {
    const root = await writeProject(t, {})
    await writeFiles(root, {
      'retest.config.ts': `import { defineConfig, electron } from '@rehearsal-labs/retest'\n\nexport default defineConfig({ apps: { desk: electron({ executablePath: ${JSON.stringify(executable)}, appPath: ${JSON.stringify(join(repositoryRoot, 'fixtures/electron'))} }) } })\n`,
    })
    const start = requests.length
    const doctor = await runCli(t, ['doctor'], { cwd: root, env })
    assert.equal(doctor.exit.code, 0, `${doctor.stdout}\n${doctor.stderr}`)
    const printed = lines(doctor.stdout)
    assert.ok(printed.includes(`desk | electron({ ... }) | ✓ Electron 44.5.1 and the app found; a run starts the app | ${executable}`), doctor.stdout)
    assert.ok(printed.includes(`builds | electron | ✓ Electron 44.5.1, installed by Retest · sha256 1d75703019bb; licence notices present and verified | ${executable}`), doctor.stdout)
    assert.deepEqual(requestsSince(start), [])
  })

  test('finds a notice removed after the install, in the list, in doctor and in the install, and fetches nothing', async (t) => {
    const folder = buildFolder(folders, pin)
    await rm(join(folder, 'build', 'LICENSES.chromium.html'))
    const start = requests.length
    const listed = await runCli(t, ['install', '--list'], { env })
    assert.equal(listed.exit.code, 2)
    assert.match(listed.stdout, new RegExp(`electron +Electron 44\\.5\\.1 +✗ not as recorded in ${folder.replaceAll('.', '\\.')}\\n +${join(folder, 'build', 'LICENSES').replaceAll('.', '\\.')}\\.chromium\\.html is missing\\.`))
    const root = await writeProject(t, {})
    await writeFiles(root, { 'retest.config.ts': `import { defineConfig, electron } from '@rehearsal-labs/retest'\n\nexport default defineConfig({ apps: { desk: electron({ executablePath: ${JSON.stringify(executable)}, appPath: ${JSON.stringify(join(repositoryRoot, 'fixtures/electron'))} }) } })\n` })
    const doctor = await runCli(t, ['doctor'], { cwd: root, env })
    assert.equal(doctor.exit.code, 2)
    assert.match(doctor.stdout, /builds +electron +✗ Electron 44\.5\.1 in .+ does not match its record: .+LICENSES\.chromium\.html is missing\.\n +Remove .+electron-44\.5\.1-mac-arm64 and run npx retest install electron again\./)
    const install = await runCli(t, ['install', 'electron'], { env })
    assert.equal(install.exit.code, 2)
    assert.match(install.stdout, /✗ electron +Electron 44\.5\.1 is in .+, but not as recorded: .+LICENSES\.chromium\.html is missing\. Remove .+ and run the install again\./)
    assert.deepEqual(requestsSince(start), [])
  })
})

// Real publisher archives are explicit local fixtures. This suite never fetches a publisher and never supplies
// substitute bytes. Use the existing proof cache, or name another local fixture folder with RETEST_TEST_BROWSER_ARCHIVES.
const browserArchives = process.env['RETEST_TEST_BROWSER_ARCHIVES'] ?? join(homedir(), 'Library/Caches/retest-proofs/downloads')

describe('installing stand-in builds through the install itself', { skip: unverified }, () => {
  const executableText = '#!/bin/sh\necho "stand-in build ran"\n'
  const licenceText = 'Stand-in licence: anyone may use this.\n'

  function pinOf(archive: { url: string; sha256: string; size: number }, overrides: Partial<ArchivePin> = {}): ArchivePin {
    return {
      kind: 'archive',
      engine: 'electron',
      title: 'Stand-in',
      version: '2.0.0',
      platform: 'mac-arm64',
      archive: { format: 'zip', url: archive.url, sha256: archive.sha256, size: archive.size },
      executable: { path: 'Stand-in.app/Contents/MacOS/stand-in', sha256: sha256Hex(executableText) },
      files: [],
      licences: { inspected: true, files: [{ path: 'LICENSE', title: 'the licence of the stand-in', licence: 'MIT', sha256: sha256Hex(licenceText), published: true }] },
      provenance: 'made by the test',
      ...overrides,
    }
  }

  // Packs a folder the way a publisher's zip holds a build: its contents at the root, links kept as links.
  async function zipOf(name: string, entries: Readonly<Record<string, string | { link: string } | { text: string; mode: number }>>): Promise<{ route: string; url: string; path: string; sha256: string; size: number }> {
    const folder = tempFolder(`retest-stand-in-${name}-`)
    const source = join(folder, 'source')
    for (const [path, entry] of Object.entries(entries)) {
      const target = join(source, path)
      await mkdir(dirname(target), { recursive: true })
      if (typeof entry === 'string') await writeFile(target, entry)
      else if ('link' in entry) await symlink(entry.link, target)
      else {
        await writeFile(target, entry.text)
        await chmod(target, entry.mode)
      }
    }
    const path = join(folder, `${name}.zip`)
    execFileSync('/usr/bin/zip', ['-q', '-r', '-y', path, '.'], { cwd: source })
    const bytes = readFileSync(path)
    const route = `/example.invalid/${name}.zip`
    serveFile(route, path)
    return { route, url: `https://example.invalid/${name}.zip`, path, sha256: sha256Hex(bytes), size: bytes.length }
  }

  const goodBuild = {
    'Stand-in.app/Contents/MacOS/stand-in': { text: executableText, mode: 0o755 },
    'Stand-in.app/Contents/Frameworks/Versions/A/library': 'a library',
    'Stand-in.app/Contents/Frameworks/Current': { link: 'Versions/A' },
    'LICENSE': licenceText,
  }

  function install(folders: CacheFolders, pin: ArchivePin, extra: { signal?: AbortSignal; ditto?: string; idleMs?: number } = {}) {
    const lines: string[] = []
    const done = installArchive({ pin, folders, mirror, signal: extra.signal ?? new AbortController().signal, tools: { ...systemUnpackTools, ditto: extra.ditto ?? systemUnpackTools.ditto }, platform: process.platform, version: '0.0.0-test', report: (line) => lines.push(line), ...(extra.idleMs === undefined ? {} : { idleMs: extra.idleMs }) })
    return { lines, done }
  }

  function cache(): CacheFolders {
    return cacheFolders({ HOME: tempFolder('retest-install-home-') }) ?? assert.fail('a cache')
  }

  test('installs a zip whose links stay inside it, and its binary runs from the path the record names', async () => {
    const archive = await zipOf('good', goodBuild)
    const folders = cache()
    const pin = pinOf(archive)
    const result = await install(folders, pin).done
    assert.ok(result.ok, result.ok ? '' : result.message)
    assert.equal(result.action, 'installed')
    const executable = result.inspection.executablePath ?? assert.fail('an executable')
    assert.equal(spawnSync(executable, { encoding: 'utf8' }).stdout, 'stand-in build ran\n')
    assert.equal((await inspectBuild(pin, folders, { verify: true })).state, 'installed')
    assert.equal(existsSync(archivePath(folders, pin)), false)
  })

  test('refuses a zip without a licence notice the pin names, naming it, and deletes the archive', async () => {
    const withoutLicence = Object.fromEntries(Object.entries(goodBuild).filter(([path]) => path !== 'LICENSE'))
    const archive = await zipOf('no-licence', withoutLicence)
    const folders = cache()
    const pin = pinOf(archive)
    const result = await install(folders, pin).done
    assert.equal(result.ok, false)
    assert.deepEqual(result.ok ? undefined : result.notices, { lead: 'Stand-in 2.0.0 lacks these licence notices, so Retest deleted its archive and installed nothing:', files: [{ path: 'LICENSE', title: 'the licence of the stand-in, missing' }] })
    assert.match(result.ok ? '' : result.message, /^The build lacks licence notices it must carry: LICENSE \(the licence of the stand-in, missing\)\. Retest does not install a build without them\. The archive was deleted and nothing was installed\.$/)
    assert.equal(existsSync(buildFolder(folders, pin)), false)
    assert.deepEqual(readdirSync(join(folders.browsers, 'downloads')), [])
    assert.deepEqual(readdirSync(folders.browsers).sort(), ['downloads'], 'no staging folder is left')
  })

  test('records and prints only the origin and path of the address a download was redirected to', async () => {
    const archive = await zipOf('redirected', goodBuild)
    const signed = `${archive.route}?X-Amz-Signature=redirect-secret&X-Amz-Credential=redirect-secret`
    serveFile(signed, archive.path)
    const route = '/example.invalid/redirect-signed.zip'
    routes.set(route, (_request, response) => {
      response.statusCode = 302
      response.setHeader('location', signed)
      response.end()
    })
    const folders = cache()
    const pin = pinOf({ ...archive, url: 'https://example.invalid/redirect-signed.zip' })
    const running = install(folders, pin)
    const result = await running.done
    assert.ok(result.ok, result.ok ? '' : result.message)
    const reading = await readInstalledRecord(buildFolder(folders, pin))
    assert.ok(reading.kind === 'found')
    assert.equal(reading.record.fetchedFrom, `${mirror}${archive.route}`, 'the record keeps the origin and path the archive came from')
    assert.ok(!readFileSync(join(buildFolder(folders, pin), 'build.json'), 'utf8').includes('redirect-secret'), 'the record holds no query')
    assert.ok(!running.lines.join('\n').includes('redirect-secret'), 'nothing printed holds the query')
  })

  test('refuses a zip with a link that leads outside the build', async () => {
    const archive = await zipOf('escape', { ...goodBuild, 'Stand-in.app/Contents/Resources/passwords': { link: '/etc/passwd' } })
    const folders = cache()
    const result = await install(folders, pinOf(archive)).done
    assert.match(result.ok ? '' : result.message, /^The archive holds links that lead outside the build: Stand-in\.app\/Contents\/Resources\/passwords -> \/etc\/passwd\. The archive was deleted and nothing was installed\.$/)
  })

  test('keeps a verified archive whose unpacking failed, and uses it again without fetching', async () => {
    const archive = await zipOf('kept', goodBuild)
    const folders = cache()
    const pin = pinOf(archive)
    const start = requests.length
    const failed = await install(folders, pin, { ditto: '/usr/bin/false' }).done
    assert.equal(failed.ok, false)
    assert.match(failed.ok ? '' : failed.message, new RegExp(`^Unpacking the archive failed: ditto ended with exit code 1\\. The verified archive is kept at ${archivePath(folders, pin).replaceAll('.', '\\.')} for the next attempt\\.$`))
    assert.ok(existsSync(archivePath(folders, pin)))
    assert.equal(existsSync(buildFolder(folders, pin)), false)
    const again = install(folders, pin)
    const result = await again.done
    assert.ok(result.ok, result.ok ? '' : result.message)
    assert.deepEqual(requestsSince(start), [archive.route], 'the second attempt fetched nothing')
    assert.match(again.lines[0] ?? '', /^Using the archive kept from an earlier attempt, .+; its SHA-256 matches the pin\.$/)
    assert.equal(existsSync(archivePath(folders, pin)), false)
  })

  test('stops a download that is interrupted, and leaves no partial archive, staging folder or record', async () => {
    const archive = await zipOf('interrupted', goodBuild)
    const bytes = readFileSync(archive.path)
    const route = '/example.invalid/interrupted-slow.zip'
    const controller = new AbortController()
    // The stop lands once the server has sent the first bytes, so it is the download that is interrupted, however long
    // the steps before it took.
    routes.set(route, (_request, response) => {
      response.setHeader('content-length', String(bytes.length))
      response.write(bytes.subarray(0, 64), () => setTimeout(() => controller.abort(), 100))
    })
    const folders = cache()
    const pin = pinOf({ ...archive, url: 'https://example.invalid/interrupted-slow.zip' })
    const running = install(folders, pin, { signal: controller.signal })
    const result = await running.done
    assert.deepEqual(result, { ok: false, message: 'The download was stopped. Nothing was installed.', stopped: true })
    assert.deepEqual(readdirSync(join(folders.browsers, 'downloads')), [])
    assert.deepEqual(readdirSync(folders.browsers).sort(), ['downloads'])
  })

})

// Windows keeps a user's caches in the local application data folder, so a home of the test's own names that too.
// Every process Retest starts on Windows goes through retest-supervisor, which such a home holds none of, so the one
// the setup installed is named to the CLI under test by RETEST_SUPERVISOR_BINARY.
const onWindows = buildPlatform() === 'win-x64' ? false : `unverified: these checks install the Windows x64 pins with Windows' own tar.exe, and this machine is ${process.platform} ${process.arch}`
const supervisorBinary = process.env['RETEST_SUPERVISOR_BINARY']
function windowsHome(prefix: string): { readonly env: Record<string, string>; readonly folders: CacheFolders } {
  const home = tempFolder(prefix)
  const env = { HOME: home, LOCALAPPDATA: join(home, 'AppData', 'Local'), NO_COLOR: '1', ...(supervisorBinary === undefined ? {} : { RETEST_SUPERVISOR_BINARY: supervisorBinary }) }
  return { env, folders: cacheFolders(env) ?? assert.fail('a cache under the test home') }
}

describe('installing the pinned Windows Electron from its real publisher archive on a local mirror', { skip: onWindows }, () => {
  const { env, folders } = windowsHome('retest-windows-install-home-')

  before(() => {
    assert.ok(supervisorBinary !== undefined, 'The CLI under test has a home of its own: set RETEST_SUPERVISOR_BINARY to the installed retest-supervisor.exe, as scripts/ci/prepare-windows-integration.ts does.')
  })

  for (const engine of ['electron'] as const) {
    test(`${engine}: install, list, verify and repeat without fetching`, { timeout: 300_000 }, async (t) => {
      const pin = findPin(engine, 'win-x64')
      assert.ok(pin?.kind === 'archive' && pin.licences.inspected)
      const archiveName = decodeURIComponent(new URL(pin.archive.url).pathname.split('/').at(-1) ?? assert.fail('an archive name'))
      const archive = join(browserArchives, `${engine}-win-x64-${archiveName}`)
      assert.ok(existsSync(archive), `The real archive is required at ${archive}; scripts/ci/prepare-windows-integration.ts puts it there.`)
      const route = `/${new URL(pin.archive.url).host}${new URL(pin.archive.url).pathname}`
      serveFile(route, archive)
      const fetched = [route]
      const run = { ...env, RETEST_DOWNLOAD_MIRROR: mirror }
      const start = requests.length
      const installed = await runCli(t, ['install', engine], { env: run })
      assert.equal(installed.exit.code, 0, `${installed.stdout}\n${installed.stderr}`)
      assert.deepEqual(requestsSince(start), fetched, 'one request for each archive reaches the local mirror')
      assert.ok(installed.stdout.includes(`Downloading ${describePin(pin)} for Windows x64 from ${mirror}${route}`), installed.stdout)
      assert.ok(installed.stdout.includes(`archive SHA-256 ${pin.archive.sha256}`), installed.stdout)
      assert.equal(existsSync(archivePath(folders, pin)), false, 'the installer deletes its archive')
      const executable = installedExecutablePath(buildFolder(folders, pin), pin)
      assert.ok(executable.endsWith(`\\${engine}.exe`), executable)
      assert.ok(installed.stdout.includes(executable), installed.stdout)
      const record = await readInstalledRecord(buildFolder(folders, pin))
      assert.ok(record.kind === 'found')
      assert.equal(record.record.platform, 'win-x64')
      assert.deepEqual(record.record.archive, { size: statSync(archive).size, sha256: pin.archive.sha256 })
      assert.deepEqual(record.record.executable, { path: pin.executable.path, sha256: pin.executable.sha256 })
      assert.deepEqual(record.record.licences.map((file) => [file.path, file.sha256]), pin.licences.files.map((file) => [file.path, file.sha256]))
      if (pin.treeSha256 !== undefined) assert.equal(record.record.tree.sha256, pin.treeSha256, 'the unpacked build reads as the one unpacked when it was pinned')
      assert.equal((await inspectBuild(pin, folders, { verify: true })).state, 'installed')
      const listed = await runCli(t, ['install', '--list', '--json'], { env: run })
      assert.equal(listed.exit.code, 0, listed.stderr)
      const document: unknown = JSON.parse(listed.stdout)
      assert.ok(isPlainObject(document) && isArray(document['builds']) && document['platform'] === 'win-x64')
      const row = document['builds'].find((build) => isPlainObject(build) && build['engine'] === engine)
      assert.ok(isPlainObject(row))
      assert.deepEqual([row['state'], row['sha256'], row['executablePath']], ['installed', pin.archive.sha256, executable])
      const verified = await runCli(t, ['install', '--list', '--verify'], { env: run })
      assert.equal(verified.exit.code, 0, verified.stdout)
      assert.ok(verified.stdout.includes('Pinned builds for Windows x64'), verified.stdout)
      assert.ok(lines(verified.stdout).some((line) => line.startsWith(`${engine} |`) && line.includes('✓ installed') && line.includes(pin.archive.sha256 ?? assert.fail('an archive checksum'))), verified.stdout)
      const again = await runCli(t, ['install', engine], { env: run })
      assert.equal(again.exit.code, 0, again.stdout)
      assert.ok(again.stdout.includes('was already installed'))
      assert.deepEqual(requestsSince(start), fetched, 'list, verify and repeat fetch nothing')
    })
  }

})

describe('installing Windows stand-in builds through the install itself', { skip: onWindows }, () => {
  const executableText = 'a stand-in browser\n'
  const licenceText = 'Stand-in licence: anyone may use this.\n'
  const tar = systemUnpackTools.tar

  function pinOf(archive: { url: string; sha256: string; size: number }, overrides: Partial<ArchivePin> = {}): ArchivePin {
    return {
      kind: 'archive',
      engine: 'electron',
      title: 'Stand-in',
      version: '2.0.0',
      platform: 'win-x64',
      archive: { format: 'zip', url: archive.url, sha256: archive.sha256, size: archive.size },
      executable: { path: 'stand-in/stand-in.exe', sha256: sha256Hex(executableText) },
      files: [],
      licences: { inspected: true, files: [{ path: 'LICENSE', title: 'the licence of the stand-in', licence: 'MIT', sha256: sha256Hex(licenceText), published: true }] },
      provenance: 'made by the test',
      ...overrides,
    }
  }

  // Packs a folder with Windows' own tar, as zip or as 7-Zip, and serves it under `name`.
  async function packed(name: string, format: 'zip' | '7zip', entries: Readonly<Record<string, string>>, members: readonly string[], stub?: Buffer): Promise<{ url: string; path: string; sha256: string; size: number }> {
    const folder = tempFolder(`retest-windows-stand-in-${name.replaceAll(/[^a-z0-9]/gi, '-')}-`)
    const source = join(folder, 'source')
    for (const [path, text] of Object.entries(entries)) {
      await mkdir(dirname(join(source, path)), { recursive: true })
      await writeFile(join(source, path), text)
    }
    const packedFile = join(folder, 'packed')
    execFileSync(tar, ['--format', format, '-c', '-f', packedFile, '-C', source, ...members])
    const bytes = stub === undefined ? readFileSync(packedFile) : Buffer.concat([stub, readFileSync(packedFile)])
    const path = join(folder, name)
    await writeFile(path, bytes)
    serveFile(`/example.invalid/${encodeURIComponent(name)}`, path)
    return { url: `https://example.invalid/${encodeURIComponent(name)}`, path, sha256: sha256Hex(bytes), size: bytes.length }
  }

  const build = { 'stand-in/stand-in.exe': executableText, 'stand-in/locales/en-US.pak': 'words\n', 'LICENSE': licenceText }

  function install(folders: CacheFolders, pin: ArchivePin, tools = systemUnpackTools) {
    const reported: string[] = []
    const done = installArchive({ pin, folders, mirror, signal: new AbortController().signal, tools, platform: process.platform, version: '0.0.0-test', report: (line) => reported.push(line) })
    return { reported, done }
  }

  test('installs a zip unpacked by tar.exe, records it, and reads it back whole', async () => {
    const archive = await packed('stand-in-2.0.0.zip', 'zip', build, ['stand-in', 'LICENSE'])
    const { folders } = windowsHome('retest-windows-stand-in-home-')
    const pin = pinOf(archive)
    const result = await install(folders, pin).done
    assert.ok(result.ok, result.ok ? '' : result.message)
    assert.equal(result.inspection.executablePath, join(buildFolder(folders, pin), 'build', 'stand-in', 'stand-in.exe'))
    assert.equal((await inspectBuild(pin, folders, { verify: true })).state, 'installed')
    assert.equal(existsSync(archivePath(folders, pin)), false)
    assert.deepEqual(readdirSync(folders.browsers).sort(), ['downloads', 'electron-2.0.0-win-x64'], 'no staging folder is left')
  })

  test('refuses a zip without a licence notice the pin names, and keeps a verified archive tar.exe could not unpack', async () => {
    const withoutLicence = await packed('no-licence-2.0.0.zip', 'zip', { 'stand-in/stand-in.exe': executableText }, ['stand-in'])
    const first = windowsHome('retest-windows-stand-in-home-')
    const refused = await install(first.folders, pinOf(withoutLicence)).done
    assert.match(refused.ok ? '' : refused.message, /^The build lacks licence notices it must carry: LICENSE \(the licence of the stand-in, missing\)\./)
    assert.deepEqual(readdirSync(join(first.folders.browsers, 'downloads')), [])
    const kept = await packed('kept-2.0.0.zip', 'zip', build, ['stand-in', 'LICENSE'])
    const second = windowsHome('retest-windows-stand-in-home-')
    const pin = pinOf(kept)
    const missingTar = join(tempFolder('retest-no-tar-'), 'tar.exe')
    const failed = await install(second.folders, pin, { ...systemUnpackTools, tar: missingTar }).done
    assert.equal(failed.ok ? '' : failed.message, `Unpacking on Windows needs its own tar.exe at ${missingTar}, which Windows includes from Windows 10 version 1803. The verified archive is kept at ${archivePath(second.folders, pin)} for the next attempt.`)
    const again = install(second.folders, pin)
    const result = await again.done
    assert.ok(result.ok, result.ok ? '' : result.message)
    assert.match(again.reported[0] ?? '', /^Using the archive kept from an earlier attempt, .+; its SHA-256 matches the pin\.$/)
  })
})

// The newest generation of an install lock, and whether the released mark named after its own token is beside it.
function lockState(path: string): { readonly generation: number; readonly released: boolean } {
  const names = existsSync(path) ? readdirSync(path) : []
  const generation = Math.max(0, ...names.map((name) => Number(/^(\d+)\.json$/.exec(name)?.[1] ?? 0)))
  if (generation === 0) return { generation, released: false }
  const value: unknown = JSON.parse(readFileSync(join(path, `${generation}.json`), 'utf8'))
  const token = typeof value === 'object' && value !== null && 'token' in value && typeof value.token === 'string' ? value.token : ''
  return { generation, released: names.includes(`${generation}.${token}.released`) }
}

// The port the stand-in server listens on.
function listeningPort(listening: Server): number {
  const address = listening.address()
  assert.ok(address !== null && typeof address === 'object', 'the stand-in server listens on a port')
  return address.port
}

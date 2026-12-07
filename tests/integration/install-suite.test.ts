import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { ArchivePin, CacheFolders } from '../../src/cli/install/builds.ts'
import type { MediaPrebuiltPin } from '../../src/cli/install/media-pins.ts'
import type { CommandResult } from '../../src/native/processes.ts'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { buildFolder, buildPlatform, cacheFolders, describePin, findPin, inspectBuild, installedExecutablePath, readInstalledRecord } from '../../src/cli/install/builds.ts'
import { archivePath, installArchive, installLockPath } from '../../src/cli/install/install-archive.ts'
import { takeInstallLock } from '../../src/cli/install/lock.ts'
import { mediaDoctorRows } from '../../src/cli/install/media-doctor.ts'
import { installMedia } from '../../src/cli/install/media-install.ts'
import { mediaExecutable, mediaSourceDigest, mediaTarget, mediaVersion } from '../../src/cli/install/media-pins.ts'
import { inspectMedia, mediaFolder, mediaLockPath, mediaPackageRoot } from '../../src/cli/install/media-record.ts'
import { probeMediaBinary, runMediaTool } from '../../src/cli/install/media-tools.ts'
import { systemUnpackTools } from '../../src/cli/install/unpack.ts'
import { hostVariable, notAnEncoder } from '../../src/media/host.ts'
import { locateMedia } from '../../src/media/locate.ts'
import { isArray, isPlainObject } from '../../src/protocol/schema.ts'
import { readRecordText } from '../../src/shared/regular-file.ts'
import { sha256Hex } from '../../src/shared/sha256.ts'
import { windowsStandIn } from '../support/stand-in-program.ts'
import { tempFolder } from '../support/temp-folder.ts'
import { configSource, repositoryRoot, runCli, scratchFolder, writeFiles, writeProject } from './cli-harness.ts'

// End-to-end `retest install` coverage: pinned Electron/stand-in archives on macOS & Windows, offline Rust media crate
// builds & prebuilt verification, and Playwright browser installer integration.

describe('archive installs', () => {
  const electronArchive = process.env['RETEST_TEST_ELECTRON_ARCHIVE'] ?? join(homedir(), 'Library/Caches/retest-proofs/electron/44.5.1/electron-v44.5.1-darwin-arm64.zip')
  const electronRoute = '/github.com/electron/electron/releases/download/v44.5.1/electron-v44.5.1-darwin-arm64.zip'
  const unverified = buildPlatform() === 'mac-arm64' ? false : `unverified: the install checks unpack with macOS's ditto, and this machine is ${process.platform} ${process.arch}`

  type Route = (request: IncomingMessage, response: ServerResponse) => void
  const routes = new Map<string, Route>()
  const requests: string[] = []
  const inheritedTmpdir = process.env['TMPDIR']
  let server: Server | undefined
  let mirror = ''

  before(async () => {
    process.env['TMPDIR'] = tempFolder('retest-install-tmp-')
    const listening = createServer((request, response) => {
      requests.push(request.url ?? '')
      const route = routes.get(request.url ?? '')
      if (route === undefined) {
        response.statusCode = 404
        response.end()
        return
      }
      route(request, response)
    })
    server = listening
    await new Promise<void>((resolve) => listening.listen(0, '127.0.0.1', resolve))
    mirror = `http://127.0.0.1:${listeningPort(listening)}`
  })

  after(async () => {
    if (inheritedTmpdir === undefined) delete process.env['TMPDIR']
    else process.env['TMPDIR'] = inheritedTmpdir
    if (server !== undefined) {
      const closing = server
      closing.closeAllConnections()
      await new Promise<void>((resolve) => closing.close(() => resolve()))
    }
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

  function lockState(path: string): { readonly generation: number; readonly released: boolean } {
    const names = existsSync(path) ? readdirSync(path) : []
    const generation = Math.max(0, ...names.map((name) => Number(/^(\d+)\.json$/.exec(name)?.[1] ?? 0)))
    if (generation === 0) return { generation, released: false }
    const value: unknown = JSON.parse(readFileSync(join(path, `${generation}.json`), 'utf8'))
    const token = typeof value === 'object' && value !== null && 'token' in value && typeof value.token === 'string' ? value.token : ''
    return { generation, released: names.includes(`${generation}.${token}.released`) }
  }

  function listeningPort(listening: Server): number {
    const address = listening.address()
    assert.ok(address !== null && typeof address === 'object', 'the stand-in server listens on a port')
    return address.port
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
      assert.deepEqual(lockState(installLockPath(folders, pin)), { generation: 1, released: true }, "the install took the lock in the cache's locks folder and let it go")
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
      const reported: string[] = []
      const done = installArchive({ pin, folders, mirror, signal: extra.signal ?? new AbortController().signal, tools: { ...systemUnpackTools, ditto: extra.ditto ?? systemUnpackTools.ditto }, platform: process.platform, version: '0.0.0-test', report: (line) => reported.push(line), ...(extra.idleMs === undefined ? {} : { idleMs: extra.idleMs }) })
      return { lines: reported, done }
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
})

describe('media install', () => {
  const root = mediaPackageRoot()
  const target = mediaTarget()
  const unverified = target === undefined ? `unverified host ${process.platform} ${process.arch}` : false
  let folder = ''
  let packed = ''
  let binary = ''
  let env: Record<string, string | undefined> = {}
  const signal = new AbortController().signal
  const npm = process.platform === 'win32' ? [process.execPath, join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')] : ['npm']
  const tar = process.platform === 'win32' ? join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'tar.exe') : '/usr/bin/tar'

  function said(result: CommandResult): string {
    const { code, signal: ended, timedOut, stopped, started, cleanupProblems } = result
    return `${JSON.stringify({ code, signal: ended, timedOut, stopped, started, cleanupProblems })}\n${result.stdout}${result.stderr}`
  }

  const cacheHome = (homeFolder: string): { HOME: string; LOCALAPPDATA: string } => ({ HOME: homeFolder, LOCALAPPDATA: homeFolder })

  function cliVariables(sourceEnv: Readonly<Record<string, string | undefined>>): Record<string, string> {
    const variables: Record<string, string> = {}
    for (const name of ['LOCALAPPDATA', 'RETEST_SUPERVISOR_BINARY', 'SystemRoot']) {
      const value = hostVariable(sourceEnv, name)
      if (value !== undefined) variables[name] = value
    }
    return variables
  }

  before(async () => {
    if (unverified !== false) return
    folder = await mkdtemp(join(tmpdir(), 'retest-media-package-'))
    const stage = join(folder, 'stage')
    await mkdir(stage)
    for (const path of ['package.json', 'LICENSE', 'media/Cargo.toml', 'media/Cargo.lock', 'media/build.rs', 'media/src', 'src/cli/install/media-notices.txt']) {
      await mkdir(dirname(join(stage, path)), { recursive: true })
      await cp(join(root, path), join(stage, path), { recursive: true })
    }
    const compiled = await runMediaTool(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', join(root, 'tsconfig.build.json'), '--outDir', join(stage, 'dist')], { env: process.env, signal, timeoutMs: 120_000 })
    assert.equal(compiled.code, 0, said(compiled))
    const [npmCommand = 'npm', ...npmArguments] = npm
    const pack = await runMediaTool(npmCommand, [...npmArguments, '--cache', join(folder, 'npm-cache'), 'pack', '--offline', '--ignore-scripts', '--json', '--pack-destination', folder], { env: process.env, signal, cwd: stage, timeoutMs: 60_000 })
    assert.equal(pack.code, 0, said(pack))
    const archive = (await readdir(folder)).find((name) => name.endsWith('.tgz')) ?? assert.fail('the packed archive')
    const unpack = await runMediaTool(tar, ['-xzf', join(folder, archive), '-C', folder], { env: process.env, signal, timeoutMs: 60_000 })
    assert.equal(unpack.code, 0, said(unpack))
    packed = join(folder, 'package')
    await rm(stage, { recursive: true })
    const home = join(folder, 'host-home')
    await mkdir(home)
    env = { ...process.env, ...cacheHome(home), CARGO_HOME: process.env['CARGO_HOME'] ?? join(homedir(), '.cargo'), RUSTUP_HOME: process.env['RUSTUP_HOME'] ?? join(homedir(), '.rustup'), CARGO_TARGET_DIR: join(folder, 'fresh-target'), RETEST_MEDIA_BINARY: undefined, RETEST_FFMPEG: undefined, RETEST_DOWNLOAD_MIRROR: undefined }
  })

  after(async () => {
    if (folder !== '') await rm(folder, { recursive: true, force: true })
  })

  test('the npm packed copy alone builds offline into a fresh target and cache, runs protocol 2, and leaves a released generation lock', { skip: unverified, timeout: 180_000 }, async (t) => {
    assert.ok(target !== undefined)
    const args = [join(packed, 'dist/cli/main.js'), 'install', 'media', '--offline']
    const installed = await runMediaTool(process.execPath, args, { env, signal, cwd: folder, timeoutMs: 180_000, environment: cliVariables(env) })
    assert.equal(installed.code, 0, said(installed))
    const inspected = await inspectMedia(env, { verify: true })
    assert.equal(inspected?.state, 'installed')
    assert.ok(inspected?.record !== undefined)
    assert.equal(inspected.record.method, 'source')
    assert.equal(inspected.record.sourceDigest, mediaSourceDigest)
    assert.equal(inspected.record.target, target)
    t.diagnostic(`Packed source record: ${JSON.stringify(inspected.record)}`)
    assert.match(inspected.record.rustcVersion ?? '', /^rustc /)
    binary = inspected.executablePath
    const found = await locateMedia({ env })
    assert.equal(found.ok, true, found.ok ? '' : found.message)
    if (found.ok) { assert.equal(found.source, 'cache'); assert.equal(found.hello.protocol, 2); assert.equal(found.hello.version, mediaVersion) }
    const names = await readdir(mediaLockPath(inspected.folder))
    const generation = names.filter((name) => /^\d+\.json$/.test(name)).sort((a, b) => Number.parseInt(a) - Number.parseInt(b)).at(-1) ?? assert.fail('a generation')
    const lockText = await readRecordText(join(mediaLockPath(inspected.folder), generation))
    assert.equal(lockText.kind, 'text')
    assert.ok(lockText.kind === 'text')
    const lock = JSON.parse(lockText.text) as { token: string }
    assert.ok(names.includes(`${generation.slice(0, -5)}.${lock.token}.released`), 'the newest generation is released under its token')
    const list = await runMediaTool(process.execPath, [join(packed, 'dist/cli/main.js'), 'install', '--list', '--verify', '--json'], { env, signal, cwd: folder, environment: cliVariables(env) })
    assert.equal(list.code, 0, said(list))
    const listed = JSON.parse(list.stdout) as { builds: { engine: string; state: string; binarySha256?: string }[] }
    assert.equal(listed.builds.find((build) => build.engine === 'media')?.binarySha256, inspected.record.binarySha256)
    const again = await runMediaTool(process.execPath, args, { env: { ...env, PATH: '/usr/bin:/bin' }, signal, cwd: folder, environment: cliVariables(env) })
    assert.equal(again.code, 0, said(again))
    assert.match(again.stdout, /was already installed/)
    assert.equal((await readdir(dirname(inspected.folder))).some((name) => name.includes('.staging-')), false)
    const rows = await mediaDoctorRows(env, signal)
    t.diagnostic(`Packed media doctor: ${JSON.stringify(rows)}`)
    assert.ok(rows.every((row) => row.ok), JSON.stringify(rows))
    assert.match(rows.find((row) => row.subject === 'ffmpeg')?.text ?? '', /Licence: .+rawvideo demuxer present.*libx264.*libvpx.*declared prerequisite/)
  })

  test('an exact pinned stand-in prebuilt is served only on 127.0.0.1, verified before execution and discovered from its record', { skip: unverified }, async (t) => {
    assert.ok(target !== undefined && binary !== '')
    const bytes = await readFile(binary)
    let requestCount = 0
    const server = createServer((_request, response) => { requestCount++; response.setHeader('content-length', String(bytes.length)); response.end(bytes) })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    t.after(async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())) })
    const address = server.address(); assert.ok(address !== null && typeof address !== 'string')
    const mirror = `http://127.0.0.1:${address.port}`
    const pin: MediaPrebuiltPin = { target, version: mediaVersion, protocol: 2, sourceDigest: mediaSourceDigest, sha256: sha256Hex(bytes), size: bytes.length, url: 'https://media.invalid/retest-media' }
    const prebuiltEnv = { ...env, ...cacheHome(join(folder, 'prebuilt-home')) }
    const installed = await installMedia({ env: prebuiltEnv, signal, version: '0.1.0', report: () => {}, mirror, pins: [pin] })
    assert.equal(installed.ok, true, installed.ok ? '' : installed.message)
    assert.equal(requestCount, 1)
    const inspected = await inspectMedia(prebuiltEnv, { pins: [pin], verify: true })
    assert.equal(inspected?.state, 'installed')
    assert.equal(inspected?.record?.method, 'prebuilt')
    assert.equal((await inspectMedia(prebuiltEnv))?.state, 'unverifiable')
    const again = await installMedia({ env: prebuiltEnv, signal, version: '0.1.0', report: () => {}, mirror, pins: [pin] })
    assert.equal(again.ok, true); assert.equal(requestCount, 1)
    const wrongEnv = { ...env, ...cacheHome(join(folder, 'wrong-prebuilt-home')) }
    const bad = await installMedia({ env: wrongEnv, signal, version: '0.1.0', report: () => {}, mirror, pins: [{ ...pin, sha256: '0'.repeat(64) }] })
    assert.equal(bad.ok, false)
    if (!bad.ok) assert.match(bad.message, /pinned SHA-256/)
    assert.equal((await inspectMedia(wrongEnv))?.state, 'missing')
    assert.equal(requestCount, 2)
    const localEnv = { ...env, ...cacheHome(join(folder, 'path-prebuilt-home')) }
    const local = await installMedia({ env: localEnv, signal, version: '0.1.0', report: () => {}, binary, pins: [pin] })
    assert.equal(local.ok, true, local.ok ? '' : local.message)
    assert.equal(requestCount, 2)
  })

  test('a changed shipped lock, a missing cargo and an unusable encoder are named without installing a binary', { skip: unverified }, async () => {
    const changed = join(folder, 'changed-package')
    await cp(packed, changed, { recursive: true })
    await writeFile(join(changed, 'media/Cargo.lock'), 'changed lock')
    const changedEnv = { ...env, ...cacheHome(join(folder, 'changed-home')) }
    const install = await runMediaTool(process.execPath, [join(changed, 'dist/cli/main.js'), 'install', 'media', '--offline'], { env: changedEnv, signal, cwd: folder, environment: cliVariables(changedEnv) })
    assert.equal(install.code, 2, said(install))
    assert.match(install.stdout, /Cargo.lock has SHA-256.*not the pinned/)
    const missingEnv = { ...cacheHome(join(folder, 'no-cargo-home')), PATH: '/usr/bin:/bin' }
    const missing = await installMedia({ env: missingEnv, signal, version: '0.1.0', report: () => {}, packageRoot: packed, offline: true })
    assert.equal(missing.ok, false)
    if (!missing.ok) assert.match(missing.message, /cargo is missing.*Rust 1.88.*Edition 2024.*1.85/)
    assert.equal((await inspectMedia(missingEnv))?.state, 'missing')
    assert.ok(target !== undefined)
    const probe = await probeMediaBinary(binary, notAnEncoder, target, 15_000, true)
    assert.equal(probe.ok, true)
    if (probe.ok) assert.equal(probe.encoder?.state, 'failed')
    const cache = mediaFolder(env, target) ?? assert.fail('cache')
    await writeFile(join(cache, mediaExecutable), 'damaged')
    const bad = await locateMedia({ env })
    assert.equal(bad.ok, false)
    if (!bad.ok) assert.match(bad.message, /not the recorded.*Remove .*install media/)
  })

  test('explicit binaries with a wrong version, protocol or target fail setup by name and their probes close', { skip: unverified }, async () => {
    assert.ok(target !== undefined)
    const badFolder = join(folder, 'wrong-greetings'); await mkdir(badFolder)
    for (const [name, protocol, version, buildTarget] of [['version', 2, '9.0.0', target], ['protocol', 1, mediaVersion, target], ['target', 2, mediaVersion, 'wrong-host']] as const) {
      const hello = { type: 'hello', protocol, version, build: { target: buildTarget, profile: 'release' }, ffmpeg: '/usr/bin/false', encoder: { state: 'probing' } }
      const script = `function frame(value) { const header = Buffer.from(JSON.stringify(value)); const prefix = Buffer.alloc(8); prefix.writeUInt32BE(header.length, 0); return Buffer.concat([prefix, header]); }\nprocess.stdout.write(frame(${JSON.stringify(hello)}));\nprocess.stdin.once('data', () => process.stdout.write(frame({type:'bye',stopped:0}), () => process.exit(0)));\nprocess.stdin.resume();\n`
      const path = join(badFolder, process.platform === 'win32' ? `${name}.exe` : `${name}.mjs`)
      if (process.platform === 'win32') windowsStandIn(path, script)
      else await writeFile(path, `#!/usr/bin/env node\n${script}`, { mode: 0o755 })
      const result = await locateMedia({ executable: path, ffmpeg: notAnEncoder, env: { ...env, ...cacheHome(join(folder, 'explicit-home')) } })
      assert.equal(result.ok, false)
      if (!result.ok) assert.match(result.message, name === 'version' ? /expected 0.1.0/ : name === 'protocol' ? /protocol 1.*protocol 2|protocol 1.*speaks 2/ : /expected .* in release/)
    }
  })
})

describe('browser installs', () => {
  test("retest install firefox runs Playwright's installer, which finds Firefox in place, and says so in Retest's words", { timeout: 120_000 }, async (t) => {
    const installed = await runCli(t, ['install', 'firefox'], { env: { NO_COLOR: '1' } })
    assert.equal(installed.exit.code, 0, `${installed.stdout}\n${installed.stderr}`)
    assert.equal(installed.stdout, "  ✓ firefox          Playwright's Firefox, from Playwright 1.65.1's installer, installed\n")
    assert.equal(installed.stderr, '')
  })

  test("a run and doctor that find no Chromium of Playwright's name retest install, and install nothing", { timeout: 120_000 }, async (t) => {
    const browsers = await scratchFolder(t)
    const env = { NO_COLOR: '1', PLAYWRIGHT_BROWSERS_PATH: browsers }
    const root = await writeProject(t, {
      'retest.config.ts': configSource("{ apps: { web: chromium({ baseUrl: 'http://127.0.0.1:9' }) } }"),
      'tests/one.retest.ts': "import { expect, test } from '@rehearsal-labs/retest'\n\ntest('opens', async ({ page }) => {\n  await page.goto('/')\n  await expect(page).toHaveTitle('x')\n})\n",
    })
    const doctor = await runCli(t, ['doctor'], { cwd: root, env })
    assert.equal(doctor.exit.code, 2, doctor.stdout)
    assert.match(doctor.stdout, /chromium\(\) +✗ Chromium did not start on the Playwright driver: .+ Install it with npx retest install chromium\.\n/)
    const run = await runCli(t, ['run', '--reporter', 'agent'], { cwd: root, env })
    assert.equal(run.exit.code, 2, `${run.stdout}\n${run.stderr}`)
    assert.match(run.stdout, /Install it with npx retest install chromium\./)
    assert.deepEqual(readdirSync(browsers), [], 'nothing was installed')
  })
})

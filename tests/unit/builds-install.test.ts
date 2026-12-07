import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { ArchivePin, CacheFolders } from '../../src/cli/install/builds.ts'
import type { NativeTools } from '../../src/native/processes.ts'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, readlinkSync } from 'node:fs'
import fsPromises, { chmod, lstat, mkdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import { createServer as createSocketServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { after, before, describe, test, type TestContext } from 'node:test'
import { crc32, deflateRawSync } from 'node:zlib'
import { buildFolder, findPin, installedExecutablePath } from '../../src/cli/install/builds.ts'
import { addressProblem, downloadFile, mirroredUrl } from '../../src/cli/install/download.ts'
import { removePath, renamePath, settleChange } from '../../src/cli/install/file-changes.ts'
import { archivePath, checkUnpacked, installArchive } from '../../src/cli/install/install-archive.ts'
import { installExecutor } from '../../src/cli/install/install-executor.ts'
import { takeInstallLock } from '../../src/cli/install/lock.ts'
import { systemUnpackTools, unpackArchive } from '../../src/cli/install/unpack.ts'
import { readZipMember } from '../../src/cli/install/zip-member.ts'
import { systemTools } from '../../src/native/processes.ts'
import { sha256Hex } from '../../src/shared/sha256.ts'
import { unixOnly } from '../support/platform-skip.ts'
import { tempFolder } from '../support/temp-folder.ts'
import { escapePattern, holdLockInChild, installStandIn, listeningPort, lockState, standInFiles, standInLicence, standInPin, takeWhenFree, temporaryCache, writeEntries } from './builds-fixtures.ts'

// The install up to the point an archive would be unpacked, against a stand-in archive server on this machine, and the
// check of an unpacked build on folders the test writes. Unpacking real archives is the integration test's.
describe('installing builds and checking unpacked archives', () => {
  const requests: string[] = []
  let server: Server
  let mirror = ''
  const served = Buffer.from('bytes that are not the pinned archive\n')

  before(async () => {
    server = createServer((request, response) => {
      requests.push(request.url ?? '')
      response.setHeader('content-length', String(served.length))
      response.end(served)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    mirror = `http://127.0.0.1:${listeningPort(server)}`
  })
  after(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  function install(folders: { browsers: string; executors: string }, pin = standInPin({ sha256: sha256Hex('the pinned archive') }), signal = new AbortController().signal, from = mirror) {
    const lines: string[] = []
    return { lines, done: installArchive({ pin, folders, mirror: from, signal, tools: systemUnpackTools, platform: process.platform, version: '0.0.0-test', report: (line) => lines.push(line) }) }
  }

  // Where the install lock of a build lives: a folder of locks beside the cache's builds, never beside the build itself.
  function lockOf(folders: CacheFolders, pin: ArchivePin): string {
    return join(dirname(folders.browsers), 'locks', `${basename(buildFolder(folders, pin))}.lock`)
  }

  // Removals of the paths `refuse` names fail as a disk that cannot be written would, after the times they were asked for.
  function failRemovals(t: TestContext, refuse: (path: string, count: number) => boolean): void {
    const original = fsPromises.rm
    const counts = new Map<string, number>()
    t.mock.method(fsPromises, 'rm', async (...args: Parameters<typeof original>) => {
      const path = String(args[0])
      const count = (counts.get(path) ?? 0) + 1
      counts.set(path, count)
      if (refuse(path, count)) throw Object.assign(new Error('EIO: the removal was refused'), { code: 'EIO' })
      return original(...args)
    })
    syncBuiltinESMExports()
    t.after(() => {
      t.mock.restoreAll()
      syncBuiltinESMExports()
    })
  }

  // The pid of a process that has just ended, which no process holds until the system hands it out again.
  function gonePid(): string {
    return spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout
  }

  describe('installing an archive build', () => {
    test('deletes an archive whose SHA-256 is not the pinned one, unread, and installs nothing', async () => {
      const { folders } = temporaryCache()
      const pin = standInPin({ sha256: sha256Hex('the pinned archive') })
      const beforeCount = requests.length
      const { lines, done } = install(folders, pin)
      const result = await done
      assert.equal(result.ok, false)
      assert.equal(result.ok ? '' : result.message, `The archive from ${mirror}/example.invalid/releases/stand-in-1.0.0.zip has SHA-256 ${sha256Hex(served)}, not the pinned ${sha256Hex('the pinned archive')}. It was deleted unread and nothing was installed.`)
      assert.deepEqual(requests.slice(beforeCount), ['/example.invalid/releases/stand-in-1.0.0.zip'])
      assert.deepEqual(lines, [`Downloading Stand-in 1.0.0 for macOS arm64 from ${mirror}/example.invalid/releases/stand-in-1.0.0.zip`])
      assert.deepEqual(readdirSync(join(folders.browsers, 'downloads')), [], 'neither the archive nor its partial file is left')
      assert.equal(existsSync(buildFolder(folders, pin)), false)
      assert.deepEqual(readdirSync(folders.browsers).sort(), ['downloads'], 'no staging folder is left')
      assert.deepEqual(lockState(lockOf(folders, pin)), { generation: 1, released: true }, 'the install took the lock and let it go')
    })

    test('refuses a pin without a checksum, or without its notices, before anything is fetched', async () => {
      const { folders } = temporaryCache()
      const beforeCount = requests.length
      const unpinned = await install(folders, standInPin()).done
      assert.deepEqual(unpinned, { ok: false, message: 'No checksum is pinned for the archive of Stand-in 1.0.0 for macOS arm64, so Retest has nothing to check a download against and downloads nothing.', stopped: false })
      const withoutNotices = standInPin({ sha256: sha256Hex('x') }, { licences: { inspected: true, files: [{ path: 'licenses/NOTICE.txt', title: 'the notice it must carry', licence: 'BSD-2-Clause', published: false }] } })
      const refused = await install(folders, withoutNotices).done
      assert.equal(refused.ok, false)
      assert.deepEqual(refused.ok ? undefined : refused.notices, { lead: 'Stand-in 1.0.0 for macOS arm64 is published without these licence notices, and Retest installs it only once they ship with it:', files: [{ path: 'licenses/NOTICE.txt', title: 'the notice it must carry', licence: 'BSD-2-Clause', published: false }] })
      assert.match(refused.ok ? '' : refused.message, /licenses\/NOTICE\.txt \(the notice it must carry\)/)
      assert.equal(requests.length, beforeCount, 'the server was never asked')
      assert.equal(existsSync(folders.browsers), false, 'the cache was not even made')
    })

    test('leaves a build installed as recorded alone, and refuses one that is not, without fetching', async () => {
      const { folders } = temporaryCache()
      const pin = standInPin({ sha256: sha256Hex('archive') })
      const { folder } = await installStandIn(folders, pin, { size: 7, sha256: sha256Hex('archive') })
      const beforeCount = requests.length
      const again = await install(folders, pin).done
      assert.equal(again.ok && again.action, 'already_installed')
      assert.equal(again.ok ? again.inspection.executablePath : '', installedExecutablePath(folder, pin))
      await rm(join(folder, 'build/LICENSE'))
      const damaged = await install(folders, pin).done
      assert.equal(damaged.ok, false)
      assert.match(damaged.ok ? '' : damaged.message, new RegExp(`^Stand-in 1\\.0\\.0 is in ${escapePattern(folder)}, but not as recorded: .+LICENSE is missing\\. Remove .+ and run the install again\\.$`))
      assert.equal(requests.length, beforeCount)
    })

    // A live holder is another process holding the lock, and a gone one is that process killed, whose generation the next
    // taker passes over without anyone deleting a file; so "released" means another process takes it.
    test('waits for no other installer: a live one holding the lock refuses this one, a gone one is taken over', async () => {
      const { folders } = temporaryCache()
      const pin = standInPin({ sha256: sha256Hex('the pinned archive') })
      const lock = lockOf(folders, pin)
      const holder = await holdLockInChild(lock)
      const beforeCount = requests.length
      const held = await install(folders, pin).done
      assert.equal(held.ok, false)
      assert.match(held.ok ? '' : held.message, new RegExp(`^Another Retest process \\(pid ${holder.pid}, started as ".+", since [0-9T:.Z-]+\\) holds the install lock ${escapePattern(lock)} and is installing this build\\. Wait for it to finish, then run the install again\\.$`))
      assert.equal(requests.length, beforeCount, 'nothing was fetched while another installer held the lock')
      await holder.kill()
      await (await takeWhenFree(lock)).release()
      const taken = await install(folders, pin).done
      assert.match(taken.ok ? '' : taken.message, /has SHA-256 [0-9a-f]{64}, not the pinned/, 'the install went on to the download')
      assert.equal(lockState(lock).released, true, 'the install let the lock go')
      const again = await takeInstallLock(lock)
      assert.ok(again.ok, 'the lock is released')
      await again.release()
    })

    test('removes the staging folder an install whose process is gone left behind', async () => {
      const { folders } = temporaryCache()
      const pin = standInPin({ sha256: sha256Hex('the pinned archive') })
      const gone = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' })
      const left = `${buildFolder(folders, pin)}.staging-${gone.stdout}`
      await writeEntries(left, { 'build/half.txt': 'half unpacked' })
      await install(folders, pin).done
      assert.equal(existsSync(left), false)
    })

    test('deletes the partial downloads installs whose process is gone left, of any build, and keeps a live one', async () => {
      const { folders } = temporaryCache()
      const pin = standInPin({ sha256: sha256Hex('the pinned archive') })
      const downloads = join(folders.browsers, 'downloads')
      await mkdir(downloads, { recursive: true })
      const gone = gonePid()
      const left = `${archivePath(folders, pin)}.partial-${gone}`
      const otherBuild = join(downloads, `electron-43.0.0-mac-arm64-electron-v43.0.0-darwin-arm64.zip.partial-${gone}`)
      const live = `${archivePath(folders, pin)}.partial-${process.ppid}`
      for (const path of [left, otherBuild, live]) await writeFile(path, 'half a download')
      await install(folders, pin).done
      assert.equal(existsSync(left), false, "this build's partial download from a gone install is deleted")
      assert.equal(existsSync(otherBuild), false, "another build's partial download from a gone install is deleted")
      assert.equal(existsSync(live), true, 'a partial download whose process still runs is left to it')
    })

    test('deletes a partial download and a staging folder named after a number no process can have, and goes on', async () => {
      const { folders } = temporaryCache()
      const pin = standInPin({ sha256: sha256Hex('the pinned archive') })
      const downloads = join(folders.browsers, 'downloads')
      await mkdir(downloads, { recursive: true })
      // Larger than any pid the system hands out, which the system refuses even to be asked about.
      const partial = `${archivePath(folders, pin)}.partial-99999999999`
      const staging = `${buildFolder(folders, pin)}.staging-99999999999`
      await writeFile(partial, 'half a download')
      await writeEntries(staging, { 'build/half.txt': 'half unpacked' })
      const beforeCount = requests.length
      const result = await install(folders, pin).done
      assert.match(result.ok ? '' : result.message, /has SHA-256 [0-9a-f]{64}, not the pinned/, 'the install went on to the download')
      assert.equal(requests.length, beforeCount + 1)
      assert.equal(existsSync(partial), false, 'nobody can be writing that partial download')
      assert.equal(existsSync(staging), false, 'nobody can be unpacking into that staging folder')
    })

    test('deletes an archive left beside a build that is already installed, and fetches nothing', async () => {
      const { folders } = temporaryCache()
      const pin = standInPin({ sha256: sha256Hex('archive') })
      await installStandIn(folders, pin, { size: 7, sha256: sha256Hex('archive') })
      const archive = archivePath(folders, pin)
      await mkdir(dirname(archive), { recursive: true })
      await writeFile(archive, 'archive')
      const beforeCount = requests.length
      const again = await install(folders, pin).done
      assert.equal(again.ok && again.action, 'already_installed')
      assert.equal(existsSync(archive), false, 'the archive a killed install left behind is deleted')
      assert.equal(requests.length, beforeCount)
    })

    test('refuses a mirror with a query, a fragment or credentials before anything is fetched, and never repeats it', async () => {
      const { folders } = temporaryCache()
      const beforeCount = requests.length
      for (const [given, named] of [[`${mirror}/?token=mirror-secret`, 'a query'], [`${mirror}/#mirror-secret`, 'a fragment'], [`http://user:mirror-secret@127.0.0.1:${new URL(mirror).port}`, 'credentials']] as const) {
        const { lines, done } = install(folders, standInPin({ sha256: sha256Hex('the pinned archive') }), new AbortController().signal, given)
        const result = await done
        assert.equal(result.ok, false, given)
        const message = result.ok ? '' : result.message
        assert.match(message, named === 'credentials' ? /does not send credentials written in an address/ : new RegExp(`carries ${named}, which Retest neither sends to a mirror nor records`), given)
        assert.ok(!message.includes('mirror-secret') && !lines.join('\n').includes('mirror-secret'), 'the refusal never repeats what it refused')
      }
      assert.equal(requests.length, beforeCount, 'the server was never asked')
    })

    test('keeps the refusal of an unpack whose staging folder cannot then be removed, and names the folder left', async (t) => {
      const { folders } = temporaryCache()
      const pin = standInPin({ sha256: sha256Hex(served), size: served.length })
      const staging = `${buildFolder(folders, pin)}.staging-${process.pid}`
      // The first removal clears the staging folder before the unpack; every later one is refused.
      failRemovals(t, (path, count) => path === staging && count > 1)
      const missing = join(tempFolder('retest-no-tools-'), 'missing')
      const lines: string[] = []
      const result = await installArchive({ pin, folders, mirror, signal: new AbortController().signal, tools: { ditto: missing, unzip: missing, tar: missing }, platform: process.platform, version: '0.0.0-test', report: (line) => lines.push(line) })
      assert.equal(result.ok, false)
      const message = result.ok ? '' : result.message
      assert.match(message, new RegExp(`^Unpacking .+ The verified archive is kept at ${escapePattern(archivePath(folders, pin))} for the next attempt\\. Retest could not remove ${escapePattern(staging)}: EIO: the removal was refused\\. Remove it by hand\\.$`))
      assert.equal(result.ok ? undefined : result.stopped, false)
    })

    test('leaves a build installed as recorded standing when the archive beside it cannot be removed, and says so', async (t) => {
      const { folders } = temporaryCache()
      const pin = standInPin({ sha256: sha256Hex('archive') })
      await installStandIn(folders, pin, { size: 7, sha256: sha256Hex('archive') })
      const archive = archivePath(folders, pin)
      await mkdir(dirname(archive), { recursive: true })
      await writeFile(archive, 'an archive a killed install left')
      failRemovals(t, (path) => path === archive)
      const running = install(folders, pin)
      const result = await running.done
      assert.equal(result.ok && result.action, 'already_installed')
      assert.deepEqual(running.lines, [`Retest could not remove ${archive}: EIO: the removal was refused. Remove it by hand.`])
    })

    test('downloads to a name of its own beside the builds', () => {
      const folders = { browsers: '/cache/retest/browsers', executors: '/cache/retest/native-executors' }
      const electron = findPin('electron', 'mac-arm64')
      assert.ok(electron?.kind === 'archive')
      assert.equal(archivePath(folders, electron), join('/cache/retest/browsers', 'downloads', 'electron-44.5.1-mac-arm64-electron-v44.5.1-darwin-arm64.zip'))
      const windows = findPin('electron', 'win-x64')
      assert.ok(windows?.kind === 'archive')
      assert.equal(archivePath(folders, windows), join('/cache/retest/browsers', 'downloads', 'electron-44.5.1-win-x64-electron-v44.5.1-win32-x64.zip'))
    })
  })

  describe('checking an unpacked build', () => {
    async function unpacked(entries = standInFiles): Promise<string> {
      const root = join(tempFolder('retest-unpacked-'), 'build')
      await writeEntries(root, entries)
      return root
    }

    test('passes a build with its executable, pinned files and licences, and reads each licence', async () => {
      const root = await unpacked()
      const checked = await checkUnpacked(standInPin(), root)
      assert.ok(checked.ok, checked.ok ? '' : checked.message)
      assert.equal(checked.executableSha256, sha256Hex('#!/bin/sh\necho stand-in\n'))
      assert.deepEqual(checked.licences.map((reading) => [reading.file.path, reading.state, reading.sha256]), [['LICENSE', 'present', sha256Hex(standInLicence)]])
    })

    test('refuses a build without a licence notice it must carry, naming the file', async () => {
      const root = await unpacked()
      await rm(join(root, 'LICENSE'))
      const missing = await checkUnpacked(standInPin(), root)
      assert.deepEqual(missing, { ok: false, message: 'The build lacks licence notices it must carry: LICENSE (the licence of the stand-in, missing). Retest does not install a build without them.', missing: [{ path: 'LICENSE', title: 'the licence of the stand-in, missing' }] })
      await writeFile(join(root, 'LICENSE'), 'a different licence\n')
      const changed = await checkUnpacked(standInPin(), root)
      assert.match(changed.ok ? '' : changed.message, new RegExp(`LICENSE \\(the licence of the stand-in, SHA-256 ${sha256Hex('a different licence\n')}, not the pinned ${sha256Hex(standInLicence)}\\)`))
    })

    test('refuses a build whose executable is not executable', { skip: unixOnly('a Windows file has no execute bits to take away') }, async () => {
      const root = await unpacked()
      await chmod(join(root, 'Stand-in.app/Contents/MacOS/stand-in'), 0o644)
      assert.deepEqual(await checkUnpacked(standInPin(), root), { ok: false, message: 'Stand-in.app/Contents/MacOS/stand-in is not executable.' })
    })

    test('refuses a build whose executable is missing or other than pinned', async () => {
      const root = await unpacked()
      const executable = join(root, 'Stand-in.app/Contents/MacOS/stand-in')
      await writeFile(executable, 'other')
      assert.match(JSON.stringify(await checkUnpacked(standInPin(), root)), /stand-in has SHA-256 [0-9a-f]{64}, not the pinned/)
      await rm(executable)
      assert.deepEqual(await checkUnpacked(standInPin(), root), { ok: false, message: 'The archive holds no Stand-in.app/Contents/MacOS/stand-in.' })
    })

    test('refuses a pinned file with another checksum, saying why the pin holds it', async () => {
      const root = await unpacked()
      await writeFile(join(root, 'protocol.json'), '{}')
      assert.deepEqual(await checkUnpacked(standInPin(), root), { ok: false, message: `protocol.json is there with SHA-256 ${sha256Hex('{}')}, and the pin needs SHA-256 ${sha256Hex('{"domains":[]}\n')}: the protocol the client speaks.` })
    })

    test('refuses a link that leads outside the build, and keeps links inside it', async () => {
      const root = await unpacked({ ...standInFiles, 'Stand-in.app/Contents/Frameworks/Current': { link: 'Versions/A' }, 'Stand-in.app/Contents/Frameworks/Versions/A/lib': 'library' })
      assert.equal((await checkUnpacked(standInPin(), root)).ok, true)
      const escape = join(root, 'Stand-in.app/Contents/Resources/escape')
      const up = join(root, 'Stand-in.app/Contents/Resources/up')
      await symlink('/etc', escape)
      await symlink('../../../..', up)
      // Each link is named by its path in the build and its target, as this system writes both: Windows writes a link's
      // target in its own form, a rooted one on the drive of the current folder.
      const named = (link: string): string => `${join('Stand-in.app', 'Contents', 'Resources', basename(link))} -> ${readlinkSync(link)}`
      assert.deepEqual(await checkUnpacked(standInPin(), root), { ok: false, message: `The archive holds links that lead outside the build: ${named(escape)}, ${named(up)}.` })
      if (process.platform !== 'win32') assert.deepEqual([readlinkSync(escape), readlinkSync(up)], ['/etc', '../../../..'])
    })

    test('refuses a FIFO, a socket and a file with a set-id bit, naming each, and reads none of them', { skip: unixOnly('a Windows file system has no FIFOs, sockets in folders or set-id bits') }, async () => {
      const fifo = await unpacked()
      const pipe = join(fifo, 'Stand-in.app/Contents/Resources/pipe')
      assert.equal(spawnSync('/usr/bin/mkfifo', [pipe]).status, 0, 'mkfifo made the FIFO')
      assert.deepEqual(await checkUnpacked(standInPin(), fifo), { ok: false, message: 'The archive holds entries that are not files, folders or links: Stand-in.app/Contents/Resources/pipe (a FIFO).' })
      const atLicence = await unpacked()
      await rm(join(atLicence, 'LICENSE'))
      assert.equal(spawnSync('/usr/bin/mkfifo', [join(atLicence, 'LICENSE')]).status, 0)
      assert.deepEqual(await checkUnpacked(standInPin(), atLicence), { ok: false, message: 'The archive holds entries that are not files, folders or links: LICENSE (a FIFO).' }, 'a FIFO where a licence belongs is named, never opened')
      const socket = await unpacked()
      // A socket's path must be short, so it is made in the temporary folder and moved into the build.
      const short = join(tmpdir(), `rt-${process.pid}.sock`)
      const listening = createSocketServer()
      await new Promise<void>((resolve) => listening.listen(short, resolve))
      try {
        await rename(short, join(socket, 'Stand-in.app/Contents/Resources/control'))
        assert.deepEqual(await checkUnpacked(standInPin(), socket), { ok: false, message: 'The archive holds entries that are not files, folders or links: Stand-in.app/Contents/Resources/control (a socket).' })
      } finally {
        await new Promise<void>((resolve) => listening.close(() => resolve()))
      }
      for (const [mode, bit] of [[0o4755, 'set-user-id'], [0o2755, 'set-group-id']] as const) {
        const root = await unpacked()
        const readme = join(root, 'Stand-in.app/Contents/Resources/readme.txt')
        await chmod(readme, mode)
        assert.equal((await lstat(readme)).mode & 0o7777, mode, `the file system kept the ${bit} bit`)
        assert.deepEqual(await checkUnpacked(standInPin(), root), { ok: false, message: 'The archive holds files that would run as their owner or group: Stand-in.app/Contents/Resources/readme.txt.' }, bit)
      }
    })

    test('refuses a build that does not read as the pinned tree, and one whose notices nobody looked at', async () => {
      const root = await unpacked()
      assert.match(JSON.stringify(await checkUnpacked(standInPin({}, { treeSha256: sha256Hex('another tree') }), root)), /The unpacked build reads as [0-9a-f]{64}, not the pinned [0-9a-f]{64}\./)
      assert.deepEqual(await checkUnpacked(standInPin({}, { licences: { inspected: false, reason: 'Nobody looked.' } }), root), { ok: false, message: 'Nobody looked.' })
    })
  })

  describe('installing a native executor', () => {
    // Tools that are not there: any tool run would fail, so a result that needs none shows no tool was run.
    const absent: NativeTools = {
      ...systemTools,
      xcrun: '/nonexistent/xcrun',
      xcodebuild: '/nonexistent/xcodebuild',
      plutil: '/nonexistent/plutil',
      git: '/nonexistent/git',
      codesign: '/nonexistent/codesign',
      ps: '/nonexistent/ps',
      lsappinfo: '/nonexistent/lsappinfo',
      swVers: '/nonexistent/sw_vers',
      automationModeTool: '/nonexistent/automationmodetool',
      osascript: '/nonexistent/osascript',
      lsof: '/nonexistent/lsof',
      lockf: '/nonexistent/lockf',
    }

    test('leaves a recorded build alone without running a tool, and passes on why one cannot be built', async () => {
      const { home, folders } = temporaryCache()
      const pin = findPin('mac2', 'mac-arm64')
      assert.ok(pin?.kind === 'source')
      const lines: string[] = []
      const refused = await installExecutor({ pin, folders, home, signal: new AbortController().signal, report: (line) => lines.push(line), tools: absent, now: () => new Date('2026-10-05T01:02:03.456Z') })
      assert.equal(refused.ok, false)
      // The executors are pinned for arm64 alone. On arm64 the build goes as far as the Xcode check, whose tool is absent;
      // on any other machine it is refused by the architecture first, before a tool could run.
      const why = process.arch === 'arm64' ? /^Xcode is needed for native apps and xcodebuild -version ended with exit code 127/ : new RegExp(`^The native executors are pinned and tested on arm64, not on ${process.arch}\\.$`)
      assert.match(refused.ok ? '' : refused.message, why)
      assert.deepEqual(lines, [`Building WebDriverAgentMac (appium-mac2-driver) 4.3.6 from ${join(home, 'Library/Caches/retest-proofs/appium-mac2-driver')} at ${pin.commit}; the log is ${join(folders.executors, 'logs', 'mac2-install-2026-10-05T01-02-03Z.log')}`])
    })
  })
})

// A stand-in archive server on this machine: each route answers as the test needs.
describe('archive downloads', () => {
  type Route = (request: IncomingMessage, response: ServerResponse) => void
  const routes = new Map<string, Route>()
  let server: Server
  let origin = ''

  const payload = Buffer.from('a stand-in archive, which is only bytes here\n'.repeat(400))
  routes.set('/archive.zip', (_request, response) => {
    response.setHeader('content-length', String(payload.length))
    response.end(payload)
  })
  // Chunked, so no length is declared before the bytes arrive.
  routes.set('/chunked.zip', (_request, response) => {
    response.write(payload.subarray(0, 1000))
    response.end(payload.subarray(1000))
  })
  routes.set('/stalls.zip', (_request, response) => {
    response.setHeader('content-length', String(payload.length))
    response.write(payload.subarray(0, 100))
  })
  routes.set('/moved.zip', (_request, response) => {
    response.statusCode = 302
    response.setHeader('location', '/archive.zip')
    response.end()
  })
  routes.set('/loop.zip', (_request, response) => {
    response.statusCode = 307
    response.setHeader('location', '/loop.zip')
    response.end()
  })

  before(async () => {
    server = createServer((request, response) => {
      const route = routes.get(request.url ?? '')
      if (route === undefined) {
        response.statusCode = 404
        response.end('not here')
        return
      }
      route(request, response)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    origin = `http://127.0.0.1:${listeningPort(server)}`
  })
  after(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  function request(path: string, extra: { expectedSize?: number; signal?: AbortSignal; idleMs?: number; fetch?: typeof fetch; maximumBytes?: number } = {}) {
    const to = join(tempFolder('retest-download-'), 'archive.zip.partial')
    return {
      to,
      run: () => downloadFile({
        url: path.startsWith('http') ? path : `${origin}${path}`,
        to,
        expectedSize: extra.expectedSize,
        maximumBytes: extra.maximumBytes ?? 10_000_000,
        signal: extra.signal ?? new AbortController().signal,
        idleMs: extra.idleMs ?? 5000,
        totalMs: 30_000,
        userAgent: 'retest/test',
        fetch: extra.fetch,
      }),
    }
  }

  describe('downloading an archive', () => {
    test('writes the bytes and returns their size and SHA-256', async () => {
      const download = request('/archive.zip', { expectedSize: payload.length })
      const result = await download.run()
      assert.deepEqual(result, { ok: true, size: payload.length, sha256: sha256Hex(payload), answeredBy: `${origin}/archive.zip` })
      assert.deepEqual(readFileSync(download.to), payload)
    })

    test('refuses a declared size other than the pinned one before reading the body, and leaves no file', async () => {
      const download = request('/archive.zip', { expectedSize: payload.length + 1 })
      const result = await download.run()
      assert.deepEqual(result, { ok: false, message: `127.0.0.1:${new URL(origin).port} offers ${payload.length} bytes, and the pinned archive is ${payload.length + 1} bytes.`, stopped: false })
      assert.equal(existsSync(download.to), false)
    })

    test('stops a body that grows past the pinned size, or ends short of it, and leaves no file', async () => {
      const longer = request('/chunked.zip', { expectedSize: 500 })
      assert.deepEqual(await longer.run(), { ok: false, message: 'The archive grew past the pinned 500 bytes.', stopped: false })
      assert.equal(existsSync(longer.to), false)
      const shorter = request('/chunked.zip', { expectedSize: payload.length + 10 })
      assert.deepEqual(await shorter.run(), { ok: false, message: `The download ended after ${payload.length} bytes, and the pinned archive is ${payload.length + 10} bytes.`, stopped: false })
      assert.equal(existsSync(shorter.to), false)
      const unpinned = request('/chunked.zip', { maximumBytes: 2000 })
      assert.deepEqual(await unpinned.run(), { ok: false, message: 'The archive grew past the 2000 bytes Retest downloads for one archive.', stopped: false })
    })

    test('gives up on a server that stops sending, and on a stop, leaving no file either time', async () => {
      const stalled = request('/stalls.zip', { idleMs: 300 })
      assert.deepEqual(await stalled.run(), { ok: false, message: 'The server sent nothing for 300 ms, so the download was given up.', stopped: false })
      assert.equal(existsSync(stalled.to), false)
      const controller = new AbortController()
      const stopped = request('/stalls.zip', { signal: controller.signal })
      setTimeout(() => controller.abort(), 200)
      assert.deepEqual(await stopped.run(), { ok: false, message: 'The download was stopped.', stopped: true })
      assert.equal(existsSync(stopped.to), false)
    })

    test('says what a server answered when it is not the archive', async () => {
      const missing = request('/nothing.zip')
      assert.deepEqual(await missing.run(), { ok: false, message: `127.0.0.1:${new URL(origin).port} answered 404 for /nothing.zip.`, stopped: false })
      assert.equal(existsSync(missing.to), false)
    })

    test('follows redirects on allowed addresses only, and not for ever', async () => {
      const moved = request('/moved.zip')
      const result = await moved.run()
      assert.ok(result.ok)
      assert.equal(result.answeredBy, `${origin}/archive.zip`)
      assert.equal((await request('/loop.zip').run()).ok, false)
      assert.match(JSON.stringify(await request('/loop.zip').run()), /redirected more than 5 times/)
      const toPlainHttp: typeof fetch = async () => new Response(null, { status: 302, headers: { location: 'http://mirror.example.com/archive.zip' } })
      const refused = await request('https://downloads.example.com/archive.zip', { fetch: toPlainHttp }).run()
      assert.deepEqual(refused, { ok: false, message: 'Retest downloads only over https, or over http from this machine, and was sent to http://mirror.example.com.', stopped: false })
      const visited: string[] = []
      const toHttps: typeof fetch = async (input) => {
        const url = String(input)
        visited.push(url)
        return url.endsWith('/start.zip') ? new Response(null, { status: 301, headers: { location: 'https://objects.example.com/blob' } }) : new Response('blob bytes')
      }
      const followed = await request('https://downloads.example.com/start.zip', { fetch: toHttps }).run()
      assert.deepEqual(followed, { ok: true, size: 10, sha256: sha256Hex('blob bytes'), answeredBy: 'https://objects.example.com/blob' })
      assert.deepEqual(visited, ['https://downloads.example.com/start.zip', 'https://objects.example.com/blob'])
    })
  })

  describe('download addresses', () => {
    test('are https, or http to this machine, and carry no credentials', () => {
      assert.equal(addressProblem(new URL('https://github.com/electron/electron/releases/download/v44.5.1/a.zip')), undefined)
      assert.equal(addressProblem(new URL('http://127.0.0.1:4100/a.zip')), undefined)
      assert.equal(addressProblem(new URL('http://localhost:4100/a.zip')), undefined)
      assert.equal(addressProblem(new URL('http://[::1]:4100/a.zip')), undefined)
      assert.match(addressProblem(new URL('http://mirror.example.com/a.zip')) ?? '', /^Retest downloads only over https/)
      assert.match(addressProblem(new URL('ftp://mirror.example.com/a.zip')) ?? '', /^Retest downloads only over https/)
      assert.equal(addressProblem(new URL('https://user:secret@mirror.example.com/a.zip')), 'Retest does not send credentials written in an address; the address it was given carries some.')
    })

    test("put the publisher's host first under a mirror", () => {
      const source = 'https://github.com/electron/electron/releases/download/v44.5.1/electron-v44.5.1-darwin-arm64.zip'
      assert.equal(mirroredUrl(source, undefined), source)
      assert.equal(mirroredUrl(source, 'http://127.0.0.1:4100/'), 'http://127.0.0.1:4100/github.com/electron/electron/releases/download/v44.5.1/electron-v44.5.1-darwin-arm64.zip')
      assert.equal(mirroredUrl('https://archive.mozilla.org/pub/firefox/releases/133.0.3/mac/en-US/Firefox%20133.0.3.dmg', 'https://mirror.example.com/builds'), 'https://mirror.example.com/builds/archive.mozilla.org/pub/firefox/releases/133.0.3/mac/en-US/Firefox%20133.0.3.dmg')
    })
  })
})

// The renames and removals an install makes, as Windows refuses them while another program holds a file open. The
// refusals are the errors Windows gives, raised by a stand-in change, since no test here can make a virus scanner hold
// a file.
describe('install file changes', () => {
  const refusal = (code: string) => Object.assign(new Error(`${code}: operation not permitted`), { code })

  function failing(codes: readonly string[]): { readonly calls: () => number; readonly run: () => Promise<void> } {
    let calls = 0
    return {
      calls: () => calls,
      run: async () => {
        const code = codes[calls]
        calls += 1
        if (code !== undefined) throw refusal(code)
      },
    }
  }

  describe('a change Windows refuses while a program holds a file open', () => {
    test('is tried again until it is let go', async () => {
      const change = failing(['EBUSY', 'EPERM', 'EACCES'])
      assert.deepEqual(await settleChange({ run: change.run, folder: tempFolder('retest-change-') }, { platform: 'win32', waitMs: 5000 }), { ok: true })
      assert.equal(change.calls(), 4)
    })

    test('is given up once the wait is over, and says so with the code Windows gave', async () => {
      const change = failing(Array.from({ length: 1000 }, () => 'EBUSY'))
      assert.deepEqual(await settleChange({ run: change.run, folder: tempFolder('retest-change-') }, { platform: 'win32', waitMs: 300 }), { ok: false, reason: 'a program still held a file in it open after 0.3 s (EBUSY)', stopped: false })
      assert.ok(change.calls() > 1 && change.calls() < 10, `tried ${change.calls()} times in 300 ms`)
    })

    test("stops waiting as soon as the install's signal is aborted", async () => {
      const change = failing(Array.from({ length: 1000 }, () => 'EBUSY'))
      const controller = new AbortController()
      setTimeout(() => controller.abort(), 100)
      const started = performance.now()
      const settled = await settleChange({ run: change.run, folder: tempFolder('retest-change-') }, { platform: 'win32', signal: controller.signal, waitMs: 10_000 })
      assert.deepEqual(settled, { ok: false, reason: 'the install was stopped while a program held a file in it open (EBUSY)', stopped: true })
      assert.ok(performance.now() - started < 2000, 'the ten seconds are not waited out')
    })

    test('says at once that the path a rename makes already exists', async () => {
      const folder = tempFolder('retest-change-')
      const target = join(folder, 'electron-44.5.1-win-x64')
      await mkdir(target)
      const change = failing(Array.from({ length: 1000 }, () => 'EPERM'))
      assert.deepEqual(await settleChange({ run: change.run, folder, target }, { platform: 'win32', waitMs: 5000 }), { ok: false, reason: `${target} already exists`, stopped: false })
      assert.equal(change.calls(), 1)
    })

    // The decision is the Windows one, asked of a folder chmod made read-only, which a macOS or Linux test can make and a
    // Windows one cannot: Windows ignores chmod on a folder.
    test('says at once that this user may not change the folder, rather than waiting on a denial', { skip: unixOnly('Windows ignores chmod on a folder, so no read-only folder can stand in for a denial there') }, async (t) => {
      const folder = tempFolder('retest-change-')
      await chmod(folder, 0o555)
      t.after(() => chmod(folder, 0o755))
      const change = failing(Array.from({ length: 1000 }, () => 'EACCES'))
      assert.deepEqual(await settleChange({ run: change.run, folder }, { platform: 'win32', waitMs: 5000 }), { ok: false, reason: `Windows does not let this user change ${folder} (EACCES)`, stopped: false })
      assert.equal(change.calls(), 1)
    })

    test('is tried once on macOS and Linux, and once for any other error on Windows, and never thrown', async () => {
      for (const platform of ['darwin', 'linux'] as const) {
        const change = failing(['EBUSY'])
        assert.deepEqual(await settleChange({ run: change.run, folder: tempFolder('retest-change-') }, { platform, waitMs: 5000 }), { ok: false, reason: 'EBUSY: operation not permitted', stopped: false })
        assert.equal(change.calls(), 1, platform)
      }
      const missing = failing(['ENOENT'])
      assert.equal((await settleChange({ run: missing.run, folder: tempFolder('retest-change-') }, { platform: 'win32', waitMs: 5000 })).ok, false)
      assert.equal(missing.calls(), 1)
    })
  })

  describe('the renames and removals themselves', () => {
    test('remove a folder whole, or nothing that is not there, and rename onto a path that is free', async () => {
      const folder = tempFolder('retest-change-')
      const staging = join(folder, 'build.staging-1')
      await mkdir(join(staging, 'core'), { recursive: true })
      await writeFile(join(staging, 'core', 'firefox.exe'), 'a stand-in')
      const options = { platform: process.platform }
      assert.deepEqual(await renamePath(staging, join(folder, 'build'), options), { ok: true })
      assert.equal(existsSync(join(folder, 'build', 'core', 'firefox.exe')), true)
      assert.deepEqual(await removePath(join(folder, 'build'), options), { ok: true })
      assert.deepEqual(await removePath(join(folder, 'build'), options), { ok: true }, 'a path already gone is removed')
      assert.equal(existsSync(join(folder, 'build')), false)
    })
  })
})

// The installer unpacks the zip of a pinned Electron build with the system's own tools. On Windows that is its own
// tar.exe, libarchive's bsdtar; macOS's tar is one too, and so is Linux's bsdtar where it is installed, so the Windows
// way runs on each.
describe('unpacking a zip with tar', () => {
  const bsdtar = process.platform === 'win32' ? systemUnpackTools.tar : process.platform === 'darwin' ? '/usr/bin/tar' : '/usr/bin/bsdtar'
  const noBsdtar = existsSync(bsdtar) ? false : `unverified: these cases unpack with libarchive's bsdtar, as Windows does with its own tar.exe, and this machine has none at ${bsdtar}`
  const windowsTools = { ...systemUnpackTools, tar: bsdtar }

  describe('unpacking a zip with tar, as Windows does', { skip: noBsdtar }, () => {
    test('unpacks a zip whole with tar', async () => {
      const source = tempFolder('retest-zip-source-')
      await mkdir(join(source, 'electron-win64', 'locales'), { recursive: true })
      await writeFile(join(source, 'electron-win64', 'electron.exe'), 'the stand-in app')
      await writeFile(join(source, 'electron-win64', 'locales', 'en-US.pak'), 'words')
      const archive = join(tempFolder('retest-zip-'), 'electron-win64.zip')
      execFileSync(bsdtar, ['--format', 'zip', '-c', '-f', archive, '-C', source, 'electron-win64'])
      const into = tempFolder('retest-into-')
      assert.equal(await unpackArchive({ archive, format: { format: 'zip' }, into, platform: 'win32', tools: windowsTools, signal: new AbortController().signal, timeoutMs: 60_000 }), undefined)
      assert.equal(readFileSync(join(into, 'electron-win64', 'locales', 'en-US.pak'), 'utf8'), 'words')
    })
  })

  describe('what Windows unpacking refuses', () => {
    test('a Windows unpack without tar.exe', async () => {
      const archive = join(tempFolder('retest-zip-'), 'empty.zip')
      await writeFile(archive, 'PK')
      const missing = join(tempFolder('retest-no-tar-'), 'tar.exe')
      const problem = await unpackArchive({ archive, format: { format: 'zip' }, into: tempFolder('retest-into-'), platform: 'win32', tools: { ...systemUnpackTools, tar: missing }, signal: new AbortController().signal, timeoutMs: 10_000 })
      assert.equal(problem, `Unpacking on Windows needs its own tar.exe at ${missing}, which Windows includes from Windows 10 version 1803.`)
    })

    test("names Windows' own tar.exe, never the tar a Git shell puts first on PATH", () => {
      assert.match(systemUnpackTools.tar, /^[A-Za-z]:\\(?:[^\\]+\\)*System32\\tar\.exe$/i)
    })
  })
})

// Zips written byte by byte, as the format lays them out, so each case controls every field the reader trusts or checks.
describe('reading one member of a zip', () => {
  type Member = { readonly name: string; readonly bytes: Buffer; readonly method?: 0 | 8; readonly flags?: number; readonly crc?: number }

  /** A zip of `members`, with `before` ahead of everything; `directoryFirst` puts the central directory before the members, as Mozilla lays out omni.ja. */
  function zip(members: readonly Member[], options: { readonly before?: Buffer; readonly directoryFirst?: boolean } = {}): Buffer {
    const packed = members.map((member) => ({ ...member, stored: member.method === 8 ? deflateRawSync(member.bytes) : member.bytes }))
    const directorySize = packed.reduce((total, member) => total + 46 + Buffer.byteLength(member.name), 0)
    const start = options.before?.length ?? 0
    const localsAt = options.directoryFirst === true ? start + directorySize : start
    const locals: Buffer[] = []
    const entries: Buffer[] = []
    let at = localsAt
    for (const member of packed) {
      const name = Buffer.from(member.name)
      const crc = member.crc ?? crc32(member.bytes)
      const local = Buffer.alloc(30)
      local.writeUInt32LE(0x04034b50, 0)
      local.writeUInt16LE(member.flags ?? 0, 6)
      local.writeUInt16LE(member.method ?? 0, 8)
      local.writeUInt32LE(crc, 14)
      local.writeUInt32LE(member.stored.length, 18)
      local.writeUInt32LE(member.bytes.length, 22)
      local.writeUInt16LE(name.length, 26)
      const entry = Buffer.alloc(46)
      entry.writeUInt32LE(0x02014b50, 0)
      entry.writeUInt16LE(member.flags ?? 0, 8)
      entry.writeUInt16LE(member.method ?? 0, 10)
      entry.writeUInt32LE(crc, 16)
      entry.writeUInt32LE(member.stored.length, 20)
      entry.writeUInt32LE(member.bytes.length, 24)
      entry.writeUInt16LE(name.length, 28)
      entry.writeUInt32LE(at, 42)
      locals.push(local, name, member.stored)
      entries.push(entry, name)
      at += 30 + name.length + member.stored.length
    }
    const directoryAt = options.directoryFirst === true ? start : at
    const end = Buffer.alloc(22)
    end.writeUInt32LE(0x06054b50, 0)
    end.writeUInt16LE(members.length, 8)
    end.writeUInt16LE(members.length, 10)
    end.writeUInt32LE(directorySize, 12)
    end.writeUInt32LE(directoryAt, 16)
    const body = options.directoryFirst === true ? [...entries, ...locals] : [...locals, ...entries]
    return Buffer.concat([options.before ?? Buffer.alloc(0), ...body, end])
  }

  const page = Buffer.from('<html><body>The licence page.</body></html>\n')
  const name = 'chrome/toolkit/content/global/license.html'

  test('reads a stored member and a deflated one, with their checksums', () => {
    const archive = zip([{ name: 'chrome.manifest', bytes: Buffer.from('manifest') }, { name, bytes: page, method: 8 }])
    assert.deepEqual(readZipMember(archive, name, 1024), { ok: true, bytes: page })
    assert.deepEqual(readZipMember(archive, 'chrome.manifest', 1024), { ok: true, bytes: Buffer.from('manifest') })
  })

  test("reads omni.ja's layout, with the central directory ahead of the members and four bytes before it", () => {
    const preamble = Buffer.alloc(4)
    const archive = zip([{ name: 'chrome.manifest', bytes: Buffer.from('manifest') }, { name, bytes: page }], { before: preamble, directoryFirst: true })
    assert.deepEqual(readZipMember(archive, name, 1024), { ok: true, bytes: page })
  })

  test('refuses a member it lacks, a changed one, an encrypted one, one over its limit, and bytes that are not a zip', () => {
    assert.deepEqual(readZipMember(zip([{ name: 'other', bytes: page }]), name, 1024), { ok: false, problem: `it holds no ${name}` })
    assert.deepEqual(readZipMember(zip([{ name, bytes: page, crc: 1 }]), name, 1024), { ok: false, problem: "the member's checksum does not hold" })
    assert.deepEqual(readZipMember(zip([{ name, bytes: page, flags: 1 }]), name, 1024), { ok: false, problem: 'the member is encrypted' })
    assert.deepEqual(readZipMember(zip([{ name, bytes: page }]), name, page.length - 1), { ok: false, problem: 'the member exceeds its byte limit' })
    assert.deepEqual(readZipMember(Buffer.from('not a zip at all, and long enough to search'), name, 1024), { ok: false, problem: 'it is not a zip archive' })
  })

  test('refuses offsets that lead outside the archive, rather than reading past its end', () => {
    const archive = zip([{ name, bytes: page }])
    const cut = Buffer.concat([archive.subarray(0, 10), archive.subarray(archive.length - 22)])
    cut.writeUInt32LE(0, cut.length - 22 + 16)
    assert.equal(readZipMember(cut, name, 1024).ok, false)
    const outside = Buffer.from(archive)
    outside.writeUInt32LE(outside.length, outside.length - 22 + 16)
    assert.deepEqual(readZipMember(outside, name, 1024), { ok: false, problem: 'its central directory lies outside it' })
  })
})

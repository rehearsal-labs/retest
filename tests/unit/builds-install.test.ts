import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { NativeTools } from '../../src/native/processes.ts'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { findPin } from '../../src/cli/install/builds.ts'
import { addressProblem, downloadFile, mirroredUrl } from '../../src/cli/install/download.ts'
import { removePath, renamePath, settleChange } from '../../src/cli/install/file-changes.ts'
import { installExecutor } from '../../src/cli/install/install-executor.ts'
import { systemTools } from '../../src/native/processes.ts'
import { sha256Hex } from '../../src/shared/sha256.ts'
import { unixOnly } from '../support/platform-skip.ts'
import { tempFolder } from '../support/temp-folder.ts'
import { listeningPort, temporaryCache } from './builds-fixtures.ts'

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
    assert.ok(pin !== undefined)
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

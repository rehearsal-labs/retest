import type { Server } from 'node:http'
import type { Socket } from 'node:net'
import type { TestContext } from 'node:test'
import type { LoadedApp, LoadedElectronTarget, LoadedStart, LoadedTarget } from '../../src/config/loaded.ts'
import type { DriverDeclaration } from '../../src/driver/capabilities.ts'
import type { NewPageOptions, OwnedPage, SessionIdentity, WebRuntimeIdentity } from '../../src/driver/contract.ts'
import type { ElectronLaunchOptions, ElectronRuntime } from '../../src/driver/electron.ts'
import type { RetestEvent } from '../../src/protocol/events.ts'
import type { AppServerDependencies, AppServerHandle, ReadyLook } from '../../src/runner/app-server.ts'
import type { BrowserPoolOptions, StartedTarget } from '../../src/runner/browser-pool.ts'
import type { PagesContext } from '../../src/runner/test-pages.ts'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createServer as createTcpServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { after, describe, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { configFileName, loadConfig } from '../../src/config/load.ts'
import { BrowserError } from '../../src/driver/browser-error.ts'
import { LaunchError } from '../../src/driver/contract.ts'
import { checkElectronFiles, ElectronLaunchError, readElectronVersion } from '../../src/driver/electron.ts'
import { playwrightDevice } from '../../src/driver/playwright/browsers-context.ts'
import { playwrightElectronCapabilities } from '../../src/driver/playwright/capabilities.ts'
import { canonicalJson } from '../../src/protocol/execution.ts'
import { appLogFile, slug } from '../../src/protocol/run-folder.ts'
import { variantKey } from '../../src/protocol/variant.ts'
import { describeBrowser, describeVariant, variantLabel } from '../../src/reporters/targets.ts'
import { AppServerError, lookAtReady, probeReady, startAppServer } from '../../src/runner/app-server.ts'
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
import { runProject, tempProject } from '../support/project.ts'
import { eventsOfType, isGoneWithin, isRunning, newRunFolder, quickTimeouts, readEvents } from '../support/run-harness.ts'
import { tempFolder } from '../support/temp-folder.ts'
import { escapePattern } from './builds-fixtures.ts'

const serverScript = fileURLToPath(new URL('../support/http-server.ts', import.meta.url))

async function freePort(): Promise<number> {
  const server = createTcpServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  assert.ok(address !== null && typeof address === 'object')
  return address.port
}

// ---------------------------------------------------------------------------
// App server readiness probing, process-group lifecycle, and config servers
// ---------------------------------------------------------------------------

describe('app servers', () => {
  const node = JSON.stringify(process.execPath)
  const started: AppServerHandle[] = []
  const replacingShell = unixOnly('cmd.exe never replaces itself with the command it runs, so its pid is never the server')

  after(async () => {
    for (const server of started) await server.stop(1000)
  })

  async function heldPort(t: TestContext): Promise<number> {
    const holder = createTcpServer((socket) => socket.destroy())
    t.after(() => holder.close())
    await new Promise<void>((resolve) => holder.listen(0, '127.0.0.1', resolve))
    const address = holder.address()
    assert.ok(address !== null && typeof address === 'object')
    return address.port
  }

  function firstLookFinds(first: ReadyLook): AppServerDependencies {
    let looked = false
    return {
      probe: (url, timeoutMs, signal) => {
        if (looked) return lookAtReady(url, timeoutMs, signal)
        looked = true
        return Promise.resolve(first)
      },
    }
  }

  const freeAtFirst = (): AppServerDependencies => firstLookFinds('refused')

  async function silentPort(t: TestContext): Promise<number> {
    const sockets = new Set<Socket>()
    const silent = createTcpServer((socket) => {
      sockets.add(socket)
      socket.on('error', () => undefined)
    })
    t.after(() => {
      for (const socket of sockets) socket.destroy()
      silent.close()
    })
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve))
    const address = silent.address()
    assert.ok(address !== null && typeof address === 'object')
    return address.port
  }

  function unexpectedlyReady(server: AppServerHandle): never {
    started.push(server)
    assert.fail(`the server was reported ${server.status}`)
  }

  async function listening(server: Server): Promise<number> {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    assert.ok(address !== null && typeof address === 'object')
    return address.port
  }

  function startOf(command: string, port: number, cwd = tempFolder('app-')): LoadedStart {
    return { command, ready: `http://127.0.0.1:${port}/health`, cwd }
  }

  function serverCommand(port: number, delayMs = 0, printed?: string): string {
    return [node, JSON.stringify(serverScript), port, delayMs, ...(printed === undefined ? [] : [printed])].join(' ')
  }

  function logIn(name: string): string {
    return join(tempFolder('logs-'), 'logs', `app-${name}.log`)
  }

  function printedPid(log: string): number {
    const pid = /pid (\d+)/.exec(readFileSync(log, 'utf8'))?.[1]
    assert.ok(pid !== undefined, 'the server printed its process id')
    return Number(pid)
  }

  function hasEnded(pid: number): boolean {
    if (!isRunning(pid)) return true
    if (process.platform === 'darwin') return false
    return spawnSync('/bin/ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim().startsWith('Z')
  }

  function endLeftOver(pid: number): void {
    if (!isRunning(pid)) return
    const command = spawnSync('/bin/ps', ['-o', 'args=', '-p', String(pid)], { encoding: 'utf8' }).stdout
    if (command.includes(serverScript)) process.kill(pid, 'SIGKILL')
  }

  async function pidPrinted(log: string, timeoutMs = 5000): Promise<void> {
    const end = performance.now() + timeoutMs
    while (!(existsSync(log) && /pid \d+/.test(readFileSync(log, 'utf8'))) && performance.now() < end) await delay(10)
  }

  describe('probeReady', () => {
    test('any HTTP answer counts, whatever its status', async (t) => {
      const server = createServer((_request, response) => {
        response.statusCode = 500
        response.end()
      })
      t.after(() => server.close())
      assert.equal(await probeReady(`http://127.0.0.1:${await listening(server)}/`, 1000), true)
    })

    test('a refused connection, a server that never answers, or an address that is not http do not', async (t) => {
      assert.equal(await probeReady(`http://127.0.0.1:${await freePort()}/`, 1000), false)
      const silent = createTcpServer((socket) => socket.on('error', () => undefined))
      t.after(() => silent.close())
      await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve))
      const address = silent.address()
      assert.ok(address !== null && typeof address === 'object')
      const before = performance.now()
      assert.equal(await probeReady(`http://127.0.0.1:${address.port}/`, 200), false)
      assert.ok(performance.now() - before < 1000, 'it gave up at its timeout')
      assert.equal(await probeReady('ftp://127.0.0.1/', 200), false)
      assert.equal(await probeReady('not a url', 200), false)
    })
  })

  describe('lookAtReady', () => {
    test('an answer, a port that takes the connection, and a refused one are told apart', async (t) => {
      const answering = createServer((_request, response) => {
        response.statusCode = 503
        response.end()
      })
      t.after(() => answering.close())
      assert.equal(await lookAtReady(`http://127.0.0.1:${await listening(answering)}/`, 1000), 'answered')
      const before = performance.now()
      assert.equal(await lookAtReady(`http://127.0.0.1:${await silentPort(t)}/`, 200), 'accepted')
      assert.ok(performance.now() - before < 1000, 'it gave up at its timeout')
      assert.equal(await lookAtReady(`http://127.0.0.1:${await heldPort(t)}/`, 1000), 'accepted', 'a port that closes the connection at once took it')
      assert.equal(await lookAtReady(`http://127.0.0.1:${await freePort()}/`, 1000), 'refused')
      assert.equal(await lookAtReady('ftp://127.0.0.1/', 200), 'unreached')
      assert.equal(await lookAtReady('not a url', 200), 'unreached')
    })

    test('a connection that came while this process was busy past the limit counts', async (t) => {
      const answering = createServer((_request, response) => response.end('up'))
      t.after(() => answering.close())
      const port = await listening(answering)
      const looked = lookAtReady(`http://127.0.0.1:${port}/`, 200)
      const end = performance.now() + 500
      while (performance.now() < end) {
        // Holds this process as a long synchronous call would.
      }
      assert.notEqual(await looked, 'unreached')
    })
  })

  describe('startAppServer', () => {
    test('starts the command in its own process group, waits for ready, logs its output, and stops the whole group', async () => {
      const port = await freePort()
      const logFile = logIn('web')
      const server = await startAppServer({ name: 'web', start: startOf(serverCommand(port, 150), port), logFile }, 5000)
      started.push(server)
      assert.ok(server.status === 'started' && isRunning(server.pid), 'the shell leads a live group')
      const pid = printedPid(logFile)
      assert.equal(await probeReady(`http://127.0.0.1:${port}/`, 1000), true)
      await server.stop(1000)
      assert.equal(await isGoneWithin(pid, 1000), true, 'the server process is gone')
      assert.equal(await isGoneWithin(server.pid, 1000), true, 'its shell is gone')
      assert.equal(await probeReady(`http://127.0.0.1:${port}/`, 500), false)
      assert.match(readFileSync(logFile, 'utf8'), new RegExp(`listening on ${port}\\n`))
    })

    test('a shell that replaces itself with the server after the launch is recorded still has its server stopped', { skip: replacingShell }, async (t) => {
      const port = await freePort()
      const logFile = logIn('replaced')
      const server = await startAppServer({ name: 'web', start: startOf(`sleep 0.3 && exec ${serverCommand(port)}`, port), logFile }, 5000)
      const pid = printedPid(logFile)
      t.after(() => endLeftOver(pid))
      assert.ok(server.status === 'started')
      assert.equal(pid, server.pid, 'the shell became the server, keeping its pid')
      await server.stop(1000)
      assert.equal(await isGoneWithin(pid, 1000), true, 'the server is gone')
      assert.equal(await probeReady(`http://127.0.0.1:${port}/`, 500), false)
    })

    test('a shell that became the server is still stopped when the server never answers', { skip: replacingShell }, async (t) => {
      const port = await heldPort(t)
      const logFile = logIn('replaced-slow')
      const start = startOf(`sleep 0.3 && exec ${serverCommand(port, 60_000)}`, port)
      const error = await startAppServer({ name: 'web', start, logFile }, 1500, freeAtFirst()).then(unexpectedlyReady, (thrown: unknown) => thrown)
      const pid = printedPid(logFile)
      t.after(() => endLeftOver(pid))
      assert.ok(error instanceof AppServerError)
      assert.deepEqual(error.failure, {
        class: 'setup_failed',
        message: `The server for web did not answer at http://127.0.0.1:${port}/health within 1500 ms. Its output is in ${logFile}.`,
      })
      assert.equal(await isGoneWithin(pid, 1000), true, 'the server is gone')
    })

    test('reuses a server that already answers, and never stops it', async (t) => {
      const running = createServer((_request, response) => response.end('up'))
      t.after(() => running.close())
      const port = await listening(running)
      const logFile = logIn('reused')
      const server = await startAppServer({ name: 'web', start: startOf('exit 9', port), logFile }, 5000)
      assert.equal(server.status, 'reused')
      await server.stop(1000)
      assert.equal(await probeReady(`http://127.0.0.1:${port}/`, 1000), true, 'the server still answers')
      assert.equal(existsSync(logFile), false, 'no command ran, so there is no log')
    })

    test('reuses a server whose port takes the connection but answers only after 1500 ms, and starts nothing', async (t) => {
      const slow = createServer((_request, response) => {
        setTimeout(() => response.end('up'), 1500)
      })
      t.after(() => {
        slow.closeAllConnections()
        slow.close()
      })
      const port = await listening(slow)
      const logFile = logIn('slow-reused')
      const server = await startAppServer({ name: 'web', start: startOf('exit 9', port), logFile }, 5000)
      assert.equal(server.status, 'reused')
      assert.ok(server.durationMs >= 1500, `it was used once it answered, after ${server.durationMs} ms`)
      assert.equal(existsSync(logFile), false, 'no command ran, so there is no log')
    })

    test('a server whose port takes the connection and never answers is waited for, fails naming the reuse, and is left running', async (t) => {
      const port = await silentPort(t)
      const logFile = logIn('silent-reused')
      const before = performance.now()
      const error = await startAppServer({ name: 'web', start: startOf('exit 9', port), logFile }, 1500).then(unexpectedlyReady, (thrown: unknown) => thrown)
      assert.ok(error instanceof AppServerError)
      assert.deepEqual(error.failure, {
        class: 'setup_failed',
        message: `Something was already listening at http://127.0.0.1:${port}/health, so Retest used it as the server for web and started nothing, but it did not answer within 1500 ms.`,
      })
      assert.ok(performance.now() - before >= 1500, 'it waited the whole budget')
      assert.equal(existsSync(logFile), false, 'no command ran, so there is no log')
      assert.equal(await lookAtReady(`http://127.0.0.1:${port}/`, 500), 'accepted', 'the server Retest found is still there')
    })

    test('waiting for a server already there stops at once when the run is interrupted', async (t) => {
      const port = await silentPort(t)
      const controller = new AbortController()
      setTimeout(() => controller.abort(), 300)
      const before = performance.now()
      const error = await startAppServer({ name: 'web', start: startOf('exit 9', port), logFile: logIn('silent-interrupted'), signal: controller.signal }, 10_000).then(
        unexpectedlyReady,
        (thrown: unknown) => thrown,
      )
      assert.ok(error instanceof AppServerError)
      assert.deepEqual(error.failure, { class: 'interrupted', message: 'Waiting for the server for web was interrupted.' })
      assert.ok(performance.now() - before < 3000, `it stopped waiting after ${Math.round(performance.now() - before)} ms`)
    })

    test('a first look that reaches nothing starts the command', async () => {
      const port = await freePort()
      const server = await startAppServer({ name: 'web', start: startOf(serverCommand(port), port), logFile: logIn('unreached') }, 5000, firstLookFinds('unreached'))
      started.push(server)
      assert.equal(server.status, 'started')
    })

    test('a server that never becomes ready fails as setup, and its group is ended', async (t) => {
      const port = await heldPort(t)
      const logFile = logIn('slow')
      const start = startOf(serverCommand(port, 60_000), port)
      const error = await startAppServer({ name: 'web', start, logFile }, 700, freeAtFirst()).then(unexpectedlyReady, (thrown: unknown) => thrown)
      assert.ok(error instanceof AppServerError)
      assert.deepEqual(error.failure, {
        class: 'setup_failed',
        message: `The server for web did not answer at http://127.0.0.1:${port}/health within 700 ms. Its output is in ${logFile}.`,
      })
      assert.equal(await isGoneWithin(printedPid(logFile), 1000), true)
    })

    test('a server that exits before it is ready says how it ended', async (t) => {
      const port = await heldPort(t)
      const error = await startAppServer({ name: 'web', start: startOf('exit 3', port), logFile: logIn('exits') }, 5000, freeAtFirst()).then(
        unexpectedlyReady,
        (thrown: unknown) => thrown,
      )
      assert.ok(error instanceof AppServerError)
      assert.match(error.failure.message, /^The server for web exited with exit code 3 before http:\/\/127\.0\.0\.1:\d+\/health answered\./)
    })

    test('a server that ignores SIGTERM is killed after the grace it was given', async () => {
      const port = await freePort()
      const logFile = logIn('stubborn')
      const script = `process.on('SIGTERM', () => {}); require('node:http').createServer((q, r) => r.end()).listen(${port}, '127.0.0.1'); console.log('pid', process.pid)`
      const server = await startAppServer({ name: 'web', start: startOf(`${node} -e ${JSON.stringify(script)}`, port), logFile }, 5000)
      started.push(server)
      const pid = printedPid(logFile)
      const before = performance.now()
      await server.stop(200)
      assert.equal(hasEnded(pid), true)
      assert.ok(performance.now() - before < 2000, 'SIGKILL followed the grace')
    })

    test('hides secret values in the log', async () => {
      const port = await freePort()
      const logFile = logIn('secret')
      const redactor = new Redactor()
      redactor.learn('password', 'hunter2')
      const server = await startAppServer({ name: 'web', start: startOf(serverCommand(port, 0, 'hunter2'), port), logFile, redactor }, 5000)
      started.push(server)
      await server.stop(1000)
      const log = readFileSync(logFile, 'utf8')
      assert.match(log, /password is \{\{password\}\}\n/)
      assert.ok(!log.includes('hunter2'))
    })

    test('stops waiting, and ends the group, when the run is interrupted', async (t) => {
      const port = await heldPort(t)
      const logFile = logIn('interrupted')
      const controller = new AbortController()
      void pidPrinted(logFile).then(() => controller.abort())
      const error = await startAppServer({ name: 'web', start: startOf(serverCommand(port, 60_000), port), logFile, signal: controller.signal }, 10_000, freeAtFirst()).then(
        unexpectedlyReady,
        (thrown: unknown) => thrown,
      )
      assert.ok(error instanceof AppServerError)
      assert.deepEqual(error.failure, { class: 'interrupted', message: 'Starting the server for web was interrupted.' })
      assert.equal(await isGoneWithin(printedPid(logFile), 1000), true)
    })

    test('a server still running when the process exits is ended by the exit hook', async () => {
      const port = await freePort()
      const script = fileURLToPath(new URL('../support/exit-with-server.ts', import.meta.url))
      const child = spawn(process.execPath, ['--conditions=retest-source', script, tempFolder('exit-'), String(port)], { stdio: ['ignore', 'pipe', 'inherit'] })
      let printed = ''
      child.stdout.setEncoding('utf8').on('data', (text: string) => (printed += text))
      const code = await new Promise<number | null>((resolve) => child.once('close', resolve))
      assert.equal(code, 0)
      const pid = Number(/server (\d+)/.exec(printed)?.[1])
      assert.ok(pid > 0, 'the server was started')
      assert.equal(await isGoneWithin(pid, 2000), true, 'the server did not outlive the process that started it')
    })

    test('a folder that does not exist fails before anything starts', async () => {
      const port = await freePort()
      const cwd = join(tempFolder('app-'), 'missing')
      const error = await startAppServer({ name: 'web', start: startOf('true', port, cwd), logFile: logIn('nowhere') }, 1000).catch((thrown: unknown) => thrown)
      assert.ok(error instanceof AppServerError)
      assert.equal(error.failure.message, `The folder the server for web starts in, ${cwd}, does not exist.`)
    })
  })
})

describe('an app with a start command', () => {
  function project(port: number, command: string, timeoutMs = 5000): string {
    const config = `import { chromium, defineConfig } from '@rehearsal-labs/retest'
export default defineConfig({
  apps: {
    web: chromium({
      baseUrl: 'http://127.0.0.1:${port}',
      executablePath: '/fake/chromium',
      start: { command: ${JSON.stringify(command)}, ready: 'http://127.0.0.1:${port}/', timeoutMs: ${timeoutMs} },
    }),
  },
})
`
    const tests = `import { expect, test } from '@rehearsal-labs/retest'
test('opens', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('save-task')).toBeVisible()
})
test('opens again', async ({ page }) => {
  await expect(page.getByTestId('save-task')).toBeVisible()
})
`
    return tempProject({ 'retest.config.ts': config, 'tests/web.retest.ts': tests })
  }

  function serverCommand(port: number, delayMs = 0): string {
    return [process.execPath, serverScript, port, delayMs].map((part) => JSON.stringify(String(part))).join(' ')
  }

  function silentServerCommand(port: number): string {
    const script = `console.log('pid', process.pid); require('node:net').createServer((socket) => socket.on('error', () => {})).listen(${port}, '127.0.0.1')`
    return [process.execPath, '-e', script].map((part) => JSON.stringify(part)).join(' ')
  }

  test('is started once, before the first test that needs it, logged, and stopped when the run ends', async () => {
    const port = await freePort()
    const record = await runProject(project(port, serverCommand(port, 100)), { files: ['tests/web.retest.ts'] })
    assert.equal(record.result.exitCode, 0)
    const [started, ...others] = eventsOfType(record.events, 'app.started')
    assert.deepEqual([started?.app, started?.ready, others.length], ['web', `http://127.0.0.1:${port}/`, 0])
    const types = record.events.map((event) => event.type)
    assert.ok(types.indexOf('app.started') < types.indexOf('test.started'))
    assert.ok(types.indexOf('browser.started') < types.indexOf('test.started'))
    const log = readFileSync(join(record.folder, appLogFile('web')), 'utf8')
    const pid = Number(/pid (\d+)/.exec(log)?.[1])
    assert.equal(await isGoneWithin(pid, 1000), true, 'the server is gone')
    assert.equal(await isGoneWithin(started?.pid ?? 0, 1000), true, 'its shell is gone')
    assert.equal(await probeReady(`http://127.0.0.1:${port}/`, 500), false)
  })

  test('that already answers is reused and left running', async (t) => {
    const server = createServer((_request, response) => response.end('up'))
    const port = await freePort()
    await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve))
    t.after(() => server.close())
    const record = await runProject(project(port, 'exit 1'), { files: ['tests/web.retest.ts'] })
    assert.equal(record.result.exitCode, 0)
    assert.deepEqual(eventsOfType(record.events, 'app.reused').map((event) => event.app), ['web'])
    assert.deepEqual(eventsOfType(record.events, 'app.started'), [])
    assert.equal(await probeReady(`http://127.0.0.1:${port}/`, 1000), true)
  })

  test('that never answers keeps every test that needs it from running, as setup, and the browser launched meanwhile is closed', async () => {
    const port = await freePort()
    const record = await runProject(project(port, silentServerCommand(port), 600), { files: ['tests/web.retest.ts'] })
    const [failed] = eventsOfType(record.events, 'app.failed')
    assert.equal(failed?.failure.class, 'setup_failed')
    assert.match(failed?.failure.message ?? '', new RegExp(`^The server for web did not answer at http://127\\.0\\.0\\.1:${port}/ within 600 ms\\.`))
    assert.deepEqual(record.result.files[0]?.tests.map((result) => [result.status, result.failure?.message]), [
      ['not_run', failed?.failure.message],
      ['not_run', failed?.failure.message],
    ])
    assert.equal(eventsOfType(record.events, 'app.failed').length, 1, 'it is tried once')
    assert.deepEqual([record.result.exitCode, record.browsers.length, record.browsers[0]?.closed], [2, 1, true])
    const log = readFileSync(join(record.folder, appLogFile('web')), 'utf8')
    assert.equal(await isGoneWithin(Number(/pid (\d+)/.exec(log)?.[1]), 1000), true)
  })
})

// ---------------------------------------------------------------------------
// BrowserPool: target sharing, spreads, warming, disconnect & cleanup proofs
// ---------------------------------------------------------------------------

describe('browser pool', () => {
  function appOf(name: string, ...targets: LoadedTarget[]): LoadedApp {
    return { name, targets: new Map(targets.map((target) => [target.name, target])) }
  }

  const stable: LoadedTarget = { name: 'stable', browser: 'chromium', headless: true, executablePath: '/fake/stable' }
  const beta: LoadedTarget = { name: 'beta', browser: 'chromium', headless: true, executablePath: '/fake/beta' }
  const phone: LoadedTarget = { ...stable, name: 'phone', emulate: 'Pixel 9' }

  function pool(overrides: Partial<BrowserPoolOptions> = {}): { pool: BrowserPool; started: StartedTarget[]; lost: string[]; launched: ReturnType<typeof fakeLauncher> } {
    const launched = fakeLauncher()
    const started: StartedTarget[] = []
    const lost: string[] = []
    const options: BrowserPoolOptions = {
      launch: launched.launch,
      logFile: (app, target) => `/logs/${app}-${target}.log`,
      headless: true,
      named: true,
      timeouts: quickTimeouts,
      stopped: new Promise(() => {}),
      interruption: () => undefined,
      onStarted: (entry) => void started.push(entry),
      onLost: (_browser, reason) => void lost.push(reason),
      ...overrides,
    }
    return { pool: new BrowserPool(options), started, lost, launched }
  }

  describe('BrowserPool', () => {
    test('a pipe disconnect holds the browser lease until its close succeeds', async () => {
      const { pool: browsers, launched } = pool()
      const ready = await browsers.ensure(appOf('web', stable), stable)
      assert.ok(ready.ok)
      let free = false
      const proof = browsers.whenFree(ready.value.browser).then(() => { free = true })
      launched.browsers[0]?.disconnect('the pipe closed before the process stopped')
      await new Promise<void>((resolve) => setImmediate(resolve))
      assert.equal(free, false)
      await browsers.close()
      await proof
      assert.equal(free, true)
    })

    test('a failed browser cleanup is reported and its free proof stays pending', async () => {
      const { pool: browsers, launched } = pool()
      const ready = await browsers.ensure(appOf('web', stable), stable)
      assert.ok(ready.ok)
      const browser = launched.browsers[0]
      assert.ok(browser !== undefined)
      browser.close = async () => { throw new BrowserError({ class: 'cleanup_failed', message: 'The owned process could not be stopped.' }) }
      let free = false
      void browsers.whenFree(browser).then(() => { free = true })
      await assert.rejects(browsers.close(), (error: unknown) => error instanceof BrowserError && error.failure.class === 'cleanup_failed')
      await new Promise<void>((resolve) => setImmediate(resolve))
      assert.equal(free, false)
    })

    test('a runtime process proof frees the lease even when closing reports another cleanup failure', async () => {
      const { pool: browsers, launched } = pool()
      const ready = await browsers.ensure(appOf('web', stable), stable)
      assert.ok(ready.ok)
      const browser = launched.browsers[0]
      assert.ok(browser !== undefined)
      const gone = Promise.withResolvers<void>()
      Object.defineProperty(browser, 'gone', { value: gone.promise })
      browser.close = async () => { throw new BrowserError({ class: 'cleanup_failed', message: 'The process stopped but closing its log failed.' }) }
      let free = false
      const proof = browsers.whenFree(browser).then(() => { free = true })
      await assert.rejects(browsers.close(), /closing its log failed/)
      assert.equal(free, false)
      gone.resolve()
      await proof
      assert.equal(free, true)
    })

    test('launches each distinct target once, and tells of each app target the first time it is used', async () => {
      const { pool: browsers, started, launched } = pool()
      const web = appOf('web', stable, beta)
      const admin = appOf('admin', stable)
      const first = await browsers.ensure(web, stable)
      const again = await browsers.ensure(web, stable)
      const shared = await browsers.ensure(admin, stable)
      await browsers.ensure(web, beta)
      assert.ok(first.ok && again.ok && shared.ok)
      assert.equal(first.value.browser, shared.value.browser, 'apps on the same target share its browser')
      assert.deepEqual(launched.browsers.map((browser) => [browser.executablePath, browser.launchOptions.logFile]), [
        ['/fake/stable', '/logs/web-stable.log'],
        ['/fake/beta', '/logs/web-beta.log'],
      ])
      assert.deepEqual(started.map(({ info, pid }) => [info.app, info.target?.name, pid]), [
        ['web', 'stable', launched.browsers[0]?.pid],
        ['admin', 'stable', launched.browsers[0]?.pid],
        ['web', 'beta', launched.browsers[1]?.pid],
      ])
      assert.equal(browsers.started.length, 3)
    })

    test("an emulated target is a browser of its own, and its pages get the emulation of Playwright's device", async () => {
      const { pool: browsers, started, launched } = pool()
      const web = appOf('web', stable, phone)
      await browsers.ensure(web, stable)
      const emulated = await browsers.ensure(web, phone)
      assert.ok(emulated.ok)
      assert.equal(launched.browsers.length, 2)
      assert.deepEqual(emulated.value.emulation, (await playwrightDevice('Pixel 9'))?.emulation)
      assert.deepEqual(started[1]?.info.target, { name: 'phone', emulation: emulated.value.emulation, device: 'Pixel 9' })
    })

    test('--headed shows every browser; otherwise each target keeps its own setting', async () => {
      const headed = { ...stable, name: 'headed', headless: false }
      const shown = pool({ headless: false })
      await shown.pool.ensure(appOf('web', stable), stable)
      assert.equal(shown.launched.browsers[0]?.launchOptions.headless, false)
      const own = pool()
      await own.pool.ensure(appOf('web', headed), headed)
      assert.equal(own.launched.browsers[0]?.launchOptions.headless, false)
    })

    test('a browser that fails to launch fails every app target that needs it without trying again', async () => {
      let attempts = 0
      const failing = pool({
        launch: async () => {
          attempts++
          throw new LaunchError('No browser at /fake/stable.')
        },
      })
      const web = appOf('web', stable)
      const first = await failing.pool.ensure(web, stable)
      const second = await failing.pool.ensure(appOf('admin', stable), stable)
      assert.deepEqual([first, second].map((opened) => (opened.ok ? undefined : opened.failure)), [
        { class: 'setup_failed', message: 'No browser at /fake/stable.' },
        { class: 'setup_failed', message: 'No browser at /fake/stable.' },
      ])
      assert.equal(attempts, 1)
    })

    test('a lost browser is not launched again: later tests are told it was lost, and the pool says so once', async () => {
      const { pool: browsers, lost, launched } = pool()
      const web = appOf('web', stable)
      await browsers.ensure(web, stable)
      const [browser] = launched.browsers
      assert.ok(browser && browsers.connected(browser))
      browser.disconnect('The browser process exited.')
      browser.disconnect('again')
      const later = await browsers.ensure(web, stable)
      assert.deepEqual(later, { ok: false, failure: { class: 'session_lost', message: 'Not run: the browser was lost earlier in this run. The browser process exited.' } })
      assert.deepEqual(lost, ['The browser process exited.'])
      assert.equal(browsers.connected(browser), false)
      assert.equal(launched.browsers.length, 1)
    })

    test("milestone 1's browser names no app or target", async () => {
      const { pool: browsers, started } = pool({ named: false })
      await browsers.ensure(appOf('page', stable), stable)
      assert.deepEqual(started[0]?.info, { product: 'FakeChromium', version: '140.0.0.0', executablePath: '/fake/stable' })
    })

    test('closes every browser once, including one that was lost, and refuses targets afterwards', async () => {
      const { pool: browsers, launched } = pool()
      await browsers.ensure(appOf('web', stable, beta), stable)
      await browsers.ensure(appOf('web', stable, beta), beta)
      launched.browsers[1]?.disconnect('gone')
      await Promise.all([browsers.close(), browsers.close()])
      assert.deepEqual(launched.browsers.map((browser) => [browser.closed, browser.closeBudget]), [[true, quickTimeouts.cleanup], [true, quickTimeouts.cleanup]])
      const after = await browsers.ensure(appOf('web', stable), stable)
      assert.equal(after.ok, false)
    })

    test('a setup queued or in flight when the pool closes launches nothing the close leaves behind', async () => {
      const gate = Promise.withResolvers<void>()
      const fake = fakeLauncher()
      const launches: string[] = []
      const { pool: browsers, started } = pool({
        launch: async (options, timeoutMs) => {
          launches.push(options.executablePath)
          if (options.executablePath === '/fake/beta') await gate.promise
          return fake.launch(options, timeoutMs)
        },
      })
      const web = appOf('web', stable, beta, phone)
      const first = await browsers.ensure(web, stable)
      assert.ok(first.ok)
      const second = browsers.ensure(web, beta)
      const third = browsers.ensure(web, phone)
      await new Promise((resolve) => setTimeout(resolve, 20))
      const closing = browsers.close()
      gate.resolve()
      const [beta2, phone3] = await Promise.all([second, third])
      await closing
      assert.deepEqual([beta2.ok, phone3.ok], [false, false], 'neither target is handed a browser')
      assert.deepEqual(launches, ['/fake/stable', '/fake/beta'], 'the queued launch never starts')
      assert.deepEqual(fake.browsers.map((browser) => [browser.executablePath, browser.closed]), [['/fake/stable', true], ['/fake/beta', true]], 'the launch in flight is closed with the rest')
      assert.deepEqual(started.map(({ info }) => info.target?.name), ['stable'], 'nothing is announced after the close')
    })
  })

  describe('a target spread over several browsers', () => {
    test('each worker keeps to one browser, the first is told with how many there are, and the result lists the target once', async () => {
      const { pool: browsers, started, launched } = pool({ logFile: (app, target, instance) => `/logs/${app}-${target}-${instance}.log` })
      const web = appOf('web', stable)
      browsers.spread(web, stable, 2)
      const [zero, one, two] = await Promise.all([browsers.ensure(web, stable, 0), browsers.ensure(web, stable, 1), browsers.ensure(web, stable, 2)])
      assert.ok(zero.ok && one.ok && two.ok)
      assert.notEqual(zero.value.browser, one.value.browser)
      assert.equal(two.value.browser, zero.value.browser, 'the third worker shares the first browser')
      assert.deepEqual(launched.browsers.map((browser) => browser.launchOptions.logFile), ['/logs/web-stable-0.log', '/logs/web-stable-1.log'])
      assert.deepEqual(started.map(({ instance, instances, pid }) => [instance, instances, pid]), [
        [undefined, 2, launched.browsers[0]?.pid],
        [2, undefined, launched.browsers[1]?.pid],
      ])
      assert.equal(browsers.started.length, 1)
    })

    test('warming launches every browser of the target, which a later test finds ready', async () => {
      const { pool: browsers, launched } = pool()
      const web = appOf('web', stable)
      browsers.spread(web, stable, 3)
      browsers.warm(web, stable)
      const last = await browsers.ensure(web, stable, 2)
      assert.ok(last.ok)
      assert.equal(launched.browsers.length, 3)
      await browsers.ensure(web, stable, 0)
      await browsers.ensure(web, stable, 5)
      assert.equal(launched.browsers.length, 3, 'nothing launches twice')
    })

    test('a lost browser keeps only its own workers from running; the others go on in theirs', async () => {
      const { pool: browsers, launched, lost } = pool()
      const web = appOf('web', stable)
      browsers.spread(web, stable, 2)
      await browsers.ensure(web, stable, 0)
      await browsers.ensure(web, stable, 1)
      launched.browsers[1]?.disconnect('The browser process exited.')
      const onLost = await browsers.ensure(web, stable, 1)
      const onOther = await browsers.ensure(web, stable, 0)
      assert.deepEqual(onLost, { ok: false, failure: { class: 'session_lost', message: 'Not run: the browser was lost earlier in this run. The browser process exited.' } })
      assert.ok(onOther.ok)
      assert.deepEqual(lost, ['The browser process exited.'])
      await browsers.close()
      assert.deepEqual(launched.browsers.map((browser) => browser.closed), [true, true])
    })

    test('one browser is the default, and a count that is not a whole number from 1 is refused', async () => {
      const { pool: browsers, started, launched } = pool()
      const web = appOf('web', stable)
      const [zero, one] = await Promise.all([browsers.ensure(web, stable, 0), browsers.ensure(web, stable, 1)])
      assert.ok(zero.ok && one.ok)
      assert.equal(zero.value.browser, one.value.browser)
      assert.equal(launched.browsers.length, 1)
      assert.deepEqual([started[0]?.instance, started[0]?.instances], [undefined, undefined])
      assert.throws(() => browsers.spread(web, stable, 0), /A target runs in a whole number of browsers from 1, received 0\./)
      assert.throws(() => browsers.spread(web, stable, 1.5), /received 1\.5\./)
    })
  })

  describe('targets with spreads of their own', () => {
    test('one target spread over two browsers leaves another in one, whichever worker asks', async () => {
      const { pool: browsers, launched } = pool()
      const web = appOf('web', stable, beta)
      browsers.spread(web, stable, 2)
      const stableOnes = await Promise.all([browsers.ensure(web, stable, 0), browsers.ensure(web, stable, 1)])
      const betaOnes = await Promise.all([browsers.ensure(web, beta, 0), browsers.ensure(web, beta, 1)])
      assert.ok(stableOnes.every((ready) => ready.ok) && betaOnes.every((ready) => ready.ok))
      assert.deepEqual(launched.browsers.map((browser) => browser.executablePath), ['/fake/stable', '/fake/stable', '/fake/beta'])
    })
  })

  describe('browsers launched ahead of the first test', () => {
    test('the browsers one target is spread over launch at the same time, each as its worker asks', async () => {
      const fake = fakeLauncher()
      let begun = 0
      const both = Promise.withResolvers<void>()
      const { pool: browsers } = pool({
        launch: async (options, timeoutMs) => {
          begun += 1
          if (begun === 2) both.resolve()
          await both.promise
          return fake.launch(options, timeoutMs)
        },
      })
      const web = appOf('web', stable)
      browsers.spread(web, stable, 2)
      const [zero, one] = await Promise.all([browsers.ensure(web, stable, 0), browsers.ensure(web, stable, 1)])
      assert.deepEqual([zero.ok, one.ok], [true, true], JSON.stringify([zero, one]))
      assert.equal(fake.browsers.length, 2)
    })

    test('a warmed browser is told only once a test asks for it, and that test takes the launch the warm began', async () => {
      const { pool: browsers, started, launched } = pool({ logFile: (app, target, instance) => `/logs/${app}-${target}-${instance}.log` })
      const web = appOf('web', stable)
      browsers.spread(web, stable, 2)
      browsers.warm(web, stable)
      const second = await browsers.ensure(web, stable, 1)
      assert.ok(second.ok)
      assert.deepEqual(launched.browsers.map((browser) => browser.launchOptions.logFile), ['/logs/web-stable-0.log', '/logs/web-stable-1.log'], 'the warm launched both')
      assert.deepEqual(started.map(({ instance, instances }) => [instance, instances]), [[2, undefined]], 'only the browser a test asked for is told')
      assert.equal(browsers.started.length, 1, 'the result lists the target by the browser a test asked for, whichever it is')
      const first = await browsers.ensure(web, stable, 0)
      assert.ok(first.ok)
      assert.equal(first.value.browser, launched.browsers[0])
      assert.deepEqual(started.map(({ instance, instances }) => [instance, instances]), [[2, undefined], [undefined, 2]])
      assert.equal(launched.browsers.length, 2, 'nothing launches twice')
    })

    test('a warmed browser no test asks for closes with the pool, untold, and its log goes; a used one keeps its log', async () => {
      const folder = mkdtempSync(join(tmpdir(), 'retest-pool-logs-'))
      const fake = fakeLauncher()
      const { pool: browsers, started } = pool({
        logFile: (app, target, instance) => join(folder, `${app}-${target}-${instance}.log`),
        launch: async (options, timeoutMs) => {
          writeFileSync(options.logFile, 'the browser wrote this\n')
          return fake.launch(options, timeoutMs)
        },
      })
      const web = appOf('web', stable)
      browsers.spread(web, stable, 2)
      browsers.warm(web, stable)
      assert.ok((await browsers.ensure(web, stable, 0)).ok)
      await browsers.close()
      assert.deepEqual(fake.browsers.map((browser) => browser.closed), [true, true])
      assert.deepEqual(started.map(({ info }) => info.target?.name), ['stable'])
      assert.deepEqual(readdirSync(folder), ['web-stable-0.log'])
      rmSync(folder, { recursive: true, force: true })
    })

    test('a warmed launch that fails while no test asks for it leaves no log once the pool closes', async () => {
      const folder = mkdtempSync(join(tmpdir(), 'retest-pool-logs-'))
      const { pool: browsers, started } = pool({
        logFile: (app, target, instance) => join(folder, `${app}-${target}-${instance}.log`),
        launch: async (options) => {
          writeFileSync(options.logFile, 'the browser said why it stopped\n')
          throw new LaunchError('No browser at /fake/stable.')
        },
      })
      const web = appOf('web', stable)
      browsers.warm(web, stable)
      await browsers.close()
      assert.deepEqual(started, [])
      assert.deepEqual(readdirSync(folder), [])
      rmSync(folder, { recursive: true, force: true })
    })

    test('a warmed launch that fails reaches the test that asks for it with the same failure, and is not tried again', async () => {
      let attempts = 0
      const { pool: browsers, started } = pool({
        launch: async () => {
          attempts += 1
          throw new LaunchError('No browser at /fake/stable.')
        },
      })
      const web = appOf('web', stable)
      browsers.warm(web, stable)
      const opened = await browsers.ensure(web, stable)
      assert.deepEqual(opened, { ok: false, failure: { class: 'setup_failed', message: 'No browser at /fake/stable.' } })
      assert.equal(attempts, 1)
      assert.deepEqual(started, [])
    })

    test('warming for a worker launches only the browser that worker will be given', async () => {
      const { pool: browsers, launched } = pool({ logFile: (app, target, instance) => `/logs/${app}-${target}-${instance}.log` })
      const web = appOf('web', stable)
      browsers.spread(web, stable, 3)
      browsers.warm(web, stable, 4)
      assert.ok((await browsers.ensure(web, stable, 1)).ok)
      assert.deepEqual(launched.browsers.map((browser) => browser.launchOptions.logFile), ['/logs/web-stable-1.log'])
    })

    test('a warmed browser lost before any test asked for it is told when one asks, and that test is told it was lost', async () => {
      const { pool: browsers, started, launched } = pool()
      const web = appOf('web', stable)
      browsers.warm(web, stable)
      for (let turn = 0; turn < 100 && !(launched.browsers[0] !== undefined && browsers.connected(launched.browsers[0])); turn += 1) await new Promise<void>((resolve) => setImmediate(resolve))
      assert.ok(launched.browsers[0] !== undefined && browsers.connected(launched.browsers[0]), 'the warm launched the browser')
      launched.browsers[0].disconnect('The browser process exited.')
      const opened = await browsers.ensure(web, stable)
      assert.deepEqual(opened, { ok: false, failure: { class: 'session_lost', message: 'Not run: the browser was lost earlier in this run. The browser process exited.' } })
      assert.deepEqual(started.map(({ pid }) => pid), [launched.browsers[0].pid])
      assert.equal(launched.browsers.length, 1, 'a lost browser is not launched again')
    })
  })
})

// ---------------------------------------------------------------------------
// Electron targets: validation, pool isolation, reporting, execution records
// ---------------------------------------------------------------------------

describe('electron targets', () => {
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
      this.#window = new FakeBrowser({ capabilities: playwrightElectronCapabilities }, { executablePath: options.executablePath, logFile: options.logFile, headless: false }, pid)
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

    lose(reason: string): void {
      if (!this.connected) return
      this.connected = false
      for (const listener of this.#listeners) listener(reason)
    }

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
    const target = setup.target ?? desktopTarget
    const app: LoadedApp = { name: 'desktop', targets: new Map<string, LoadedTarget>([[target.name, target]]) }
    const pool = new BrowserPool({
      launch: browsers.launch,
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
    return { pool, app, target, apps, announced, lost, browsers: browsers.browsers }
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
      const separator = escapePattern(sep)
      const give = process.platform === 'win32' ? "Give the Electron binary: electron\\.exe in Electron's own build\\." : 'Give the Electron binary, inside Electron\\.app on macOS: Electron\\.app/Contents/MacOS/Electron\\.'
      const refusals: [ElectronLaunchOptions, RegExp][] = [
        [options(join(folder, 'missing'), app), new RegExp(`^No Electron binary at .*${separator}missing\\. ${give}$`)],
        [options(bundle, app), new RegExp(`Electron\\.app is a folder\\. Give the executable inside it: .*Electron\\.app${separator}Contents${separator}MacOS${separator}Electron for Electron's own build\\.$`)],
        [options(executable, join(folder, 'nowhere')), new RegExp(`^No Electron app at .*${separator}nowhere: give the app's folder, which holds its package\\.json, or its entry file\\.$`)],
        [options(executable, empty), /empty holds no package\.json or index\.js, so Electron would not find an app in it\.$/],
      ]
      for (const [given, message] of refusals) {
        await assert.rejects(checkElectronFiles(given.executablePath, given.appPath), (error: unknown) => error instanceof LaunchError && message.test(error.message))
      }
    })

    test('a binary that may not run is refused before anything starts', { skip: unixOnly('a Windows file has no execute bits, so any file there may be started') }, async (t) => {
      const folder = await scratch(t)
      const app = join(folder, 'desktop')
      await mkdir(app)
      await writeFile(join(app, 'package.json'), '{}\n')
      const notExecutable = join(folder, 'plain')
      await writeFile(notExecutable, '')
      const given: ElectronLaunchOptions = { executablePath: notExecutable, appPath: app, args: [], userDataDir: join(folder, 'user-data'), windowsFile: join(folder, 'windows.json'), logFile: join(folder, 'electron.log'), app: 'desktop', target: 'electron', launch: 1 }
      await assert.rejects(checkElectronFiles(given.executablePath, given.appPath), (error: unknown) => error instanceof LaunchError && /plain is not executable\. Allow it to run, or give another Electron binary\.$/.test(error.message))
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
      const { pool, app, target, apps, announced, browsers } = electronPool()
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
      assert.equal(browsers.length, 0, 'no browser stands in')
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
        const result = await new RunSession({ options, reporters: [], launch: fakeLauncher().launch, store, launchElectron: launchApp }).run()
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
      assert.equal(opened.failure.message, "Not supported: savedState\nThe Playwright driver on an Electron app cannot save or restore a sign-in state in an app that keeps its own storage.\nSet userDataDir to keep the app's data from one launch to the next.")
      assert.deepEqual(opened.failure.details, { capability: 'savedState', driver: 'playwright', drives: 'electron', inputSent: false })
    })

    test("a setup's sign-in state the app cannot give", async (t) => {
      const app = new FakeElectron(launchOptionsOf('desktop'), 7001)
      const page = await app.newPage({}, 1000)
      const session: SessionIdentity = { sessionId: 'k3v9q0x2mb:desktop', owner: { runId: 'run', testId: 'tests/desktop.retest.ts > signs in', attemptId: 'k3v9q0x2mb', app: 'desktop' }, runtime: app.identity }
      const unsaved = await saveState(pagesContext(t), { app: 'desktop', page, browser: app, touch: false, session }, 'signed-in', 'electron')
      assert.equal(unsaved?.class, 'unsupported')
      assert.equal(unsaved?.message, "Not supported: savedState\nThe Playwright driver on an Electron app cannot save or restore a sign-in state in an app that keeps its own storage.\nSet userDataDir to keep the app's data from one launch to the next.")
    })
  })
})

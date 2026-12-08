import type { ElectronLaunchOptions, ElectronRuntime } from '../../src/driver/electron.ts'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import { connect } from 'node:net'
import { homedir, networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { ELECTRON_FILES_MAIN, ELECTRON_FILES_PAGE } from '../fixtures/task-app/files-page.ts'
import { LaunchError } from '../../src/driver/contract.ts'
import { inspectorFuseOff, launchElectron, packagedAppRefusal } from '../../src/driver/playwright/electron.ts'
import { launchPlaywright } from '../../src/driver/playwright/index.ts'
import { electronHostRefusal, fuseFile, readInspectFuse } from '../../src/driver/playwright/electron-launch.ts'
import { loadPlaywright } from '../../src/driver/playwright/library.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { assertOk, browserPath, byTestId, click, closeMs, observeUntil, setupMs } from './browser-harness.ts'
import { repositoryRoot, scratchFolder } from './cli-harness.ts'

// Lane B8: an Electron app on the Playwright driver, on a real Electron binary. What Retest adds to Playwright's launch
// (the environment, the data folder, the keychain, the sandbox), the two ports Playwright opens and who can reach them,
// a binary refused by name before anything starts, an alert the first window shows as it loads, a window the main
// process makes, an address opened in a window, and nothing of the app left once it closes.

const electronVersion = '44.5.1'
const givenBinary = process.env['RETEST_TEST_ELECTRON']
const electronBinary = givenBinary ?? join(homedir(), 'Library/Caches/retest-proofs/electron', electronVersion, 'dist/Electron.app/Contents/MacOS/Electron')
// Electron's tests run where Retest runs an Electron app: macOS and Windows on GitHub. On Linux, which stays out of 0.6.0
// (C-099), the driver refuses every Electron app by name, which the first case proves; elsewhere without a build they skip.
const unverified =
  process.platform === 'linux'
    ? 'unverified: Electron on Linux is not part of 0.6.0 (C-099), and Retest refuses it by name, so no Electron app was run'
    : process.platform !== 'darwin' && givenBinary === undefined
      ? `unverified: RETEST_TEST_ELECTRON is not set, and Retest has no route yet to an Electron build on ${process.platform}, so no Electron app was run`
      : false
const fixtureApp = join(repositoryRoot, 'tests/fixtures/electron')
const firstPage = pathToFileURL(join(fixtureApp, 'renderer/index.html')).href
const sentinel = Buffer.from('dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX', 'latin1')

function launchOptions(folder: string, extra: Partial<ElectronLaunchOptions> = {}): ElectronLaunchOptions {
  return { executablePath: electronBinary, appPath: fixtureApp, args: [], windowsFile: join(folder, 'windows.json'), logFile: join(folder, 'electron.log'), app: 'desk', target: 'electron', launch: 1, ...extra }
}

async function launched(t: TestContext, options: ElectronLaunchOptions): Promise<ElectronRuntime> {
  const app = await launchElectron(options, defaultTimeouts.setup)
  t.after(() => app.close(defaultTimeouts.cleanup).catch(() => undefined))
  return app
}

// Whether a process is still there.
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'EPERM'
  }
}

// The command line a process was started with.
function commandLine(pid: number): string {
  if (process.platform === 'win32') {
    return execFileSync('powershell', ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`], { encoding: 'utf8' }).trim()
  }
  return execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).trim()
}

// Every TCP address a process listens on, as host and port.
function listening(pid: number): { host: string; port: number }[] {
  const parse = (address: string): { host: string; port: number } => {
    const colon = address.lastIndexOf(':')
    return { host: address.slice(0, colon).replace(/^\[|\]$/g, ''), port: Number(address.slice(colon + 1)) }
  }
  if (process.platform === 'win32') {
    const printed = execFileSync('powershell', ['-NoProfile', '-Command', `Get-NetTCPConnection -State Listen -OwningProcess ${pid} | ForEach-Object { "$($_.LocalAddress):$($_.LocalPort)" }`], { encoding: 'utf8' })
    return printed.split(/\r?\n/).filter((line) => line.trim() !== '').map((line) => parse(line.trim()))
  }
  if (process.platform === 'darwin') {
    const printed = spawnSync('lsof', ['-nP', '-a', '-p', String(pid), '-iTCP', '-sTCP:LISTEN', '-Fn'], { encoding: 'utf8' }).stdout
    return printed.split('\n').filter((line) => line.startsWith('n')).map((line) => parse(line.slice(1)))
  }
  // Linux: the process's sockets, by inode, against the kernel's table of listening ones.
  const inodes = new Set(readdirSync(`/proc/${pid}/fd`).flatMap((fd) => {
    try {
      const link = readlinkSync(`/proc/${pid}/fd/${fd}`)
      return link.startsWith('socket:[') ? [link.slice(8, -1)] : []
    } catch {
      return []
    }
  }))
  return ['/proc/net/tcp', '/proc/net/tcp6'].flatMap((table) => readFileSync(table, 'utf8').split('\n').slice(1).flatMap((row) => {
    const fields = row.trim().split(/\s+/)
    const [local, , state, , , , , , , inode] = fields
    if (local === undefined || state !== '0A' || inode === undefined || !inodes.has(inode)) return []
    const [hex, port] = local.split(':')
    const host = hex === '0100007F' ? '127.0.0.1' : hex === '00000000' ? '0.0.0.0' : hex ?? ''
    return [{ host, port: Number.parseInt(port ?? '0', 16) }]
  }))
}

async function getJson(port: number, path: string): Promise<{ status: number; body: string } | undefined> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(3000) })
    return { status: response.status, body: await response.text() }
  } catch {
    return undefined
  }
}

// What a port answers a WebSocket upgrade to `path` with: an upgrade, an HTTP status, or a closed connection.
function upgradeAnswer(port: number, path: string): Promise<'upgraded' | 'closed' | number> {
  return new Promise((resolve) => {
    const asking = httpRequest({ host: '127.0.0.1', port, path, timeout: 3000, headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': randomBytes(16).toString('base64') } }) // a loopback port answers at once or never
    asking.on('upgrade', (_response, socket) => {
      socket.destroy()
      resolve('upgraded')
    })
    asking.on('response', (response) => {
      response.resume()
      resolve(response.statusCode ?? 0)
    })
    asking.on('error', () => resolve('closed'))
    asking.on('timeout', () => {
      asking.destroy()
      resolve('closed')
    })
    asking.end()
  })
}

// Whether a TCP connection to `host:port` opens within two seconds.
function opens(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port, timeout: 2000 }) // a port that answers opens at once; one that does not is the finding
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('error', () => resolve(false))
    socket.once('timeout', () => {
      socket.destroy()
      resolve(false)
    })
  })
}

// A file that holds Electron's fuse wire with the inspector's fuse off, and can be run: what a build with that fuse off
// holds, for the refusal, which reads the wire and never starts the binary.
function fakeBinary(folder: string, wire: Buffer | undefined): string {
  const app = join(folder, 'Desk.app')
  const executable = process.platform === 'darwin' ? join(app, 'Contents', 'MacOS', 'Desk') : join(folder, process.platform === 'win32' ? 'desk.exe' : 'desk')
  const fuses = fuseFile(executable)
  mkdirSync(join(executable, '..'), { recursive: true })
  mkdirSync(join(fuses, '..'), { recursive: true })
  writeFileSync(executable, process.platform === 'win32' ? 'MZ' : '#!/bin/sh\nexit 0\n')
  chmodSync(executable, 0o755)
  if (wire !== undefined) writeFileSync(fuses, Buffer.concat([Buffer.alloc(4096), wire, Buffer.alloc(64)]))
  return executable
}

test('a build with its inspector fuse off, a binary that is not Electron and a packaged app are refused by name before anything starts, and on Linux every Electron app is', async (t) => {
  const folder = await scratchFolder(t, 'retest-b8-fuses-')
  const appPath = join(folder, 'app')
  mkdirSync(appPath)
  writeFileSync(join(appPath, 'package.json'), JSON.stringify({ name: 'desk', main: 'main.js' }))
  const off = fakeBinary(join(folder, 'off'), Buffer.concat([sentinel, Buffer.from([1, 8]), Buffer.from('01001101', 'latin1')]))
  const plain = fakeBinary(join(folder, 'plain'), undefined)
  // A packaged build: Electron with its fuse on, which carries an app of its own beside its binary.
  const packaged = fakeBinary(join(folder, 'packaged'), Buffer.concat([sentinel, Buffer.from([1, 8]), Buffer.from('01011101', 'latin1')]))
  const carried = process.platform === 'darwin' ? join(packaged, '..', '..', 'Resources', 'app.asar') : join(packaged, '..', 'resources', 'app.asar')
  mkdirSync(join(carried, '..'), { recursive: true })
  writeFileSync(carried, '')
  const refused = (executablePath: string, said: (message: string) => void) =>
    assert.rejects(launchElectron({ ...launchOptions(folder), executablePath, appPath }, defaultTimeouts.setup), (error: unknown) => {
      assert.ok(error instanceof LaunchError)
      said(error.message)
      return true
    })
  const startedAt = performance.now()
  if (process.platform === 'linux') {
    // Electron on Linux stays out of 0.6.0 (C-099): whatever the binary, nothing starts.
    for (const binary of [off, plain, packaged]) await refused(binary, (message) => assert.equal(message, electronHostRefusal('desk', 'linux')))
  } else {
    await refused(off, (message) => assert.equal(message, inspectorFuseOff(off)))
    await refused(plain, (message) => assert.match(message, /is not Electron: its files name no Electron release, and it holds no Electron fuses\. Give the Electron binary/))
    await refused(packaged, (message) => assert.equal(message, packagedAppRefusal(packaged, carried)))
  }
  assert.ok(performance.now() - startedAt < 5000, 'each was refused at once, with nothing started and waited for')
})

test("the pinned Electron's inspector fuse reads as on", { skip: unverified }, async () => {
  assert.equal(await readInspectFuse(fuseFile(electronBinary)), 'on')
})

test("an Electron app starts with Retest's environment, data folder, keychain and sandbox, and leaves nothing once it closes", { timeout: 120_000, skip: unverified }, async (t) => {
  const folder = await scratchFolder(t, 'retest-b8-start-')
  const saved = { hidden: process.env['RETEST_B8_HIDDEN'], visible: process.env['RETEST_B8_VISIBLE'], node: process.env['ELECTRON_RUN_AS_NODE'] }
  process.env['RETEST_B8_HIDDEN'] = 'hidden-b8-value'
  process.env['RETEST_B8_VISIBLE'] = 'yes'
  process.env['ELECTRON_RUN_AS_NODE'] = '1'
  let app: ElectronRuntime
  try {
    app = await launched(t, launchOptions(folder, { args: ['--show-variables=RETEST_B8_HIDDEN,RETEST_B8_VISIBLE,ELECTRON_RUN_AS_NODE'], hiddenVariables: ['RETEST_B8_HIDDEN'] }))
  } finally {
    for (const [name, value] of [['RETEST_B8_HIDDEN', saved.hidden], ['RETEST_B8_VISIBLE', saved.visible], ['ELECTRON_RUN_AS_NODE', saved.node]] as const) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
  assert.deepEqual([app.product, app.version, app.electron.version, app.identity.engine], ['Electron', electronVersion, electronVersion, 'chromium'])
  assert.match(app.userAgent, /Electron\/44\.5\.1/)
  assert.match(app.electron.chromium, /^\d+\.\d+\.\d+\.\d+$/)
  const page = await app.newPage({}, defaultTimeouts.setup)
  assert.equal(page.url, firstPage, "the window's first address is known before anything navigates")
  await observeUntil(page, 'variable-RETEST_B8_HIDDEN', (shown) => shown.text === 'absent')
  await observeUntil(page, 'variable-ELECTRON_RUN_AS_NODE', (shown) => shown.text === 'absent')
  await observeUntil(page, 'variable-RETEST_B8_VISIBLE', (shown) => shown.text === 'present')

  const started = commandLine(app.pid)
  t.diagnostic(`main process: ${started}`)
  assert.match(started, /--user-data-dir=/)
  assert.equal(started.includes('--no-sandbox'), false, 'the sandbox stays on')
  assert.equal(started.includes('--use-mock-keychain'), process.platform === 'darwin', "Chromium's fake keychain on macOS only")
  const log = () => readFileSync(join(folder, 'electron.log'), 'utf8')
  const dataFolder = /^\[retest\] the app's data folder is (.+)$/m.exec(log())?.[1]
  assert.ok(dataFolder !== undefined && existsSync(dataFolder), log())
  assert.ok(started.includes(dataFolder) || started.includes(dataFolder.replace(/^\/private/, '')), 'the app runs on the folder the log names')

  await page.dispose(defaultTimeouts.cleanup)
  await app.gone
  assert.equal(alive(app.pid), false, 'the main process is gone')
  if (process.platform !== 'win32') assert.equal(spawnSync('pgrep', ['-g', String(app.pid)], { encoding: 'utf8' }).stdout.trim(), '', 'no process of its group is left')
  assert.equal(existsSync(dataFolder), false, "Retest's data folder went with the app")
  const record: unknown = JSON.parse(readFileSync(join(folder, 'windows.json'), 'utf8'))
  assert.ok(typeof record === 'object' && record !== null && 'pid' in record && 'windows' in record)
  assert.equal(record.pid, app.pid)
  assert.deepEqual(Array.isArray(record.windows) ? record.windows.map((window: { window: number; reachable: boolean }) => [window.window, window.reachable]) : [], [[1, true]])
})

test('the two ports Playwright opens: on the loopback address only, the inspector refuses a program without its address, and both close with the app', { timeout: 120_000, skip: unverified }, async (t) => {
  const folder = await scratchFolder(t, 'retest-b8-ports-')
  const app = await launched(t, launchOptions(folder))
  const page = await app.newPage({}, defaultTimeouts.setup)
  const addresses = listening(app.pid)
  t.diagnostic(`listening: ${JSON.stringify(addresses)}`)
  assert.ok(addresses.length >= 2, `the inspector and the debugging port listen: ${JSON.stringify(addresses)}`)
  for (const { host } of addresses) assert.ok(host === '127.0.0.1' || host === '::1', `${host} is the loopback address`)

  const ports = [...new Set(addresses.map(({ port }) => port))]
  assert.equal(ports.length, 2, `two ports: ${JSON.stringify(addresses)}`)
  const versions = await Promise.all(ports.map(async (port) => ({ port, version: await getJson(port, '/json/version') })))
  t.diagnostic(`/json/version on each port: ${JSON.stringify(versions.map(({ port, version }) => ({ port, status: version?.status })))}`)
  const debugging = versions.find(({ version }) => version?.body.includes('webSocketDebuggerUrl') === true)
  assert.ok(debugging !== undefined, `one port is Chromium's debugging port: ${JSON.stringify(versions)}`)
  // The other is the Node inspector, which, told to print its address on stderr alone, answers none of its lists.
  const inspector = ports.find((port) => port !== debugging.port)
  assert.ok(inspector !== undefined)
  for (const path of ['/json/version', '/json/list', '/json']) {
    const answer = await getJson(inspector, path)
    t.diagnostic(`inspector ${path}: ${JSON.stringify(answer)}`)
    assert.equal(answer?.body.includes('ws://') ?? false, false, `the inspector's ${path} names no address a program could connect to`)
  }
  assert.notEqual(await upgradeAnswer(inspector, `/${randomUUID()}`), 'upgraded', 'the inspector refuses an address it did not print')
  assert.notEqual(await upgradeAnswer(inspector, '/'), 'upgraded', 'and one with no address at all')

  // Chromium's debugging port answers any program of the machine while the app runs, and drives its windows.
  const endpoint: unknown = JSON.parse(debugging.version?.body ?? '{}')
  assert.ok(typeof endpoint === 'object' && endpoint !== null && 'webSocketDebuggerUrl' in endpoint && typeof endpoint.webSocketDebuggerUrl === 'string')
  const { chromium } = await loadPlaywright()
  const other = await chromium.connectOverCDP(endpoint.webSocketDebuggerUrl, { timeout: 10_000 })
  const seen = other.contexts().flatMap((context) => context.pages().map((window) => window.url()))
  await other.close()
  t.diagnostic(`a second program on the debugging port saw: ${JSON.stringify(seen)}`)
  assert.ok(seen.includes(firstPage), "a second program of the same user reaches the app's window through the debugging port")
  if (process.platform === 'darwin') {
    const asNobody = spawnSync('sudo', ['-n', '-u', 'nobody', '/usr/bin/curl', '-s', '-m', '5', `http://127.0.0.1:${debugging.port}/json/version`], { encoding: 'utf8' })
    t.diagnostic(`another user on the debugging port: exit ${asNobody.status}, ${asNobody.stdout.includes('webSocketDebuggerUrl') ? 'answered with its address' : 'no answer'}`)
    const inspectorAsNobody = spawnSync('sudo', ['-n', '-u', 'nobody', '/usr/bin/curl', '-s', '-m', '5', `http://127.0.0.1:${inspector}/json/list`], { encoding: 'utf8' })
    t.diagnostic(`another user on the inspector's list: exit ${inspectorAsNobody.status}, ${inspectorAsNobody.stdout.includes('ws://') ? 'an address' : 'no address'}`)
  }
  const external = Object.values(networkInterfaces()).flatMap((entries) => entries ?? []).find((entry) => entry.family === 'IPv4' && !entry.internal)?.address
  if (external !== undefined) {
    for (const port of ports) assert.equal(await opens(external, port), false, `port ${port} does not answer on the machine's network address ${external}`)
  }
  assertOk(await page.execute({ kind: 'observe', locator: byTestId('task-total') }, defaultTimeouts.action))

  await page.dispose(defaultTimeouts.cleanup)
  await app.gone
  for (const port of ports) assert.equal(await opens('127.0.0.1', port), false, `port ${port} closed with the app`)
})

// An app whose window shows an alert as its page loads, before any test can ask for anything.
const startupMain = `import { app, BrowserWindow } from 'electron'
import { fileURLToPath } from 'node:url'
app.whenReady().then(() => {
  const window = new BrowserWindow({ width: 640, height: 480 })
  void window.loadFile(fileURLToPath(new URL('./index.html', import.meta.url)))
})
app.on('window-all-closed', () => app.quit())
`
const startupPage = `<!doctype html><meta charset="utf-8"><title>Desk</title>
<p data-testid="status">Starting</p>
<script>alert('Welcome back'); document.querySelector('[data-testid=status]').textContent = 'After the alert'</script>`

test('an alert the first window shows as it loads does not hold the launch, and is handed over as answered', { timeout: 120_000, skip: unverified }, async (t) => {
  const folder = await scratchFolder(t, 'retest-b8-alert-')
  const appPath = join(folder, 'app')
  mkdirSync(appPath)
  writeFileSync(join(appPath, 'package.json'), JSON.stringify({ name: 'retest-startup-alert', private: true, main: 'main.mjs' }))
  writeFileSync(join(appPath, 'main.mjs'), startupMain)
  writeFileSync(join(appPath, 'index.html'), startupPage)
  const app = await launched(t, launchOptions(folder, { appPath }))
  const page = await app.newPage({}, defaultTimeouts.setup)
  // The alert is told before any command, as it is before a test's first one: answered, and told as such.
  const heard: string[] = []
  const told = new Promise<void>((settle) => {
    page.onUnwaitedDialog?.((dialog) => {
      heard.push(`${dialog.type} ${dialog.message} ${dialog.answered} ${dialog.during ? 'during a command' : 'before any'}`)
      settle()
    })
  })
  await Promise.race([told, new Promise((settle) => setTimeout(settle, defaultTimeouts.setup))])
  assert.deepEqual(heard, ['alert Welcome back dismissed before any'])
  await observeUntil(page, 'status', (shown) => shown.text === 'After the alert')
})

test('a window the main process makes goes to a wait once an action reached the app, and one made while nothing waited stays the app\'s', { timeout: 120_000, skip: unverified }, async (t) => {
  const folder = await scratchFolder(t, 'retest-b8-windows-')
  const app = await launched(t, launchOptions(folder))
  const page = await app.newPage({}, defaultTimeouts.setup)
  assertOk(await click(page, 'open-second-window'))
  assert.ok(page.armPopup !== undefined)
  const arming = await page.armPopup({ timeoutMs: defaultTimeouts.action, setupMs: defaultTimeouts.setup })
  assert.ok(arming.ok, JSON.stringify(arming))
  assertOk(await click(page, 'open-second-window'))
  const wait = await arming.opened
  assert.ok(wait.ok, JSON.stringify(wait))
  const first = await wait.popup.first(defaultTimeouts.action)
  assert.equal(first?.url, pathToFileURL(join(fixtureApp, 'renderer/second.html')).href)
  assert.equal(await first?.title, 'Second window')
  await observeUntil(wait.popup.page, 'second-window-text', (shown) => shown.count === 1)
  wait.popup.page.identify?.({ sessionId: 'attempt-1:desk/popup-1', owner: { runId: 'run-1', testId: 'test-1', attemptId: 'attempt-1', app: 'desk/popup-1' }, runtime: app.identity })
  await wait.popup.page.dispose(defaultTimeouts.cleanup)
  assert.equal(wait.popup.closed(), true, 'closing the window left the app running')
  await page.dispose(defaultTimeouts.cleanup)
  const record: unknown = JSON.parse(readFileSync(join(folder, 'windows.json'), 'utf8'))
  assert.ok(typeof record === 'object' && record !== null && 'windows' in record && Array.isArray(record.windows))
  assert.deepEqual(
    record.windows.map((window: { window: number; reachable: boolean; page?: string; opener?: number }) => [window.window, window.reachable, window.page ?? null, window.opener ?? null]),
    [
      [1, true, null, null],
      [2, false, null, null],
      [3, true, 'desk/popup-1', null],
    ],
  )
})

test("a window an Electron window's document opens with window.open goes to the wait its click armed", { timeout: 120_000, skip: unverified }, async (t) => {
  const folder = await scratchFolder(t, 'retest-b8-open-')
  const windowsApp = join(repositoryRoot, 'tests/fixtures/electron-windows')
  const app = await launched(t, launchOptions(folder, { appPath: windowsApp }))
  const page = await app.newPage({}, defaultTimeouts.setup)
  assert.ok(page.armPopup !== undefined)
  const arming = await page.armPopup({ timeoutMs: defaultTimeouts.action, setupMs: defaultTimeouts.setup })
  assert.ok(arming.ok, JSON.stringify(arming))
  const startedAt = performance.now()
  assertOk(await click(page, 'open-notes'))
  const wait = await arming.opened
  t.diagnostic(`the wait settled ${Math.round(performance.now() - startedAt)} ms after the click: ${JSON.stringify(wait.ok ? { ok: true } : wait)}`)
  if (wait.ok) {
    const first = await wait.popup.first(defaultTimeouts.action)
    t.diagnostic(`its first document: ${first?.url} ${await first?.title}`)
    await wait.popup.page.dispose(defaultTimeouts.cleanup)
  }
  await page.dispose(defaultTimeouts.cleanup)
  t.diagnostic(`windows: ${readFileSync(join(folder, 'windows.json'), 'utf8')}`)
  t.diagnostic(`log: ${readFileSync(join(folder, 'electron.log'), 'utf8')}`)
  assert.ok(wait.ok, 'the window came to the wait')
})

test('a first window in a session of its own refuses a wait for its downloads by name', { timeout: 120_000, skip: unverified }, async (t) => {
  const folder = await scratchFolder(t, 'retest-b8-partition-')
  const downloadsApp = join(repositoryRoot, 'tests/fixtures/electron-downloads')
  const app = await launched(t, launchOptions(folder, { appPath: downloadsApp, args: ['--files=http://127.0.0.1:9', '--partition=retest-b8'] }))
  const downloads = join(folder, 'downloads')
  mkdirSync(downloads)
  const page = await app.newPage({ downloads }, defaultTimeouts.setup)
  // Lane C1's one error for downloads, which this window's driver cannot save.
  assert.equal(
    page.files?.downloadsRefused?.message,
    "Not supported: downloads\nThe Playwright driver on an Electron app cannot save the downloads of the first window of the Electron app desk, which is in a session of its own, as a partition makes, since Retest sets where downloads go only in the app's default session.\nRun this test on a target whose driver can save downloads.",
  )
})

// An app whose window holds a frame with a button in it, as an app embeds a payment form.
const frameMain = `import { app, BrowserWindow } from 'electron'
import { fileURLToPath } from 'node:url'
app.whenReady().then(() => {
  const window = new BrowserWindow({ width: 640, height: 480 })
  void window.loadFile(fileURLToPath(new URL('./index.html', import.meta.url)))
})
app.on('window-all-closed', () => app.quit())
`
const framePage = `<!doctype html><meta charset="utf-8"><title>Desk</title>
<iframe id="pay" src="pay.html" width="300" height="120"></iframe>`
const payFrame = `<!doctype html><meta charset="utf-8"><title>Pay</title>
<p data-testid="paid">Not paid</p>
<button type="button" onclick="document.querySelector('[data-testid=paid]').textContent = 'Paid'">Pay</button>`

test('a locator inside a frame of an Electron window finds and clicks, as on a browser page', { timeout: 120_000, skip: unverified }, async (t) => {
  const folder = await scratchFolder(t, 'retest-b8-frame-')
  const appPath = join(folder, 'app')
  mkdirSync(appPath)
  writeFileSync(join(appPath, 'package.json'), JSON.stringify({ name: 'retest-frame', private: true, main: 'main.mjs' }))
  writeFileSync(join(appPath, 'main.mjs'), frameMain)
  writeFileSync(join(appPath, 'index.html'), framePage)
  writeFileSync(join(appPath, 'pay.html'), payFrame)
  const app = await launched(t, launchOptions(folder, { appPath }))
  const page = await app.newPage({}, defaultTimeouts.setup)
  const inFrame = [{ by: 'css' as const, selector: '#pay' }]
  assertOk(await page.execute({ kind: 'click', locator: { by: 'role', role: 'button', name: 'Pay', frame: inFrame } }, defaultTimeouts.action))
  await observeUntil(page, { by: 'testId', value: 'paid', frame: inFrame }, (shown) => shown.text === 'Paid')
})

test("an Electron window's file picker is caught and its input takes the files, as a Chrome page's does", { timeout: 120_000, skip: unverified }, async (t) => {
  const folder = await scratchFolder(t, 'retest-b8-picker-')
  const appPath = join(folder, 'app')
  mkdirSync(appPath)
  writeFileSync(join(appPath, 'package.json'), JSON.stringify({ name: 'retest-files-electron', private: true, main: 'main.mjs' }))
  writeFileSync(join(appPath, 'main.mjs'), ELECTRON_FILES_MAIN)
  writeFileSync(join(appPath, 'index.html'), ELECTRON_FILES_PAGE)
  const report = join(folder, 'report.pdf')
  writeFileSync(report, '%PDF-1.4 a small report\n')
  const app = await launched(t, launchOptions(folder, { appPath }))
  const page = await app.newPage({}, defaultTimeouts.setup)
  assert.ok(page.files !== undefined)
  const arm = page.files.armFileChooser()
  assertOk(await click(page, 'upload-button'))
  const caught = await Promise.race([arm.opened, new Promise<undefined>((settle) => setTimeout(() => settle(undefined), defaultTimeouts.action))])
  assert.ok(caught !== undefined, 'the window opened a file picker, and Retest caught it')
  assertOk(await page.execute({ kind: 'setChooserFiles', chooser: caught.id, files: [{ path: report, folder: '/' }], paths: [report], mimeTypes: [null] }, defaultTimeouts.action))
  await observeUntil(page, 'heard', (shown) => shown.text?.includes('hidden-upload change report.pdf 24') === true)
})

// A page that opens a window by itself: 300 ms after it loads when asked, or seven seconds after its button's click,
// past the five seconds a click lets a window through. It shows each window it opened as open or closed.
const opener = `<!doctype html><title>Opener</title>
<button data-testid="later" onclick="setTimeout(() => track(window.open('/opened-late')), 7000)">Later</button>
<p data-testid="state"></p>
<script>
  const windows = []
  function track(opened) { windows.push(opened) }
  setInterval(() => {
    document.querySelector('[data-testid=state]').textContent = windows.map((opened) => (opened === null ? 'none' : opened.closed ? 'closed' : 'open')).join(' ')
  }, 50)
  if (location.search.includes('unasked')) setTimeout(() => track(window.open('/opened-unasked')), 300)
</script>`
const openedPage = '<!doctype html><title>Opened</title><p data-testid="here">Opened</p>'

async function serveOpener(t: TestContext): Promise<string> {
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
    const html = path === '/opener' ? opener : path.startsWith('/opened') ? openedPage : undefined
    response.writeHead(html === undefined ? 404 : 200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(html ?? '')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  return `http://127.0.0.1:${address.port}`
}

test("R8's window part is a browser's: a window the same page opens by itself is closed in Chromium, and kept and recorded in an Electron window", { timeout: 120_000 }, async (t) => {
  const site = await serveOpener(t)
  const folder = await scratchFolder(t, 'retest-b8-unasked-')
  const browserLog = join(folder, 'browser.log')
  const browser = await launchPlaywright({ engine: 'chromium', executablePath: browserPath(), headless: true, logFile: browserLog }, setupMs)
  t.after(() => browser.close(closeMs))
  const inChromium = await browser.newPage({ baseUrl: site }, setupMs)
  assertOk(await inChromium.execute({ kind: 'goto', url: '/opener?unasked' }, defaultTimeouts.navigation))
  await observeUntil(inChromium, 'state', (shown) => shown.text === 'closed')
  assert.match(readFileSync(browserLog, 'utf8'), /opened-unasked without a click, a tap or a key press behind it; Retest closed it/)
  await inChromium.dispose(closeMs)
  if (unverified !== false) return t.skip(unverified)

  const app = await launched(t, launchOptions(folder))
  const inElectron = await app.newPage({}, defaultTimeouts.setup)
  assertOk(await inElectron.execute({ kind: 'goto', url: `${site}/opener?unasked` }, defaultTimeouts.navigation))
  await observeUntil(inElectron, 'state', (shown) => shown.text === 'open')
  await new Promise((settle) => setTimeout(settle, 1000)) // a window Retest closed would read closed by now
  await observeUntil(inElectron, 'state', (shown) => shown.text === 'open')
  await inElectron.dispose(defaultTimeouts.cleanup)
  const log = readFileSync(join(folder, 'electron.log'), 'utf8')
  assert.equal(log.includes('Retest closed it'), false, 'the window was not closed as blocked')
  assert.match(log, /the app opened window 2, from window 1; a test reaches it only through page\.popup\(\)/)
  const record: unknown = JSON.parse(readFileSync(join(folder, 'windows.json'), 'utf8'))
  assert.ok(typeof record === 'object' && record !== null && 'windows' in record && Array.isArray(record.windows))
  assert.deepEqual(
    record.windows.map((window: { window: number; reachable: boolean; opener?: number }) => [window.window, window.reachable, window.opener ?? null]),
    [
      [1, true, null],
      [2, false, 1],
    ],
    'the window is recorded with its opener, and no test reached it',
  )
})

test('a window an Electron window opens from a timer, with no input behind it, goes to the wait armed before the click that started the timer', { timeout: 120_000, skip: unverified }, async (t) => {
  const site = await serveOpener(t)
  const folder = await scratchFolder(t, 'retest-b8-later-')
  const app = await launched(t, launchOptions(folder))
  const page = await app.newPage({}, defaultTimeouts.setup)
  assertOk(await page.execute({ kind: 'goto', url: `${site}/opener` }, defaultTimeouts.navigation))
  assert.ok(page.armPopup !== undefined)
  const arming = await page.armPopup({ timeoutMs: 12_000, setupMs: defaultTimeouts.setup }) // the window comes seven seconds after the click
  assert.ok(arming.ok, JSON.stringify(arming))
  assertOk(await click(page, 'later'))
  const wait = await arming.opened
  assert.ok(wait.ok, JSON.stringify(wait))
  const first = await wait.popup.first(defaultTimeouts.action)
  assert.equal(first?.url, `${site}/opened-late`)
  await observeUntil(wait.popup.page, 'here', (shown) => shown.text === 'Opened')
  await observeUntil(page, 'state', (shown) => shown.text === 'open')
})

test('goto opens an address in an Electron window, as on a browser page', { timeout: 120_000, skip: unverified }, async (t) => {
  const server = createServer((_request, response) => response.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>Served</title><p data-testid="served">Served page</p>'))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  const folder = await scratchFolder(t, 'retest-b8-goto-')
  const app = await launched(t, launchOptions(folder))
  const page = await app.newPage({}, defaultTimeouts.setup)
  const opened = await page.execute({ kind: 'goto', url: `http://127.0.0.1:${address.port}/served` }, defaultTimeouts.navigation)
  assertOk(opened)
  assert.equal(page.url, `http://127.0.0.1:${address.port}/served`)
  await observeUntil(page, 'served', (shown) => shown.text === 'Served page')
})

test("a saved sign-in state is refused by name before anything is restored, and the first window is still there to give", { timeout: 120_000, skip: unverified }, async (t) => {
  const folder = await scratchFolder(t, 'retest-b8-state-')
  const app = await launched(t, launchOptions(folder))
  const storageState = { cookies: [{ name: 'sid', value: 'saved', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' as const }], origins: [] }
  const said = "Not supported: savedState\nThe Playwright driver on an Electron app cannot save or restore a sign-in state in an app that keeps its own storage.\nSet userDataDir to keep the app's data from one launch to the next."
  await assert.rejects(app.newPage({ storageState }, defaultTimeouts.setup), (error: unknown) => error instanceof Error && error.message === said)
  const page = await app.newPage({}, defaultTimeouts.setup)
  assert.equal(page.url, firstPage)
})

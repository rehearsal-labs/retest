import type { WebEngine } from '../../src/browser/contract.ts'
import type { OwnedProcessIdentity } from '../../src/shared/process-ownership.ts'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { connect } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { playwrightExecutable } from '../../src/driver/playwright/index.ts'
import { socketFolders } from '../../src/driver/playwright/raw.ts'
import { groupAlive } from '../../src/driver/playwright/runtime.ts'
import { OwnedProcessGroup } from '../../src/shared/process-ownership.ts'
import { jobSystem } from '../../src/shared/process-supervisor.ts'
import { heldLaunches, launchesHeldByJob } from '../../src/shared/process-system.ts'
import { browserPath, servePages } from './browser-harness.ts'
import { budgets, configSource, killedExit, readFinishedRun, startRun, writeFiles, writeProject } from './cli-harness.ts'
import { drivenByPlaywright } from './engines.ts'
import { builtMediaBinary, recordingSkip } from './recording-harness.ts'

// Lane B7: a run of `retest` killed outright, with SIGKILL, in the middle of a test while it records, leaves no process
// of its browser behind, on every engine and system. Retest runs no exit handler then, so whatever ends the browser is
// the browser's own pipe, the watcher beside it on macOS and Linux, or on Windows the runner's job. Every process the
// run started is recorded while the test runs (on Windows from a job of this test's own, which outlives the run), and
// each of the browser's is looked for again, a process that has ended but nobody reaped counting as ended; on macOS
// WebKit's helper programs, which macOS starts outside the run, are looked for by the build's folder.

const engines: readonly WebEngine[] = ['chromium', 'firefox', 'webkit']
const skip = drivenByPlaywright() ? false : 'These cases are of the Playwright driver; set RETEST_DRIVER=playwright.'
const file = 'tests/killed.retest.ts'
const waitingTest = `import { test } from '@rehearsal-labs/retest'; test('waits', async ({ page }) => { await page.goto('/'); await new Promise((resolve) => setTimeout(resolve, 20000)) })` // a test that waits, to be killed
// Lane B10 (D118): a test that opens the page and ends, so a second run launches the browser once more.
const nextFile = 'tests/next.retest.ts'
const nextTest = `import { test } from '@rehearsal-labs/retest'; test('opens', async ({ page }) => { await page.goto('/') })`
// What a signed-in page leaves in a browser: a session cookie, one that lasts an hour, and a value in its storage.
const signedIn = { session: 'sess-Q7c2-Vn94-Kd31', remembered: 'keep-W5r8-Lp26-Tz07', stored: 'store-H3m6-Xb51-Jq84' }
const signedInPage = `<!doctype html><title>Signed in</title><p>Signed in</p><script>
document.cookie = 'session=${signedIn.session}; path=/'
document.cookie = 'remember=${signedIn.remembered}; max-age=3600; path=/'
localStorage.setItem('token', '${signedIn.stored}')
</script>`

for (const engine of engines) {
  test(`${engine}: a run killed outright in the middle of a recorded test leaves none of its browser's processes`, { skip: skip || recordingSkip, timeout: 120_000 }, async (t) => {
    const app = await servePages(t, { '/': signedInPage })
    const target = engine === 'chromium' ? `chromium({ executablePath: ${JSON.stringify(browserPath())}, baseUrl: ${JSON.stringify(app.url)} })` : `{ browser: '${engine}', baseUrl: ${JSON.stringify(app.url)} }`
    const root = await writeProject(t, {
      'retest.config.ts': configSource(`{ apps: { web: ${target} }, recording: { record: true, required: false, keep: 'all', fps: 10, size: { width: 320, height: 240 } } }`),
      [file]: waitingTest,
      [nextFile]: nextTest,
    })
    const helpersBefore = new Set((await webKitHelpers(engine)).map((entry) => entry.pid))
    if (launchesHeldByJob) heldLaunches()?.prepare()
    const media = { RETEST_MEDIA_BINARY: process.env['RETEST_TEST_MEDIA_BINARY'] ?? builtMediaBinary, RETEST_FFMPEG: process.env['RETEST_TEST_FFMPEG'] ?? '/opt/homebrew/bin/ffmpeg' }
    const started = await startRun(t, { cwd: root, browser: false, files: [file], timeouts: budgets({ test: 60_000 }), env: media })
    const run = hold(started.retest.pid)
    const browser = await started.retest.waitForEvent('browser.started')
    await started.retest.waitForEvent('recording.started')
    await started.retest.waitForEvent('action.completed', (event) => event.command === 'goto')
    for (let reading = 0; reading < 5; reading++) {
      assert.deepEqual(await run.captureAsync(), [])
      await delay(200) // the browser starts its helpers for the page a moment after it loads, and each reading records those running then
    }
    const tree = run.stillThere
    const ofBrowser = beneath(tree, browser.pid)
    t.diagnostic(`${engine}: the browser ${browser.pid} and ${ofBrowser.size - 1} processes beneath it are recorded, of ${tree.length} the run started`)
    assert.ok(ofBrowser.size > 0, 'the browser is recorded beneath the run')
    started.retest.killOutright()
    const killed = await readFinishedRun(started)
    assert.deepEqual(killed.exit, killedExit)
    const asked = performance.now()
    let left: string[] = []
    for (;;) {
      const running = (await run.remainsAsync()) && run.lastLook !== undefined && 'running' in run.lastLook ? run.lastLook.running : []
      const helpers = (await webKitHelpers(engine)).filter((entry) => !helpersBefore.has(entry.pid))
      left = [...running.filter((entry) => ofBrowser.has(entry.pid)), ...helpers].map((entry) => `${entry.pid} ${entry.command.slice(0, 120)}`)
      const others = running.filter((entry) => !ofBrowser.has(entry.pid) && entry.pid !== started.retest.pid)
      if (left.length === 0) {
        t.diagnostic(`${engine}: nothing of the browser left ${Math.round(performance.now() - asked)} ms after the kill; other processes of the run still running then: ${others.map((entry) => entry.command.slice(0, 60)).join('; ') || 'none'}`)
        break
      }
      if (performance.now() - asked > 15_000) break
      await delay(100) // a process ends on its own time, which nothing here can be told of
    }
    assert.deepEqual(left, [], `${engine}: the browser's processes still running 15 s after the run was killed`)

    // Lane B10 (D118): the killed run's browser left its folder, with Playwright's profile and artifacts folders inside
    // it and none outside, until the next launch on the machine removes it.
    const { tmp } = started.retest
    const deadFolders = readdirSync(tmp).filter((name) => name.startsWith('retest-browser-'))
    assert.ok(deadFolders.length > 0, `the killed run left its browser's folder in ${tmp}: ${readdirSync(tmp).join(', ')}`)
    assert.deepEqual(readdirSync(tmp).filter((name) => name.startsWith('playwright')), [], "Playwright made no folder of its own outside the one Retest gave it")
    const inside = deadFolders.flatMap((name) => readdirSync(join(tmp, name)))
    assert.ok(inside.some((name) => name.startsWith(`playwright_${engine}dev_profile-`)), `the browser's profile is inside its folder: ${inside.join(', ')}`)
    t.diagnostic(`${engine}: what the killed run's browser profile held of the signed-in page: ${heldOf(deadFolders.map((name) => join(tmp, name)))}`)
    if (launchesHeldByJob) heldLaunches()?.prepare()
    const next = await readFinishedRun(await startRun(t, { cwd: root, browser: false, files: [nextFile], timeouts: budgets({ test: 60_000 }), env: media, tmp }))
    assert.equal(next.exit.code, 0, next.stderr)
    assert.deepEqual(readdirSync(tmp).filter((name) => name.startsWith('retest-browser-') || name.startsWith('playwright')), [], `the next launch removed the killed run's browser folder, and its own went at its close`)
    const others = readdirSync(tmp)
    if (others.length > 0) t.diagnostic(`${engine}: also left in the temporary folder: ${others.join(', ')}`)
  })
}

// Lane B10 (D118, D136): a raw test's browser is launched into a folder of Retest's own as every browser is. A run killed
// outright while the raw test holds its page leaves it, and the next launch removes it, whatever that launch is for. The
// socket the browser is shared through lies in Playwright's own folder for sockets, which only this user can open (lane
// D9, finding 14 of the review of phases C and D), and the killed run leaves it there, empty, as the driver's README
// says; nothing removes it.
const rawFile = 'tests/raw.retest.ts'
const rawWaiting = `import { test } from '@rehearsal-labs/retest'; test('holds the page', { raw: true }, async ({ page }) => { await page.goto('/'); const own = await page.raw(); await own.evaluate(() => document.title); await new Promise((resolve) => setTimeout(resolve, 30000)) })` // a raw test that waits, to be killed

// What a raw run is given: on macOS an XDG_RUNTIME_DIR of the test's own, 700 and short, since the temporary folder this
// harness gives a run there is too long for a socket's path (lane D9).
function rawEnvironment(t: TestContext): Record<string, string> {
  if (process.platform !== 'darwin') return {}
  const folder = mkdtempSync('/tmp/rt-')
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  return { XDG_RUNTIME_DIR: folder }
}

// How many sockets a folder holds, none while it is not there.
function socketsIn(folder: string): number {
  try {
    return readdirSync(folder).filter((name) => name.endsWith('.sock')).length
  } catch {
    return 0
  }
}

for (const engine of engines) {
  test(`${engine}: a run killed outright while a raw test holds its page leaves nothing of its browser once the next launch has run`, { skip, timeout: 180_000 }, async (t) => {
    const app = await servePages(t, { '/': signedInPage })
    const target = engine === 'chromium' ? `chromium({ executablePath: ${JSON.stringify(browserPath())}, baseUrl: ${JSON.stringify(app.url)} })` : `{ browser: '${engine}', baseUrl: ${JSON.stringify(app.url)} }`
    const root = await writeProject(t, { 'retest.config.ts': configSource(`{ apps: { web: ${target} } }`), [rawFile]: rawWaiting, [nextFile]: nextTest })
    const environment = rawEnvironment(t)
    if (launchesHeldByJob) heldLaunches()?.prepare()
    const started = await startRun(t, { cwd: root, browser: false, files: [rawFile], timeouts: budgets({ test: 60_000 }), env: environment })
    const browser = await started.retest.waitForEvent('browser.started')
    await started.retest.waitForEvent('action.completed', (event) => event.command === 'goto')
    // The test's process asks for the page once its goto is done, and the share makes the socket after that; Windows'
    // pipe has no folder to wait on.
    const [socketFolder] = socketFolders({ ...process.env, ...environment }, process.platform, started.retest.tmp)
    if (socketFolder === undefined) await delay(1500) // the test's process joins its browser once its goto is done, and holds the page a moment later
    const waited = performance.now()
    while (socketFolder !== undefined && socketsIn(socketFolder) === 0 && performance.now() - waited < 15_000) await delay(100) // the share makes the socket on its own time
    started.retest.killOutright()
    assert.deepEqual((await readFinishedRun(started)).exit, killedExit)
    const asked = performance.now()
    while (groupAlive(browser.pid) && performance.now() - asked < 15_000) await delay(100) // a process ends on its own time
    assert.equal(groupAlive(browser.pid), false, `${engine}: the raw browser was still there 15 s after the run was killed`)
    const { tmp } = started.retest
    const launchLeft = readdirSync(tmp).filter((name) => name.startsWith('retest-browser-'))
    assert.ok(launchLeft.some((name) => readdirSync(join(tmp, name)).some((inside) => inside.startsWith(`playwright_${engine}dev_profile-`))), `the raw browser's profile lies in its launch folder: ${readdirSync(tmp).join(', ')}`)
    if (socketFolder !== undefined) {
      assert.equal(socketsIn(socketFolder), 1, `the shared socket lies in Playwright's folder for it, ${socketFolder}`)
      assert.equal(statSync(socketFolder).mode & 0o777, 0o700, 'only this user can open that folder')
    }
    if (launchesHeldByJob) heldLaunches()?.prepare()
    const next = await readFinishedRun(await startRun(t, { cwd: root, browser: false, files: [nextFile], timeouts: budgets({ test: 60_000 }), tmp }))
    assert.equal(next.exit.code, 0, next.stderr)
    assert.deepEqual(readdirSync(tmp).filter((name) => name.startsWith('retest-browser-') || name.startsWith('playwright')), [], "the next launch removed the killed raw browser's launch folder")
    if (socketFolder !== undefined) assert.equal(socketsIn(socketFolder), 1, "the killed run's empty socket stays, in a folder only this user can open; this harness's temporary folder takes it away")
  })
}

// Which of the signed-in page's values a killed run's browser folders hold, and in which files.
function heldOf(folders: readonly string[]): string {
  const found: string[] = []
  for (const folder of folders) {
    for (const path of readdirSync(folder, { recursive: true, encoding: 'utf8' })) {
      const file = join(folder, path)
      let bytes: Buffer
      try {
        if (!statSync(file).isFile()) continue
        bytes = readFileSync(file)
      } catch {
        continue // a file the dying browser still held
      }
      for (const [name, value] of Object.entries(signedIn)) {
        if (bytes.includes(Buffer.from(value)) || bytes.includes(Buffer.from(value, 'utf16le'))) found.push(`${name} in ${path}`)
      }
    }
  }
  return found.length === 0 ? 'none of them' : found.join('; ')
}

// Lane B8: an Electron app outlives nothing either. Killed outright with the app open, the run leaves no process of the
// app, and Chromium's debugging port, which any local program can reach while the app runs, answers nobody. The app is
// held as a browser is: on macOS by the watcher of its process group, on Windows by the runner's job.
const electronBinary = process.env['RETEST_TEST_ELECTRON'] ?? join(homedir(), 'Library/Caches/retest-proofs/electron/44.5.1/dist/Electron.app/Contents/MacOS/Electron')
const noElectron =
  process.platform === 'linux'
    ? 'unverified: Electron on Linux is not part of 0.6.0 (C-099), so no Electron app was run'
    : process.platform !== 'darwin' && process.env['RETEST_TEST_ELECTRON'] === undefined
      ? 'unverified: RETEST_TEST_ELECTRON is not set, and Retest has no route yet to an Electron build here'
      : false
const deskMain = `import { app, BrowserWindow } from 'electron'
import { fileURLToPath } from 'node:url'
app.whenReady().then(() => {
  const window = new BrowserWindow({ width: 640, height: 480 })
  void window.loadFile(fileURLToPath(new URL('./index.html', import.meta.url)))
})
app.on('window-all-closed', () => app.quit())
`
const waitingInElectron = `import { test } from '@rehearsal-labs/retest'; test('waits', async ({ page }) => { await page.getByTestId('status').click(); await new Promise((resolve) => setTimeout(resolve, 20000)) })` // a test that waits, to be killed

test('electron: a run killed outright with an Electron app open leaves none of its processes, and its ports answer nobody', { skip: skip || noElectron, timeout: 120_000 }, async (t) => {
  const root = await writeProject(t, {
    'app/package.json': JSON.stringify({ name: 'retest-killed-desk', private: true, main: 'main.mjs' }),
    'app/main.mjs': deskMain,
    'app/index.html': '<!doctype html><meta charset="utf-8"><title>Desk</title><p data-testid="status">Ready</p>',
    [file]: waitingInElectron,
  })
  await writeFiles(root, { 'retest.config.ts': `import { defineConfig, electron } from '@rehearsal-labs/retest'\n\nexport default defineConfig({ apps: { desk: electron({ executablePath: ${JSON.stringify(electronBinary)}, appPath: ${JSON.stringify(join(root, 'app'))} }) } })\n` })
  if (launchesHeldByJob) heldLaunches()?.prepare()
  const started = await startRun(t, { cwd: root, browser: false, files: [file], timeouts: budgets({ test: 60_000 }) })
  const run = hold(started.retest.pid)
  const app = await started.retest.waitForEvent('browser.started')
  await started.retest.waitForEvent('action.completed', (event) => event.command === 'click')
  for (let reading = 0; reading < 5; reading++) {
    assert.deepEqual(await run.captureAsync(), [])
    await delay(200) // Chromium starts its helpers for the window a moment after it loads, and each reading records those running then
  }
  const tree = run.stillThere
  // On Windows Playwright starts the app through cmd.exe, which belongs to the app as much as its main process does.
  const parent = tree.find((entry) => entry.pid === app.pid)?.parentPid
  const shell = tree.find((entry) => entry.pid === parent && /\bcmd\.exe\b/i.test(entry.command))
  const ofApp = beneath(tree, shell?.pid ?? app.pid)
  t.diagnostic(`electron: the app ${app.pid} and ${ofApp.size - 1} processes with it are recorded, of ${tree.length} the run started`)
  assert.ok(ofApp.size > 1, 'the app and its helpers are recorded beneath the run')
  const ports = listeningPorts(app.pid)
  t.diagnostic(`electron: the app listens on ${JSON.stringify(ports)}`)
  assert.equal(ports.length, 2, "Chromium's debugging port and the Node inspector listen while the app runs")
  for (const port of ports) assert.equal(await answers(port), true, `port ${port} answers while the app runs`)
  started.retest.killOutright()
  const killed = await readFinishedRun(started)
  assert.deepEqual(killed.exit, killedExit)
  const asked = performance.now()
  let left: string[] = []
  for (;;) {
    const running = (await run.remainsAsync()) && run.lastLook !== undefined && 'running' in run.lastLook ? run.lastLook.running : []
    left = running.filter((entry) => ofApp.has(entry.pid)).map((entry) => `${entry.pid} ${entry.command.slice(0, 120)}`)
    if (left.length === 0) {
      t.diagnostic(`electron: nothing of the app left ${Math.round(performance.now() - asked)} ms after the kill`)
      break
    }
    if (performance.now() - asked > 15_000) break
    await delay(100) // a process ends on its own time, which nothing here can be told of
  }
  assert.deepEqual(left, [], "electron: the app's processes still running 15 s after the run was killed")
  for (const port of ports) assert.equal(await answers(port), false, `the app's port ${port} answers nobody once the run was killed`)
})

// Every TCP port a process listens on, on macOS and Windows, as driver-playwright-electron reads them.
function listeningPorts(pid: number): number[] {
  const printed =
    process.platform === 'win32'
      ? execFileSync('powershell', ['-NoProfile', '-Command', `Get-NetTCPConnection -State Listen -OwningProcess ${pid} | ForEach-Object { "$($_.LocalAddress):$($_.LocalPort)" }`], { encoding: 'utf8' }).split(/\r?\n/)
      : spawnSync('lsof', ['-nP', '-a', '-p', String(pid), '-iTCP', '-sTCP:LISTEN', '-Fn'], { encoding: 'utf8' }).stdout.split('\n').flatMap((line) => (line.startsWith('n') ? [line.slice(1)] : []))
  return [...new Set(printed.filter((line) => line.trim() !== '').map((line) => Number(line.trim().slice(line.trim().lastIndexOf(':') + 1))))]
}

// Whether a program on this machine reaches the port on the loopback address.
function answers(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1')
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('error', () => resolve(false))
  })
}

// Every process the run starts, recorded beneath it: by its process tree on macOS and Linux, and on Windows from a job
// of this test's own that the run is put in as it starts.
function hold(pid: number): OwnedProcessGroup {
  if (!launchesHeldByJob) return new OwnedProcessGroup(pid)
  const supervisor = heldLaunches()?.supervisor
  assert.ok(supervisor !== undefined, 'this test reads the run\'s processes through retest-supervisor')
  return new OwnedProcessGroup(pid, process.pid, jobSystem(supervisor, supervisor.adopt(pid)))
}

// The browser and every process recorded beneath it, by the parents on record.
function beneath(tree: readonly OwnedProcessIdentity[], root: number): Set<number> {
  const found = new Set<number>([root])
  for (let grew = true; grew; ) {
    grew = false
    for (const entry of tree) {
      if (found.has(entry.parentPid) && !found.has(entry.pid)) {
        found.add(entry.pid)
        grew = true
      }
    }
  }
  return found
}

// The helper programs macOS starts for Playwright's WebKit, by their command lines, which name the build's folder.
async function webKitHelpers(engine: WebEngine): Promise<readonly OwnedProcessIdentity[]> {
  if (engine !== 'webkit' || process.platform !== 'darwin') return []
  const folder = dirname(await playwrightExecutable('webkit'))
  return execFileSync('/bin/ps', ['-axww', '-o', 'pid=,ppid=,pgid=,command='], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }).split('\n').flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line)
    if (match === null || !(match[4] ?? '').includes(folder)) return []
    return [{ pid: Number(match[1]), parentPid: Number(match[2]), groupId: Number(match[3]), startedAt: '', command: match[4] ?? '' }]
  })
}


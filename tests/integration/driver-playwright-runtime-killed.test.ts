import type { WebEngine } from '../../src/browser/contract.ts'
import type { OwnedProcessIdentity } from '../../src/shared/process-ownership.ts'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { dirname } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { playwrightExecutable } from '../../src/driver/playwright/index.ts'
import { OwnedProcessGroup } from '../../src/shared/process-ownership.ts'
import { jobSystem } from '../../src/shared/process-supervisor.ts'
import { heldLaunches, launchesHeldByJob } from '../../src/shared/process-system.ts'
import { browserPath, openApp } from './browser-harness.ts'
import { budgets, configSource, killedExit, readFinishedRun, startRun, writeProject } from './cli-harness.ts'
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

for (const engine of engines) {
  test(`${engine}: a run killed outright in the middle of a recorded test leaves none of its browser's processes`, { skip: skip || recordingSkip, timeout: 120_000 }, async (t) => {
    const app = await openApp(t)
    const target = engine === 'chromium' ? `chromium({ executablePath: ${JSON.stringify(browserPath())}, baseUrl: ${JSON.stringify(app.url)} })` : `{ browser: '${engine}', baseUrl: ${JSON.stringify(app.url)} }`
    const root = await writeProject(t, {
      'retest.config.ts': configSource(`{ apps: { web: ${target} }, recording: { record: true, required: false, keep: 'all', fps: 10, size: { width: 320, height: 240 } } }`),
      [file]: waitingTest,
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


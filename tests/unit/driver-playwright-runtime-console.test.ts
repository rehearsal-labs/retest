import type { TestContext } from 'node:test'
import type { SpawnOptions } from 'node:child_process'
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { test } from 'node:test'
import { withoutConsole } from '../../src/driver/playwright/runtime-console.ts'

// Lane G1 (diagnostics-engines on Windows): Playwright starts a browser through the child_process module's own spawn,
// which a launch on Windows makes start it detached, with no console the run's Ctrl+C could reach. The module's spawn is
// put back once the browser's was made. A stand-in spawn records what it was asked, so nothing starts here.

type Asked = { readonly command: string; readonly options: SpawnOptions }

function standIn(t: TestContext): Asked[] {
  const asked: Asked[] = []
  const system = childProcess.spawn
  const recording = (command: string, _args: readonly string[], options: SpawnOptions) => {
    asked.push({ command, options })
    return undefined
  }
  Object.defineProperty(childProcess, 'spawn', { value: recording, configurable: true, writable: true })
  t.after(() => Object.defineProperty(childProcess, 'spawn', { value: system, configurable: true, writable: true }))
  return asked
}

// Playwright's call, as launchProcess makes it on Windows.
function playwrightSpawn(): void {
  childProcess.spawn('firefox.exe', ['--juggler-pipe'], { detached: false, windowsHide: true, stdio: 'pipe' })
}

test("on Windows a launch's browser starts detached, and the module's spawn is put back after it", async (t) => {
  const asked = standIn(t)
  const recording = childProcess.spawn
  await withoutConsole(async () => {
    playwrightSpawn()
    assert.equal(childProcess.spawn, recording, 'put back as soon as the browser was spawned')
    playwrightSpawn()
  }, 'win32')
  assert.deepEqual(asked.map(({ options }) => options.detached), [true, false], 'the browser detached, and nothing after it')
  assert.deepEqual(asked[0]?.options, { detached: true, windowsHide: true, stdio: 'pipe' })
  assert.equal(childProcess.spawn, recording)
})

test('a launch that fails before any spawn puts the module spawn back', async (t) => {
  standIn(t)
  const recording = childProcess.spawn
  await assert.rejects(withoutConsole(async () => {
    throw new Error('no browser')
  }, 'win32'), /no browser/)
  assert.equal(childProcess.spawn, recording)
})

test('on macOS and Linux a launch is left as Playwright makes it', async (t) => {
  const asked = standIn(t)
  for (const platform of ['darwin', 'linux'] as const) await withoutConsole(async () => playwrightSpawn(), platform)
  assert.deepEqual(asked.map(({ options }) => options.detached), [false, false])
})

import type { TestContext } from 'node:test'
import type { OwnedProcessIdentity } from '../../src/shared/process-ownership.ts'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { takeInstallLock } from '../../src/cli/install/lock.ts'
import { takeDesktopLock } from '../../src/native/desktop-lock.ts'
import { readProcessTable, systemTools } from '../../src/native/processes.ts'
import { readHeldProcess } from '../../src/shared/process-system.ts'
import { tempProject } from '../support/project.ts'
import { newRunFolder } from '../support/run-harness.ts'
import { unpinnedMedia } from '../support/unpinned-host.ts'
import { fakeMediaStarter, recordProject } from './runner-recording-fakes.ts'

const desktopOnly = { skip: process.platform === 'darwin' ? false : 'the desktop kernel lock requires macOS' }
async function fixture(t: TestContext, gone: boolean): Promise<{ root: string; process: OwnedProcessIdentity }> {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'retest-record-recovery-'))
  const child = process.platform === 'win32' ? spawn(process.execPath, ['-e', 'setTimeout(() => {}, 300_000)'], { stdio: 'ignore' }) : spawn('/bin/sleep', ['300'], { stdio: 'ignore' })
  const ended = once(child, 'exit')
  assert.ok(child.pid !== undefined)
  const identity = await identityOf(child.pid)
  assert.ok(identity !== undefined)
  const end = async (): Promise<void> => {
    if (child.exitCode !== null || child.signalCode !== null) return
    const current = await identityOf(identity.pid)
    assert.ok(current !== undefined && current.startedAt === identity.startedAt && current.command === identity.command)
    child.kill('SIGTERM')
    await ended
  }
  t.after(async () => { await end(); await rm(root, { recursive: true, force: true }) })
  if (gone) await end()
  return { root, process: identity }
}

// The fixture's process as this platform reads it: `ps` on Unix, retest-supervisor on Windows.
async function identityOf(pid: number): Promise<OwnedProcessIdentity | undefined> {
  if (process.platform !== 'win32') return (await readProcessTable()).find(entry => entry.pid === pid)
  const read = readHeldProcess(pid)
  return read === undefined ? undefined : { pid: read.pid, parentPid: read.parentPid ?? 0, groupId: 0, startedAt: read.startedAt, command: read.image ?? '' }
}

for (const marker of [undefined, 1, 2]) {
  test(`desktop record version ${String(marker)} with an absent holder is replaced with a current record`, desktopOnly, async t => {
    const { root, process: identity } = await fixture(t, true)
    const path = join(root, 'desktop.lock')
    const file = join(root, 'desktop.json')
    await writeFile(file, JSON.stringify({ startTimeVersion: marker, pid: identity.pid, startedAt: new Date().toISOString(), holderStartedAt: 'old-zone start', holderCommand: identity.command, runnerApps: [] }))
    const taken = await takeDesktopLock({ path, tools: systemTools })
    try {
      assert.equal(taken.ok, true, taken.ok ? '' : taken.failure.message)
      const record: unknown = JSON.parse(await readFile(file, 'utf8'))
      assert.ok(typeof record === 'object' && record !== null && 'startTimeVersion' in record && record.startTimeVersion === 1 && 'pid' in record && record.pid === globalThis.process.pid)
    } finally { if (taken.ok) await taken.lock.release() }
  })
}

for (const marker of [undefined, 1, 2]) {
  test(`desktop record version ${String(marker)} with a present mismatched holder is refused by file without replacing it`, desktopOnly, async t => {
    const { root, process: identity } = await fixture(t, false)
    const path = join(root, 'desktop.lock')
    const file = join(root, 'desktop.json')
    const original = JSON.stringify({ startTimeVersion: marker, pid: identity.pid, startedAt: new Date().toISOString(), holderStartedAt: 'old-zone start', holderCommand: identity.command, runnerApps: [] })
    await writeFile(file, original)
    const taken = await takeDesktopLock({ path, tools: systemTools })
    try {
      assert.equal(taken.ok, false)
      if (!taken.ok) {
        assert.ok(taken.failure.message.includes(file))
        assert.match(taken.failure.message, /Remove .*once no runner is running/)
        if (marker !== 1) assert.match(taken.failure.message, /cannot confirm.*time zone/)
      }
      assert.equal(await readFile(file, 'utf8'), original)
    } finally { if (taken.ok) await taken.lock.release() }
  })
}

test('a legacy desktop record keeps a present runner even when its holder is absent', desktopOnly, async t => {
  const holder = await fixture(t, true)
  const runner = await fixture(t, false)
  const path = join(holder.root, 'desktop.lock')
  const file = join(holder.root, 'desktop.json')
  const original = JSON.stringify({ pid: holder.process.pid, startedAt: new Date().toISOString(), holderCommand: holder.process.command, holderStartedAt: holder.process.startedAt, runnerApps: [{ pid: runner.process.pid, command: runner.process.command, startedAt: 'old-zone start' }] })
  await writeFile(file, original)
  const taken = await takeDesktopLock({ path, tools: systemTools })
  try {
    assert.equal(taken.ok, false)
    if (!taken.ok) assert.ok(taken.failure.message.includes(file))
    assert.equal(await readFile(file, 'utf8'), original)
  } finally { if (taken.ok) await taken.lock.release() }
})

for (const gone of [true, false]) {
  test(`pre-machine-tag local install generation with a string start and ${gone ? 'absent' : 'present'} PID follows the absence rule`, async t => {
    const { root, process: identity } = await fixture(t, gone)
    const folder = join(root, 'install.lock')
    const file = join(folder, '1.json')
    await mkdir(folder)
    await writeFile(file, JSON.stringify({ version: 1, token: 'legacy-local', pid: identity.pid, startedAt: 'old-zone start', command: identity.command }))
    const taken = await takeInstallLock(folder)
    try {
      assert.equal(taken.ok, gone)
      if (!gone) assert.ok(!taken.ok && taken.message.includes(file))
      else assert.ok(existsSync(join(folder, '2.json')))
    } finally { if (taken.ok) await taken.release() }
  })
}

test('an absent foreign install holder is never treated as a gone local holder', async t => {
  const { root, process: identity } = await fixture(t, true)
  const folder = join(root, 'install.lock')
  await mkdir(folder)
  await writeFile(join(folder, '1.json'), JSON.stringify({ version: 1, token: 'foreign', machine: 'another boot namespace', host: 'another host', pid: identity.pid, start: 'old-zone start', command: identity.command }))
  const taken = await takeInstallLock(folder)
  try { assert.equal(taken.ok, false) } finally { if (taken.ok) await taken.release() }
  assert.ok(!existsSync(join(folder, '2.json')))
})

test('a media sweep refuses a present legacy owner by its exact events file and safe removal condition', { skip: unpinnedMedia }, async () => {
  const root = tempProject({
    'retest.config.ts': `import { chromium, defineConfig } from '@rehearsal-labs/retest'; export default defineConfig({apps:{web:chromium({baseUrl:'http://127.0.0.1:4173',executablePath:'/fake/chrome'})},recording:{record:true}})`,
    'tests/one.retest.ts': `import { expect,test } from '@rehearsal-labs/retest'; test('one', async({page})=>{await page.goto('/');await expect(page.getByTestId('save-task')).toBeVisible()})`,
  })
  const previous = await recordProject(root, { files: ['tests/one.retest.ts'], startMedia: fakeMediaStarter().start })
  const current = newRunFolder()
  const old = join(dirname(current), 'legacy')
  renameSync(previous.folder, old)
  rmSync(join(old, 'result.json'))
  const original = previous.events.map(event => JSON.stringify(event.type === 'media.started' ? { ...event, media: { ...event.media, owner: { pid: process.pid, startedAt: 'old-zone start' } } } : event)).join('\n') + '\n'
  const file = join(old, 'events.jsonl')
  writeFileSync(file, original)
  const fake = fakeMediaStarter()
  const run = await recordProject(root, { files: ['tests/one.retest.ts'], startMedia: fake.start, folder: current })
  assert.deepEqual(fake.started[0]?.leftoverRequests, [])
  const notes = run.events.filter(event => event.type === 'media.leftovers')
  assert.equal(notes.length, 1)
  assert.equal(notes[0]?.status, 'unconfirmed')
  assert.ok(notes[0]?.problem?.includes(file))
  assert.match(notes[0]?.problem ?? '', /Remove .*once no runner is running/)
  assert.equal(readFileSync(file, 'utf8'), original)
})

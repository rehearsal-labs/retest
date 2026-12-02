import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { test } from 'node:test'
import { createAppDataFolder, createTemporaryProfile, discardAppDataFolder, profilePrefix } from '../../src/driver/playwright/profiles.ts'
import { folderOwner, sweepFoldersIn } from '../../src/driver/playwright/runtime-folders.ts'
import { isRunning } from '../support/run-harness.ts'

/** The id of a process that has exited and been reaped. */
async function exitedPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
  const { pid } = child
  assert.ok(pid !== undefined)
  await once(child, 'exit')
  assert.equal(isRunning(pid), false)
  return pid
}

function scratch(t: TestContext): string {
  const folder = mkdtempSync(join(tmpdir(), 'retest-stale-test-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  return folder
}

test('a profile is named after the process that owns it', () => {
  assert.equal(profilePrefix(4242), 'retest-profile-4242-')
})

test('the sweep keeps every profile folder made outside a launch folder, marked or not, its process gone or not', async (t) => {
  const folder = scratch(t)
  const dead = await exitedPid()
  const names = [`${profilePrefix(dead)}a1B2c3`, `${profilePrefix(process.pid)}d4E5f6`, `${profilePrefix(1)}j1K2l3`, 'retest-profile-Xy12Ab', `${profilePrefix(dead)}unmarked`]
  for (const name of names) mkdirSync(join(folder, name))
  const marked = realpathSync(join(folder, names[0] ?? ''))
  writeFileSync(join(marked, '.retest-profile-owner.json'), JSON.stringify({ version: 1, pid: dead, path: marked }))
  writeFileSync(join(marked, 'Preferences'), '{}')
  assert.deepEqual(await sweepFoldersIn(folder), [])
  assert.deepEqual(readdirSync(folder).sort(), [...names].sort())
  assert.equal(existsSync(join(marked, 'Preferences')), true)
})

test('a configured folder is kept even when it carries a valid stale temporary-profile record', async (t) => {
  const folder = scratch(t)
  const dead = await exitedPid()
  const profile = await createTemporaryProfile(folder, dead)
  writeFileSync(join(profile, 'user-file.txt'), 'mine')
  assert.deepEqual(await sweepFoldersIn(folder), [])
  assert.equal(existsSync(join(profile, 'user-file.txt')), true, 'another launch never uses an old marker to delete persistent data')
})

test("an app's data folder is made in a launch folder of this process, which the sweep keeps while it lives, and goes whole when discarded", async (t) => {
  const made = await createAppDataFolder()
  t.after(() => rmSync(made.launch.path, { recursive: true, force: true }))
  assert.equal(dirname(made.path), made.launch.path)
  assert.match(basename(made.path), new RegExp(`^${profilePrefix(process.pid)}`), 'named as a browser profile is, so its processes carry a name of its own')
  assert.match(basename(made.launch.path), new RegExp(`^retest-browser-${process.pid}-`))
  assert.equal(JSON.parse(readFileSync(join(made.launch.path, '.retest-browser-owner.json'), 'utf8')).pid, process.pid)
  writeFileSync(join(made.path, 'Cookies'), 'session')
  assert.deepEqual(await sweepFoldersIn(dirname(made.launch.path)), [])
  assert.equal(existsSync(join(made.path, 'Cookies')), true, 'a live run keeps its data folder')
  assert.deepEqual(await discardAppDataFolder(made), [])
  assert.equal(existsSync(made.launch.path), false)
})

test("a killed run's app data folder goes at the next sweep once its process is gone, with what the app saved in it", async (t) => {
  const parent = scratch(t)
  const dead = await exitedPid()
  const launch = join(parent, `retest-browser-${dead}-Ab12Cd`)
  mkdirSync(launch)
  writeFileSync(join(launch, '.retest-browser-owner.json'), JSON.stringify({ ...folderOwner(), pid: dead }))
  const data = await createTemporaryProfile(launch, dead)
  mkdirSync(join(data, 'Local Storage'))
  writeFileSync(join(data, 'Local Storage', 'leveldb'), 'signed in')
  assert.deepEqual(await sweepFoldersIn(parent), [])
  assert.equal(existsSync(launch), false)
})

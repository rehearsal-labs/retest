import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os, { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { folderOwner, launchingInto, makeLaunchFolder, ownedHere, removeLaunchFolder, sweepFoldersIn } from '../../src/driver/playwright/runtime-folders.ts'

// Lane B10 (D118): the folder each Playwright launch makes its profile and artifacts folders in, and the sweep that
// removes the folders a run killed outright left. Nothing but such a folder of a process that is gone is ever removed.

const ownerFile = '.retest-browser-owner.json'

function scratch(t: TestContext): string {
  const folder = mkdtempSync(join(tmpdir(), 'b10-folders-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  return folder
}

// A folder as a launch of process `pid` leaves it, with a profile holding a file, and an owner file naming `owner`, or
// none.
function launchFolder(parent: string, pid: number, options: { readonly owner?: number | 'none'; readonly suffix?: string; readonly record?: Record<string, unknown> } = {}): string {
  const path = join(parent, `retest-browser-${pid}-${options.suffix ?? 'Ab12Cd'}`)
  mkdirSync(join(path, 'playwright_firefoxdev_profile-XyZ123'), { recursive: true })
  writeFileSync(join(path, 'playwright_firefoxdev_profile-XyZ123', 'cookies.sqlite'), 'session')
  const owner = options.owner ?? pid
  if (owner !== 'none') writeFileSync(join(path, ownerFile), JSON.stringify(options.record ?? { ...folderOwner(), pid: owner }))
  return path
}

// The id of a process that has ended.
function endedPid(): number {
  const ended = spawnSync(process.execPath, ['-e', ''])
  assert.ok(ended.pid !== undefined && ended.pid > 0)
  return ended.pid
}

describe('the sweep of the folders a run killed outright left', () => {
  test('removes a folder whose process is gone, with all it holds', async (t) => {
    const parent = scratch(t)
    const dead = launchFolder(parent, endedPid())
    assert.deepEqual(await sweepFoldersIn(parent), [])
    assert.equal(existsSync(dead), false)
  })

  test('keeps a folder whose process lives, and one of this process', async (t) => {
    const parent = scratch(t)
    const living = launchFolder(parent, process.ppid)
    const own = launchFolder(parent, process.pid)
    assert.deepEqual(await sweepFoldersIn(parent), [])
    assert.ok(existsSync(living) && existsSync(own))
  })

  test('keeps a folder with no owner file, one whose file names another process, and every other name', async (t) => {
    const parent = scratch(t)
    const pid = endedPid()
    const unnamed = launchFolder(parent, pid, { owner: 'none', suffix: 'Ef34Gh' })
    const other = launchFolder(parent, pid, { owner: pid + 1, suffix: 'Ij56Kl' })
    const names = [`retest-profile-${pid}-Mn78Op`, 'playwright_chromiumdev_profile-Qr90St', `retest-browser-${pid}-short`, `retest-browser-${pid}-Uv12Wx-more`]
    for (const name of names) mkdirSync(join(parent, name))
    assert.deepEqual(await sweepFoldersIn(parent), [])
    assert.ok(existsSync(unnamed) && existsSync(other))
    for (const name of names) assert.ok(existsSync(join(parent, name)), name)
  })

  // Lane D7, review finding 9: a run in another container that shares the temporary folder looks gone to a process id
  // alone, so the owner file names the host, and on Linux the process-id namespace and the boot, and a doubt keeps it.
  test('keeps a folder of another host, of another process-id namespace or boot, and one whose record names neither', async (t) => {
    const parent = scratch(t)
    const pid = endedPid()
    const here = folderOwner()
    const elsewhere = launchFolder(parent, pid, { suffix: 'Cd56Ef', record: { ...here, pid, host: `not-${hostname()}` } })
    const older = launchFolder(parent, pid, { suffix: 'Gh78Ij', record: { version: 1, pid } })
    const kept = [elsewhere, older]
    if (here.pidNamespace !== undefined) kept.push(launchFolder(parent, pid, { suffix: 'Kl90Mn', record: { ...here, pid, pidNamespace: 'pid:[1]' } }))
    if (here.boot !== undefined) kept.push(launchFolder(parent, pid, { suffix: 'Op12Qr', record: { ...here, pid, boot: 'another-boot' } }))
    assert.deepEqual(await sweepFoldersIn(parent), [])
    for (const path of kept) assert.ok(existsSync(path), path)
    assert.equal(ownedHere({ ...here, pid }, pid), true)
    assert.equal(ownedHere({ ...here, pid: pid + 1 }, pid), false)
    assert.equal(here.host, hostname())
    if (process.platform === 'linux') assert.ok(here.pidNamespace !== undefined && here.boot !== undefined, 'Linux names its namespace and boot')
  })

  test('keeps a link named as such a folder, and what it points at', { skip: process.platform === 'win32' ? 'a link to a folder needs rights Windows gives few users' : false }, async (t) => {
    const parent = scratch(t)
    const pid = endedPid()
    const target = launchFolder(scratch(t), pid)
    const link = join(parent, `retest-browser-${pid}-Yz34Ab`)
    symlinkSync(target, link)
    assert.deepEqual(await sweepFoldersIn(parent), [])
    assert.ok(existsSync(link) && existsSync(target))
  })
})

describe("a launch's folder", () => {
  test("is named after this process, says so in its owner file, and is where os.tmpdir() points only until Playwright made its profile", async (t) => {
    const system = tmpdir()
    const folder = await makeLaunchFolder()
    t.after(() => rmSync(folder.path, { recursive: true, force: true }))
    assert.match(folder.path, new RegExp(`retest-browser-${process.pid}-[A-Za-z0-9]{6}$`))
    assert.deepEqual(readdirSync(folder.path), [ownerFile])
    const seen: string[] = []
    const launched = await launchingInto(folder, async () => {
      // Playwright calls the os module's own function; a caller that imported tmpdir by name, and a process started
      // now, keep the system's folder.
      seen.push(os.tmpdir(), tmpdir(), process.env['TMPDIR'] ?? process.env['TEMP'] ?? '')
      mkdirSync(join(os.tmpdir(), 'playwright-artifacts-Cd56Ef'))
      mkdirSync(join(os.tmpdir(), 'playwright_webkitdev_profile-Gh78Ij'))
      await delay(100) // the browser starting, during which the temporary folder is the system's again
      seen.push(os.tmpdir())
      return 'launched'
    })
    assert.equal(launched, 'launched')
    assert.deepEqual(seen, [folder.path, system, process.env['TMPDIR'] ?? process.env['TEMP'] ?? '', system])
    assert.equal(os.tmpdir(), system)
    assert.deepEqual(await removeLaunchFolder(folder), [])
    assert.equal(existsSync(folder.path), false, "the close removes Playwright's folders, the owner file and the folder")
  })

  test('points tmpdir back when the launch fails before Playwright made anything', async (t) => {
    const system = tmpdir()
    const folder = await makeLaunchFolder()
    t.after(() => rmSync(folder.path, { recursive: true, force: true }))
    await assert.rejects(launchingInto(folder, async () => {
      throw new Error('no browser')
    }), /no browser/)
    assert.equal(os.tmpdir(), system)
  })

  test('stays at the close while it holds something not Playwright\'s', async (t) => {
    const folder = await makeLaunchFolder()
    t.after(() => rmSync(folder.path, { recursive: true, force: true }))
    mkdirSync(join(folder.path, 'playwright_chromiumdev_profile-Kl90Mn'))
    writeFileSync(join(folder.path, 'retest-fit-other'), '')
    assert.deepEqual(await removeLaunchFolder(folder), [])
    assert.deepEqual(readdirSync(folder.path), ['retest-fit-other'])
  })
})

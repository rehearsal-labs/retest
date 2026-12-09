import type { SpawnOptions } from 'node:child_process'
import type { TestContext } from 'node:test'
import type { AppWindow } from '../../src/driver/playwright/electron-windows.ts'
import type { SandboxSystem } from '../../src/driver/playwright/start-failure.ts'
import type { Failure } from '../../src/protocol/failures.ts'
import assert from 'node:assert/strict'
import childProcess, { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import os, { hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { openingCapabilities, undeclared } from '../../src/driver/capabilities.ts'
import { browsersContextOptions, browsersOpenFailure } from '../../src/driver/playwright/browsers-context.ts'
import { playwrightDatabases, storedDatabases } from '../../src/driver/playwright/browsers-state.ts'
import { Call, DeadlineReached } from '../../src/driver/playwright/call.ts'
import { playwrightElectronCapabilities } from '../../src/driver/playwright/capabilities.ts'
import {
  electronArguments,
  electronEnvironment,
  electronHold,
  electronHostRefusal,
  fuseFile,
  inspectFuseIn,
  packagedApp,
  readInspectFuse,
  releaseSource,
  withoutPlaywrightSignalHandlers,
} from '../../src/driver/playwright/electron-launch.ts'
import { electronScope } from '../../src/driver/playwright/electron-page.ts'
import { AppWindows, MainProcessWindows } from '../../src/driver/playwright/electron-windows.ts'
import { electronPageRefusal, inspectorFuseOff, packagedAppRefusal } from '../../src/driver/playwright/electron.ts'
import { checkEngineProgram, checkExecutable } from '../../src/driver/playwright/executable.ts'
import { inputAfterFailure } from '../../src/driver/playwright/input-state.ts'
import { quietPlaywright, withoutPlaywrightDebug } from '../../src/driver/playwright/library.ts'
import { describeCommand } from '../../src/driver/playwright/page.ts'
import { withoutConsole } from '../../src/driver/playwright/runtime-console.ts'
import { folderOwner, launchingInto, makeLaunchFolder, ownedHere, removeLaunchFolder, removeSingletonFolder, singletonFolder, sweepFoldersIn } from '../../src/driver/playwright/runtime-folders.ts'
import { keepBrowserOutput, outputLineLimit } from '../../src/driver/playwright/runtime-output.ts'
import { pageReadingSelector, pageReadingSource, readingAnswer } from '../../src/driver/playwright/runtime-page-text.ts'
import { browserEnvironment, installAdvice, startedChannel } from '../../src/driver/playwright/runtime.ts'
import { explainStartFailure, launchedProgram, readSandboxSystem, readStartAttempt } from '../../src/driver/playwright/start-failure.ts'
import { titleReadLimit } from '../../src/protocol/page-facts.ts'
import { parse } from '../../src/protocol/schema.ts'
import { storageStateSchema } from '../../src/protocol/storage-state.ts'
import { contextSettingsFor } from '../../src/runner/context-settings.ts'
import { unixOnly } from '../support/platform-skip.ts'
import { tempFolder } from '../support/temp-folder.ts'

describe("Playwright's own logs and inspector, kept shut (R1)", () => {
  test('every pw: entry leaves DEBUG, and -pw:* keeps a wildcard from turning them back on', () => {
    assert.equal(withoutPlaywrightDebug('pw:api,pw:protocol'), undefined)
    assert.equal(withoutPlaywrightDebug('pw:protocol app:*'), 'app:*,-pw:*')
    assert.equal(withoutPlaywrightDebug('*'), '*,-pw:*')
    assert.equal(withoutPlaywrightDebug('pw*,-pw:browser,app'), 'app,-pw:*')
  })

  test('DEBUG and PWDEBUG are cleaned in place', () => {
    const environment: Record<string, string | undefined> = { DEBUG: 'pw:protocol', PWDEBUG: 'console', PATH: '/usr/bin' }
    quietPlaywright(environment)
    assert.deepEqual(environment, { PATH: '/usr/bin' })
  })

  test("a browser starts with this process's environment, every hidden variable and Playwright's switches left out", () => {
    const environment = { PATH: '/usr/bin', RETEST_PASSWORD: 'hunter2', DEBUG: 'pw:api,app', PWDEBUG: '1' }
    assert.deepEqual(browserEnvironment(['RETEST_PASSWORD'], environment), { PATH: '/usr/bin', DEBUG: 'app,-pw:*' })
    assert.equal(environment.RETEST_PASSWORD, 'hunter2', 'the process keeps its own environment')
  })
})

describe('the time a Playwright call is given', () => {
  test('is what is left of the command, never zero, which Playwright reads as no limit', async () => {
    const call = new Call({ timeoutMs: 1 })
    await delay(5)
    assert.equal(call.limits.timeout, 1)
    assert.equal(new Call({ timeoutMs: 0 }).limits.timeout, 1)
    assert.ok(new Call({ timeoutMs: 5000 }).limits.timeout > 4000)
  })

  test('carries the command signal, when it has one', () => {
    const controller = new AbortController()
    assert.equal(new Call({ timeoutMs: 100, signal: controller.signal }).limits.signal, controller.signal)
    assert.equal('signal' in new Call({ timeoutMs: 100 }).limits, false)
  })

  test('bounds a call that takes no limit of its own', async () => {
    const call = new Call({ timeoutMs: 20 })
    await assert.rejects(call.within(new Promise(() => undefined)), DeadlineReached)
  })
})

describe('how far an action got (R4)', () => {
  test('nothing was sent before the hand-over, and the input was sent once Playwright answered', async () => {
    const call = new Call({ timeoutMs: 1000 })
    assert.equal(call.input, 'not_sent')
    let during: string | undefined
    await call.handOver(async () => {
      during = call.input
    })
    assert.equal(during, 'unknown')
    assert.equal(call.input, 'sent')
  })

  test('a failure after the hand-over leaves the input unknown, never not sent', async () => {
    const call = new Call({ timeoutMs: 1000 })
    await assert.rejects(call.handOver(() => Promise.reject(new Error('locator.click: Timeout 500ms exceeded.'))))
    assert.equal(call.input, 'unknown')
    assert.equal(call.inputSent, true)
    assert.equal(inputAfterFailure(new Error('anything')), 'unknown')
  })

  test('nothing is handed over once the time is up', async () => {
    const call = new Call({ timeoutMs: 0 })
    await delay(2)
    let handed = false
    await assert.rejects(call.handOver(async () => {
      handed = true
    }), DeadlineReached)
    assert.equal(handed, false)
    assert.equal(call.input, 'not_sent')
  })
})

describe('a command as failures name it', () => {
  test('names the address a goto opens, without its query, and an action by its locator', () => {
    assert.equal(describeCommand({ kind: 'goto', url: '/tasks?token=1' }, 'http://127.0.0.1:4173'), 'open http://127.0.0.1:4173/tasks')
    assert.equal(describeCommand({ kind: 'click', locator: { by: 'testId', value: 'save' } }, undefined), "click getByTestId('save')")
  })

  test('never names the text a fill types, and names a secret by its placeholder', () => {
    assert.equal(describeCommand({ kind: 'fill', locator: { by: 'testId', value: 'title' }, value: 'Release checklist' }, undefined), "fill getByTestId('title')")
    assert.equal(describeCommand({ kind: 'fill', locator: { by: 'testId', value: 'password' }, value: 'hunter2', secret: 'password' }, undefined), "fill getByTestId('password') with {{password}}")
  })
})

// Playwright starts a browser through child_process.spawn, which a launch on Windows makes start detached, with no
// console the run's Ctrl+C could reach.
describe('withoutConsole on Windows launches', () => {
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
})

// The folder each Playwright launch makes its profile and artifacts folders in, and the sweep that
// removes the folders a run killed outright left.
describe('launch folders and stale folder sweep', () => {
  const ownerFile = '.retest-browser-owner.json'

  function scratch(t: TestContext): string {
    const folder = mkdtempSync(join(tmpdir(), 'b10-folders-'))
    t.after(() => rmSync(folder, { recursive: true, force: true }))
    return folder
  }

  function launchFolder(parent: string, pid: number, options: { readonly owner?: number | 'none'; readonly suffix?: string; readonly record?: Record<string, unknown> } = {}): string {
    const path = join(parent, `retest-browser-${pid}-${options.suffix ?? 'Ab12Cd'}`)
    mkdirSync(join(path, 'playwright_firefoxdev_profile-XyZ123'), { recursive: true })
    writeFileSync(join(path, 'playwright_firefoxdev_profile-XyZ123', 'cookies.sqlite'), 'session')
    const owner = options.owner ?? pid
    if (owner !== 'none') writeFileSync(join(path, ownerFile), JSON.stringify(options.record ?? { ...folderOwner(), pid: owner }))
    return path
  }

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
        seen.push(os.tmpdir(), tmpdir(), process.env['TMPDIR'] ?? process.env['TEMP'] ?? '')
        mkdirSync(join(os.tmpdir(), 'playwright-artifacts-Cd56Ef'))
        mkdirSync(join(os.tmpdir(), 'playwright_webkitdev_profile-Gh78Ij'))
        await delay(100)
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

    test('is removed as the program exits, waiting for what still holds its files to let go', { skip: process.platform === 'win32' || process.getuid?.() === 0 ? 'a folder locked by its mode, which Windows and root ignore' : false }, (t) => {
      const parent = mkdtempSync(join(tmpdir(), 'b10-folders-'))
      let held: string | undefined
      t.after(() => {
        if (held !== undefined && existsSync(held)) chmodSync(held, 0o700)
        rmSync(parent, { recursive: true, force: true })
      })
      const folders = pathToFileURL(join(import.meta.dirname, '../../src/driver/playwright/runtime-folders.ts')).href
      const program = join(parent, 'exits.mjs')
      writeFileSync(program, `import { spawn } from 'node:child_process'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { makeLaunchFolder, removeAtExit } from ${JSON.stringify(folders)}
const folder = await makeLaunchFolder()
const held = join(folder.path, 'playwright_chromiumdev_profile-Kl90Mn')
mkdirSync(held)
writeFileSync(join(held, 'Cookies'), 'session')
chmodSync(held, 0o500)
removeAtExit(folder)
spawn(process.execPath, ['-e', 'setTimeout(() => require("node:fs").chmodSync(' + JSON.stringify(held) + ', 0o700), 300)'], { detached: true, stdio: 'ignore' }).unref()
process.stdout.write(folder.path)
process.exit(0)
`)
      const exited = spawnSync(process.execPath, [program], { env: { ...process.env, TMPDIR: parent }, encoding: 'utf8' })
      assert.equal(exited.status, 0, exited.stderr)
      assert.match(exited.stdout, new RegExp(`retest-browser-${exited.pid}-[A-Za-z0-9]{6}$`))
      held = join(exited.stdout, 'playwright_chromiumdev_profile-Kl90Mn')
      assert.equal(existsSync(exited.stdout), false, 'the folder went as the program exited')
    })

    test('a folder the close could not remove goes as the program exits', { skip: process.platform === 'win32' || process.getuid?.() === 0 ? 'a folder locked by its mode, which Windows and root ignore' : false }, (t) => {
      const parent = mkdtempSync(join(tmpdir(), 'b10-folders-'))
      let held: string | undefined
      t.after(() => {
        if (held !== undefined && existsSync(held)) chmodSync(held, 0o700)
        rmSync(parent, { recursive: true, force: true })
      })
      const folders = pathToFileURL(join(import.meta.dirname, '../../src/driver/playwright/runtime-folders.ts')).href
      const program = join(parent, 'closes.mjs')
      writeFileSync(program, `import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { makeLaunchFolder, removeAtExit, removeLaunchFolder } from ${JSON.stringify(folders)}
const folder = await makeLaunchFolder()
removeAtExit(folder)
const held = join(folder.path, 'playwright_chromiumdev_profile-Kl90Mn')
mkdirSync(held)
writeFileSync(join(held, 'Cookies'), 'session')
chmodSync(held, 0o500)
const problems = await removeLaunchFolder(folder)
spawn(process.execPath, ['-e', 'setTimeout(() => require("node:fs").chmodSync(' + JSON.stringify(held) + ', 0o700), 300)'], { detached: true, stdio: 'ignore' }).unref()
process.stdout.write(JSON.stringify({ path: folder.path, problems: problems.length, kept: existsSync(folder.path) }))
process.exit(0)
`)
      const exited = spawnSync(process.execPath, [program], { env: { ...process.env, TMPDIR: parent }, encoding: 'utf8' })
      assert.equal(exited.status, 0, exited.stderr)
      const closed: unknown = JSON.parse(exited.stdout)
      assert.ok(typeof closed === 'object' && closed !== null)
      const path = String(Reflect.get(closed, 'path'))
      held = join(path, 'playwright_chromiumdev_profile-Kl90Mn')
      assert.deepEqual([Reflect.get(closed, 'problems'), Reflect.get(closed, 'kept')], [1, true], 'the close said what it could not remove, and the folder stayed')
      assert.equal(existsSync(path), false, 'the folder went as the program exited')
    })

    test("stays at the close while it holds something not Playwright's", async (t) => {
      const folder = await makeLaunchFolder()
      t.after(() => rmSync(folder.path, { recursive: true, force: true }))
      mkdirSync(join(folder.path, 'playwright_chromiumdev_profile-Kl90Mn'))
      writeFileSync(join(folder.path, 'retest-fit-other'), '')
      assert.deepEqual(await removeLaunchFolder(folder), [])
      assert.deepEqual(readdirSync(folder.path), ['retest-fit-other'])
    })
  })

  describe("the folder of a Chromium browser's socket", { skip: unixOnly('Chromium makes no such folder on Windows') }, () => {
    // The folder as Chrome leaves it when it is ended: its socket, and its cookie, a link to a number.
    function socketFolder(parent: string, name: string): string {
      const path = join(parent, name)
      mkdirSync(path, { recursive: true })
      writeFileSync(join(path, 'SingletonSocket'), '')
      symlinkSync('14715349974928291163', join(path, 'SingletonCookie'))
      return path
    }

    // What the close reads from a launch whose profile links its SingletonSocket to `target`, as Chrome's does.
    async function readFrom(parent: string, target: string): Promise<string | undefined> {
      const launch = mkdtempSync(join(parent, 'launch-'))
      mkdirSync(join(launch, 'playwright_chromiumdev_profile-Ab12Cd'))
      symlinkSync(target, join(launch, 'playwright_chromiumdev_profile-Ab12Cd', 'SingletonSocket'))
      return singletonFolder({ path: launch })
    }

    test('is read from the link in the profile, and the close removes its two entries and the folder', async (t) => {
      const parent = scratch(t)
      const folder = socketFolder(parent, 'com.google.Chrome.Ab12Cd')
      assert.equal(await readFrom(parent, join(folder, 'SingletonSocket')), folder)
      assert.deepEqual(await removeSingletonFolder(folder), [])
      assert.equal(existsSync(folder), false)
      assert.deepEqual(await removeSingletonFolder(folder), [], 'a folder already gone is no problem')
    })

    test('is not read from a link to another name, to a folder of another name, or to a link to a folder', async (t) => {
      const parent = scratch(t)
      const folder = socketFolder(parent, 'com.google.chrome.for.testing.Cd34Ef')
      writeFileSync(join(folder, 'other-file'), '')
      const others = [socketFolder(parent, 'victim1'), socketFolder(parent, '.com.google.Chrome.Kl78Mn')]
      const linked = join(parent, 'org.chromium.Chromium.Gh56Ij')
      symlinkSync(socketFolder(parent, 'elsewhere'), linked)
      for (const target of [join(folder, 'other-file'), ...others.map((other) => join(other, 'SingletonSocket')), join(linked, 'SingletonSocket')]) {
        assert.equal(await readFrom(parent, target), undefined, target)
      }
    })

    test('a removal leaves a folder of another name, a link and what it points at, and a third file with the folder', async (t) => {
      const parent = scratch(t)
      const other = socketFolder(parent, 'victim1')
      const elsewhere = socketFolder(parent, 'elsewhere')
      const linked = join(parent, 'com.google.Chrome.Op90Qr')
      symlinkSync(elsewhere, linked)
      assert.deepEqual(await removeSingletonFolder(other), [])
      assert.deepEqual(await removeSingletonFolder(linked), [])
      for (const path of [other, elsewhere]) assert.deepEqual(readdirSync(path).sort(), ['SingletonCookie', 'SingletonSocket'], path)
      const held = socketFolder(parent, 'org.chromium.Chromium.St12Uv')
      writeFileSync(join(held, 'kept'), '')
      const problems = await removeSingletonFolder(held)
      assert.equal(problems.length, 1)
      assert.match(problems[0] ?? '', /^Could not remove .+, the folder the browser made for its socket: .+\. Remove it once the browser is gone\.$/)
      assert.deepEqual(readdirSync(held), ['kept'])
    })
  })
})

// Browser output redaction and line limits.
describe('browser output redaction and framing', () => {
  const secret = 'CANARY-93f1-password'
  const redact = (text: string): string => text.replaceAll(secret, '{{password}}')
  const firefoxError = 'JavaScript error: http://ada:pw@127.0.0.1:39205/thrower.js?token=opaque-query-token-5309#top, line 1: Error: thrown'

  async function written(chunks: readonly (string | Buffer)[]): Promise<string[]> {
    const stream = new PassThrough()
    const lines: string[] = []
    keepBrowserOutput([stream, null], (line) => lines.push(line), redact)
    for (const chunk of chunks) stream.write(chunk)
    stream.end()
    await once(stream, 'end')
    return lines
  }

  test('a secret the pipe splits between two reads is redacted in the line it belongs to', async () => {
    const lines = await written(['first line\nthe page typed CANARY-93', 'f1-password into a field\nlast'])
    assert.deepEqual(lines, ['first line', 'the page typed {{password}} into a field', 'last'])
    assert.ok(lines.every((line) => !line.includes('CANARY')))
  })

  test('a character split between two reads and a line that ends in a carriage return reach the log whole', async () => {
    const bytes = Buffer.from('zoë said hi\r\n', 'utf8')
    const split = bytes.indexOf(0xc3) + 1
    assert.deepEqual(await written([bytes.subarray(0, split), bytes.subarray(split)]), ['zoë said hi'])
  })

  test('a line longer than the log keeps is left out, saying so, and the next line is kept', async () => {
    const long = `${'x'.repeat(outputLineLimit)}${secret}${'y'.repeat(10)}`
    const lines = await written([long.slice(0, outputLineLimit + 5), `${long.slice(outputLineLimit + 5)}\nnext\n`])
    assert.deepEqual(lines, [`[retest] A line of the browser's output longer than ${outputLineLimit} characters was left out.`, 'next'])
  })

  test('without a redactor each line is written as the browser printed it', async () => {
    const stream = new PassThrough()
    const lines: string[] = []
    keepBrowserOutput([stream], (line) => lines.push(line), undefined)
    stream.end('one\ntwo')
    await once(stream, 'end')
    assert.deepEqual(lines, ['one', 'two'])
  })

  test('an address in a line keeps its origin and path, as the records keep it: no credentials, query or fragment', async () => {
    assert.deepEqual(await written([`${firefoxError}\n`]), ['JavaScript error: http://127.0.0.1:39205/thrower.js?…#…, line 1: Error: thrown'])
  })

  test('an address is kept as the records keep it without a redactor too, and a secret in its path stays a placeholder', async () => {
    const stream = new PassThrough()
    const lines: string[] = []
    keepBrowserOutput([stream], (line) => lines.push(line), undefined)
    stream.end(`${firefoxError}\n`)
    await once(stream, 'end')
    assert.deepEqual(lines, ['JavaScript error: http://127.0.0.1:39205/thrower.js?…#…, line 1: Error: thrown'])
    const signed = await written([`JavaScript error: http://127.0.0.1:39205/signed/${secret}?next=1, line 9: Error: x\n`])
    assert.deepEqual(signed, ['JavaScript error: http://127.0.0.1:39205/signed/{{password}}?…, line 9: Error: x'])
  })
})

// A host check's reading asks every question in one query.
describe("a host check's reading", () => {
  type Made = { name: string; textContent: string; children: Made[]; append(child: Made): void }
  type Finder = { queryAll(root: object, body: string): unknown[] }

  function isFinder(value: unknown): value is Finder {
    return typeof value === 'object' && value !== null && 'queryAll' in value && typeof value.queryAll === 'function'
  }

  const made: unknown = new Function(`return ${pageReadingSource}`)()
  assert.ok(isFinder(made), "the finder's source is one expression that gives Playwright an engine")
  const finder = made

  function documentOf(text: string | null, title: string): { readonly root: object; readonly made: Made[] } {
    const elements: Made[] = []
    const createElement = (name: string): Made => {
      const element: Made = { name, textContent: '', children: [], append: (child) => void element.children.push(child) }
      elements.push(element)
      return element
    }
    return { root: { nodeType: 9, title, body: text === null ? null : { innerText: text }, createElement }, made: elements }
  }

  function ask(root: object, queries: readonly { text: string; ignoreCase: boolean }[]): unknown {
    const selector = pageReadingSelector(queries)
    const answered = finder.queryAll(root, selector.slice(selector.indexOf('=') + 1))
    assert.equal(answered.length, 1, 'one element answers the whole reading')
    const [holder] = answered
    assert.ok(typeof holder === 'object' && holder !== null && 'children' in holder && Array.isArray(holder.children))
    const [text] = holder.children
    assert.ok(typeof text === 'object' && text !== null && 'textContent' in text && typeof text.textContent === 'string')
    return JSON.parse(text.textContent)
  }

  test('answers every question in one call, from one text of the page, whole and case-sensitive unless asked', () => {
    const { root, made: elements } = documentOf('Your   order\nis placed. Card declined later', 'Checkout')
    const queries = [
      { text: 'Your order is placed.', ignoreCase: false },
      { text: 'card DECLINED', ignoreCase: true },
      { text: 'card declined', ignoreCase: false },
      { text: 'Refunded', ignoreCase: false },
    ]
    assert.deepEqual(ask(root, queries), { body: true, found: [true, true, false, false], title: 'Checkout' })
    assert.deepEqual(elements.map((element) => element.name), ['div', 'b'], 'the answer is held by plain elements, never a name a page could define')
  })

  test('of a document with no body says so, and finds nothing', () => {
    const { root } = documentOf(null, '')
    assert.deepEqual(ask(root, [{ text: 'Saved', ignoreCase: false }]), { body: false, found: [false], title: '' })
  })

  test("cuts a long title at Retest's limit, never inside a character", () => {
    const long = `${'a'.repeat(titleReadLimit - 1)}😀 and more`
    const { root } = documentOf('Saved', long)
    const answer = ask(root, [])
    assert.ok(typeof answer === 'object' && answer !== null && 'title' in answer)
    assert.equal(answer.title, 'a'.repeat(titleReadLimit - 1))
  })

  test('selector holds no quote, bracket or chain mark, whatever the query, after a name made for this process', () => {
    const selector = pageReadingSelector([{ text: `"Saved" >> [x] (it's) ~*!`, ignoreCase: false }])
    const [name, body] = [selector.slice(0, selector.indexOf('=')), selector.slice(selector.indexOf('=') + 1)]
    assert.match(name, /^retest_page_reading_[0-9a-f]{16}$/)
    assert.match(body, /^[A-Za-z0-9%._-]+$/)
    assert.equal(pageReadingSelector([]).slice(0, name.length + 1), `${name}=`, 'one name for every reading of the process')
  })

  test('answer is read only as the finder writes it, never in part', () => {
    assert.deepEqual(readingAnswer(JSON.stringify({ body: true, found: [true, false], title: 'Tasks' }), 2), { body: true, found: [true, false], title: 'Tasks' })
    assert.throws(() => readingAnswer(null, 1), /no text/)
    assert.throws(() => readingAnswer(JSON.stringify({ body: true, found: [true], title: 'Tasks' }), 2), /1 questions of 2/)
    assert.throws(() => readingAnswer(JSON.stringify({ body: true, found: [true], title: 'Tasks', text: 'leaked' }), 1), /cannot read/)
  })
})

// Without a browser: context options, credentials, and IndexedDB in a saved state.
describe('context options', () => {
  test('each setting goes to Playwright by its own name, and the credentials always with their one origin', () => {
    const options = browsersContextOptions({
      context: {
        locale: 'de-DE',
        timezoneId: 'Europe/Berlin',
        geolocation: { latitude: 1, longitude: 2 },
        permissions: ['geolocation'],
        colorScheme: 'dark',
        reducedMotion: 'reduce',
        forcedColors: 'none',
        screen: { width: 800, height: 600 },
        offline: false,
        serviceWorkers: 'block',
        httpCredentials: { username: 'ada', password: 'pass-1234', origin: 'http://127.0.0.1:4173' },
      },
    })
    assert.deepEqual(options, {
      locale: 'de-DE',
      timezoneId: 'Europe/Berlin',
      geolocation: { latitude: 1, longitude: 2 },
      permissions: ['geolocation'],
      colorScheme: 'dark',
      reducedMotion: 'reduce',
      forcedColors: 'none',
      screen: { width: 800, height: 600 },
      offline: false,
      serviceWorkers: 'block',
      httpCredentials: { username: 'ada', password: 'pass-1234', origin: 'http://127.0.0.1:4173' },
    })
    assert.deepEqual(browsersContextOptions({}), {})
  })

  test('a context the browser would not open for an unknown permission names it and the engine', () => {
    const failure = browsersOpenFailure(new Error('browser.newContext: Unknown permission: clipboard-read'), { permissions: ['clipboard-read'] }, 'firefox')
    assert.equal(failure?.class, 'unsupported')
    assert.deepEqual(failure?.details, { setting: 'permissions', capability: 'emulation', driver: 'playwright', drives: 'firefox', inputSent: false })
    assert.equal(failure?.message, 'Not supported: emulation\nThe Playwright driver on Firefox cannot open the page with the permission "clipboard-read", which Firefox does not know: Unknown permission: clipboard-read.\nLeave it out of permissions for this target.')
    assert.equal(browsersOpenFailure(new Error('browser.newContext: something else'), { locale: 'de-DE' }, 'chromium'), undefined)
    assert.equal(browsersOpenFailure(new Error('browser.newContext: Unknown permission: x'), undefined, 'chromium'), undefined)
  })

  test('a browser that is not installed says how to install it, with retest install, and where Retest looked when PLAYWRIGHT_BROWSERS_PATH names a folder', () => {
    assert.equal(installAdvice('Firefox', undefined), 'Install it with npx retest install firefox.')
    assert.equal(installAdvice('Chromium', undefined, '/ms-playwright'), 'Install it with npx retest install chromium; Retest looked in /ms-playwright, the folder PLAYWRIGHT_BROWSERS_PATH names.')
    assert.equal(installAdvice('Chromium', undefined, '0'), 'Install it with npx retest install chromium.')
    assert.equal(installAdvice('Chromium', undefined, undefined, false), 'A run with --headed or headless: false needs the full Chromium. Install it with npx retest install --headed chromium.')
    assert.equal(installAdvice('Chromium', 'chrome'), 'Install it with npx retest install chrome.')
    assert.equal(installAdvice('Chromium', 'msedge'), 'Install it with npx retest install msedge.')
    assert.equal(installAdvice('Chromium', 'chrome-beta'), "Install it from Google's own download page; retest install installs the stable release of Chrome and Edge alone.")
    assert.equal(installAdvice('Chromium', 'msedge-canary'), "Install it from Microsoft's own download page; retest install installs the stable release of Chrome and Edge alone.")
  })

  // Edge draws a button in a password field that shows its text, so a secret typed into one marks its session.
  test('a browser counts as Edge by its channel, or by the name of the program its path names', () => {
    const paths = ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/opt/microsoft/msedge/msedge', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
    assert.deepEqual(paths.map((path) => startedChannel('chromium', undefined, path)), ['msedge', 'msedge', undefined])
    assert.deepEqual([startedChannel('chromium', 'chrome', paths[0] ?? ''), startedChannel('firefox', undefined, '/opt/edge/firefox')], ['chrome', undefined])
  })
})

describe('credentials as a page opens', () => {
  const source = { app: 'web', target: 'chrome', baseUrl: 'http://127.0.0.1:4173/app', appOrigins: ['http://127.0.0.1:4173'] }
  const values = new Map([['basic', 'pass-1234'], ['user', 'ada-staging']])
  const asked: { name: string; origin: string; setting: string }[] = []
  const secret = async (name: string, destination: { readonly origin: string; readonly setting: string }): Promise<string | Failure> => {
    asked.push({ name, origin: destination.origin, setting: destination.setting })
    return values.get(name) ?? { class: 'usage', message: `no ${name}` }
  }

  test("the password and a user name by secret are read for the app's base URL's origin, and the rest passes as it is", async () => {
    asked.length = 0
    const resolved = await contextSettingsFor({ locale: 'de-DE', httpCredentials: { username: { secret: 'user' }, password: { secret: 'basic' } } }, { ...source, secret })
    assert.deepEqual(resolved, { ok: true, settings: { locale: 'de-DE', httpCredentials: { username: 'ada-staging', password: 'pass-1234', origin: 'http://127.0.0.1:4173' } } })
    assert.deepEqual(asked, [
      { name: 'basic', origin: 'http://127.0.0.1:4173', setting: 'httpCredentials.password' },
      { name: 'user', origin: 'http://127.0.0.1:4173', setting: 'httpCredentials.username' },
    ])
  })

  test('the origin the config names wins, and credentials with no origin to go to fail by name', async () => {
    const named = await contextSettingsFor({ httpCredentials: { username: 'ada', password: { secret: 'basic' }, origin: 'https://staging.example.com' } }, { ...source, secret })
    assert.deepEqual(named, { ok: true, settings: { httpCredentials: { username: 'ada', password: 'pass-1234', origin: 'https://staging.example.com' } } })
    const nowhere = await contextSettingsFor({ httpCredentials: { username: 'ada', password: { secret: 'basic' } } }, { ...source, baseUrl: undefined, secret })
    assert.deepEqual(nowhere, {
      ok: false,
      failure: { class: 'setup_failed', message: 'The target chrome of the app web sets httpCredentials with no origin to send them to. Give httpCredentials an origin, or give the app a baseUrl.', details: { app: 'web', target: 'chrome' } },
    })
  })

  test('a secret that may not go to the origin fails the page as the secret says, and nothing is read after it', async () => {
    const refused: Failure = { class: 'setup_failed', message: 'not there' }
    const resolved = await contextSettingsFor({ httpCredentials: { username: { secret: 'user' }, password: { secret: 'basic' } } }, { ...source, secret: async () => refused })
    assert.deepEqual(resolved, { ok: false, failure: refused })
  })
})

describe('IndexedDB in a saved state', () => {
  const playwrightOrigin = {
    origin: 'http://127.0.0.1:4173',
    localStorage: [],
    indexedDB: [
      {
        name: 'auth',
        version: 3,
        stores: [
          {
            name: 'tokens',
            autoIncrement: false,
            keyPath: 'id',
            records: [{ value: { id: 'session', token: 'abc' } }, { key: 7, valueEncoded: { d: '2026-11-30T00:00:00.000Z' } }],
            indexes: [{ name: 'byToken', keyPathArray: ['token', 'id'], multiEntry: false, unique: true }],
          },
        ],
      },
    ],
  }

  test('each record is kept as the JSON text Playwright gave, which the state schema reads, and goes back as it was', () => {
    const stored = storedDatabases(playwrightOrigin)
    assert.deepEqual(stored, [
      {
        name: 'auth',
        version: 3,
        stores: [
          {
            name: 'tokens',
            autoIncrement: false,
            keyPath: 'id',
            records: [{ value: '{"id":"session","token":"abc"}' }, { key: '7', valueEncoded: '{"d":"2026-11-30T00:00:00.000Z"}' }],
            indexes: [{ name: 'byToken', keyPathArray: ['token', 'id'], multiEntry: false, unique: true }],
          },
        ],
      },
    ])
    assert.ok(stored !== undefined)
    assert.equal(parse(storageStateSchema, { cookies: [], origins: [{ origin: playwrightOrigin.origin, localStorage: [], indexedDB: stored }] }).ok, true)
    assert.deepEqual(playwrightDatabases(stored), playwrightOrigin.indexedDB)
  })

  test('an origin with no IndexedDB part keeps none, and a shape Retest does not know fails by name', () => {
    assert.equal(storedDatabases({ origin: 'http://a.test', localStorage: [] }), undefined)
    assert.equal(storedDatabases({ origin: 'http://a.test', localStorage: [], indexedDB: [] }), undefined)
    assert.throws(() => storedDatabases({ indexedDB: [{ name: 'auth', version: -1, stores: [] }] }), { message: "Playwright gave the saved state's indexedDB[0].version as something other than a whole number, which Retest cannot keep." })
  })

  test('the state schema still refuses a key it does not know', () => {
    const parsed = parse(storageStateSchema, { cookies: [], origins: [{ origin: 'http://a.test', localStorage: [], indexedDB: [], opfs: [] }] })
    assert.equal(parsed.ok, false)
  })
})

// Executable validation before launch.
describe('browser executable checks', () => {
  function program(path: string): string {
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, '#!/bin/sh\n')
    chmodSync(path, 0o755)
    return path
  }

  const firefoxFix = "Leave executablePath out to run the Firefox npx retest install firefox installs, or name the firefox program inside Playwright's build of it."

  describe('a Firefox program a target names', () => {
    test("is taken when it is Playwright's build: its playwright.cfg beside it, or in the app's Resources folder on macOS", async () => {
      const linux = tempFolder('retest-firefox-build-')
      const linuxProgram = program(join(linux, 'firefox', 'firefox'))
      writeFileSync(join(linux, 'firefox', 'playwright.cfg'), '')
      assert.equal(await checkEngineProgram('firefox', linuxProgram), linuxProgram)
      const mac = tempFolder('retest-firefox-build-')
      const macProgram = program(join(mac, 'Nightly.app', 'Contents', 'MacOS', 'firefox'))
      mkdirSync(join(mac, 'Nightly.app', 'Contents', 'Resources'))
      writeFileSync(join(mac, 'Nightly.app', 'Contents', 'Resources', 'playwright.cfg'), '')
      assert.equal(await checkEngineProgram('firefox', macProgram), macProgram)
    })

    test("is refused by name when it is Mozilla's Firefox, which Playwright starts and never hears from", async () => {
      const release = tempFolder('retest-firefox-release-')
      const firefox = program(join(release, 'Firefox.app', 'Contents', 'MacOS', 'firefox'))
      mkdirSync(join(release, 'Firefox.app', 'Contents', 'Resources'))
      writeFileSync(join(release, 'Firefox.app', 'Contents', 'Resources', 'omni.ja'), '')
      await assert.rejects(checkEngineProgram('firefox', firefox), { name: 'LaunchError', message: `${firefox} is not Playwright's build of Firefox, the one Firefox Playwright starts. ${firefoxFix}` })
    })

    test('is refused by name when it is a folder or not there', async () => {
      const folder = tempFolder('retest-firefox-folder-')
      await assert.rejects(checkEngineProgram('firefox', folder), { message: `${folder} is a folder, not a program. ${firefoxFix}` })
      const missing = join(folder, 'firefox')
      await assert.rejects(checkEngineProgram('firefox', missing), { message: `No Firefox at ${missing}. ${firefoxFix}` })
    })
  })

  describe('a WebKit program a target names', () => {
    test("is taken when it is a program, and a build's folder is refused with the program to name inside it", async () => {
      const build = tempFolder('retest-webkit-build-')
      const run = program(join(build, 'pw_run.sh'))
      assert.equal(await checkEngineProgram('webkit', run), run)
      await assert.rejects(checkEngineProgram('webkit', build), {
        message: `${build} is a folder, not a program. Leave executablePath out to run the WebKit npx retest install webkit installs, or name the program inside Playwright's build of it: pw_run.sh on Linux, Playwright.app/Contents/MacOS/Playwright on macOS, Playwright.exe on Windows.`,
      })
    })
  })

  describe('a Chromium program a target names', () => {
    test('is refused by name when it is not there or is a folder', async () => {
      const folder = tempFolder('retest-chromium-folder-')
      await assert.rejects(checkExecutable(folder), { message: `${folder} is a folder. Pass the path to a Chromium or Chrome executable.` })
      await assert.rejects(checkExecutable(join(folder, 'chrome')), { message: `No browser at ${join(folder, 'chrome')}. Pass the path to a Chromium or Chrome executable.` })
    })
  })
})

// Chromium sandbox start failure diagnostics.
describe('Chromium start failure diagnostics', () => {
  const ubuntuFiles: Record<string, string> = {
    '/proc/sys/kernel/apparmor_restrict_unprivileged_userns': '1\n',
    '/proc/self/attr/apparmor/current': 'unconfined\n',
  }
  const dockerOnUbuntuFiles: Record<string, string> = {
    '/proc/sys/kernel/apparmor_restrict_unprivileged_userns': '1\n',
    '/proc/self/attr/apparmor/current': 'docker-default (enforce)\n\0',
    '/.dockerenv': '',
  }

  function reader(files: Record<string, string>, asked: string[] = []): (path: string) => Promise<string | undefined> {
    return async (path) => {
      asked.push(path)
      return files[path]
    }
  }

  describe('readSandboxSystem', () => {
    test('reads the restriction, its own label and the container markers, as the kernel words them', async () => {
      const asked: string[] = []
      assert.deepEqual(await readSandboxSystem('linux', reader(ubuntuFiles, asked)), { userNamespaceRestriction: '1', appArmorLabel: 'unconfined', container: false })
      assert.deepEqual(asked.toSorted(), ['/.dockerenv', '/proc/self/attr/apparmor/current', '/proc/sys/kernel/apparmor_restrict_unprivileged_userns', '/run/.containerenv'])
      assert.deepEqual(await readSandboxSystem('linux', reader(dockerOnUbuntuFiles)), { userNamespaceRestriction: '1', appArmorLabel: 'docker-default (enforce)', container: true })
      assert.equal((await readSandboxSystem('linux', reader({ '/run/.containerenv': 'engine="podman-5.0.0"\n' }))).container, true)
    })

    test('a file it cannot read leaves that fact unknown', async () => {
      assert.deepEqual(await readSandboxSystem('linux', reader({})), { userNamespaceRestriction: undefined, appArmorLabel: undefined, container: false })
    })

    test('reads nothing outside Linux', async () => {
      const asked: string[] = []
      for (const platform of ['darwin', 'win32'] as const) {
        assert.deepEqual(await readSandboxSystem(platform, reader(ubuntuFiles, asked)), { userNamespaceRestriction: undefined, appArmorLabel: undefined, container: false })
      }
      assert.deepEqual(asked, [])
    })
  })

  describe('readStartAttempt', () => {
    test('names the file a link leads to beside the path that was started', { skip: unixOnly('Windows makes a symbolic link only for an administrator or in developer mode') }, async (t) => {
      const folder = await mkdtemp(join(tmpdir(), 'retest-sandbox-system-'))
      t.after(() => rm(folder, { recursive: true, force: true }))
      const file = join(folder, 'chrome')
      const link = join(folder, 'chrome-link')
      await writeFile(file, '')
      await symlink(file, link)
      const attempt = await readStartAttempt(link)
      assert.equal(attempt.executable, link)
      assert.equal(attempt.file, await realpath(file))
      assert.notEqual(attempt.file, link)
    })

    test('a path that can no longer be resolved is named as it was started', async () => {
      const missing = join(tmpdir(), 'retest-no-such-browser', 'chrome')
      const attempt = await readStartAttempt(missing)
      assert.equal(attempt.file, missing)
    })
  })

  const debianWithoutSandbox =
    '[36:36:0930/170743.193801:ERROR:content/browser/zygote_host/zygote_host_impl_linux.cc:129] No usable sandbox! If this is a Debian system, please install the chromium-sandbox package to solve this problem. If you are running on Ubuntu 23.10+ or another Linux distro that has disabled unprivileged user namespaces with AppArmor, see https://chromium.googlesource.com/chromium/src/+/main/docs/security/apparmor-userns-restrictions.md. If you want to live dangerously and need an immediate workaround, you can try using --no-sandbox.\n'
  const chromeSetuidHelperRefused = [
    '[0930/170743.491672:WARNING:chrome/app/chrome_main_linux.cc:84] Read channel stable from /opt/google/chrome/CHROME_VERSION_EXTRA',
    'Failed to move to new namespace: PID namespaces supported, Network namespace supported, but failed: errno = Operation not permitted',
    '[83:83:0930/170743.497256:FATAL:content/browser/zygote_host/zygote_host_impl_linux.cc:213] Zygote process exited prematurely with exit code 1',
    '',
  ].join('\n')
  const asRoot =
    '[10:10:0930/170755.163753:ERROR:content/browser/zygote_host/zygote_host_impl_linux.cc:102] Running as root without --no-sandbox is not supported. See https://crbug.com/638180.\n'
  const missingLibrary =
    '/usr/lib/chromium/chromium: error while loading shared libraries: libnss3.so: cannot open shared object file: No such file or directory\n'

  const sandboxCause =
    "Chrome's sandbox could not start, because this system does not let the browser create user namespaces. Retest keeps the sandbox on, so allow them: in Docker, with a seccomp profile that permits them; on Ubuntu 23.10 or later, with an AppArmor profile for the browser."

  const ubuntu: SandboxSystem = { userNamespaceRestriction: '1', appArmorLabel: 'unconfined', container: false }
  const unreadable: SandboxSystem = { userNamespaceRestriction: undefined, appArmorLabel: undefined, container: false }
  const installed = '/home/runner/.cache/ms-playwright/chromium-1234/chrome-linux64/chrome'
  const profileFile = '/etc/apparmor.d/home.runner..cache.ms-playwright.chromium-1234.chrome-linux64.chrome'
  const appArmorCause =
    "Chrome's sandbox could not start, because this system lets a program create user namespaces only when an AppArmor profile allows it, as Ubuntu 23.10 and later do. Retest keeps the sandbox on, so give the browser a profile that allows them"

  describe('explainStartFailure', () => {
    test('where AppArmor decides, the sandbox cause gives the commands that write and load a profile for the browser', () => {
      const explained = explainStartFailure(debianWithoutSandbox, { executable: installed, file: installed, system: ubuntu })
      assert.deepEqual(explained, {
        text: `${appArmorCause}: the two commands below write one for ${installed} and load it.`,
        commands: [
          `printf '%s\\n' 'abi <abi/4.0>,' 'include <tunables/global>' '' '${installed} flags=(unconfined) {' '  userns,' '}' | sudo tee ${profileFile} > /dev/null`,
          `sudo apparmor_parser -r ${profileFile}`,
        ],
      })
      assert.equal(explainStartFailure(chromeSetuidHelperRefused, { executable: installed, file: installed, system: ubuntu })?.text, explained?.text)
      assert.doesNotMatch(JSON.stringify(explained), /--no-sandbox/)
    })

    test('a browser started through a link gets a profile for the file the link leads to, which is the path AppArmor names', () => {
      const explained = explainStartFailure(debianWithoutSandbox, { executable: '/usr/local/bin/chrome', file: installed, system: ubuntu })
      assert.equal(explained?.text, `${appArmorCause}: the two commands below write one for ${installed}, the file /usr/local/bin/chrome links to, and load it.`)
      assert.equal(explained?.commands[1], `sudo apparmor_parser -r ${profileFile}`)
    })

    test('a path a profile would read as a pattern, or one AppArmor would not load a profile file named after, gets the fix in words and no commands', () => {
      const paths = [
        '/home/ada/My Browsers/chrome',
        "/home/ada/ada's/chrome",
        '/opt/chrome-[1]/chrome',
        '/opt/{a,b}/chrome',
        '/opt/@{HOME}/chrome',
        `/opt/${'b'.repeat(256)}/chrome`,
        '/.hidden/chrome',
        '/opt/chrome/chrome.orig',
        '/opt/chrome/chrome.dpkg-new',
      ]
      for (const file of paths) {
        const explained = explainStartFailure(debianWithoutSandbox, { executable: file, file, system: ubuntu })
        assert.deepEqual(explained, {
          text: `${appArmorCause}. Retest gives the commands only for a path it can write into a profile and a file name as it is, so write a profile for ${file} by hand: one that names that path and holds the rule "userns,". Load it with sudo apparmor_parser -r.`,
          commands: [],
        }, file)
      }
    })

    test('a path of letters, digits and . _ + @ - is written into the profile and the commands as it is', () => {
      const file = '/home/ada@example/.local/chrome+1/chrome_test-2'
      const explained = explainStartFailure(debianWithoutSandbox, { executable: file, file, system: ubuntu })
      assert.equal(explained?.commands[1], 'sudo apparmor_parser -r /etc/apparmor.d/home.ada@example..local.chrome+1.chrome_test-2')
      assert.match(explained?.commands[0] ?? '', / '\/home\/ada@example\/\.local\/chrome\+1\/chrome_test-2 flags=\(unconfined\) \{' /)
    })

    test('in a container the advice stays the seccomp profile, even on a host that restricts user namespaces', () => {
      for (const system of [
        { userNamespaceRestriction: '1', appArmorLabel: 'docker-default (enforce)', container: true },
        { userNamespaceRestriction: '1', appArmorLabel: 'unconfined', container: true },
      ]) {
        assert.deepEqual(explainStartFailure(debianWithoutSandbox, { executable: installed, file: installed, system }), { text: sandboxCause, commands: [] }, JSON.stringify(system))
      }
    })

    test('where AppArmor does not decide, or Retest cannot read whether it does, the cause names both ways and gives no commands', () => {
      for (const system of [
        unreadable,
        { ...ubuntu, userNamespaceRestriction: '0' },
        { ...ubuntu, appArmorLabel: undefined },
        { ...ubuntu, appArmorLabel: 'snap.code.code (enforce)' },
        { ...ubuntu, appArmorLabel: 'vscode (unconfined)' },
      ]) {
        assert.deepEqual(explainStartFailure(debianWithoutSandbox, { executable: installed, file: installed, system }), { text: sandboxCause, commands: [] }, JSON.stringify(system))
        assert.deepEqual(explainStartFailure(chromeSetuidHelperRefused, { executable: installed, file: installed, system }), { text: sandboxCause, commands: [] }, JSON.stringify(system))
      }
      assert.doesNotMatch(sandboxCause, /--no-sandbox/)
    })

    test('a browser started as root is told to run as another user, wherever it runs', () => {
      for (const system of [ubuntu, unreadable]) {
        assert.deepEqual(explainStartFailure(asRoot, { executable: installed, file: installed, system }), {
          text: 'Chrome does not start its sandbox as root, and Retest keeps the sandbox on. Run Retest as a user other than root.',
          commands: [],
        })
      }
    })

    test('a missing system library is named, wherever it runs', () => {
      for (const system of [ubuntu, unreadable]) {
        assert.deepEqual(explainStartFailure(missingLibrary, { executable: installed, file: installed, system }), {
          text: 'The browser cannot load the system library libnss3.so. Install the system libraries it needs with npx retest install --with-deps chromium.',
          commands: [],
        })
      }
    })

    test('output that names no cause Chrome states has no explanation', () => {
      for (const output of ['', 'hello\n', '[1:1:0930/170743.1:ERROR:gpu/command_buffer/service/shared_image.cc:1] something else\n']) {
        assert.equal(explainStartFailure(output, { executable: installed, file: installed, system: ubuntu }), undefined, output)
      }
    })
  })

  describe('launchedProgram', () => {
    test("reads the program from Playwright's log of the launch, as its error carries it", () => {
      const error = [
        'browserType.launchServer: Target page, context or browser has been closed',
        'Browser logs:',
        '',
        `<launching> ${'/home/runner/.cache/ms-playwright/chromium-1234/chrome-linux64/chrome'} --disable-field-trial-config --headless`,
        '<launched> pid=4242',
        '[pid=4242][err] No usable sandbox!',
        'Call log:',
        `  - <launching> ${'/home/runner/.cache/ms-playwright/chromium-1234/chrome-linux64/chrome'} --disable-field-trial-config --headless`,
      ].join('\n')
      assert.equal(launchedProgram(error), '/home/runner/.cache/ms-playwright/chromium-1234/chrome-linux64/chrome')
      assert.equal(launchedProgram("browserType.launchServer: Executable doesn't exist"), undefined)
    })

    test('reads a path with a space in it whole, up to the first switch, and a program started with none', () => {
      assert.equal(launchedProgram('Call log:\n  - <launching> /home/ada lovelace/.cache/ms-playwright/chromium-1234/chrome-linux64/chrome --disable-field-trial-config --headless\n'), '/home/ada lovelace/.cache/ms-playwright/chromium-1234/chrome-linux64/chrome')
      assert.equal(launchedProgram('Call log:\n  - <launching> /opt/chrome/chrome\n  - <launched> pid=4242'), '/opt/chrome/chrome')
    })
  })
})

// What Retest adds to Playwright's Electron launch, and the record of an app's windows, without an app.
describe('Electron launch and window management', () => {
  const sentinel = Buffer.from('dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX', 'latin1')

  function wire(fuses: string, version = 1): Buffer {
    return Buffer.concat([sentinel, Buffer.from([version, fuses.length]), Buffer.from(fuses, 'latin1')])
  }

  describe("an Electron app's environment on the Playwright driver", () => {
    test("is this process's, with the hidden variables, Electron's own switches and Playwright's debug left out", () => {
      const environment = {
        PATH: '/usr/bin',
        HOME: '/home/ada',
        RETEST_PASSWORD: 'hunter2',
        JUDGE_KEY: 'sk-1',
        ELECTRON_RUN_AS_NODE: '1',
        ELECTRON_ENABLE_LOGGING: '1',
        ELECTRON_LOG_FILE: '/tmp/e.log',
        ELECTRON_DEBUG_NOTIFICATIONS: '1',
        ELECTRON_LOG_ASAR_READS: '1',
        ELECTRON_ENABLE_STACK_DUMPING: '1',
        NODE_OPTIONS: '--require /tmp/x.js',
        DEBUG: 'pw:api,app',
        PWDEBUG: '1',
      }
      assert.deepEqual(electronEnvironment(['RETEST_PASSWORD', 'JUDGE_KEY'], environment, 'linux'), { PATH: '/usr/bin', HOME: '/home/ada', DEBUG: 'app,-pw:*' })
      assert.equal(environment.RETEST_PASSWORD, 'hunter2', 'the process keeps its own environment')
    })

    test('on Windows a hidden name hides the variable in any case, as Windows compares names', () => {
      assert.deepEqual(electronEnvironment(['RETEST_PASSWORD'], { Path: 'C:\\Windows', retest_password: 'x', Electron_Run_As_Node: '1' }, 'win32'), { Path: 'C:\\Windows' })
    })

    test('never leaves a variable without a value, which Playwright would not take', () => {
      assert.deepEqual(electronEnvironment(undefined, { PATH: '/usr/bin', EMPTY: undefined }, 'linux'), { PATH: '/usr/bin' })
    })
  })

  describe("an Electron app's arguments on the Playwright driver", () => {
    const hold = '/tmp/retest-electron-a/retest-electron-hold.cjs'

    test("load Retest's hold first, name the data folder, keep the inspector address on stderr, and come before the app and its own arguments", () => {
      assert.deepEqual(electronArguments({ appPath: '/work/desktop', args: ['--tasks=3'], userDataDir: '/tmp/retest-profile-1-a', hold }, 'linux'), [
        '-r',
        hold,
        '--user-data-dir=/tmp/retest-profile-1-a',
        '--password-store=basic',
        '--inspect-publish-uid=stderr',
        '/work/desktop',
        '--tasks=3',
      ])
    })

    test("add Chromium's fake keychain on macOS and its basic password store on Linux, and neither on Windows", () => {
      const start = { appPath: '/work/desktop', args: [], userDataDir: '/tmp/data', hold }
      const stores = (platform: NodeJS.Platform) => electronArguments(start, platform).filter((argument) => argument === '--use-mock-keychain' || argument.startsWith('--password-store'))
      assert.deepEqual(stores('darwin'), ['--use-mock-keychain'])
      assert.deepEqual(stores('linux'), ['--password-store=basic'])
      assert.deepEqual(stores('win32'), [])
    })

    test('never turn the sandbox off', () => {
      for (const platform of ['linux', 'darwin', 'win32'] as const) {
        assert.equal(electronArguments({ appPath: '/a', args: [], userDataDir: '/d', hold }, platform).some((argument) => argument.includes('sandbox')), false, platform)
      }
    })
  })

  describe("Retest's hold on an Electron app's start", () => {
    test('is written once for the process, into a folder only this user opens, and holds the app until Retest lets it go', async () => {
      const path = await electronHold()
      assert.equal(await electronHold(), path)
      assert.match(path, /retest-electron-hold\.cjs$/)
      const source = readFileSync(path, 'utf8')
      assert.match(source, /require\('electron'\)/)
      assert.match(source, /globalThis\.__retestReleaseApp = /)
      if (process.platform !== 'win32') {
        assert.equal(statSync(path).mode & 0o077, 0, 'no other user may read or change what the app loads')
        assert.equal(statSync(dirname(path)).mode & 0o077, 0)
      }
      assert.match(releaseSource, /__retestReleaseApp/)
    })
  })

  describe("an Electron binary's inspector fuse", () => {
    test('is on when the fourth fuse is on, off when it is off or removed, and absent with no wire', () => {
      assert.equal(inspectFuseIn(Buffer.concat([Buffer.from('lead'), wire('01011101'), Buffer.from('tail')])), 'on')
      assert.equal(inspectFuseIn(wire('01100111')), 'off')
      assert.equal(inspectFuseIn(wire('011r0111')), 'off')
      assert.equal(inspectFuseIn(Buffer.from('a binary with no fuses')), 'absent')
    })

    test('is off when either wire of a universal binary says off', () => {
      assert.equal(inspectFuseIn(Buffer.concat([wire('01011101'), Buffer.from('x86 slice'), wire('01001101')])), 'off')
    })

    test('counts as on when the wire is of a version Retest cannot read, or too short to hold it', () => {
      assert.equal(inspectFuseIn(wire('01001101', 2)), 'on')
      assert.equal(inspectFuseIn(Buffer.concat([wire('010'), Buffer.from('the binary goes on')])), 'on')
    })

    test('is read from a file a piece at a time, a wire across two pieces included', async (t) => {
      const folder = await mkdtemp(join(tmpdir(), 'retest-fuses-'))
      t.after(() => rm(folder, { recursive: true, force: true }))
      const pieceBytes = 8 * 1024 * 1024
      const file = join(folder, 'Electron')
      await writeFile(file, Buffer.concat([Buffer.alloc(pieceBytes - 10), wire('01001101'), Buffer.alloc(64)]))
      assert.equal(await readInspectFuse(file), 'off')
      const on = join(folder, 'on')
      await writeFile(on, Buffer.concat([Buffer.alloc(100), wire('01011101')]))
      assert.equal(await readInspectFuse(on), 'on')
      assert.equal(await readInspectFuse(join(folder, 'missing')), 'absent')
    })

    test('lives in the Electron framework on macOS, and in the binary elsewhere', () => {
      assert.equal(fuseFile('/opt/Electron.app/Contents/MacOS/Electron', 'darwin'), join('/opt/Electron.app/Contents/MacOS', '..', 'Frameworks', 'Electron Framework.framework', 'Electron Framework'))
      assert.equal(fuseFile('/opt/electron/electron', 'linux'), '/opt/electron/electron')
    })

    test('off refuses the build by name, saying why and what to do', () => {
      assert.equal(
        inspectorFuseOff('/opt/Desk.app/Contents/MacOS/Desk'),
        "/opt/Desk.app/Contents/MacOS/Desk was built with its inspector fuse, EnableNodeCliInspectArguments, switched off. Retest drives an Electron app through the app's Node inspector, which that fuse closes, so it cannot launch this build. Test a build with the fuse on, such as the app's development build, or turn the fuse on in the build you test with @electron/fuses.",
      )
    })
  })

  describe('what Retest does not launch an Electron app on', () => {
    test('Linux, with what to do instead; macOS and Windows launch', () => {
      assert.equal(electronHostRefusal('desk', 'linux'), 'Retest runs the Electron app desk on macOS and Windows, and not yet on Linux, so it started nothing. Run this target on a Mac or a Windows machine.')
      assert.equal(electronHostRefusal('desk', 'darwin'), undefined)
      assert.equal(electronHostRefusal('desk', 'win32'), undefined)
    })

    test("a packaged app, found by the app it carries beside its binary; Electron's own build carries only its default app", async (t) => {
      const folder = await mkdtemp(join(tmpdir(), 'retest-b8-packaged-'))
      t.after(() => rm(folder, { recursive: true, force: true }))
      const own = join(folder, 'own', 'Electron.app', 'Contents', 'MacOS', 'Electron')
      await mkdir(join(own, '..', '..', 'Resources'), { recursive: true })
      await writeFile(join(own, '..', '..', 'Resources', 'default_app.asar'), '')
      assert.equal(await packagedApp(own, 'darwin'), undefined)
      const desk = join(folder, 'packed', 'Desk.app', 'Contents', 'MacOS', 'Desk')
      await mkdir(join(desk, '..', '..', 'Resources'), { recursive: true })
      await writeFile(join(desk, '..', '..', 'Resources', 'app.asar'), '')
      assert.equal(await packagedApp(desk, 'darwin'), join(desk, '..', '..', 'Resources', 'app.asar'))
      const unpacked = join(folder, 'unpacked', 'desk.exe')
      await mkdir(join(unpacked, '..', 'resources', 'app'), { recursive: true })
      assert.equal(await packagedApp(unpacked, 'win32'), join(unpacked, '..', 'resources', 'app'))
      assert.equal(
        packagedAppRefusal('/Applications/Desk.app/Contents/MacOS/Desk', '/Applications/Desk.app/Contents/Resources/app.asar'),
        "/Applications/Desk.app/Contents/MacOS/Desk is a packaged Electron app: it carries its own app, /Applications/Desk.app/Contents/Resources/app.asar, and runs that in place of appPath. Retest does not test a packaged app yet, so it started nothing. Give Electron's own binary, such as the one in node_modules/electron, as executablePath, and the app's folder as appPath.",
      )
    })
  })

  describe("Playwright's signal handlers around an Electron launch", () => {
    test("are taken away once the launch returns, and Retest's own and earlier ones stay", async () => {
      const earlier = function sigintHandler(): void {}
      const retests = (): void => {}
      process.on('SIGINT', earlier)
      try {
        await withoutPlaywrightSignalHandlers(async () => {
          process.on('SIGINT', function sigintHandler(): void {})
          process.on('SIGTERM', function sigtermHandler(): void {})
          process.on('SIGTERM', retests)
        })
        assert.deepEqual(process.listeners('SIGINT').filter((listener) => listener.name === 'sigintHandler'), [earlier])
        assert.deepEqual(process.listeners('SIGTERM').filter((listener) => listener.name === 'sigtermHandler'), [])
        assert.ok(process.listeners('SIGTERM').includes(retests))
      } finally {
        process.off('SIGINT', earlier)
        process.off('SIGTERM', retests)
      }
    })

    test('are taken away when the launch fails too', async () => {
      await assert.rejects(
        withoutPlaywrightSignalHandlers(async () => {
          process.on('SIGHUP', function sighupHandler(): void {})
          throw new Error('the launch failed')
        }),
        /the launch failed/,
      )
      assert.deepEqual(process.listeners('SIGHUP').filter((listener) => listener.name === 'sighupHandler'), [])
    })
  })

  describe("an Electron app's page options", () => {
    test('a base URL is refused by name, and an emulated screen, a proxy and a saved state are not declared', () => {
      assert.match(electronPageRefusal({ baseUrl: 'http://127.0.0.1:4173' }) ?? '', /^has no address of its own, so it takes no base URL/)
      assert.equal(electronPageRefusal({ proxy: { server: 'http://127.0.0.1:8080', bypass: [] } }), undefined)
      assert.equal(electronPageRefusal({ storageState: { cookies: [], origins: [] } }), undefined)
      assert.equal(electronPageRefusal({ downloads: '/tmp/downloads' }), undefined)
      const refused = undeclared(playwrightElectronCapabilities, openingCapabilities({ proxy: { server: 'http://127.0.0.1:8080', bypass: [] }, storageState: { cookies: [], origins: [] } }))
      assert.equal(refused?.message, "Not supported: proxy\nThe Playwright driver on an Electron app cannot send a page through a proxy.\nLeave out the proxy for this target.")
      assert.equal(playwrightElectronCapabilities.capabilities.has('savedState'), false)
      assert.equal(
        undeclared(playwrightElectronCapabilities, openingCapabilities({ storageState: { cookies: [], origins: [] } }))?.message,
        "Not supported: savedState\nThe Playwright driver on an Electron app cannot save or restore a sign-in state in an app that keeps its own storage.\nSet userDataDir to keep the app's data from one launch to the next.",
      )
    })
  })

  class StandInWindow implements AppWindow {
    readonly #opener: AppWindow | null
    readonly #closing: (() => void)[] = []

    constructor(opener: AppWindow | null = null) {
      this.#opener = opener
    }

    once(_event: 'close', listener: () => void): this {
      this.#closing.push(listener)
      return this
    }

    opener(): Promise<AppWindow | null> {
      return Promise.resolve(this.#opener)
    }

    close(): void {
      for (const listener of this.#closing.splice(0)) listener()
    }
  }

  describe("an Electron app's windows record", () => {
    test('numbers windows in order, names the opener of each, and logs where each came from', async () => {
      const lines: string[] = []
      const windows = new AppWindows(performance.now(), (line) => lines.push(line))
      const first = new StandInWindow()
      const fromMain = new StandInWindow()
      const fromFirst = new StandInWindow(first)
      windows.alreadyOpen([first])
      windows.opened(fromMain)
      windows.opened(fromFirst)
      windows.opened(fromFirst)
      await new Promise((settle) => setImmediate(settle))
      assert.deepEqual(
        windows.records.map(({ window, reachable, existing, opener }) => ({ window, reachable, existing, opener })),
        [
          { window: 1, reachable: true, existing: true, opener: undefined },
          { window: 2, reachable: false, existing: undefined, opener: undefined },
          { window: 3, reachable: false, existing: undefined, opener: 1 },
        ],
      )
      assert.deepEqual(lines, [
        'the app opened window 2, from its main process; a test reaches it only through page.popup()',
        'the app opened window 3, from window 1; a test reaches it only through page.popup()',
      ])
    })

    test('marks a later window reachable as the page a wait gave it, and the first window keeps no page name', () => {
      const lines: string[] = []
      const windows = new AppWindows(performance.now(), (line) => lines.push(line))
      const first = new StandInWindow()
      const later = new StandInWindow(first)
      windows.opened(first)
      windows.opened(later)
      windows.reached(first, 'desktop')
      windows.reached(later, 'desktop/popup-1')
      assert.deepEqual(windows.records.map(({ window, reachable, page }) => [window, reachable, page]), [
        [1, true, undefined],
        [2, true, 'desktop/popup-1'],
      ])
      assert.ok(lines.includes("window 2 is the test's page desktop/popup-1"))
    })

    test('records when a window closed, and says when the first one did', () => {
      const lines: string[] = []
      const windows = new AppWindows(performance.now(), (line) => lines.push(line))
      const first = new StandInWindow()
      windows.opened(first)
      assert.equal(windows.firstClosed, false)
      first.close()
      assert.equal(windows.firstClosed, true)
      assert.equal(typeof windows.records[0]?.closedMs, 'number')
      assert.ok(lines.includes("the app closed its first window, which was the test's page"))
    })

    test('keeps no closing time for a window still open when the app quit, and says nothing of it', () => {
      const lines: string[] = []
      const windows = new AppWindows(performance.now(), (line) => lines.push(line))
      const first = new StandInWindow()
      const second = new StandInWindow()
      windows.opened(first)
      windows.opened(second)
      second.close()
      windows.ending()
      first.close()
      assert.equal(windows.firstClosed, false)
      assert.deepEqual(windows.records.map(({ window, closedMs }) => [window, typeof closedMs]), [
        [1, 'undefined'],
        [2, 'number'],
      ])
      assert.equal(lines.includes("the app closed its first window, which was the test's page"), false)
    })
  })

  function numbered(): { readonly made: (name: string) => string; readonly main: MainProcessWindows<string> } {
    const numbers = new Map<string, number>()
    const main = new MainProcessWindows<string>({ newest: async () => numbers.size, idOf: async (name) => numbers.get(name) })
    return { made: (name) => (numbers.set(name, numbers.size + 1), name), main }
  }

  describe("the windows an Electron app's main process makes", () => {
    test('go to a wait only when made after an action that began after the wait did', async () => {
      const { made, main } = numbered()
      const early = made('a window an earlier action made, told of late')
      const wait = main.wait()
      assert.equal(await main.offer(made('a window on a timer')), false, 'no action reached the app since the wait began')
      await main.beforeAction()
      assert.equal(await main.offer(early), false, 'made before the action, though told of after it')
      assert.equal(await main.offer(made('the window the action made')), true)
      assert.equal(await wait.window, 'the window the action made')
    })

    test('go to the oldest of several waits first, and a cancelled wait takes none', async () => {
      const { made, main } = numbered()
      const cancelled = main.wait()
      const older = main.wait()
      const newer = main.wait()
      cancelled.cancel()
      await main.beforeAction()
      assert.equal(await main.offer(made('first')), true)
      assert.equal(await main.offer(made('second')), true)
      assert.equal(await main.offer(made('third')), false)
      assert.deepEqual([await older.window, await newer.window], ['first', 'second'])
    })

    test('ask the app nothing while no wait needs it', async () => {
      let asked = 0
      const main = new MainProcessWindows<string>({ newest: async () => (asked += 1), idOf: async () => 1 })
      await main.beforeAction()
      assert.equal(asked, 0)
      main.wait()
      await main.beforeAction()
      await main.beforeAction()
      assert.equal(asked, 1, 'a wait notes the newest window once, before the first action after it began')
    })
  })

  describe("an Electron window's capture", () => {
    test("covers what a page's does, and never the app's main process or its other windows", () => {
      const scope = electronScope({ engine: 'chromium', source: 'page_target', console: { covered: ['top_level_document'], notCovered: ['shared_workers'] }, network: { covered: ['top_level_document'], notCovered: [] } })
      assert.deepEqual(scope.console.notCovered, ['shared_workers', 'main_process', 'other_windows'])
      assert.deepEqual(scope.network.notCovered, ['main_process', 'other_windows'])
      assert.match(scope.reason ?? '', /^Retest does not capture the console or the requests of an Electron app's main process\./)
    })
  })
})

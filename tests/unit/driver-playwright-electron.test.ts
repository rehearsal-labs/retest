import type { AppWindow, MainWindowWait } from '../../src/driver/playwright/electron-windows.ts'
import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { electronArguments, electronEnvironment, electronHold, electronHostRefusal, fuseFile, inspectFuseIn, packagedApp, readInspectFuse, releaseSource, withoutPlaywrightSignalHandlers } from '../../src/driver/playwright/electron-launch.ts'
import { inspectorFuseOff, electronPageRefusal, packagedAppRefusal } from '../../src/driver/playwright/electron.ts'
import { electronScope } from '../../src/driver/playwright/electron-page.ts'
import { AppWindows, firstMade, FirstWindowChoice, MainProcessWindows, ToldWindows } from '../../src/driver/playwright/electron-windows.ts'
import { openingCapabilities, undeclared } from '../../src/driver/capabilities.ts'
import { playwrightElectronCapabilities } from '../../src/driver/playwright/capabilities.ts'

// Lane B8: what Retest adds to Playwright's Electron launch, and the record of an app's windows, without an app.

const sentinel = Buffer.from('dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX', 'latin1')

// A fuse wire as Electron builds it: the sentinel, the wire's version, its length, and one character for each fuse.
function wire(fuses: string, version = 1): Buffer {
  return Buffer.concat([sentinel, Buffer.from([version, fuses.length]), Buffer.from(fuses, 'latin1')])
}

describe("an Electron app's environment on the Playwright driver", () => {
  test('is this process\'s, with the hidden variables, Electron\'s own switches and Playwright\'s debug left out', () => {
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

  test("lives in the Electron framework on macOS, and in the binary elsewhere", () => {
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

// C-099: Electron on Linux and a packaged Electron app stay out of 0.6.0, each refused by name before anything starts.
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
    // C-096: a saved sign-in state stays out on Electron, and the declaration says so in the app's own words.
    assert.equal(playwrightElectronCapabilities.capabilities.has('savedState'), false)
    assert.equal(
      undeclared(playwrightElectronCapabilities, openingCapabilities({ storageState: { cookies: [], origins: [] } }))?.message,
      "Not supported: savedState\nThe Playwright driver on an Electron app cannot save or restore a sign-in state in an app that keeps its own storage.\nSet userDataDir to keep the app's data from one launch to the next.",
    )
  })
})

// A window as the record reads it: it says when it closes, and names its opener when asked.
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

// Windows by their number, as Electron numbers them in the order it makes them.
// Windows by their number, as Electron numbers them in the order it makes them, and the main-process waits of the app's
// first window, 'first', which collect what each is given.
function numbered(): { readonly made: (name: string) => [string, number]; readonly main: MainProcessWindows<string>; readonly madeAfter: (cutoff: number) => Promise<number[]> } {
  const numbers = new Map<string, number>()
  const main = new MainProcessWindows<string>({ newest: async () => numbers.size })
  return { made: (name) => (numbers.set(name, numbers.size + 1), [name, numbers.size]), main, madeAfter: async (cutoff) => [...numbers.values()].filter((id) => id > cutoff) }
}

describe("the windows an Electron app makes, as its windows' waits hear of them", () => {
  test('go to a wait only when made after an action that began after the wait did', async () => {
    const { made, main } = numbered()
    const [early, earlyId] = made('a window an earlier action made, told of late')
    const given: string[] = []
    main.wait('first', (window) => given.push(window))
    const [timer, timerId] = made('a window on a timer')
    assert.equal(main.offer(timer, timerId, null), false, 'no action reached the app since the wait began')
    await main.beforeAction()
    assert.equal(main.offer(early, earlyId, null), false, 'made before the action, though told of after it')
    const [acted, actedId] = made('the window the action made')
    assert.equal(main.offer(acted, actedId, null), true)
    assert.deepEqual(given, ['the window the action made'])
  })

  test("go to the oldest wait until it ends, then to the next, and a window another window's document opened goes to that window's waits", async () => {
    const { made, main } = numbered()
    const older: string[] = []
    const newer: string[] = []
    const cancelled = main.wait('first', () => assert.fail('a cancelled wait hears of nothing'))
    const olderWait = main.wait('first', (window) => older.push(window))
    main.wait('first', (window) => newer.push(window))
    cancelled.cancel()
    await main.beforeAction()
    const [one, oneId] = made('one')
    const [two, twoId] = made('two')
    assert.equal(main.offer(one, oneId, null), true)
    assert.equal(main.offer(two, twoId, null), true)
    olderWait.cancel()
    const [three, threeId] = made('three')
    assert.equal(main.offer(three, threeId, null), true)
    const [other, otherId] = made("a window another window's document opened")
    assert.equal(main.offer(other, otherId, 'notes'), false)
    assert.deepEqual([older, newer], [['one', 'two'], ['three']])
  })

  test('ask the app nothing while no wait needs it', async () => {
    let asked = 0
    const main = new MainProcessWindows<string>({ newest: async () => (asked += 1) })
    await main.beforeAction()
    assert.equal(asked, 0)
    main.wait('first', () => undefined)
    await main.beforeAction()
    await main.beforeAction()
    assert.equal(asked, 1, 'a wait notes the newest window once, before the first action after it began')
  })
})

describe('the window a wait takes of those one step opened', () => {
  test('is the first the app made that is the wait\'s, once every window made before it is known', () => {
    const told = new ToldWindows<string>()
    told.told(5, null)
    told.told(6, 'first')
    told.told(7, 'notes')
    const isTheWaits = (id: number) => told.takenIn(id, 'first')
    assert.equal(firstMade([6, 5], isTheWaits), 5, "the main process's window, made first")
    assert.equal(firstMade([7, 6], isTheWaits), 6, "a window another window's document opened is passed over")
    assert.equal(firstMade([8, 6], isTheWaits), 6)
    assert.equal(firstMade([6, 4], isTheWaits), 'untold', 'a window made before it is not told of yet')
    assert.equal(firstMade([7], isTheWaits), undefined)
  })

  test('holds a window that came while one made before it is untold, then takes that one when it comes', async () => {
    const told = new ToldWindows<string>()
    const chosen = Promise.withResolvers<string>()
    const choice = new FirstWindowChoice<string>({ cutoff: () => 1, madeAfter: async () => [2, 3], isTheWaits: (id) => told.takenIn(id, 'first'), chosen: (popup) => chosen.resolve(popup), lookAgainMs: 5 })
    const left: string[] = []
    told.told(3, 'first')
    choice.came({ id: 3, hand: () => 'notes, made second', leave: () => left.push('notes') })
    await delay(30) // the choice looks at the app a few times while window 2 is untold
    told.told(2, null)
    choice.came({ id: 2, hand: () => 'settings, made first', leave: () => left.push('settings') })
    assert.equal(await chosen.promise, 'settings, made first')
    assert.deepEqual(left, ['notes'], 'the window not taken is let go')
  })

  test("takes the earliest that came once its grace is up, and at once when the app cannot say what it made", async () => {
    const untold = Promise.withResolvers<string>()
    const graced = new FirstWindowChoice<string>({ cutoff: () => 1, madeAfter: async () => [2, 3], isTheWaits: (id) => (id === 3 ? true : undefined), chosen: (popup) => untold.resolve(popup), graceMs: 30, lookAgainMs: 5 })
    graced.came({ id: 3, hand: () => 'notes' })
    assert.equal(await untold.promise, 'notes', 'window 2 was never told of, so it was passed over after the grace')
    const unsaid = Promise.withResolvers<string>()
    const blind = new FirstWindowChoice<string>({ cutoff: () => 1, madeAfter: async () => undefined, isTheWaits: () => undefined, chosen: (popup) => unsaid.resolve(popup) })
    blind.came({ id: 9, hand: () => 'the only one' })
    assert.equal(await unsaid.promise, 'the only one')
  })

  test("wired as a window's wait is: two windows the main process made at one step, the later told of first, go to two waits in the order the app made them", async () => {
    const { made, main, madeAfter } = numbered()
    const told = new ToldWindows<string>()
    // A wait as an Electron window arms one: the window it is given is marked taken, and one it lets go goes on to the next
    // wait, this one hearing of nothing more first.
    const waitIn = (owner: string): Promise<string> => {
      const chosen = Promise.withResolvers<string>()
      let wait: MainWindowWait | undefined
      const choice = new FirstWindowChoice<string>({
        cutoff: () => wait?.cutoff(),
        madeAfter,
        isTheWaits: (id) => told.takenIn(id, owner),
        chosen: (window, id) => {
          told.taken(id)
          wait?.cancel()
          chosen.resolve(window)
        },
        lookAgainMs: 5,
      })
      wait = main.wait(owner, (window, id, opener) =>
        choice.came({
          id,
          hand: () => window,
          leave: () => {
            wait?.cancel()
            main.offer(window, id, opener)
          },
        }),
      )
      return chosen.promise
    }
    const older = waitIn('first')
    const newer = waitIn('first')
    await main.beforeAction()
    const [settings, settingsId] = made('settings, made first')
    const [help, helpId] = made('help, made second')
    told.told(helpId, null)
    main.offer(help, helpId, null)
    await delay(30) // the older wait looks at the app a few times while the settings window is untold
    told.told(settingsId, null)
    main.offer(settings, settingsId, null)
    assert.deepEqual(await Promise.all([older, newer]), ['settings, made first', 'help, made second'])
  })

  test('lets every window that came go once ended, and every later one as it comes', () => {
    const left: number[] = []
    const choice = new FirstWindowChoice<string>({ cutoff: () => 1, madeAfter: async () => [2, 3], isTheWaits: () => undefined, chosen: () => assert.fail('nothing is chosen once ended') })
    choice.came({ id: 3, hand: () => 'three', leave: () => left.push(3) })
    choice.end()
    choice.came({ id: 2, hand: () => 'two', leave: () => left.push(2) })
    assert.deepEqual(left, [3, 2])
  })
})

describe("an Electron window's capture", () => {
  test("covers what a page's does, and never the app's main process or its other windows", () => {
    const scope = electronScope({ engine: 'chromium', source: 'page_target', console: { covered: ['top_level_document'], notCovered: ['shared_workers'] }, network: { covered: ['top_level_document'], notCovered: [] } })
    assert.deepEqual(scope.console.notCovered, ['shared_workers', 'main_process', 'other_windows'])
    assert.deepEqual(scope.network.notCovered, ['main_process', 'other_windows'])
    assert.match(scope.reason ?? '', /^An Electron app's main process runs outside its windows/)
  })
})

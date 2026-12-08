import type { FileHandle } from 'node:fs/promises'
import { rmSync } from 'node:fs'
import { mkdtemp, open, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { withoutVariables } from '../../shared/environment.ts'
import { quietPlaywright } from './library.ts'

// What Retest adds to Playwright's Electron launch, which adds none of it when it is given the app's own
// binary. Playwright hands the app the whole of this process's environment, makes no data folder, adds Chromium's fake
// keychain only through a loader it uses for its own Electron build, turns the sandbox off on Linux, and lists the
// address of the app's Node inspector to any program that asks its port. Each function here is one of Retest's
// answers, kept apart from the launch so each can be tested on its own.

// With it set, the Electron binary runs as plain Node and never opens the app.
const runAsNode = 'ELECTRON_RUN_AS_NODE'
// Electron's own logging, set in the shell: it would add the windows' console lines to the app's output, and
// ELECTRON_LOG_FILE would write them to a file Retest's redactor never reads.
const loggingVariables = ['ELECTRON_ENABLE_LOGGING', 'ELECTRON_LOG_FILE', 'ELECTRON_DEBUG_NOTIFICATIONS', 'ELECTRON_LOG_ASAR_READS', 'ELECTRON_ENABLE_STACK_DUMPING']
// Playwright takes it out of the app's environment itself; Retest names it too, so the list says everything left out.
const nodeOptions = 'NODE_OPTIONS'

/**
 * The environment an Electron app starts with on the Playwright driver: this process's, with every variable `hidden`
 * names left out, as the secrets and the AI judges read them, and `ELECTRON_RUN_AS_NODE`, Electron's logging variables
 * and `NODE_OPTIONS` left out too, and Playwright's own debug switches taken out. Always a whole environment of its own,
 * since Playwright hands the app all of `process.env` when it is given none.
 *
 * @example electronEnvironment(['RETEST_PASSWORD'], { PATH: '/usr/bin', RETEST_PASSWORD: 'x', ELECTRON_RUN_AS_NODE: '1' }) // { PATH: '/usr/bin' }
 */
export function electronEnvironment(
  hidden: readonly string[] | undefined,
  environment: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const kept = withoutVariables(environment, [...(hidden ?? []), runAsNode, ...loggingVariables, nodeOptions], platform)
  quietPlaywright(kept)
  const named: Record<string, string> = {}
  for (const [name, value] of Object.entries(kept)) if (value !== undefined) named[name] = value
  return named
}

/**
 * What an Electron app is started with besides its binary: its folder or entry file, its own arguments, its data folder,
 * and the hold Retest loads into its main process first (`electronHold`).
 */
export type ElectronStart = { readonly appPath: string; readonly args: readonly string[]; readonly userDataDir: string; readonly hold: string }

/**
 * The arguments Retest gives Playwright's Electron launch, which puts its own two, `--inspect=0` and
 * `--remote-debugging-port=0`, in front of them: Retest's hold, loaded into the main process before the app's own code;
 * the app's data folder; Chromium's fake keychain on macOS and its basic password store on Linux, so the app's safe
 * storage never reaches the keychain or keyring the person's own apps use; the inspector's address printed for Retest's process alone, and never listed by its port to
 * another program; then the app's path and its own arguments.
 *
 * @example electronArguments({ appPath: '/work/desktop', args: ['--tasks=3'], userDataDir: '/tmp/retest-profile-1-a', hold: '/tmp/retest-electron-a/retest-electron-hold.cjs' }, 'linux')
 */
export function electronArguments(start: ElectronStart, platform: NodeJS.Platform = process.platform): string[] {
  return [
    '-r',
    start.hold,
    `--user-data-dir=${start.userDataDir}`,
    ...(platform === 'darwin' ? ['--use-mock-keychain'] : []),
    ...(platform === 'linux' ? ['--password-store=basic'] : []),
    // Node lists its inspector's address, the one secret part of it, at /json/list on its port unless told to print it
    // only on stderr, which only Retest's process reads. A program without the address is refused by the inspector.
    '--inspect-publish-uid=stderr',
    start.appPath,
    ...start.args,
  ]
}

// Retest's hold on an Electron app it launches, loaded into the app's main process before the app's own code, as
// Playwright's own loader is when Playwright starts its own Electron build. The app's 'ready' waits until Retest has
// begun to listen to the app's windows and put the page lanes' scripts into its context, then Retest lets it go
// (`releaseSource`), so every window's first document is heard from its start: a dialog it shows as it loads, and what
// the app prints once it is ready. Unlike Playwright's loader it changes no switch of the app's Chromium, and it takes
// Retest's own arguments out of the app's process.argv, as they were never the app's.
const holdFileName = 'retest-electron-hold.cjs'
const holdSource = `'use strict'
const { app } = require('electron')
const ours = new Set(['--inspect=0', '--remote-debugging-port=0', '--inspect-publish-uid=stderr'])
const at = process.argv.findIndex((argument) => argument.endsWith(${JSON.stringify(holdFileName)}))
if (at > 0) {
  const flag = process.argv[at - 1] === '-r'
  process.argv.splice(flag ? at - 1 : at, flag ? 2 : 1)
}
for (let index = process.argv.length - 1; index > 0; index -= 1) if (ours.has(process.argv[index])) process.argv.splice(index, 1)
const whenReady = app.whenReady()
const emit = app.emit.bind(app)
let readyArguments = []
let held = true
app.emit = (event, ...rest) => {
  if (event === 'ready' && held) {
    readyArguments = rest
    return app.listenerCount('ready') > 0
  }
  return emit(event, ...rest)
}
let ready = false
let release
const released = new Promise((resolve) => { release = resolve })
app.isReady = () => ready
app.whenReady = () => released
globalThis.__retestReleaseApp = async () => {
  if (!held) return
  const event = await whenReady
  held = false
  ready = true
  release(event)
  emit('ready', ...readyArguments)
}
`

/**
 * Run in the app's main process once Retest listens: lets the app go on to its 'ready', and says whether the hold was
 * there to let go. Written as text, as code that runs in the app always is.
 */
export const releaseSource: string = 'return typeof globalThis.__retestReleaseApp === \'function\' ? (void globalThis.__retestReleaseApp(), true) : false'

let holding: Promise<string> | undefined

/**
 * Where Retest's hold is for this process: written once, into a folder only this user can open, so no other program can
 * change what the app loads, and removed as the process exits.
 *
 * @example const hold = await electronHold() // '/tmp/retest-electron-Ab3d/retest-electron-hold.cjs'
 */
export function electronHold(): Promise<string> {
  holding ??= writeHold().catch((error: unknown) => {
    holding = undefined
    throw error
  })
  return holding
}

async function writeHold(): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), 'retest-electron-'))
  process.once('exit', () => {
    try {
      rmSync(folder, { recursive: true, force: true })
    } catch {
      // Throwing here would replace the exit code Retest chose.
    }
  })
  const path = join(folder, holdFileName)
  await writeFile(path, holdSource, { mode: 0o600 })
  return path
}

// Electron's fuse wire: this sentinel, then the wire's version as a byte, its length as a byte, and one character for
// each fuse, '1' for on and '0' for off ('r' marks one removed). The fourth fuse of version 1 is
// EnableNodeCliInspectArguments, which lets Node's inspector arguments through: the layout Electron builds into its
// binary and @electron/fuses reads. An integration test reads it from the pinned release.
const fuseSentinel = Buffer.from('dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX', 'latin1')
const fuseWireVersion = 1
const inspectFuse = 3
const fuseOff = 0x30
const fuseRemoved = 0x72
// From the start of the sentinel to the end of the inspector's fuse.
const wireNeeds = fuseSentinel.length + 2 + inspectFuse + 1
const readChunkBytes = 8 * 1024 * 1024

/**
 * Whether a binary lets Node's inspector arguments through: `on`; `off`, when its EnableNodeCliInspectArguments fuse is
 * off or removed; or `absent`, when it holds no fuse wire Retest can read, as a binary that is not Electron holds none.
 */
export type InspectFuse = 'on' | 'off' | 'absent'

/**
 * The file an Electron binary keeps its fuses in: the Electron framework inside the app on macOS, the binary itself
 * elsewhere.
 *
 * @example fuseFile('/opt/Electron.app/Contents/MacOS/Electron', 'darwin') // '/opt/Electron.app/Contents/Frameworks/Electron Framework.framework/Electron Framework'
 */
export function fuseFile(executablePath: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'darwin') return executablePath
  return join(dirname(executablePath), '..', 'Frameworks', 'Electron Framework.framework', 'Electron Framework')
}

/**
 * Why Retest starts no Electron app on `platform`, or undefined where it does: Electron on Linux stays out of 0.6.0
 * (C-099), so an Electron target there is refused by name before anything starts.
 *
 * @example electronHostRefusal('desk', 'linux') // 'Retest runs the Electron app desk on macOS and Windows, and not yet on Linux, …'
 */
export function electronHostRefusal(app: string, platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform !== 'linux') return undefined
  return `Retest runs the Electron app ${app} on macOS and Windows, and not yet on Linux, so it started nothing. Run this target on a Mac or a Windows machine.`
}

/**
 * The app a packaged Electron build carries, an `app.asar` or an `app` folder among the resources beside its binary, or
 * undefined for Electron's own build, which carries only its default app. A packaged build runs the app it carries, never
 * the `appPath` Retest gives it, and testing one stays out of 0.6.0 (C-099).
 *
 * @example await packagedApp('/Applications/Desk.app/Contents/MacOS/Desk', 'darwin') // '/Applications/Desk.app/Contents/Resources/app.asar'
 */
export async function packagedApp(executablePath: string, platform: NodeJS.Platform = process.platform): Promise<string | undefined> {
  const resources = platform === 'darwin' ? join(dirname(executablePath), '..', 'Resources') : join(dirname(executablePath), 'resources')
  for (const name of ['app.asar', 'app']) {
    const path = join(resources, name)
    if (await stat(path).then(() => true, () => false)) return path
  }
  return undefined
}

/**
 * The inspector's fuse as the bytes hold it: off when any wire in them says off, as either half of a macOS universal
 * binary can, on when a wire says on, and absent when they hold none. A wire of another version is not read, and counts
 * as on: Retest refuses only what it can read to be off.
 *
 * @example inspectFuseIn(Buffer.concat([Buffer.from('dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX'), Buffer.from([1, 8]), Buffer.from('01100111')])) // 'off'
 */
export function inspectFuseIn(bytes: Uint8Array): InspectFuse {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let found: InspectFuse = 'absent'
  for (let at = buffer.indexOf(fuseSentinel); at !== -1 && at + wireNeeds <= buffer.length; at = buffer.indexOf(fuseSentinel, at + 1)) {
    const reading = readWire(buffer, at)
    if (reading === 'off') return 'off'
    found = 'on'
  }
  return found
}

// The inspector's fuse of the wire whose sentinel starts at `at`.
function readWire(buffer: Buffer, at: number): 'on' | 'off' {
  const wire = at + fuseSentinel.length
  if (buffer[wire] !== fuseWireVersion || (buffer[wire + 1] ?? 0) <= inspectFuse) return 'on'
  const state = buffer[wire + 2 + inspectFuse]
  return state === fuseOff || state === fuseRemoved ? 'off' : 'on'
}

// What a binary's fuse said, by path, size and change time, so each launch of an app reads its binary once a run.
const fusesRead = new Map<string, { readonly size: number; readonly changedMs: number; readonly fuse: InspectFuse }>()

/**
 * Reads the inspector's fuse from the file an Electron binary keeps its fuses in, a piece at a time, so a binary of
 * some hundred megabytes is never held whole. A file that cannot be read holds no wire Retest can read.
 *
 * @example await readInspectFuse('/opt/electron/electron') // 'on'
 */
export async function readInspectFuse(file: string): Promise<InspectFuse> {
  const facts = await stat(file).catch(() => undefined)
  if (facts === undefined || !facts.isFile()) return 'absent'
  const known = fusesRead.get(file)
  if (known !== undefined && known.size === facts.size && known.changedMs === facts.mtimeMs) return known.fuse
  const fuse = await scanForFuse(file)
  fusesRead.set(file, { size: facts.size, changedMs: facts.mtimeMs, fuse })
  return fuse
}

async function scanForFuse(file: string): Promise<InspectFuse> {
  let handle: FileHandle
  try {
    handle = await open(file, 'r')
  } catch {
    return 'absent'
  }
  try {
    let found: InspectFuse = 'absent'
    // The last bytes of each piece go in front of the next, so a wire cut by the piece's end is read whole there.
    let carried: Buffer = Buffer.alloc(0)
    const piece = Buffer.alloc(readChunkBytes)
    for (;;) {
      const { bytesRead } = await handle.read(piece, 0, piece.length, null)
      if (bytesRead === 0) break
      const joined = Buffer.concat([carried, piece.subarray(0, bytesRead)])
      const reading = inspectFuseIn(joined)
      if (reading === 'off') return 'off'
      if (reading === 'on') found = 'on'
      carried = Buffer.from(joined.subarray(Math.max(0, joined.length - (wireNeeds - 1))))
    }
    return found
  } catch {
    return 'absent'
  } finally {
    await handle.close().catch(() => undefined)
  }
}

// The signal handlers Playwright's process launcher adds for an Electron app, by the names its release gives them. It
// adds them for Electron whatever it is asked, and its handler for Ctrl-C ends this whole process with code 130 once it
// has closed the app, before Retest could write a result.
const playwrightHandlers: Readonly<Record<'SIGINT' | 'SIGTERM' | 'SIGHUP', string>> = { SIGINT: 'sigintHandler', SIGTERM: 'sigtermHandler', SIGHUP: 'sighupHandler' }
const handledSignals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const

/**
 * Runs `launch`, then takes away the Ctrl-C, SIGTERM and SIGHUP handlers Playwright added to this process while it ran,
 * so Retest's own run decides what a signal does, as it does for its browsers. A handler is taken away only when it was
 * not there before the launch and carries the name Playwright gives its own. Playwright's handler for this process's
 * exit stays: it ends the app if Retest's process ends first.
 */
export async function withoutPlaywrightSignalHandlers<T>(launch: () => Promise<T>): Promise<T> {
  const before = new Map(handledSignals.map((signal) => [signal, new Set(process.listeners(signal))]))
  try {
    return await launch()
  } finally {
    for (const signal of handledSignals) {
      for (const listener of process.listeners(signal)) {
        if (before.get(signal)?.has(listener) === true || listener.name !== playwrightHandlers[signal]) continue
        process.off(signal, listener)
      }
    }
  }
}

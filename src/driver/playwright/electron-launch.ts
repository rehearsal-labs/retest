import type { FileHandle } from 'node:fs/promises'
import { open, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { withoutVariables } from '../../shared/environment.ts'
import { quietPlaywright } from './library.ts'

// Lane B8: what Retest adds to Playwright's Electron launch, which adds none of it when it is given the app's own
// binary. Playwright hands the app the whole of this process's environment, makes no data folder, adds Chromium's fake
// keychain only through a loader it uses for its own Electron build, turns the sandbox off on Linux, and lists the
// address of the app's Node inspector to any program that asks its port. Each function here is one of Retest's
// answers, kept apart from the launch so each can be tested on its own.

// With it set, the Electron binary runs as plain Node and never opens the app.
const runAsNode = 'ELECTRON_RUN_AS_NODE'
// Electron's own logging, which would print the windows' console lines and more into the app's output unredacted.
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

/** What an Electron app is started with besides its binary: its folder or entry file, its own arguments, its data folder. */
export type ElectronStart = { readonly appPath: string; readonly args: readonly string[]; readonly userDataDir: string }

/**
 * The arguments Retest gives Playwright's Electron launch, which puts its own two, `--inspect=0` and
 * `--remote-debugging-port=0`, in front of them: the app's data folder; Chromium's fake keychain on macOS, so the app's
 * safe storage never reaches the login keychain the person's own apps use; the inspector's address printed for Retest's
 * process alone, and never listed by its port to another program; then the app's path and its own arguments.
 *
 * @example electronArguments({ appPath: '/work/desktop', args: ['--tasks=3'], userDataDir: '/tmp/retest-profile-1-a' }, 'linux')
 */
export function electronArguments(start: ElectronStart, platform: NodeJS.Platform = process.platform): string[] {
  return [
    `--user-data-dir=${start.userDataDir}`,
    ...(platform === 'darwin' ? ['--use-mock-keychain'] : []),
    // Node lists its inspector's address, the one secret part of it, at /json/list on its port unless told to print it
    // only on stderr, which only Retest's process reads. A program without the address is refused by the inspector.
    '--inspect-publish-uid=stderr',
    start.appPath,
    ...start.args,
  ]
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

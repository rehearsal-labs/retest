import type { ExecutorBuild, ExecutorName } from '../native/executors.ts'
import type { Schema } from '../protocol/schema.ts'
import type { FileReading } from '../shared/regular-file.ts'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { access, lstat, readdir, readlink } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'
import { folderChecksum, nativePins, pinKey, readBuildRecord } from '../native/executors.ts'
import { errorMessage } from '../protocol/failures.ts'
import { parse, s } from '../protocol/schema.ts'
import { isMissingFile } from '../shared/error-code.ts'
import { entryKind, readFileSha256 as readRegularFileSha256, readRecordText } from '../shared/regular-file.ts'

// The Electron and native executor builds Retest was tested with, as data, and the cache they are installed into. The
// browsers are Playwright's, which Playwright's installer installs. Nothing here touches the network: `retest install`
// downloads a pinned archive only when it is asked to, and every reading of the cache below is of files already on disk.

/** An engine Retest pins a build of: Electron, and the two native executors. */
export type BuildEngine = 'electron' | 'webdriveragent' | 'mac2'

/** The engines whose build is a published archive Retest downloads; the native executors are built from source. */
export type ArchiveEngine = Exclude<BuildEngine, ExecutorName>

/** A machine a build is pinned for. */
export type BuildPlatform = 'mac-arm64' | 'linux-x64' | 'win-x64'

/** Every engine, in the order lists show them. */
export const buildEngines: readonly BuildEngine[] = ['electron', 'webdriveragent', 'mac2']

/**
 * A licence text or notice a build must carry before Retest installs it. `path` is where it sits in the installed
 * build. When `published` is false, the build is refused by file name.
 */
export type LicenceFile = {
  readonly path: string
  /** What the file is, in words. */
  readonly title: string
  /** The licence it carries, as an SPDX identifier where one applies. */
  readonly licence: string
  /** Its SHA-256, when the pin knows it. */
  readonly sha256?: string
  readonly published: boolean
}

/** What a pin knows of a build's licence notices: the files it must carry, or that nobody has looked yet. */
export type PinnedLicences = { readonly inspected: true; readonly files: readonly LicenceFile[] } | { readonly inspected: false; readonly reason: string }

/** How a published archive is packed: a zip. */
export type ArchiveFormat = { readonly format: 'zip' }

/** A file of an installed build whose bytes are pinned, beside its executable and licences, and why. */
export type PinnedFile = { readonly path: string; readonly sha256: string; readonly why: string }

/** An Electron build Retest downloads as its publisher's archive, and what the installed build must hold. */
export type ArchivePin = {
  readonly kind: 'archive'
  readonly engine: ArchiveEngine
  readonly title: string
  readonly version: string
  /** The publisher's build number or revision, when it has one beside the version. */
  readonly build?: string
  readonly platform: BuildPlatform
  readonly archive: ArchiveFormat & {
    /** The publisher's own address for the archive. */
    readonly url: string
    readonly size?: number
    /** The archive's SHA-256. Without it Retest has nothing to check a download against, and downloads nothing. */
    readonly sha256?: string
    /** Where the publisher lists its own checksums, when it does. */
    readonly checksums?: string
  }
  /** The binary a target launches, relative to the installed build. */
  readonly executable: { readonly path: string; readonly sha256?: string }
  readonly files: readonly PinnedFile[]
  readonly licences: PinnedLicences
  /** The SHA-256 of the whole unpacked build, as `folderChecksum` reads it, when it was taken from a verified unpack. */
  readonly treeSha256?: string
  /** Where each fact of this pin was read. */
  readonly provenance: string
}

/** A native executor Retest builds on this Mac from a pinned commit, with the licence files the build keeps beside it. */
export type SourcePin = {
  readonly kind: 'source'
  readonly engine: ExecutorName
  readonly title: string
  readonly version: string
  readonly platform: 'mac-arm64'
  readonly repository: string
  readonly commit: string
  readonly xcode: { readonly version: string; readonly build: string }
  readonly licences: { readonly inspected: true; readonly files: readonly LicenceFile[] }
  readonly provenance: string
}

export type BuildPin = ArchivePin | SourcePin

const electronReleases = 'https://github.com/electron/electron/releases/download'

// The licence files the executor build step copies beside every build (`src/native/executors.ts`): the pinned licence
// texts, the header notices of files under another licence, and for the macOS runner the BSD notice it writes.
function executorLicences(engine: ExecutorName): LicenceFile[] {
  const pin = nativePins.executors[engine]
  const texts = pin.licenses.map((license) => ({ path: `licenses/${license.copiedAs}`, title: `the licence of ${license.from === 'mac2' ? 'appium-mac2-driver' : 'WebDriverAgent'}`, licence: license.spdx, sha256: license.sha256, published: true }))
  const headers = pin.headerNotices.map((notice) => ({ path: `licenses/${notice.copiedAs}`, title: `the header of ${notice.path}, compiled into the build`, licence: notice.spdx, published: true }))
  const bsd = engine === 'mac2' ? [{ path: `licenses/${macRunnerBsdNotice}`, title: 'the BSD header appium-mac2-driver keeps from WebDriverAgent, with the files that carry it', licence: 'BSD-3-Clause', published: true }] : []
  return [...texts, ...headers, ...bsd]
}

/** The name the executor build step writes the macOS runner's BSD notice under. */
const macRunnerBsdNotice = 'appium-mac2-driver-FACEBOOK-BSD-NOTICE.txt'

function executorPin(engine: ExecutorName): SourcePin {
  const pin = nativePins.executors[engine]
  return {
    kind: 'source',
    engine,
    title: pin.title,
    version: pin.version,
    platform: 'mac-arm64',
    repository: pin.repository,
    commit: pin.commit,
    xcode: nativePins.toolchain.xcode,
    licences: { inspected: true, files: executorLicences(engine) },
    provenance: 'The executor pin in src/native/executors.ts: the commit, Xcode build and licence checksums recorded when the native lane built it.',
  }
}

/**
 * The tested set: Electron, the release its fixture app runs on, for macOS arm64 and Windows x64, and the two native
 * executors, built from their pinned commits.
 */
export const pinnedBuilds: readonly BuildPin[] = [
  {
    kind: 'archive',
    engine: 'electron',
    title: 'Electron',
    version: '44.5.1',
    platform: 'mac-arm64',
    archive: {
      format: 'zip',
      url: 'https://github.com/electron/electron/releases/download/v44.5.1/electron-v44.5.1-darwin-arm64.zip',
      size: 130_259_261,
      sha256: '1d75703019bb16461ae65f3081d7e6f5c0b11e901d0ccb5c343bcf7bcdd6435c',
      checksums: 'https://github.com/electron/electron/releases/download/v44.5.1/SHASUMS256.txt',
    },
    executable: { path: 'Electron.app/Contents/MacOS/Electron', sha256: 'ca7e3290800255f5018160cff99cf6ecc58eae299c66148de1374a70e2715c83' },
    files: [],
    licences: {
      inspected: true,
      files: [
        { path: 'LICENSE', title: "Electron's licence", licence: 'MIT', sha256: '5154e165bd6c2cc0cfbcd8916498c7abab0497923bafcd5cb07673fe8480087d', published: true },
        { path: 'LICENSES.chromium.html', title: 'the licences of Chromium and the libraries compiled into it', licence: 'BSD-3-Clause and the licences it lists', sha256: 'a62dabd1c6ef1327365b2a3fdffb806222684a746dcb8f4afd1c1f690eba5535', published: true },
      ],
    },
    treeSha256: 'f94a2b748b5f3e41b0ff1938ebd02052bb8af4cf037c2d24d21ffd51c5f7d7b4',
    provenance: "Archive size and checksum from a download of the official release, which matched the release's SHASUMS256.txt; executable, licence and tree checksums read from that archive unpacked with ditto in ~/Library/Caches/retest-proofs/electron/44.5.1.",
  },
  {
    kind: 'archive',
    engine: 'electron',
    title: 'Electron',
    version: '44.5.1',
    platform: 'win-x64',
    archive: { format: 'zip', url: `${electronReleases}/v44.5.1/electron-v44.5.1-win32-x64.zip`, size: 157_998_329, sha256: '9b382492dcfee91f8f9e92c91f7972550a1b95d2299cac72279dab33a600d7db', checksums: `${electronReleases}/v44.5.1/SHASUMS256.txt` },
    executable: { path: 'electron.exe', sha256: '49b61a030a520fc36a4b8fa5cce53fb4e935a7bdbbe4b80e9222f598e49cc7fa' },
    files: [],
    licences: {
      inspected: true,
      files: [
        { path: 'LICENSE', title: "Electron's licence", licence: 'MIT', sha256: '5154e165bd6c2cc0cfbcd8916498c7abab0497923bafcd5cb07673fe8480087d', published: true },
        { path: 'LICENSES.chromium.html', title: 'the licences of Chromium and the libraries compiled into it', licence: 'BSD-3-Clause and the licences it lists', sha256: '7b328b8c7463ac9bfc7dc648c751533517c8441a0b5b21047d6c0b2620e60d70', published: true },
      ],
    },
    treeSha256: '0a50669f7461801821ab9d01ee2193748d36f45b6235bcfd648ed9a44a175e30',
    provenance: "Archive size and checksum from a download of the official release on 21 October 2026, which matched the release's SHASUMS256.txt, here and on a Windows Server 2025 machine. Executable, licence and tree checksums read on that machine from the archive unpacked with its own tar.exe; unzip and libarchive bsdtar on macOS unpack the same files. Installed by retest install and run on Windows Server 2025 x64, on a GitHub windows-2025 runner, in the 0.3.0 CI matrix.",
  },
  executorPin('webdriveragent'),
  executorPin('mac2'),
]

/**
 * The platform this machine is, as builds are pinned, or undefined for one Retest pins nothing for.
 *
 * @example buildPlatform('darwin', 'arm64') // 'mac-arm64'
 */
export function buildPlatform(platform: NodeJS.Platform = process.platform, arch: string = process.arch): BuildPlatform | undefined {
  if (platform === 'darwin' && arch === 'arm64') return 'mac-arm64'
  if (platform === 'linux' && arch === 'x64') return 'linux-x64'
  if (platform === 'win32' && arch === 'x64') return 'win-x64'
  return undefined
}

const platformNames: Readonly<Record<BuildPlatform, string>> = { 'mac-arm64': 'macOS arm64', 'linux-x64': 'Linux x64', 'win-x64': 'Windows x64' }

/** @example describePlatform('win-x64') // 'Windows x64' */
export function describePlatform(platform: BuildPlatform): string {
  return platformNames[platform]
}

/**
 * The pin of one engine for one platform, if Retest pins one.
 *
 * @example findPin('electron', 'linux-x64') // undefined
 */
export function findPin(engine: BuildEngine, platform: BuildPlatform, pins: readonly BuildPin[] = pinnedBuilds): BuildPin | undefined {
  return pins.find((pin) => pin.engine === engine && pin.platform === platform)
}

/**
 * Why there is no pin of an engine for a platform, as one sentence for `retest install` to refuse with.
 *
 * @example unpinnedMessage('electron', 'linux-x64') // 'Retest pins no electron build for Linux x64.'
 */
export function unpinnedMessage(engine: BuildEngine, platform: BuildPlatform): string {
  return `Retest pins no ${engine} build for ${describePlatform(platform)}.`
}

/** @example describePin(findPin('electron', 'mac-arm64')) // 'Electron 44.5.1' */
export function describePin(pin: BuildPin): string {
  const build = pin.kind === 'archive' && pin.build !== undefined ? ` (build ${pin.build})` : ''
  return `${pin.title} ${pin.version}${build}`
}

/**
 * Why Retest refuses to install a pin. `message` names every missing notice; `lead` introduces them when they are
 * listed one to a line.
 */
export type PinRefusal = { readonly message: string; readonly missing: readonly LicenceFile[]; readonly lead?: string }

/**
 * Why Retest does not install a pin, before anything is fetched or built, or undefined when it may: a build whose
 * notices were never looked at, one without the published notices it must carry, which are named, or an
 * archive with no pinned checksum to check a download against.
 *
 * @example pinRefusal({ ...pin, archive: { format: 'zip', url } })?.message // no archive checksum is pinned
 */
export function pinRefusal(pin: BuildPin): PinRefusal | undefined {
  const name = `${describePin(pin)} for ${describePlatform(pin.platform)}`
  if (!pin.licences.inspected) return { message: `${pin.licences.reason} Retest does not install ${name} until its licence notices are known.`, missing: [] }
  const missing = pin.licences.files.filter((file) => !file.published)
  if (missing.length > 0) {
    const named = missing.map((file) => `${file.path} (${file.title})`).join('; ')
    const lead = `${name} is published without these licence notices, and Retest installs it only once they ship with it:`
    return { message: `${name} is published without these licence notices: ${named}. Retest installs it only once they ship with it.`, missing, lead }
  }
  if (pin.kind === 'archive' && pin.archive.sha256 === undefined) {
    return { message: `No checksum is pinned for the archive of ${name}, so Retest has nothing to check a download against and downloads nothing.`, missing: [] }
  }
  return undefined
}

/** Where installed builds live: Electron, and the native executors. */
export type CacheFolders = { readonly browsers: string; readonly executors: string }

/**
 * The cache folders under the user's cache folder: `~/Library/Caches/retest` on macOS, `$XDG_CACHE_HOME/retest` or
 * `~/.cache/retest` on Linux, `%LOCALAPPDATA%\retest` on Windows. Undefined without an absolute `HOME`, or on Windows
 * an absolute `LOCALAPPDATA`, since there is then no user cache folder. Paths are written as `platform` writes them.
 *
 * @example cacheFolders({ HOME: '/Users/ada' }, 'darwin')?.browsers // '/Users/ada/Library/Caches/retest/browsers'
 * @example cacheFolders({ LOCALAPPDATA: 'C:\\Users\\ada\\AppData\\Local' }, 'win32')?.browsers // 'C:\\Users\\ada\\AppData\\Local\\retest\\browsers'
 */
export function cacheFolders(env: Readonly<Record<string, string | undefined>>, platform: NodeJS.Platform = process.platform): CacheFolders | undefined {
  if (platform === 'win32') {
    const local = environmentVariable(env, cacheVariable(platform), platform)
    if (local === undefined || !win32.isAbsolute(local)) return undefined
    return { browsers: win32.join(local, 'retest', 'browsers'), executors: win32.join(local, 'retest', 'native-executors') }
  }
  const home = env['HOME']
  if (home === undefined || !posix.isAbsolute(home)) return undefined
  const xdg = env['XDG_CACHE_HOME']
  const root = platform === 'darwin' ? posix.join(home, 'Library', 'Caches') : xdg !== undefined && posix.isAbsolute(xdg) ? xdg : posix.join(home, '.cache')
  return { browsers: posix.join(root, 'retest', 'browsers'), executors: posix.join(root, 'retest', 'native-executors') }
}

/**
 * The variable `cacheFolders` finds the user's cache folder from, for a message to name when it is not set.
 *
 * @example cacheVariable('win32') // 'LOCALAPPDATA'
 */
export function cacheVariable(platform: NodeJS.Platform = process.platform): 'HOME' | 'LOCALAPPDATA' {
  return platform === 'win32' ? 'LOCALAPPDATA' : 'HOME'
}

/**
 * An environment variable as the system reads it: by its exact name, and on Windows, where names differ only in case
 * for the same variable, by any spelling of it. `process.env` already reads so on Windows; a copy of it does not.
 *
 * @example environmentVariable({ ProgramFiles: 'C:\\Program Files' }, 'PROGRAMFILES', 'win32') // 'C:\\Program Files'
 */
export function environmentVariable(env: Readonly<Record<string, string | undefined>>, name: string, platform: NodeJS.Platform = process.platform): string | undefined {
  const exact = env[name]
  if (exact !== undefined || platform !== 'win32') return exact
  const wanted = name.toUpperCase()
  return Object.entries(env).find(([key]) => key.toUpperCase() === wanted)?.[1]
}

/**
 * The folder one pin's build is installed in. A browser or Electron build is named after its engine, version and
 * platform; an executor build after its name, version and the key of the tested set, as its build step names it.
 *
 * @example buildFolder(folders, findPin('electron', 'mac-arm64')) // '…/retest/browsers/electron-44.5.1-mac-arm64'
 */
export function buildFolder(folders: CacheFolders, pin: BuildPin): string {
  if (pin.kind === 'source') return join(folders.executors, `${pin.engine}-${pin.version}-${pinKey(nativePins.executors[pin.engine], nativePins.toolchain, 'arm64')}`)
  return join(folders.browsers, `${pin.engine}-${pin.version}-${pin.platform}`)
}

/** The record of an installed build, beside its files. */
export const recordFile = 'build.json'

/** The folder inside a build's folder that holds the unpacked build itself. */
export const treeFolder = 'build'

/**
 * The binary an installed archive build launches. Its path stays the same for as long as the build is installed, so a
 * target's `executablePath` can name it.
 *
 * @example installedExecutablePath(folder, pin) // '…/electron-44.5.1-mac-arm64/build/Electron.app/Contents/MacOS/Electron'
 */
export function installedExecutablePath(folder: string, pin: ArchivePin): string {
  return join(folder, treeFolder, pin.executable.path)
}

/** What `retest install` writes beside an archive build once every check passed. Paths are relative to the build. */
export type InstalledBuildRecord = {
  schemaVersion: 1
  engine: ArchiveEngine
  version: string
  platform: BuildPlatform
  /** The publisher's address the pin names. */
  source: string
  /** Where the archive was fetched from, without credentials: the publisher, or a mirror. */
  fetchedFrom: string
  archive: { size: number; sha256: string }
  executable: { path: string; sha256: string }
  files: { path: string; sha256: string }[]
  licences: { path: string; licence: string; sha256: string }[]
  tree: { sha256: string }
  installedAt: string
  installedBy: string
}

const installedRecordSchema: Schema<InstalledBuildRecord> = s.object({
  schemaVersion: s.literal(1),
  engine: s.enum(['electron']),
  version: s.string(),
  platform: s.enum(['mac-arm64', 'linux-x64', 'win-x64']),
  source: s.string(),
  fetchedFrom: s.string(),
  archive: s.object({ size: s.number({ integer: true, min: 0 }), sha256: s.string() }),
  executable: s.object({ path: s.string(), sha256: s.string() }),
  files: s.array(s.object({ path: s.string(), sha256: s.string() })),
  licences: s.array(s.object({ path: s.string(), licence: s.string(), sha256: s.string() })),
  tree: s.object({ sha256: s.string() }),
  installedAt: s.string(),
  installedBy: s.string(),
})

/** A record read from a build folder: found, absent, or present but not one Retest wrote. */
export type RecordReading<T> = { readonly kind: 'found'; readonly record: T } | { readonly kind: 'missing' } | { readonly kind: 'unreadable'; readonly problem: string }

/**
 * The record of the archive build installed in `folder`, if it has one. It is read as `readFileSha256` reads a file:
 * only a regular file no larger than a record Retest writes, never through a link and never waiting on a FIFO.
 *
 * @example (await readInstalledRecord(folder)).kind // 'found'
 */
export async function readInstalledRecord(folder: string): Promise<RecordReading<InstalledBuildRecord>> {
  const reading = await readRecordText(join(folder, recordFile))
  if (reading.kind !== 'text') return reading
  let value: unknown
  try {
    value = JSON.parse(reading.text)
  } catch (error) {
    return { kind: 'unreadable', problem: errorMessage(error) }
  }
  const parsed = parse(installedRecordSchema, value)
  if (!parsed.ok) return { kind: 'unreadable', problem: `it is not a record retest install wrote (${parsed.issues.map((issue) => `${issue.path}: ${issue.message}`).join('; ')})` }
  return { kind: 'found', record: parsed.value }
}

export type { FileReading }

/**
 * The SHA-256 of a regular file's bytes, or why there is none. Only a regular file is read: a link is never followed,
 * and a FIFO, socket or device is named without being read, so nothing can wait on one.
 *
 * @example await readFileSha256('/…/Electron.app/Contents/MacOS/Electron') // { kind: 'file', sha256: 'ca7e…' }
 */
export async function readFileSha256(path: string): Promise<FileReading> {
  return readRegularFileSha256(path)
}

/**
 * The SHA-256 of a regular file's bytes. Rejects for anything else, as `readFileSha256` reads it.
 *
 * @example await fileSha256('/…/Electron.app/Contents/MacOS/Electron') // 'ca7e…'
 */
export async function fileSha256(path: string): Promise<string> {
  const reading = await readFileSha256(path)
  if (reading.kind === 'file') return reading.sha256
  throw new Error(reading.kind === 'missing' ? `${path} is missing.` : reading.problem)
}

/** One licence file of an installed build, as a check found it. `problem` says why an unreadable one was not read. */
export type LicenceReading = { readonly file: LicenceFile; readonly state: 'present' | 'missing' | 'changed' | 'unreadable'; readonly sha256?: string; readonly problem?: string }

/**
 * Reads each licence file a build must carry under `root`: present with the pinned checksum, missing, changed, or
 * something other than a file. A file the pin has no checksum for is present when it is a readable file.
 *
 * @example (await readLicences(root, pin.licences.files)).filter((reading) => reading.state !== 'present')
 */
export async function readLicences(root: string, files: readonly LicenceFile[]): Promise<LicenceReading[]> {
  const readings: LicenceReading[] = []
  for (const file of files) {
    const reading = await readFileSha256(join(root, file.path))
    if (reading.kind === 'missing') readings.push({ file, state: 'missing' })
    else if (reading.kind === 'other') readings.push({ file, state: 'unreadable', problem: reading.problem })
    else readings.push({ file, state: file.sha256 === undefined || file.sha256 === reading.sha256 ? 'present' : 'changed', sha256: reading.sha256 })
  }
  return readings
}

// The set-user-id and set-group-id bits of a file's mode, which Node's `fs.constants` does not name.
const setIdBits = 0o4000 | 0o2000

/** What a walk of a build's tree found that no build Retest installs may hold, each entry by its path in the build. */
export type TreeProblems = { readonly leaving: readonly string[]; readonly special: readonly string[]; readonly setId: readonly string[] }

/**
 * Walks a build's tree without following a link and names what no installed build may hold: a link that leads outside
 * it, unless `links` is `any`; an entry that is neither a folder, a file nor a link, such as a FIFO, a socket or a
 * device; and a file with its set-user-id or set-group-id bit. A folder may carry the set-group-id bit, which Linux
 * gives every folder made under one that has it, and which lets nothing run as anyone else.
 *
 * @example (await scanTree('/…/electron-44.5.1-mac-arm64/build')).special // []
 */
export async function scanTree(root: string, options: { readonly links: 'inside' | 'any' } = { links: 'inside' }): Promise<TreeProblems> {
  const leaving: string[] = []
  const special: string[] = []
  const setId: string[] = []
  const walk = async (folder: string): Promise<void> => {
    for (const name of (await readdir(folder)).sort()) {
      const path = join(folder, name)
      const stats = await lstat(path)
      if (stats.isDirectory()) await walk(path)
      else if (stats.isSymbolicLink()) {
        if (options.links === 'any') continue
        const target = await readlink(path)
        const inside = relative(root, isAbsolute(target) ? target : resolve(folder, target))
        if (inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) leaving.push(`${relative(root, path)} -> ${target}`)
      } else if (!stats.isFile()) special.push(`${relative(root, path)} (${entryKind(stats)})`)
      else if ((stats.mode & setIdBits) !== 0) setId.push(relative(root, path))
    }
  }
  await walk(root)
  return { leaving, special, setId }
}

/**
 * The problems a tree walk found, as one sentence per kind naming the first five entries of each, the first with
 * `subject`, or undefined when it found none.
 *
 * @example describeTreeProblems({ leaving: [], special: ['LICENSE (a FIFO)'], setId: [] }) // 'It holds entries that are not files, folders or links: LICENSE (a FIFO).'
 */
export function describeTreeProblems(problems: TreeProblems, subject = 'It'): string | undefined {
  const sentences = [
    problems.leaving.length === 0 ? undefined : `holds links that lead outside the build: ${problems.leaving.slice(0, 5).join(', ')}.`,
    problems.special.length === 0 ? undefined : `holds entries that are not files, folders or links: ${problems.special.slice(0, 5).join(', ')}.`,
    problems.setId.length === 0 ? undefined : `holds files that would run as their owner or group: ${problems.setId.slice(0, 5).join(', ')}.`,
  ].filter((sentence) => sentence !== undefined)
  return sentences.length === 0 ? undefined : sentences.map((sentence, index) => `${index === 0 ? subject : 'It'} ${sentence}`).join(' ')
}

/**
 * How one pin stands in the cache: installed and matching its pin and record; missing; there but not as recorded; or
 * there for a pin `retest install` refuses, which no install of Retest's put there and nothing checks.
 */
export type BuildInspection = {
  readonly pin: BuildPin
  readonly folder: string
  readonly state: 'installed' | 'missing' | 'damaged' | 'unverifiable'
  /** What does not match, for a damaged build, or why nothing was checked, for an unverifiable one. */
  readonly problems: readonly string[]
  /** The binary a target launches, for an installed browser or Electron build. */
  readonly executablePath?: string
  /** What identifies the installed build: the archive's SHA-256, or an executor's products checksum. */
  readonly sha256?: string
  readonly installedAt?: string
}

/**
 * Options of an inspection. `verify` reads every file of each installed build again and compares the whole with the
 * pin's tree checksum, or the record's where the pin has none, and walks the tree for entries no build may hold.
 */
export type InspectOptions = { readonly verify?: boolean }

/**
 * Reads how a pin stands in the cache, from the files on disk alone. A folder for a pin `retest install` refuses is
 * unverifiable, whatever it holds: nothing in it is read. An archive build is installed when its record names the pin,
 * with the pin's archive and tree checksums where the pin has them, and its executable, pinned files and every licence
 * file the pin names are regular files with their pinned and recorded checksums; an executor build when its build
 * step's record names the pinned commit and its licence files are there as recorded. With `verify`, every file of the
 * build is read again and the whole compared with the pin's tree checksum, or the record's where the pin has none,
 * and a link leading outside the build, a FIFO, socket or device, or a file with a set-id bit makes it damaged.
 *
 * @example (await inspectBuild(findPin('electron', 'mac-arm64'), folders)).state // 'missing'
 */
export async function inspectBuild(pin: BuildPin, folders: CacheFolders, options: InspectOptions = {}): Promise<BuildInspection> {
  const folder = buildFolder(folders, pin)
  const present = await lstat(folder).then((stats) => (stats.isDirectory() ? 'folder' : 'other'), (error: unknown) => (isMissingFile(error) ? 'missing' : `unreadable (${errorMessage(error)})`))
  if (present === 'missing') return { pin, folder, state: 'missing', problems: [] }
  // A record anyone could have written proves nothing about a build `retest install` refuses, since no install of
  // Retest's checked it against the pin; so it is not read at all.
  const refusal = pinRefusal(pin)
  if (refusal !== undefined) return { pin, folder, state: 'unverifiable', problems: [`Retest does not install ${describePin(pin)}, so nothing in ${folder} was installed or checked by Retest: ${refusal.message}`] }
  if (present !== 'folder') return { pin, folder, state: 'damaged', problems: [present === 'other' ? `${folder} is not a folder.` : `${folder} is ${present}.`] }
  return pin.kind === 'archive' ? inspectArchiveBuild(pin, folder, options) : inspectExecutorBuild(pin, folder, options)
}

/**
 * Every pin for a platform, each as `inspectBuild` reads it.
 *
 * @example await inspectBuilds('mac-arm64', folders)
 */
export async function inspectBuilds(platform: BuildPlatform, folders: CacheFolders, options: InspectOptions = {}, pins: readonly BuildPin[] = pinnedBuilds): Promise<BuildInspection[]> {
  const inspections: BuildInspection[] = []
  for (const pin of pins) if (pin.platform === platform) inspections.push(await inspectBuild(pin, folders, options))
  return inspections
}

async function inspectArchiveBuild(pin: ArchivePin, folder: string, options: InspectOptions): Promise<BuildInspection> {
  const reading = await readInstalledRecord(folder)
  if (reading.kind === 'missing') return damaged(pin, folder, [`${folder} holds no ${recordFile}, so nothing records what is in it.`])
  if (reading.kind === 'unreadable') return damaged(pin, folder, [`Its ${recordFile} cannot be read: ${reading.problem}.`])
  const { record } = reading
  const problems: string[] = []
  if (record.engine !== pin.engine || record.version !== pin.version || record.platform !== pin.platform) {
    problems.push(`Its record names ${record.engine} ${record.version} for ${record.platform}, not the pinned build.`)
  }
  if (pin.archive.sha256 !== undefined && record.archive.sha256 !== pin.archive.sha256) problems.push(`It was installed from an archive with SHA-256 ${record.archive.sha256}, not the pinned ${pin.archive.sha256}.`)
  if (pin.treeSha256 !== undefined && record.tree.sha256 !== pin.treeSha256) problems.push(`Its record holds the tree checksum ${record.tree.sha256}, not the pinned ${pin.treeSha256}.`)
  const root = join(folder, treeFolder)
  const executablePath = installedExecutablePath(folder, pin)
  if (record.executable.path !== pin.executable.path) problems.push(`Its record names the executable ${record.executable.path}, not ${pin.executable.path}.`)
  if (pin.executable.sha256 !== undefined && record.executable.sha256 !== pin.executable.sha256) problems.push(`Its record holds the executable with SHA-256 ${record.executable.sha256}, not the pinned ${pin.executable.sha256}.`)
  const executable = await checkRecordedFile(root, record.executable)
  problems.push(...executable)
  if (executable.length === 0 && !(await access(executablePath, constants.X_OK).then(() => true, () => false))) problems.push(`${executablePath} cannot be executed.`)
  for (const file of pin.files) {
    const recorded = record.files.find((entry) => entry.path === file.path)
    if (recorded === undefined || recorded.sha256 !== file.sha256) problems.push(`Its record does not hold ${file.path} with the pinned SHA-256 ${file.sha256}.`)
    else problems.push(...(await checkRecordedFile(root, recorded)))
  }
  if (pin.licences.inspected) {
    for (const file of pin.licences.files) {
      const recorded = record.licences.find((entry) => entry.path === file.path)
      if (recorded === undefined) problems.push(`Its record lists no ${file.path} (${file.title}).`)
      else if (file.sha256 !== undefined && recorded.sha256 !== file.sha256) problems.push(`Its record holds ${file.path} with SHA-256 ${recorded.sha256}, not the pinned ${file.sha256}.`)
      else problems.push(...(await checkRecordedFile(root, recorded)))
    }
  }
  if (options.verify === true && problems.length === 0) problems.push(...(await verifyTree(root, pin.treeSha256 === undefined ? { sha256: record.tree.sha256, from: 'recorded at install' } : { sha256: pin.treeSha256, from: 'pinned' })))
  if (problems.length > 0) return damaged(pin, folder, problems)
  return { pin, folder, state: 'installed', problems: [], executablePath, sha256: record.archive.sha256, installedAt: record.installedAt }
}

// A full check of an unpacked build: nothing in it a build may not hold, then the whole read again. The walk comes
// first because the tree checksum passes over FIFOs, sockets, devices and file modes without a word.
async function verifyTree(root: string, expected: { readonly sha256: string; readonly from: 'pinned' | 'recorded at install' }): Promise<string[]> {
  const unsafe = await scanTree(root).then(describeTreeProblems, (error: unknown) => `Its files cannot be walked: ${errorMessage(error)}.`)
  if (unsafe !== undefined) return [unsafe]
  const tree = await folderChecksum(root).catch((error: unknown) => `unreadable (${errorMessage(error)})`)
  return tree === expected.sha256 ? [] : [`Its files read as ${tree}, not the ${expected.sha256} ${expected.from}.`]
}

async function inspectExecutorBuild(pin: SourcePin, folder: string, options: InspectOptions): Promise<BuildInspection> {
  const reading = await readBuildRecord(folder)
  if (reading.kind === 'missing') return damaged(pin, folder, [`${folder} holds no ${recordFile}, so nothing records a finished build in it.`])
  if (reading.kind === 'unreadable') return damaged(pin, folder, [`Its ${recordFile} cannot be read: ${reading.problem}.`])
  const build: ExecutorBuild = reading.build
  const problems: string[] = []
  if (build.executor !== pin.engine || build.commit !== pin.commit || build.version !== pin.version) problems.push(`Its record names ${build.executor} ${build.version} at ${build.commit}, not the pinned ${pin.commit}.`)
  if (build.xcode.build !== pin.xcode.build) problems.push(`It was built with Xcode build ${build.xcode.build}, not the pinned ${pin.xcode.build}.`)
  const recorded = [...build.licenses, ...build.notices]
  for (const file of pin.licences.files) {
    const entry = recorded.find((candidate) => basename(candidate.path) === basename(file.path))
    if (entry === undefined) problems.push(`Its record lists no ${file.path} (${file.title}).`)
    else if (file.sha256 !== undefined && entry.sha256 !== file.sha256) problems.push(`Its record holds ${file.path} with SHA-256 ${entry.sha256}, not the pinned ${file.sha256}.`)
    else problems.push(...(await checkRecordedFile(folder, { path: relativeTo(folder, entry.path), sha256: entry.sha256 })))
  }
  if (options.verify === true && problems.length === 0) {
    // Xcode's products hold links of their own, so only the entries no build may hold are refused here.
    const unsafe = await scanTree(build.products, { links: 'any' }).then(describeTreeProblems, (error: unknown) => `Its products cannot be walked: ${errorMessage(error)}.`)
    const products = unsafe === undefined ? await folderChecksum(build.products).catch((error: unknown) => `unreadable (${errorMessage(error)})`) : undefined
    if (unsafe !== undefined) problems.push(`In its products at ${build.products}: ${unsafe}`)
    else if (products !== build.productsSha256) problems.push(`Its products at ${build.products} read as ${products}, not the recorded ${build.productsSha256}.`)
    const xctestrun = await readFileSha256(build.xctestrun)
    if (xctestrun.kind !== 'file') problems.push(xctestrun.kind === 'missing' ? `Its test run file ${build.xctestrun} is missing.` : xctestrun.problem)
    else if (xctestrun.sha256 !== build.xctestrunSha256) problems.push(`Its test run file ${build.xctestrun} is changed.`)
  }
  if (problems.length > 0) return damaged(pin, folder, problems)
  return { pin, folder, state: 'installed', problems: [], sha256: build.productsSha256, installedAt: build.recordedAt }
}

function damaged(pin: BuildPin, folder: string, problems: readonly string[]): BuildInspection {
  return { pin, folder, state: 'damaged', problems }
}

// The executor build step records absolute paths; one outside the build's folder is read where it is.
function relativeTo(folder: string, path: string): string {
  const inside = relative(folder, path)
  return inside.startsWith(`..${sep}`) || inside === '..' || isAbsolute(inside) ? path : inside
}

async function checkRecordedFile(root: string, entry: { readonly path: string; readonly sha256: string }): Promise<string[]> {
  const path = isAbsolute(entry.path) ? entry.path : join(root, entry.path)
  const reading = await readFileSha256(path)
  if (reading.kind === 'missing') return [`${path} is missing.`]
  if (reading.kind === 'other') return [reading.problem]
  return reading.sha256 === entry.sha256 ? [] : [`${path} has SHA-256 ${reading.sha256}, not the ${entry.sha256} recorded at install.`]
}

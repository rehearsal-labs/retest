import type { ExecutorBuild, ExecutorName } from '../../native/executors.ts'
import { lstat, readdir, readlink } from 'node:fs/promises'
import { basename, isAbsolute, join, posix, relative, resolve, sep, win32 } from 'node:path'
import { folderChecksum, nativePins, pinKey, readBuildRecord } from '../../native/executors.ts'
import { errorMessage } from '../../protocol/failures.ts'
import { isMissingFile } from '../../shared/error-code.ts'
import { entryKind, readFileSha256 } from '../../shared/regular-file.ts'

// The native executor builds Retest was tested with, as data, and the cache they are built into. The browsers are
// Playwright's, which Playwright's installer installs. Nothing here touches the network or builds anything: every
// reading of the cache below is of files already on disk.

/** An engine Retest pins a build of: the two native executors. */
export type BuildEngine = ExecutorName

/** A machine a build is pinned for. */
export type BuildPlatform = 'mac-arm64' | 'linux-x64' | 'win-x64'

/** Every engine, in the order lists show them. */
export const buildEngines: readonly BuildEngine[] = ['webdriveragent', 'mac2']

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

/** A native executor Retest builds on this Mac from a pinned commit, with the licence files the build keeps beside it. */
export type BuildPin = {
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

function executorPin(engine: ExecutorName): BuildPin {
  const pin = nativePins.executors[engine]
  return {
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

/** The tested set: the two native executors, built from their pinned commits. */
export const pinnedBuilds: readonly BuildPin[] = [executorPin('webdriveragent'), executorPin('mac2')]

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
 * @example findPin('mac2', 'linux-x64') // undefined
 */
export function findPin(engine: BuildEngine, platform: BuildPlatform, pins: readonly BuildPin[] = pinnedBuilds): BuildPin | undefined {
  return pins.find((pin) => pin.engine === engine && pin.platform === platform)
}

/**
 * Why there is no pin of an engine for a platform, as one sentence for `retest install` to refuse with.
 *
 * @example unpinnedMessage('mac2', 'linux-x64') // 'Retest pins no mac2 build for Linux x64.'
 */
export function unpinnedMessage(engine: BuildEngine, platform: BuildPlatform): string {
  return `Retest pins no ${engine} build for ${describePlatform(platform)}.`
}

/** @example describePin(findPin('webdriveragent', 'mac-arm64')) // 'WebDriverAgent 16.13.6' */
export function describePin(pin: BuildPin): string {
  return `${pin.title} ${pin.version}`
}

/**
 * Why Retest refuses to install a pin. `message` names every missing notice; `lead` introduces them when they are
 * listed one to a line.
 */
export type PinRefusal = { readonly message: string; readonly missing: readonly LicenceFile[]; readonly lead?: string }

/**
 * Why Retest does not install a pin, before anything is built, or undefined when it may: a build without the published
 * notices it must carry, which are named.
 *
 * @example pinRefusal({ ...pin, licences: { inspected: true, files: [{ ...file, published: false }] } })?.missing
 */
export function pinRefusal(pin: BuildPin): PinRefusal | undefined {
  const name = `${describePin(pin)} for ${describePlatform(pin.platform)}`
  const missing = pin.licences.files.filter((file) => !file.published)
  if (missing.length > 0) {
    const named = missing.map((file) => `${file.path} (${file.title})`).join('; ')
    const lead = `${name} is published without these licence notices, and Retest installs it only once they ship with it:`
    return { message: `${name} is published without these licence notices: ${named}. Retest installs it only once they ship with it.`, missing, lead }
  }
  return undefined
}

/** Where installed builds live: the native executors, and `browsers`, whose parent folder is Retest's cache. */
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
 * The folder one pin's build is installed in, named after its executor, version and the key of the tested set, as its
 * build step names it.
 *
 * @example buildFolder(folders, findPin('mac2', 'mac-arm64')) // '…/retest/native-executors/mac2-4.3.6-…'
 */
export function buildFolder(folders: CacheFolders, pin: BuildPin): string {
  return join(folders.executors, `${pin.engine}-${pin.version}-${pinKey(nativePins.executors[pin.engine], nativePins.toolchain, 'arm64')}`)
}

/** The record of an installed build, beside its files. */
export const recordFile = 'build.json'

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
 * @example (await scanTree(products, { links: 'any' })).special // []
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
  /** What identifies the installed build: its products checksum. */
  readonly sha256?: string
  readonly installedAt?: string
}

/**
 * Options of an inspection. `verify` reads each installed build's products again and compares them with its record,
 * and walks them for entries no build may hold.
 */
export type InspectOptions = { readonly verify?: boolean }

/**
 * Reads how a pin stands in the cache, from the files on disk alone. A folder for a pin `retest install` refuses is
 * unverifiable, whatever it holds: nothing in it is read. A build is installed when its build step's record names the
 * pinned commit and its licence files are there as recorded. With `verify`, its products and test run file are read
 * again and compared with the record, and a FIFO, socket or device, or a file with a set-id bit makes it damaged.
 *
 * @example (await inspectBuild(findPin('mac2', 'mac-arm64'), folders)).state // 'missing'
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
  return inspectExecutorBuild(pin, folder, options)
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

async function inspectExecutorBuild(pin: BuildPin, folder: string, options: InspectOptions): Promise<BuildInspection> {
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

import type { WebEngine } from '../../browser/contract.ts'
import type { DialogType } from '../../protocol/dialogs.ts'
import type { Browser, BrowserContext, BrowserType, Dialog } from './library.ts'
import { createHash } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, unlinkSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { isDialogType } from '../../protocol/dialogs.ts'
import { errorMessage } from '../../protocol/failures.ts'
import { errorCode } from '../../shared/error-code.ts'
import { playwrightErrorText } from './errors.ts'
import { letStraysPass } from './guard.ts'
import { outsideLaunches } from './runtime-folders.ts'

// Lane D9, raw Playwright access on the driver, by the route probe A5 measured on Chromium, Firefox and WebKit, on Linux,
// macOS and Windows (D31): a browser launched for one raw test alone is bound with `browser.bind()` in Retest's process,
// and the test's process joins it with `connect()`. The probe's eight conditions, and where each is held:
//
// 1. One browser for each raw test, and nothing else in it: the runner launches it for that test (BrowserPool.ensureOwn),
//    one per app, and only such a browser can be shared (`shareable` at its launch).
// 2. No secret in its launch environment or arguments: it starts with the environment every browser gets, each variable
//    a secret or a judge reads left out (`browserEnvironment`), and with no argument; the runner refuses a target that
//    hands its pages a secret, and types no secret in the test.
// 3. On Linux and macOS the socket lies where no other user can reach or move it. Playwright picks its folder from this
//    process's environment and `os.tmpdir()` as it binds; Retest changes neither, so nothing of one bind reaches a launch
//    or a process started meanwhile (review of phases C and D, finding 14). It makes Playwright's folder itself first,
//    700, checks that no other user can change a folder above it, and binds only while no launch points `os.tmpdir()`
//    elsewhere (`socketFolders`, `prepareSocketFolder`, `bindPrivately`). Windows' pipe refuses other users itself.
// 4. The file bind writes, which names the endpoint and holds the launch options, is removed before the endpoint leaves
//    this process (`forgetDescriptor`).
// 5. Every listener the record needs is on the page from its first moment (the page lanes), and on contexts the test
//    opens itself, through a connection of Retest's own to the shared browser (`Observer`), made before the test's.
// 6. Every dialog is heard from the start. A dialog nobody answers is answered by Retest a moment later, as Playwright
//    answers one no listener takes, and one the test answered is noted (`answerWhenLeft`).
// 7. Retest's own made-up responses would go on the page before the test joins: Retest puts none of its own on a page,
//    and a route the test asked Retest for is the test's own.
// 8. The record does not rest on a trace: Retest starts no trace, and its listeners and frames go on whatever the test
//    does. What the test's own Playwright calls do is not recorded call by call, and the stamp says so.

/**
 * How a page of a shared browser stands: whether its browser has been shared with a test's process yet, how long a
 * dialog is left to the test before Retest answers it, and where a line of the browser's log goes. Until it is shared,
 * the page holds R8 as every page does.
 */
export type RawState = { shared: boolean; readonly graceMs: number; readonly note: (line: string) => void }

// The least time each step of a share after the bind has, since the bind waits for the launches before it.
const shareStepMs = 1000

/** How long a dialog is left to the test's own listener before Retest answers it. */
export const rawDialogGraceMs = 1000

/** Where the test's process joins a shared browser, and which of Playwright's engines it is. */
export type SharedEndpoint = { readonly endpoint: string; readonly engine: WebEngine }

/** Who answered a dialog left to a raw test: Retest, the test itself, or nobody since the page went. */
export type LeftDialog = 'retest' | 'test' | 'gone'

/**
 * Leaves a dialog to a raw test's own listener for the grace, then answers it as Retest answers a dialog nothing waited
 * for: dismissed, or a `beforeunload` accepted. Says who answered it: Playwright refuses a second answer to a dialog, so a
 * refusal means the test answered it first.
 */
export async function answerWhenLeft(dialog: Dialog, graceMs: number): Promise<LeftDialog> {
  await sleep(graceMs)
  const type = dialog.type()
  try {
    if (type === 'beforeunload') await dialog.accept()
    else await dialog.dismiss()
    return 'retest'
  } catch (error) {
    return answeredAlready(error) ? 'test' : 'gone'
  }
}

/**
 * A dialog's kind as Retest names it; a kind this release does not know is an alert.
 *
 * @example dialogKind(dialog) // 'confirm'
 */
export function dialogKind(dialog: Dialog): DialogType {
  const type = dialog.type()
  return isDialogType(type) ? type : 'alert'
}

// Playwright 1.65.1 refuses a second answer with "Cannot accept dialog which is already handled!" or its dismiss twin.
function answeredAlready(error: unknown): boolean {
  return /already handled/.test(errorMessage(error))
}

/** What sharing a browser needs: Retest's connection to it, its type and engine, and its log. */
export type RawShareParts = {
  readonly browser: Browser
  readonly type: BrowserType
  readonly engine: WebEngine
  readonly state: RawState
}

/**
 * The share of one browser launched for a raw test alone. Shared at most once; every later ask gives the same endpoint.
 * Closing it ends Retest's own connection to the share; the browser ends with its close, and Playwright removes the
 * socket then.
 */
export class RawShare {
  readonly #parts: RawShareParts
  #sharing: Promise<SharedEndpoint> | undefined
  #observer: Browser | undefined

  constructor(parts: RawShareParts) {
    this.#parts = parts
  }

  /** Shares the browser within `timeoutMs`, once, and says where the test's process joins it. */
  share(timeoutMs: number): Promise<SharedEndpoint> {
    this.#sharing ??= this.#share(timeoutMs)
    return this.#sharing
  }

  /** Ends Retest's own connection to the share. */
  async close(): Promise<void> {
    const observer = this.#observer
    this.#observer = undefined
    if (observer !== undefined) await observer.close().catch(() => undefined)
  }

  async #share(timeoutMs: number): Promise<SharedEndpoint> {
    const { browser, type, engine, state } = this.#parts
    const deadline = performance.now() + timeoutMs
    const endpoint = await bindPrivately(browser)
    const forgotten = forgetDescriptor(endpoint)
    if (!forgotten) state.note('Retest found no file of the shared browser to remove in Playwright\'s folder of bound browsers; the browser started with no secret in its environment.')
    // Retest's own connection hears every context the test opens before the test can open one (condition 5). The bind may
    // have waited for other tests' launches, so what follows has a second of its own at least.
    const observer = await type.connect(endpoint, { timeout: Math.max(shareStepMs, deadline - performance.now()) })
    this.#observer = observer
    const ownContexts = new Set(observer.contexts())
    observer.on('context', (context) => {
      if (!ownContexts.has(context)) watchContext(context, state)
    })
    // From here the test's own typing through Playwright goes on in every document of Retest's contexts, the open ones and
    // those opened later, and the page's dialogs and windows are the test's to answer too. Until now the guard stopped
    // typing nothing armed, so a raw test that never calls page.raw() loses nothing of R7.
    for (const context of browser.contexts()) {
      const { unanswered } = await letStraysPass(context, Math.max(shareStepMs, deadline - performance.now()))
      for (const address of unanswered) state.note(`The document at ${address} did not answer Retest's guard; typing there that nothing of Retest's armed is still stopped.`)
    }
    state.shared = true
    state.note(`Retest shared the browser with the test's process for raw Playwright access.`)
    return { endpoint, engine }
  }
}

// A context the test opened itself: its pages are no page of Retest's, so nothing of them is recorded, but a dialog
// nobody answers is answered, so it never holds a page, and each page and dialog leaves a line in the browser's log.
function watchContext(context: BrowserContext, state: RawState): void {
  state.note('The test opened a browser context of its own; Retest records nothing of its pages but this log.')
  context.on('page', () => state.note('The test opened a page in its own context.'))
  context.on('dialog', (dialog: Dialog) => {
    const kind = dialogKind(dialog)
    void answerWhenLeft(dialog, state.graceMs).then((answered) => {
      if (answered === 'retest') state.note(`A page in the test's own context showed ${article(kind)} ${kind} dialog nobody answered; Retest dismissed it.`)
    })
  })
}

/**
 * The folders Playwright 1.65.1 puts a bound browser's socket in on Linux and macOS, in the order it tries them, read as
 * its `makeSocketPath` reads them: PWTEST_SOCKETS_DIR alone when it is set; else XDG_RUNTIME_DIR's when that is an
 * absolute path, and the temporary folder's should that fail. Windows has none: its pipe needs no folder.
 *
 * @example socketFolders({ USER: 'ada' }, 'linux', '/tmp') // ['/tmp/pw-<the first 8 of sha1("ada")>/browser']
 */
export function socketFolders(environment: Readonly<Record<string, string | undefined>>, platform: NodeJS.Platform, temporary: string): string[] {
  if (platform === 'win32') return []
  const named = nonEmpty(environment['PWTEST_SOCKETS_DIR'])
  if (named !== undefined) return [join(named, 'browser')]
  const user = nonEmpty(environment['USERNAME']) ?? nonEmpty(environment['USER']) ?? 'default'
  const fallback = join(temporary, `pw-${createHash('sha1').update(user).digest('hex').slice(0, 8)}`, 'browser')
  const runtime = nonEmpty(environment['XDG_RUNTIME_DIR'])
  if (runtime !== undefined && isAbsolute(runtime)) return [join(runtime, 'playwright', 'browser'), fallback]
  return [fallback]
}

// Playwright refuses a socket path longer than 103 bytes, after trying the socket's shortest name: the first 14
// characters of the browser's id and ".sock", after a separator.
const socketPathMax = 103
const shortestSocketName = 20

/** The folder a bind will put its socket in, made and checked, or why Retest does not bind. */
export type SocketFolder = { readonly ok: true; readonly folder: string | undefined } | { readonly ok: false; readonly problem: string }

/**
 * Makes the folder Playwright will put the socket in, as Playwright would, from the first of `folders` it can, each
 * missing folder 700, and checks that only this user can open it and that no other user can change a folder above it.
 * An own folder that others can open is closed to them. Says why not, if not. Undefined on Windows.
 *
 * @example prepareSocketFolder(socketFolders(process.env, process.platform, tmpdir())) // { ok: true, folder: '/tmp/pw-…/browser' }
 */
export function prepareSocketFolder(folders: readonly string[]): SocketFolder {
  const last = folders.length - 1
  for (const [index, folder] of folders.entries()) {
    // Playwright tries the next folder when it cannot use this one; Retest does the same.
    const tooLong = Buffer.byteLength(folder) + shortestSocketName > socketPathMax
    if (tooLong && index < last) continue
    if (tooLong) return { ok: false, problem: `the folder ${folder} is too long for a socket's path` }
    const made = makeFolder(folder)
    if (made !== undefined && index < last) continue
    if (made !== undefined) return { ok: false, problem: made }
    const problem = privacyProblem(folder)
    return problem === undefined ? { ok: true, folder } : { ok: false, problem }
  }
  return { ok: true, folder: undefined }
}

// Makes each missing folder of `folder`, from the nearest that exists, 700. Says why it could not.
function makeFolder(folder: string): string | undefined {
  const missing: string[] = []
  for (let at = folder; !exists(at); at = dirname(at)) {
    if (dirname(at) === at) break
    missing.unshift(at)
  }
  for (const each of missing) {
    try {
      mkdirSync(each, { mode: 0o700 })
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') return `Retest could not make the folder ${folder} for the browser's socket: ${errorMessage(error)}`
    }
  }
  return undefined
}

function exists(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

// Only this user may open the socket's folder, and nobody else may change a folder above it: each is root's or this
// user's, and no other user may write in it unless its sticky bit keeps them from moving what others own.
function privacyProblem(folder: string): string | undefined {
  try {
    return ownersProblem(folder, process.getuid?.())
  } catch (error) {
    return `Retest could not check ${folder}, where the browser's socket would lie: ${errorMessage(error)}`
  }
}

function ownersProblem(folder: string, me: number | undefined): string | undefined {
  const stat = lstatSync(folder)
  if (stat.isSymbolicLink() || !stat.isDirectory()) return `${folder}, where the browser's socket would lie, is not a folder but a link or a file`
  if (me !== undefined && stat.uid !== me) return `${folder}, where the browser's socket would lie, belongs to another user`
  if ((stat.mode & 0o077) !== 0) chmodSync(folder, 0o700)
  if ((lstatSync(folder).mode & 0o077) !== 0) return `other users can open ${folder}, where the browser's socket would lie`
  for (let above = realpathSync(dirname(folder)); ; above = dirname(above)) {
    const holder = lstatSync(above)
    const owned = me === undefined || holder.uid === 0 || holder.uid === me
    const writable = (holder.mode & 0o022) !== 0 && (holder.mode & 0o1000) === 0
    if (!owned || writable) return `another user can change ${above}, which holds the folder of the browser's socket`
    if (dirname(above) === above) return undefined
  }
}

/**
 * Binds the browser for the test's process to join, and says where. Playwright reads where the socket goes from this
 * process's environment and from `os.tmpdir()` as it binds. Retest changes neither: it binds while no launch points
 * `os.tmpdir()` at a launch's folder (lane B10's `launchingInto`), having made and checked the folder Playwright will
 * use first, and binds nothing when another user could reach the socket.
 */
export async function bindPrivately(browser: Pick<Browser, 'bind'>, folders: () => string[] = () => socketFolders(process.env, process.platform, tmpdir())): Promise<string> {
  const bound = await outsideLaunches(async (): Promise<{ ok: true; endpoint: string } | { ok: false; problem: string }> => {
    const prepared = prepareSocketFolder(folders())
    if (!prepared.ok) return { ok: false, problem: `Retest shared nothing: ${prepared.problem}. Set XDG_RUNTIME_DIR to a short folder only you can open.` }
    try {
      return { ok: true, endpoint: (await browser.bind('retest-raw')).endpoint }
    } catch (error) {
      return { ok: false, problem: `Playwright did not share the browser: ${playwrightErrorText(error)}` }
    }
  })
  if (!bound.ok) throw new Error(bound.problem)
  return bound.endpoint
}

/**
 * Removes the file `bind` writes so other programs of the user can find the browser, which names the endpoint and holds
 * the browser's launch options (probe A5, condition 4). Its place is Playwright's, not public: the folder `b` of
 * Playwright's own under the user's cache, unless PWTEST_SERVER_REGISTRY names another, and the file whose endpoint is
 * this one. Says whether it found it.
 */
export function forgetDescriptor(endpoint: string, environment: Readonly<Record<string, string | undefined>> = process.env, platform: NodeJS.Platform = process.platform): boolean {
  const folder = descriptorFolder(environment, platform)
  let names: string[]
  try {
    names = readdirSync(folder)
  } catch {
    return false
  }
  for (const name of names) {
    const file = join(folder, name)
    if (!namesEndpoint(file, endpoint)) continue
    unlinkSync(file)
    return true
  }
  return false
}

/**
 * The folder Playwright 1.65.1 writes the file of a bound browser into, read from its `serverRegistry`.
 *
 * @example descriptorFolder({ XDG_CACHE_HOME: '/cache' }, 'linux') // '/cache/ms-playwright/b'
 */
export function descriptorFolder(environment: Readonly<Record<string, string | undefined>>, platform: NodeJS.Platform): string {
  const named = environment['PWTEST_SERVER_REGISTRY']
  if (named !== undefined && named !== '') return named
  return join(cacheFolder(environment, platform), 'ms-playwright', 'b')
}

function cacheFolder(environment: Readonly<Record<string, string | undefined>>, platform: NodeJS.Platform): string {
  if (platform === 'linux') return nonEmpty(environment['XDG_CACHE_HOME']) ?? join(homedir(), '.cache')
  if (platform === 'darwin') return join(homedir(), 'Library', 'Caches')
  return nonEmpty(environment['LOCALAPPDATA']) ?? join(homedir(), 'AppData', 'Local')
}

function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value === '' ? undefined : value
}

// A descriptor is JSON with the endpoint at its top; a file that is not one, or names another, is left alone.
function namesEndpoint(file: string, endpoint: string): boolean {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
    return typeof parsed === 'object' && parsed !== null && Reflect.get(parsed, 'endpoint') === endpoint
  } catch {
    return false
  }
}

function article(word: string): string {
  return /^[aeiou]/.test(word) ? 'an' : 'a'
}

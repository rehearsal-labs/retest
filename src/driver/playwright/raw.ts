import type { WebEngine } from '../../browser/contract.ts'
import type { DialogType } from '../../protocol/dialogs.ts'
import type { Browser, BrowserContext, BrowserType, Dialog } from './library.ts'
import { mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { isDialogType } from '../../protocol/dialogs.ts'
import { errorMessage } from '../../protocol/failures.ts'
import { playwrightErrorText } from './errors.ts'

// Lane D9, raw Playwright access on the driver, by the route probe A5 measured on Chromium, Firefox and WebKit, on Linux,
// macOS and Windows (D31): a browser launched for one raw test alone is bound with `browser.bind()` in Retest's process,
// and the test's process joins it with `connect()`. The probe's eight conditions, and where each is held:
//
// 1. One browser for each raw test, and nothing else in it: the runner launches it for that test (BrowserPool.ensureOwn),
//    one per app, and only such a browser can be shared (`shareable` at its launch).
// 2. No secret in its launch environment or arguments: it starts with the environment every browser gets, each variable
//    a secret or a judge reads left out (`browserEnvironment`), and with no argument; the runner refuses a target that
//    hands its pages a secret, and types no secret in the test.
// 3. On Linux and macOS, XDG_RUNTIME_DIR names a folder of Retest's own, 700 and short, around the bind alone, so the
//    socket lies where no other user can reach or move it (`privateFolder`, `bindPrivately`).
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
 * Closing it ends Retest's own connection to the share and removes the private folder; the browser ends with its close.
 */
export class RawShare {
  readonly #parts: RawShareParts
  #sharing: Promise<SharedEndpoint> | undefined
  #observer: Browser | undefined
  #folder: string | undefined

  constructor(parts: RawShareParts) {
    this.#parts = parts
  }

  /** Shares the browser within `timeoutMs`, once, and says where the test's process joins it. */
  share(timeoutMs: number): Promise<SharedEndpoint> {
    this.#sharing ??= this.#share(timeoutMs)
    return this.#sharing
  }

  /** Ends Retest's own connection to the share and removes the folder the socket lay in. */
  async close(): Promise<void> {
    const observer = this.#observer
    this.#observer = undefined
    if (observer !== undefined) await observer.close().catch(() => undefined)
    const folder = this.#folder
    this.#folder = undefined
    if (folder !== undefined) rmSync(folder, { recursive: true, force: true })
  }

  async #share(timeoutMs: number): Promise<SharedEndpoint> {
    const { browser, type, engine, state } = this.#parts
    const deadline = performance.now() + timeoutMs
    const folder = privateFolder()
    this.#folder = folder
    const { endpoint } = await bindPrivately(browser, folder)
    const forgotten = forgetDescriptor(endpoint)
    if (!forgotten) state.note('Retest found no file of the shared browser to remove in Playwright\'s folder of bound browsers; the browser started with no secret in its environment.')
    // Retest's own connection hears every context the test opens before the test can open one (condition 5).
    const observer = await type.connect(endpoint, { timeout: Math.max(1, deadline - performance.now()) })
    this.#observer = observer
    const ownContexts = new Set(observer.contexts())
    observer.on('context', (context) => {
      if (!ownContexts.has(context)) watchContext(context, state)
    })
    // From here the page's dialogs and windows are the test's to answer too.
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
 * A folder of Retest's own for the socket, readable by this user alone: 700 on Linux and macOS, as `mkdtemp` makes it,
 * under /tmp so the socket's path stays under the 104 bytes macOS allows. Windows needs none: its pipe refuses other
 * users (probe A5, question 1).
 */
function privateFolder(): string | undefined {
  if (process.platform === 'win32') return undefined
  return mkdtempSync(join('/tmp', 'rr-'))
}

// Playwright places the socket in XDG_RUNTIME_DIR when it is set; it reads the variable as it binds, in this process,
// where its browser server runs. Binds are taken one at a time, and the variable is put back as soon as the bind has
// answered, so no other bind or launch reads the folder.
let binding: Promise<unknown> = Promise.resolve()

async function bindPrivately(browser: Browser, folder: string | undefined): Promise<{ endpoint: string }> {
  const turn = binding.then(async () => {
    const before = process.env['XDG_RUNTIME_DIR']
    if (folder !== undefined) process.env['XDG_RUNTIME_DIR'] = folder
    try {
      return await browser.bind('retest-raw')
    } finally {
      if (before === undefined) delete process.env['XDG_RUNTIME_DIR']
      else process.env['XDG_RUNTIME_DIR'] = before
    }
  })
  binding = turn.catch(() => undefined)
  try {
    return await turn
  } catch (error) {
    throw new Error(`Playwright did not share the browser: ${playwrightErrorText(error)}`, { cause: error })
  }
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

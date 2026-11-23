import type { CaughtChooser, ChooserArm, DownloadEnd, PageDownload, ResolvedInputFiles } from '../contract.ts'
import type { CommandResult } from '../../protocol/commands.ts'
import type { FileRecord } from '../../protocol/files.ts'
import type { Call } from './call.ts'
import type { Download, ElementHandle, FileChooser, Playwright } from './library.ts'
import type { RawState } from './raw.ts'
import { randomBytes, randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { join } from 'node:path'
import { BrowserError } from '../browser-error.ts'
import { LaunchError } from '../contract.ts'
import { oneFileOnly, pickerBefore, pickerDuring } from '../file-chooser.ts'
import { errorMessage } from '../../protocol/failures.ts'
import { parse, s } from '../../protocol/schema.ts'
import { isElementGone } from './errors.ts'
import { checkSelector, ownPart } from './joined-selector.ts'
import { loadPlaywright } from './library.ts'

// File pickers and downloads on the Playwright driver, on Chromium, Firefox and WebKit alike (R8). Playwright catches a
// file picker only while something listens for it, and lets the click that opened one pass; Retest listens from the
// moment the page exists, so every picker is caught and never shown. The one a test armed for goes to it. Any other is
// closed unanswered, as a person closing it would, and fails the action that opened it, or, when it opened after that
// action answered, the next action, before that one sends anything.
//
// The files a picker's input takes, and what it holds once the page's own listeners have run, are read in Playwright's
// own world of the input's frame, through a finder of Retest's, never in the page's world, where the page's scripts could
// say anything about its files.
//
// A download is saved into the page's downloads folder under a name of Retest's, and the runner then names it after the
// name the page suggested, reads it for secrets and withholds it when one is there. Playwright's own copy is removed as
// soon as Retest has its own.

/** The name of Retest's finder that reads a file input's files in Playwright's own world, made once per process. */
const filesEngine = `retest-files-${randomBytes(8).toString('hex')}`

/** The name of the files finder in this process. */
export const filesEngineName: string = filesEngine

// The finder's source, run in Playwright's own world of each document. `listen:<id>` starts hearing the input's next
// `change` on its window, before the page's own listeners on the input run, since a page often clears an input it has
// read; `read:<id>` stops, and gives the files that change carried, or null when none came, the files the input holds
// now, and whether it is still in its document. An answer is the text of an element the finder makes and never puts in
// the document, which no script of the page can reach, and an id asked again gives its first answer, since Playwright
// may ask a finder twice for one query.
const filesEngineSource = String.raw`(() => {
  const listening = new WeakMap()
  const answers = new Map()
  const describe = (list) => Array.from(list || [], (file) => ({ name: file.name, size: file.size, type: file.type }))
  const run = (root, body) => {
    const [verb, id] = body.split(':')
    if (answers.has(body)) return answers.get(body)
    const view = root.ownerDocument.defaultView
    let value
    if (verb === 'listen') {
      const previous = listening.get(root)
      if (previous !== undefined) view.removeEventListener('change', previous.listener, true)
      const entry = { heard: null, listener: (event) => { if (event.target === root) entry.heard = describe(root.files) } }
      listening.set(root, entry)
      view.addEventListener('change', entry.listener, true)
      value = { connected: root.isConnected, input: root.localName === 'input' && root.type === 'file' }
    } else if (verb === 'read') {
      const entry = listening.get(root)
      listening.delete(root)
      if (entry !== undefined) view.removeEventListener('change', entry.listener, true)
      value = { heard: entry === undefined ? null : entry.heard, held: describe(root.files), connected: root.isConnected }
    } else {
      return []
    }
    const node = root.ownerDocument.createElement('div')
    node.textContent = JSON.stringify({ id, value })
    const answer = [node]
    answers.set(body, answer)
    if (answers.size > 64) answers.delete(answers.keys().next().value)
    return answer
  }
  return { query: (root, body) => run(root, body)[0] || null, queryAll: (root, body) => run(root, body) }
})()`

let registering: Promise<void> | undefined

// The finder is the library's, so it is registered once per process, for every context of every browser.
function filesFinder(library: Playwright): Promise<void> {
  registering ??= library.selectors.register(filesEngine, filesEngineSource, { contentScript: true }).catch((error: unknown) => {
    registering = undefined
    throw error
  })
  return registering
}

/**
 * Registers Retest's finder of a file input's files before any browser starts. Playwright gives a document the finders
 * registered when its own world in that document is made, so one registered later is missing from every document a
 * query reached before.
 */
export async function registerFilesFinder(): Promise<void> {
  const library = await loadPlaywright()
  try {
    await filesFinder(library)
  } catch (error) {
    throw new LaunchError(`Retest could not give Playwright its finder of a file input's files: ${errorMessage(error)}`, { cause: error })
  }
}

const fileSchema = s.object({ name: s.string(), size: s.number({ integer: true, min: 0 }), type: s.string() })
const listenedSchema = s.object({ id: s.string(), value: s.object({ connected: s.boolean(), input: s.boolean() }) })
const readSchema = s.object({ id: s.string(), value: s.object({ heard: s.nullable(s.array(fileSchema)), held: s.array(fileSchema), connected: s.boolean() }) })

let asked = 0

/**
 * The files finder's one part, sent alone as an element handle's query: the verb and the number of the ask.
 *
 * @example filesPart('read', 3) // 'retest-files-3f9c…=read:3'
 */
export function filesPart(verb: 'listen' | 'read', asked: number): string {
  return ownPart(filesEngine, `${verb}:${asked}`)
}

// Asks Retest's finder about the input `handle` names, in Playwright's own world of its frame, and reads its answer.
async function askInput(handle: ElementHandle, verb: 'listen' | 'read', call: Call): Promise<unknown> {
  await call.within(filesFinder(await loadPlaywright()))
  asked += 1
  const selector = filesPart(verb, asked)
  checkSelector(selector, [filesEngine])
  const answer = await call.within(handle.$(selector))
  if (answer === null) return undefined
  try {
    const text = await call.within(answer.textContent())
    return text === null ? undefined : JSON.parse(text)
  } finally {
    answer.dispose().catch(() => undefined)
  }
}

/** The file pickers of one page: every one it opens is caught, and goes to an arm or is closed unanswered. */
export class PageFileChoosers {
  readonly #caught = new Map<string, FileChooser>()
  #arm: PromiseWithResolvers<CaughtChooser> | undefined
  #count = 0
  // Pickers nobody armed for, closed and not yet told of by a command.
  #unexpected = 0
  #lostReason: string | undefined
  // Lane D9: how the page's browser stands with raw access, when it was launched for one raw test alone.
  readonly #raw: RawState | undefined

  constructor(raw?: RawState) {
    this.#raw = raw
  }

  /**
   * A file picker the page opened: handed to the arm that waits for one, or closed unanswered and counted. Once a raw
   * test holds the page, one nothing of Retest's armed for is the test's own to take, and is only noted (lane D9).
   */
  opened(chooser: FileChooser): void {
    const arm = this.#arm
    if (arm === undefined && this.#raw?.shared === true) {
      this.#raw.note('The page opened a file picker nothing of Retest\'s waited for; the test has raw Playwright access, so Retest left it to the test.')
      return
    }
    if (arm === undefined) {
      this.#unexpected += 1
      return
    }
    this.#arm = undefined
    this.#count += 1
    const id = `chooser-${this.#count}`
    this.#caught.set(id, chooser)
    arm.resolve({ id, multiple: chooser.isMultiple() })
  }

  /**
   * Arms the page for the next file picker it opens. A page holds one arm at a time: arming again while one waits fails
   * the new arm at once, and leaves the first as it was.
   */
  armFileChooser(): ChooserArm {
    const arm = Promise.withResolvers<CaughtChooser>()
    // A refused arm's promise is read only by the caller, which may give up on it first.
    arm.promise.catch(() => undefined)
    if (this.#lostReason !== undefined) {
      arm.reject(new BrowserError({ class: 'session_lost', message: `The page went away before it opened a file picker: ${this.#lostReason}.` }))
      return { opened: arm.promise, release: () => undefined }
    }
    if (this.#arm !== undefined) {
      arm.reject(new BrowserError({ class: 'usage', message: 'page.fileChooser() is already waiting for a file picker on this page. Await it before you wait for the next.' }))
      return { opened: arm.promise, release: () => undefined }
    }
    this.#arm = arm
    return {
      opened: arm.promise,
      release: () => {
        if (this.#arm === arm) this.#arm = undefined
      },
    }
  }

  /**
   * Runs one of the page's commands, and fails an action during which the page opened a picker nobody armed for, or one
   * that comes after such a picker opened since the last action ended, before anything is sent. A look is run as it is:
   * it sends no input, so it opens no picker.
   */
  async around(action: boolean, described: string, run: () => Promise<CommandResult>): Promise<CommandResult> {
    if (!action) return run()
    if (this.#take() > 0) return { ok: false, failure: pickerBefore(described) }
    const result = await run()
    return this.#take() > 0 && result.ok ? { ok: false, failure: pickerDuring(described) } : result
  }

  /** Gives the input of a picker this page caught the files, then reads back what it took and what it holds. */
  async setFiles(command: Extract<ResolvedInputFiles, { kind: 'setChooserFiles' }>, call: Call): Promise<CommandResult> {
    const described = 'give the file picker files'
    const chooser = this.#caught.get(command.chooser)
    if (chooser === undefined) return { ok: false, failure: { class: 'usage', message: `Could not ${described}: it is not a picker this page caught, so Retest gave it nothing.`, details: { inputSent: false } } }
    if (command.paths.length > 1 && !chooser.isMultiple()) return { ok: false, failure: oneFileOnly(described, command.paths.length) }
    const input = chooser.element()
    // An input whose document the page left answers no question at all: it is as gone as one the page removed.
    const asked = await askInput(input, 'listen', call).then((answer) => ({ answer }), (error: unknown) => {
      if (isElementGone(error)) return undefined
      throw error
    })
    const listened = asked === undefined ? undefined : parse(listenedSchema, asked.answer)
    if (listened === undefined || !listened.ok || !listened.value.value.connected || !listened.value.value.input) {
      const message = `Could not ${described}: the input it opened for is gone from the page, so Retest gave it nothing.`
      return { ok: false, failure: { class: 'not_actionable', message, details: { inputSent: false } } }
    }
    await call.handOver((limits) => chooser.setFiles([...command.paths], { timeout: limits.timeout }))
    const read = parse(readSchema, await askInput(input, 'read', call))
    if (!read.ok) {
      const message = `Retest gave the file picker its files, and could not read back what the input took.`
      return { ok: false, failure: { class: 'outcome_unknown', message, details: { inputSent: true } } }
    }
    return filesTaken(command, read.value.value.heard, read.value.value.held)
  }

  /** The page went away: an arm fails with the reason. */
  lost(reason: string): void {
    this.#lostReason ??= reason
    this.#arm?.reject(new BrowserError({ class: 'session_lost', message: `The page went away before it opened a file picker: ${reason}.` }))
    this.#arm = undefined
  }

  /**
   * How many file pickers the page opened that nobody waited for since an action last took them, each closed
   * unanswered, and takes them, so the next action does not fail for them too. The runner asks once as a test's body
   * ends, for pickers opened after its last action (R8, finding 5 of the phase B review).
   */
  takeUnexpected(): number {
    return this.#take()
  }

  #take(): number {
    const count = this.#unexpected
    this.#unexpected = 0
    return count
  }
}

type ReadFile = { readonly name: string; readonly size: number; readonly type: string }

/**
 * What an input took and holds, as a command's answer: `files` are those its `change` carried, as the browser named,
 * sized and typed each, or those it holds when no change came; `kept` what it holds once the page's listeners ran, when
 * that differs. A type the test named that the browser did not give fails, since the page reads the browser's.
 *
 * @example filesTaken(command, [{ name: 'a.pdf', size: 3, type: 'application/pdf' }], []).ok // true
 */
export function filesTaken(command: ResolvedInputFiles, heard: readonly ReadFile[] | null, held: readonly ReadFile[]): CommandResult {
  const given = (heard ?? held).map(fileRecord)
  const after = held.map(fileRecord)
  const kept = JSON.stringify(after) === JSON.stringify(given) ? {} : { kept: after }
  const typed = command.mimeTypes.findIndex((type, index) => type !== null && given[index] !== undefined && given[index].type !== type)
  const wrong = given[typed]
  if (wrong !== undefined) {
    const named = wrong.type === undefined ? 'no type' : `the type ${wrong.type}`
    const message = `The browser gave ${wrong.name} ${named}, not ${command.mimeTypes[typed] ?? ''}: it types a file by the end of its name. Name the file so its type comes out as asked.`
    return { ok: false, failure: { class: 'usage', message, details: { inputSent: true } } }
  }
  return { ok: true, kind: command.kind, files: given, ...kept }
}

function fileRecord({ name, size, type }: ReadFile): FileRecord {
  return type === '' ? { name, size } : { name, size, type }
}

/**
 * A download as the runner holds it: saved, once the browser has it whole, into `folder` under a name of Retest's, with
 * Playwright's own copy removed; or stopped, with the browser's words for why when they say more than that it stopped.
 * `startedIn` is `popup` for one a page this page opened began. Playwright tells no progress, so none is given.
 */
export function pageDownload(download: Download, folder: string, startedIn: 'popup' | undefined): PageDownload {
  const guid = randomUUID()
  const ended = endOf(download, join(folder, guid))
  return { guid, url: download.url(), suggestedFilename: download.suggestedFilename(), ...(startedIn === undefined ? {} : { startedIn }), ended, progress: () => undefined }
}

async function endOf(download: Download, path: string): Promise<DownloadEnd> {
  let failure: string | null
  try {
    failure = await download.failure()
  } catch (error) {
    return stopped(error instanceof Error ? error.message : String(error))
  }
  if (failure !== null) return stopped(failure)
  try {
    await download.saveAs(path)
    const { size } = statSync(path)
    return { state: 'completed', filePath: path, receivedBytes: size, totalBytes: size }
  } catch (error) {
    return stopped(error instanceof Error ? error.message : String(error))
  } finally {
    download.delete().catch(() => undefined)
  }
}

// Playwright says a download it stopped was "canceled", which names no reason; the browser's own words say more.
function stopped(reason: string): DownloadEnd {
  const said = (reason.split('\n')[0] ?? '').trim()
  return said === '' || /^cancel+ed$/i.test(said) ? { state: 'canceled' } : { state: 'canceled', reason: said }
}

import type { ResolvedInputFiles } from '../../browser/contract.ts'
import type { CommandResult } from '../../protocol/commands.ts'
import type { Failure } from '../../protocol/failures.ts'
import type { FileRecord } from '../../protocol/files.ts'
import type { Call } from './call.ts'
import type { PageSession } from './session.ts'
import { describeLocator } from '../../protocol/locator.ts'
import { s } from '../../protocol/schema.ts'
import { afterInputAnswered, deliverUnguarded, endWatch, findOne, nextPause, pinnedGone, readAnswered, readOrNothing, startWatch, thrownFailure } from './actions.ts'
import { notReady } from './actions-failures.ts'

// Files given to a file input, through Playwright's `setInputFiles`, so the page hears the browser's own `input` and
// `change` (R7). The parent has checked every path and written each file given as bytes to the run's uploads folder,
// so the input is always given paths (C-029). The input, or the control of the label the locator finds, must be an
// enabled `<input type="file">`, and Retest waits for it to be enabled; a hidden one takes files, as a person's styled
// upload button gives them to it. An empty list clears the input by script, as Playwright does: R7's second named
// exception. What the input's `change` carried, and what it kept once the page's listeners ran, come back as the
// browser read them.

const fileSchema = s.object({ name: s.string(), size: s.number({ integer: true, min: 0 }), type: s.optional(s.string()) })
const filesSchema = s.union([
  s.object({ status: s.literal('ok'), multiple: s.boolean(), enabled: s.boolean(), files: s.array(fileSchema) }),
  s.object({ status: s.literal('unsupported'), element: s.string() }),
])

/** `setInputFiles`: the files at `paths` given to the input, in place of those it held. */
export async function setInputFiles(session: PageSession, command: Extract<ResolvedInputFiles, { kind: 'setInputFiles' }>, call: Call): Promise<CommandResult> {
  const action = `set the files of ${describeLocator(command.locator)}`
  const found = await findOne(session, command.locator, call)
  if (!found.ok) return found
  // Whether the input read last was there, and enabled; a read the time cut short keeps the one before it.
  let seen: 'attached' | 'enabled' = 'attached'
  for (let attempt = 0; ; attempt += 1) {
    const finalRead = call.deadline.reached
    const read = await readOrNothing(found.locator, { read: 'files' }, filesSchema, call)
    // A pinned input the read no longer finds at its place may have been moved or replaced: the wait ends at once.
    const gone = read === undefined ? await pinnedGone(session, command.locator, call) : undefined
    if (gone !== undefined) return { ok: false, failure: gone }
    if (read?.status === 'ok') seen = 'enabled'
    if (read?.status === 'unsupported') {
      return {
        ok: false,
        failure: {
          class: 'not_actionable',
          message: `Could not ${action}: it is ${read.element}, and setInputFiles() gives files to an <input type="file">. For a button that opens a file picker, use page.fileChooser().`,
          details: { element: read.element, inputSent: false },
        },
      }
    }
    if (read !== undefined && !read.multiple && command.paths.length > 1) {
      return {
        ok: false,
        failure: { class: 'usage', message: `Could not ${action}: it takes one file, and it was given ${command.paths.length}. Pass one file, or add the multiple attribute to the input.`, details: { inputSent: false } },
      }
    }
    if (read?.enabled === true) break
    if (finalRead) return { ok: false, failure: notReady(action, seen, null, call.deadline.budgetMs) }
    await call.pause(nextPause(attempt))
  }
  const watch = await startWatch(found.locator, call)
  const sent = await deliverUnguarded(session, call, 'setInputFiles', (limits) => found.locator.setInputFiles([...command.paths], limits))
  const heard = await endWatch(session, watch)
  if (!sent.ok) return { ok: false, failure: await thrownFailure(session, call, sent.error, action, undefined) }
  // When the watch heard no change, the input alone tells what it took, so it is read again until it answers, within
  // the call's time, as the read before the call is: a page busy as the files arrive, as one a browser just started
  // draws, answers a first read late. A heard change already says it, and its input may be gone, so that is read once.
  const read = heard.changes.length === 0 ? readAnswered : readOrNothing
  // Read from the input the files went to while it is there, else through the test's own locator (`afterInput`); while
  // the page does not answer whether it is there, it is asked again within the time, and one that never answers is read
  // from its place alone, never another input.
  const at = await afterInputAnswered(session, command.locator, found.locator, call)
  const now = await read('locator' in at ? at.locator : found.locator, { read: 'files' }, filesSchema, call)
  const held = now?.status === 'ok' ? now.files : undefined
  const carried = heard.changes.at(-1) ?? held
  if (carried === undefined) return { ok: true, kind: 'setInputFiles', page: found.page }
  const files = carried.map(record)
  const mismatch = typeMismatch(files, command.mimeTypes)
  if (mismatch !== undefined) return { ok: false, failure: mismatch }
  const kept = held === undefined || sameFiles(held, files) ? {} : { kept: held.map(record) }
  return { ok: true, kind: 'setInputFiles', files, ...kept, page: found.page }
}

function record(file: { readonly name: string; readonly size: number; readonly type?: string }): FileRecord {
  return file.type === undefined ? { name: file.name, size: file.size } : { name: file.name, size: file.size, type: file.type }
}

function sameFiles(first: readonly FileRecord[], second: readonly FileRecord[]): boolean {
  return (
    first.length === second.length &&
    first.every((file, index) => {
      const other = second[index]
      return other !== undefined && file.name === other.name && file.size === other.size && file.type === other.type
    })
  )
}

// A file the test gave as bytes with a type of its own must come out of the browser with that type, which the browser
// gives by the end of the file's name.
function typeMismatch(files: readonly FileRecord[], mimeTypes: readonly (string | null)[]): Failure | undefined {
  for (const [index, wanted] of mimeTypes.entries()) {
    const file = files[index]
    if (wanted === null || file === undefined) continue
    const given = file.type ?? ''
    if (given === wanted) continue
    return {
      class: 'usage',
      message: `The browser gave ${file.name} the type ${given === '' ? 'none' : given}, not ${wanted}: it types a file by the end of its name. Name the file so its type comes out as asked.`,
      details: { inputSent: true },
    }
  }
  return undefined
}

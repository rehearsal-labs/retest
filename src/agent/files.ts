import type { Failure } from '../protocol/failures.ts'
import type { InputFileRecord } from '../protocol/files.ts'
import { statSync } from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import { failure } from '../protocol/failures.ts'
import { describeValue, isPlainObject } from '../protocol/schema.ts'

// The files an agent session gives a file input, or the file picker a click opens. A session takes absolute paths only.
// Its calls then carry no file's bytes, so nothing a session, `retest session` or `retest mcp` answers can hold them,
// and a session keeps no folder of its own to write a file given by content to. An agent that holds bytes writes them
// to a file first.

/** The files an agent named, as a page command carries them, and whether it named them as a list; or why not. */
export type SessionFiles = { readonly ok: true; readonly files: InputFileRecord[]; readonly list: boolean } | { readonly ok: false; readonly failure: Failure }

/**
 * Reads the files an agent gave `method`: an absolute path, or a list of them. A file given by its content is refused by
 * name, and anything else as usage.
 *
 * @example readSessionFiles(['/tmp/report.pdf'], 'setInputFiles') // { ok: true, files: [{ path: '/tmp/report.pdf', folder: '/tmp' }], list: true }
 */
export function readSessionFiles(value: unknown, method: string): SessionFiles {
  const list = Array.isArray(value)
  const given: readonly unknown[] = Array.isArray(value) ? value : [value]
  const files: InputFileRecord[] = []
  for (const file of given) {
    if (typeof file === 'string' && file !== '' && isAbsolute(file)) {
      files.push({ path: file, folder: dirname(file) })
      continue
    }
    if (isPlainObject(file) && ('buffer' in file || 'base64' in file || 'name' in file)) {
      const message = `${method}() in an agent session takes files by absolute path only, so Retest gave none. Write the file to disk and give its path.`
      return { ok: false, failure: { ...failure('unsupported', message), details: { refused: 'file-content' } } }
    }
    return { ok: false, failure: failure('usage', `${method}() in an agent session takes an absolute path to a file, or a list of them, received ${describeValue(file)}.`) }
  }
  return { ok: true, files, list }
}

/**
 * The paths a page takes for `files`, each one a file that is there, as a test's are checked; or why one is not. A
 * folder is refused, as a test's is.
 *
 * @example sessionFilePaths([{ path: '/tmp/none.pdf', folder: '/tmp' }], 'setInputFiles') // { ok: false, failure: { class: 'usage', … } }
 */
export function sessionFilePaths(files: readonly InputFileRecord[], method: string): { readonly ok: true; readonly paths: string[] } | { readonly ok: false; readonly failure: Failure } {
  const paths: string[] = []
  for (const file of files) {
    if (!('path' in file)) return { ok: false, failure: { ...failure('unsupported', `${method}() in an agent session takes files by absolute path only, so Retest gave none.`), details: { refused: 'file-content' } } }
    const problem = fileProblem(file.path)
    if (problem !== undefined) return { ok: false, failure: { ...failure('usage', `${method}() ${problem}`), details: { path: file.path, inputSent: false } } }
    paths.push(file.path)
  }
  return { ok: true, paths }
}

function fileProblem(path: string): string | undefined {
  try {
    const stats = statSync(path)
    if (stats.isDirectory()) return `received ${path}, which is a folder. Retest gives an input files, never a folder.`
    return stats.isFile() ? undefined : `received ${path}, which is not a file.`
  } catch {
    return `found no file at ${path}.`
  }
}

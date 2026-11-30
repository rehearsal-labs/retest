import type { Dirent } from 'node:fs'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { errorCode } from '../../src/shared/error-code.ts'

// The secret gate's search (R1), for tests whose secret is typed through the door: a value looked for whole, in every
// form a page, a browser or a tool could write it, and in every part of ten characters, in text and in every file under
// a folder. The step 2 gate (driver-playwright-secrets-gate.test.ts) searches a run the same way.

type Form = { readonly name: string; readonly bytes: Buffer }

/** Every form and every part of ten characters a value could be written in. */
function formsOf(value: string): Form[] {
  const forms = [
    { name: 'as typed', bytes: Buffer.from(value) },
    { name: 'percent-encoded', bytes: Buffer.from(encodeURIComponent(value)) },
    { name: 'form-encoded', bytes: Buffer.from(encodeURIComponent(value).replaceAll('%20', '+')) },
    { name: 'JSON-escaped', bytes: Buffer.from(JSON.stringify(value).slice(1, -1)) },
    { name: 'UTF-16', bytes: Buffer.from(value, 'utf16le') },
    { name: 'base64', bytes: Buffer.from(Buffer.from(value).toString('base64')) },
    { name: 'base64url', bytes: Buffer.from(Buffer.from(value).toString('base64url')) },
  ]
  const parts = Array.from({ length: Math.max(0, value.length - 9) }, (_, index) => ({ name: 'a part', bytes: Buffer.from(value.slice(index, index + 10)) }))
  return [...forms, ...parts]
}

/**
 * Whether `text` holds `value` in any form or part.
 *
 * @example textHolds('typed {{email}}', 'ada.canary@example.com') // false
 */
export function textHolds(text: string, value: string): boolean {
  const bytes = Buffer.from(text)
  return formsOf(value).some((form) => bytes.includes(form.bytes))
}

/**
 * The files under `folder` that hold `value` in any form or part, each as its path relative to the folder and the forms
 * it holds. A link is not followed, so a project's link to Retest's own source is not searched. A file a browser removed
 * between the listing and the read is gone and holds nothing. On Windows a running Chromium holds some files of its
 * profile open for itself alone (its cookies, its databases' locks), and no other process can read them while it runs:
 * those are handed to `noteLocked` by name, so the test says which files its search could not read, and the claim is
 * of every other file. Any other file that cannot be read whole fails the search by name, since skipping it would claim
 * too much.
 *
 * @example filesHolding(project.folder, 'ada.canary@example.com', (paths) => t.diagnostic(paths.join(', '))) // []
 */
export function filesHolding(folder: string, value: string, noteLocked: (paths: readonly string[]) => void): string[] {
  const forms = formsOf(value)
  const found: string[] = []
  const unread: string[] = []
  const locked: string[] = []
  for (const path of filesUnder(folder, '')) {
    let bytes: Buffer
    try {
      const file = join(folder, path)
      if (statSync(file).size > 256 * 1024 * 1024) {
        unread.push(`${path}: larger than 256 MiB`)
        continue
      }
      bytes = readFileSync(file)
    } catch (error) {
      const code = errorCode(error)
      if (code === 'EBUSY' && process.platform === 'win32') locked.push(path)
      else if (code !== 'ENOENT') unread.push(`${path}: ${code ?? String(error)}`)
      continue
    }
    const held = [...new Set(forms.filter((form) => bytes.includes(form.bytes)).map((form) => form.name))]
    if (held.length > 0) found.push(`${path}: ${held.join(', ')}`)
  }
  if (unread.length > 0) throw new Error(`The secret search could not read every file under ${folder}, so it proves nothing of them: ${unread.join('; ')}`)
  if (locked.length > 0) noteLocked(locked)
  return found
}

// Every file under `folder` + `relative`, by its path relative to `folder`, links left out.
function filesUnder(folder: string, relative: string): string[] {
  let entries: Dirent[]
  try {
    entries = readdirSync(join(folder, relative), { withFileTypes: true })
  } catch {
    // The folder went while it was listed.
    return []
  }
  return entries.flatMap((entry) => {
    const path = relative === '' ? entry.name : join(relative, entry.name)
    if (entry.isDirectory()) return filesUnder(folder, path)
    return entry.isFile() ? [path] : []
  })
}

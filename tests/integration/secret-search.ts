import type { Dirent } from 'node:fs'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { readZipMember } from '../../src/cli/install/zip-member.ts'
import { errorCode } from '../../src/shared/error-code.ts'

// The secret gate's search (R1), ported from the door's tests (feat/agent-door): a value looked for whole, in every form a
// page, a browser or a tool could write it, and in every part of ten characters, in text and in every file under a
// folder. An archive is opened and each of its members searched as a file of its own, since a value packed inside one
// is in no byte of the archive as it lies on disk. The step 2 gate (driver-playwright-secrets-gate.test.ts) searches a
// run the same way.

type Form = { readonly name: string; readonly bytes: Buffer }

const largestFileBytes = 256 * 1024 * 1024
const zipEndSignature = 0x06054b50
const zipEntrySignature = 0x02014b50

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
 * A value as a page may remake it before it shows or keeps it: as given, in groups of four parted by spaces as a card
 * number is, reversed, upper-cased and lower-cased. Each is searched for in every form and part, as the value is.
 *
 * @example reformattedForms('4242424242424242') // ['4242424242424242', '4242 4242 4242 4242', '2424242424242424']
 */
export function reformattedForms(value: string): string[] {
  const grouped = value.replace(/(.{4})(?=.)/g, '$1 ')
  return [...new Set([value, grouped, [...value].reverse().join(''), value.toUpperCase(), value.toLowerCase()])]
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
 * it holds; a member of an archive is named after the archive, as `trace.zip > page.json`. A link is not followed, so a
 * project's link to Retest's own source is not searched. A file a browser removed between the listing and the read is
 * gone and holds nothing. On Windows a running Chromium holds some files of its profile open for itself alone (its
 * cookies, its databases' locks), and no other process can read them while it runs: those are handed to `noteLocked` by
 * name, so the test says which files its search could not read, and the claim is of every other file. Any other file
 * that cannot be read whole, an archive or a member of one included, fails the search by name, since skipping it would
 * claim too much.
 *
 * @example filesHolding(run.output, 'ada.canary@example.com', (paths) => t.diagnostic(paths.join(', '))) // []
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
      if (statSync(file).size > largestFileBytes) {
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
    for (const opened of opensTo(path, bytes)) {
      if ('problem' in opened) {
        unread.push(`${opened.path}: ${opened.problem}`)
        continue
      }
      const held = [...new Set(forms.filter((form) => opened.bytes.includes(form.bytes)).map((form) => form.name))]
      if (held.length > 0) found.push(`${opened.path}: ${held.join(', ')}`)
    }
  }
  if (unread.length > 0) throw new Error(`The secret search could not read every file under ${folder}, so it proves nothing of them: ${unread.join('; ')}`)
  if (locked.length > 0) noteLocked(locked)
  return found
}

type Opened = { readonly path: string; readonly bytes: Buffer } | { readonly path: string; readonly problem: string }

// A file's bytes as they lie, and, for an archive, each member's bytes as it was packed: a gzip file once inflated, and
// each member of a zip archive, nested archives opened in turn.
function opensTo(path: string, bytes: Buffer): Opened[] {
  const own = { path, bytes }
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    try {
      return [own, ...opensTo(`${path} > inflated`, gunzipSync(bytes, { maxOutputLength: largestFileBytes }))]
    } catch (error) {
      return [own, { path, problem: `a gzip file that does not inflate: ${errorCode(error) ?? String(error)}` }]
    }
  }
  if (bytes.length < 4 || bytes.readUInt32LE(0) !== 0x04034b50) return [own]
  const names = zipMemberNames(bytes)
  if (names === undefined) return [own, { path, problem: 'a zip archive whose list of members cannot be read' }]
  return [
    own,
    ...names.flatMap((name) => {
      const member = readZipMember(bytes, name, largestFileBytes)
      return member.ok ? opensTo(`${path} > ${name}`, member.bytes) : [{ path: `${path} > ${name}`, problem: member.problem }]
    }),
  ]
}

// The names in a zip archive's central directory, read from its end record, or undefined when either is damaged.
function zipMemberNames(archive: Buffer): string[] | undefined {
  let end: number | undefined
  for (let at = archive.length - 22; at >= Math.max(0, archive.length - 22 - 0xffff); at -= 1) {
    if (archive.readUInt32LE(at) === zipEndSignature) {
      end = at
      break
    }
  }
  if (end === undefined) return undefined
  const names: string[] = []
  let at = archive.readUInt32LE(end + 16)
  for (let index = 0; index < archive.readUInt16LE(end + 10); index += 1) {
    if (at + 46 > end || archive.readUInt32LE(at) !== zipEntrySignature) return undefined
    const nameLength = archive.readUInt16LE(at + 28)
    names.push(archive.subarray(at + 46, at + 46 + nameLength).toString('utf8'))
    at += 46 + nameLength + archive.readUInt16LE(at + 30) + archive.readUInt16LE(at + 32)
  }
  return names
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

import { s, type Schema } from './schema.ts'

/** A cookie as saved sign-in state keeps it. `expires` is in seconds since the epoch, or -1 for a session cookie. */
export type StoredCookie = {
  name: string
  value: string
  domain: string
  path: string
  expires: number
  httpOnly: boolean
  secure: boolean
  sameSite?: 'Strict' | 'Lax' | 'None'
}

/**
 * One record of an IndexedDB object store, as the browser gave it. Each part is kept as the JSON text of what the browser
 * reported, `key` and `value` for a value JSON can hold and `keyEncoded` and `valueEncoded` for any other, such as a date,
 * and is given back to the browser as it was.
 */
export type StoredRecord = { key?: string; keyEncoded?: string; value?: string; valueEncoded?: string }

/** An index of an object store: its name, its key path, as one path or several, and its two flags. */
export type StoredIndex = { name: string; keyPath?: string; keyPathArray?: string[]; multiEntry: boolean; unique: boolean }

/** An object store of an IndexedDB database, with its records and indexes. */
export type StoredObjectStore = { name: string; autoIncrement: boolean; keyPath?: string; keyPathArray?: string[]; records: StoredRecord[]; indexes: StoredIndex[] }

/** One IndexedDB database of an origin, at its version. */
export type StoredDatabase = { name: string; version: number; stores: StoredObjectStore[] }

/**
 * One origin's `localStorage`, as name and value pairs, and its IndexedDB databases, when the driver that saved the
 * state reads them: the Playwright driver does, and Retest's own drivers leave `indexedDB` out.
 */
export type StoredOrigin = { origin: string; localStorage: { name: string; value: string }[]; indexedDB?: StoredDatabase[] }

/**
 * A browser context's sign-in state: its cookies, and `localStorage` and IndexedDB for each origin its page visited. It
 * holds session cookies and what an app keeps of a person, so it stays in the run folder, readable by this user alone,
 * until the run ends, and never enters an event or a report.
 */
export type StorageState = { cookies: StoredCookie[]; origins: StoredOrigin[] }

const keyPaths = { keyPath: s.optional(s.string()), keyPathArray: s.optional(s.array(s.string())) }

const storedDatabaseSchema: Schema<StoredDatabase> = s.object({
  name: s.string(),
  version: s.number({ integer: true, min: 0 }),
  stores: s.array(
    s.object({
      name: s.string(),
      autoIncrement: s.boolean(),
      ...keyPaths,
      records: s.array(s.object({ key: s.optional(s.string()), keyEncoded: s.optional(s.string()), value: s.optional(s.string()), valueEncoded: s.optional(s.string()) })),
      indexes: s.array(s.object({ name: s.string(), ...keyPaths, multiEntry: s.boolean(), unique: s.boolean() })),
    }),
  ),
})

export const storageStateSchema: Schema<StorageState> = s.object({
  cookies: s.array(
    s.object({
      name: s.string(),
      value: s.string(),
      domain: s.string(),
      path: s.string(),
      expires: s.number({ min: -1 }),
      httpOnly: s.boolean(),
      secure: s.boolean(),
      sameSite: s.optional(s.enum(['Strict', 'Lax', 'None'])),
    }),
  ),
  origins: s.array(
    s.object({
      origin: s.string(),
      localStorage: s.array(s.object({ name: s.string(), value: s.string() })),
      indexedDB: s.optional(s.array(storedDatabaseSchema)),
    }),
  ),
})

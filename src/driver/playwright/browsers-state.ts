import type { StoredDatabase, StoredIndex, StoredObjectStore, StoredRecord } from '../../protocol/storage-state.ts'

// Lane D5: IndexedDB in a saved sign-in state (C-084), as Playwright reads it from a context and gives it to a new one.
// Playwright's types leave IndexedDB out of a state though Playwright 1.65.1 reads and restores it, so what it gives is
// read here part by part, and a shape this file does not know fails the save by name rather than losing a database. A
// record's key and value can be any value a page stored; each is kept as the JSON text Playwright gave, and given back
// as it was.

/** One origin of a state as Playwright gives it back, with the IndexedDB part its types leave out. */
export type PlaywrightDatabase = {
  readonly name: string
  readonly version: number
  readonly stores: readonly {
    readonly name: string
    readonly autoIncrement: boolean
    readonly keyPath?: string
    readonly keyPathArray?: readonly string[]
    readonly records: readonly { readonly key?: unknown; readonly keyEncoded?: unknown; readonly value?: unknown; readonly valueEncoded?: unknown }[]
    readonly indexes: readonly { readonly name: string; readonly keyPath?: string; readonly keyPathArray?: readonly string[]; readonly multiEntry: boolean; readonly unique: boolean }[]
  }[]
}

/**
 * The IndexedDB databases of one origin of the state Playwright read, as Retest's state keeps them, or undefined when the
 * origin holds none, so a state with no database reads as it always has. Throws an error that names the part Retest
 * could not read.
 *
 * @example storedDatabases({ origin: 'http://127.0.0.1:4173', localStorage: [], indexedDB: [] }) // undefined
 */
export function storedDatabases(origin: object): StoredDatabase[] | undefined {
  const databases: unknown = Reflect.get(origin, 'indexedDB')
  if (databases === undefined) return undefined
  const kept = list(databases, 'indexedDB').map((database, index) => storedDatabase(database, `indexedDB[${index}]`))
  return kept.length === 0 ? undefined : kept
}

/**
 * The IndexedDB part of one origin as Playwright takes it back, each record's parts parsed from the JSON text the state
 * keeps.
 *
 * @example playwrightDatabases([{ name: 'app', version: 1, stores: [] }]) // [{ name: 'app', version: 1, stores: [] }]
 */
export function playwrightDatabases(databases: readonly StoredDatabase[]): PlaywrightDatabase[] {
  return databases.map(({ name, version, stores }) => ({
    name,
    version,
    stores: stores.map((store) => ({
      name: store.name,
      autoIncrement: store.autoIncrement,
      ...keyPathsOf(store),
      records: store.records.map(playwrightRecord),
      indexes: store.indexes.map((index) => ({ name: index.name, ...keyPathsOf(index), multiEntry: index.multiEntry, unique: index.unique })),
    })),
  }))
}

function storedDatabase(value: unknown, where: string): StoredDatabase {
  const database = record(value, where)
  return {
    name: text(database['name'], `${where}.name`),
    version: whole(database['version'], `${where}.version`),
    stores: list(database['stores'], `${where}.stores`).map((store, index) => storedStore(store, `${where}.stores[${index}]`)),
  }
}

function storedStore(value: unknown, where: string): StoredObjectStore {
  const store = record(value, where)
  return {
    name: text(store['name'], `${where}.name`),
    autoIncrement: flag(store['autoIncrement'], `${where}.autoIncrement`),
    ...readKeyPaths(store, where),
    records: list(store['records'], `${where}.records`).map((entry, index) => storedRecord(entry, `${where}.records[${index}]`)),
    indexes: list(store['indexes'], `${where}.indexes`).map((entry, index) => storedIndex(entry, `${where}.indexes[${index}]`)),
  }
}

function storedIndex(value: unknown, where: string): StoredIndex {
  const index = record(value, where)
  return { name: text(index['name'], `${where}.name`), ...readKeyPaths(index, where), multiEntry: flag(index['multiEntry'], `${where}.multiEntry`), unique: flag(index['unique'], `${where}.unique`) }
}

// Each part Playwright gave is kept as its JSON text; a part it left out stays out.
function storedRecord(value: unknown, where: string): StoredRecord {
  const entry = record(value, where)
  const kept: StoredRecord = {}
  for (const part of ['key', 'keyEncoded', 'value', 'valueEncoded'] as const) {
    const given = entry[part]
    if (given === undefined) continue
    const json = JSON.stringify(given)
    if (json === undefined) throw new Error(`Playwright gave ${where}.${part} as a value JSON cannot hold.`)
    kept[part] = json
  }
  return kept
}

function playwrightRecord(stored: StoredRecord): PlaywrightDatabase['stores'][number]['records'][number] {
  const given: { key?: unknown; keyEncoded?: unknown; value?: unknown; valueEncoded?: unknown } = {}
  for (const part of ['key', 'keyEncoded', 'value', 'valueEncoded'] as const) {
    const json = stored[part]
    if (json !== undefined) given[part] = JSON.parse(json)
  }
  return given
}

function keyPathsOf(given: { readonly keyPath?: string; readonly keyPathArray?: readonly string[] }): { keyPath?: string; keyPathArray?: string[] } {
  return { ...(given.keyPath === undefined ? {} : { keyPath: given.keyPath }), ...(given.keyPathArray === undefined ? {} : { keyPathArray: [...given.keyPathArray] }) }
}

function readKeyPaths(given: Record<string, unknown>, where: string): { keyPath?: string; keyPathArray?: string[] } {
  const { keyPath, keyPathArray } = given
  return {
    ...(keyPath === undefined ? {} : { keyPath: text(keyPath, `${where}.keyPath`) }),
    ...(keyPathArray === undefined ? {} : { keyPathArray: list(keyPathArray, `${where}.keyPathArray`).map((part, index) => text(part, `${where}.keyPathArray[${index}]`)) }),
  }
}

function record(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw unreadable(where, 'an object')
  return Object.fromEntries(Object.entries(value))
}

function list(value: unknown, where: string): unknown[] {
  if (!Array.isArray(value)) throw unreadable(where, 'a list')
  return [...value]
}

function text(value: unknown, where: string): string {
  if (typeof value !== 'string') throw unreadable(where, 'text')
  return value
}

function whole(value: unknown, where: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw unreadable(where, 'a whole number')
  return value
}

function flag(value: unknown, where: string): boolean {
  if (typeof value !== 'boolean') throw unreadable(where, 'true or false')
  return value
}

function unreadable(where: string, expected: string): Error {
  return new Error(`Playwright gave the saved state's ${where} as something other than ${expected}, which Retest cannot keep.`)
}

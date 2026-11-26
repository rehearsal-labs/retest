import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { crc32, deflateRawSync, gzipSync } from 'node:zlib'
import { filesHolding } from '../integration/secret-search.ts'

// The secret search gate C's R1 case reads a run with: a value packed in an archive is found inside it, and an archive
// it cannot open fails the search by name rather than passing as holding nothing.

const value = 'gateC-7Rq2x91vTpL4w8zN'

// A zip archive of deflated members, written by hand: each member's local header and packed bytes, then the central
// directory and its end record. No member's bytes lie in the archive as they were.
function zipOf(members: Readonly<Record<string, Buffer>>): Buffer {
  const locals: Buffer[] = []
  const entries: Buffer[] = []
  let offset = 0
  for (const [name, bytes] of Object.entries(members)) {
    const nameBytes = Buffer.from(name)
    const packed = deflateRawSync(bytes)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(8, 8)
    local.writeUInt32LE(crc32(bytes), 14)
    local.writeUInt32LE(packed.length, 18)
    local.writeUInt32LE(bytes.length, 22)
    local.writeUInt16LE(nameBytes.length, 26)
    const entry = Buffer.alloc(46)
    entry.writeUInt32LE(0x02014b50, 0)
    entry.writeUInt16LE(8, 10)
    entry.writeUInt32LE(crc32(bytes), 16)
    entry.writeUInt32LE(packed.length, 20)
    entry.writeUInt32LE(bytes.length, 24)
    entry.writeUInt16LE(nameBytes.length, 28)
    entry.writeUInt32LE(offset, 42)
    locals.push(local, nameBytes, packed)
    entries.push(entry, nameBytes)
    offset += local.length + nameBytes.length + packed.length
  }
  const directory = Buffer.concat(entries)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(Object.keys(members).length, 8)
  end.writeUInt16LE(Object.keys(members).length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, directory, end])
}

test('the search finds a value inside a gzip file and inside a zip member, and passes a folder that holds none', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'retest-secret-search-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  await writeFile(join(folder, 'events.jsonl'), '{"value":"{{password}}"}\n')
  assert.deepEqual(filesHolding(folder, value, () => assert.fail('nothing is locked')), [])
  await writeFile(join(folder, 'log.gz'), gzipSync(`typed ${value}`))
  await writeFile(join(folder, 'trace.zip'), zipOf({ 'page.json': Buffer.from(JSON.stringify({ typed: value })), 'empty.txt': Buffer.alloc(0) }))
  assert.deepEqual(filesHolding(folder, value, () => assert.fail('nothing is locked')).sort(), [
    'log.gz > inflated: as typed, percent-encoded, form-encoded, JSON-escaped, a part',
    'trace.zip > page.json: as typed, percent-encoded, form-encoded, JSON-escaped, a part',
  ])
})

test('an archive the search cannot open fails it by name', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'retest-secret-search-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  await writeFile(join(folder, 'trace.zip'), zipOf({ 'page.json': Buffer.from('{}') }).subarray(0, 40))
  assert.throws(() => filesHolding(folder, value, () => undefined), /could not read every file under .*: trace\.zip: a zip archive whose list of members cannot be read/)
})

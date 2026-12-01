import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { readInputFiles } from '../../src/api/files.ts'
import { inputFilesProblem, maxContentBytes } from '../../src/protocol/files.ts'
import { AttemptFiles } from '../../src/runner/files.ts'

// Lane D3 (C-029): a file given in memory as Playwright writes it, `{ name, mimeType, buffer }`, beside Retest's own
// `content`; at most 50 MiB of such bytes in one call, refused by name above that; and a folder refused by name with the
// raw access sentence.

describe('a file given in memory', () => {
  test("Playwright's buffer is read as the file's bytes, as content is", () => {
    const bytes = Buffer.from('hello in memory')
    assert.deepEqual(readInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: bytes }, '/work', 'setInputFiles'), {
      files: [{ name: 'notes.txt', mimeType: 'text/plain', base64: bytes.toString('base64') }],
      list: false,
    })
    const view = new Uint8Array([0, 1, 2, 3, 4]).subarray(1, 4)
    assert.deepEqual(readInputFiles([{ name: 'a.bin', buffer: view }, { name: 'b.txt', content: 'b' }], '/work', 'setInputFiles'), {
      files: [{ name: 'a.bin', base64: Buffer.from([1, 2, 3]).toString('base64') }, { name: 'b.txt', base64: Buffer.from('b').toString('base64') }],
      list: true,
    })
  })

  test('a file with both content and buffer, or a buffer that holds no bytes, is refused naming what it takes', () => {
    assert.equal(readInputFiles({ name: 'a.txt', content: 'x', buffer: Buffer.from('y') }, '/work', 'setInputFiles'), `setInputFiles() takes a file's bytes as content or as buffer, not both, received both for "a.txt".`)
    assert.equal(readInputFiles({ name: 'a.txt', buffer: 'text' }, '/work', 'setInputFiles'), "setInputFiles() takes a file's buffer as bytes, such as Buffer.from('hello'), received 'text'.")
  })

  test('the files given by content in one call hold at most 50 MiB together, and more is refused by name before anything goes', () => {
    assert.equal(maxContentBytes, 50 * 1024 * 1024)
    // Two files of 30 MiB each, as base64 text of the length their bytes take.
    const thirty = 'A'.repeat(Math.ceil((30 * 1024 * 1024) / 3) * 4)
    assert.equal(inputFilesProblem([{ name: 'a.bin', base64: thirty }], 'setInputFiles'), undefined)
    assert.deepEqual(inputFilesProblem([{ name: 'a.bin', base64: thirty }, { name: 'b.bin', base64: thirty }], 'setFiles'), {
      class: 'usage',
      message: 'setFiles() takes files given by content of at most 50 MiB in one call, together, received 60.0 MiB. Write a larger file to disk and give its path.',
    })
    // Paths count nothing towards it: their bytes never cross.
    assert.equal(inputFilesProblem([{ path: './big.bin', folder: tmpdir() }, { name: 'a.bin', base64: thirty }], 'setInputFiles'), undefined)
  })
})

describe('a folder', () => {
  test('is refused by name with the raw access sentence, and a missing path still fails as before', () => {
    const runFolder = mkdtempSync(join(tmpdir(), 'retest-files-in-memory-'))
    try {
      const attempt = new AttemptFiles({ pages: new Map(), runFolder, testId: 't', attemptId: 'a1', emit: () => {} })
      const folder = attempt.stage([{ path: '.', folder: runFolder }], 'setInputFiles')
      assert.deepEqual(folder, {
        ok: false,
        failure: {
          class: 'usage',
          message: `setInputFiles() received ${runFolder}, which is a folder. Retest gives an input files, never a folder. Raw Playwright access has folder uploads: give the test { raw: true } and call page.raw().`,
          details: { path: runFolder, inputSent: false },
        },
      })
      const missing = attempt.stage([{ path: './none.txt', folder: runFolder }], 'setInputFiles')
      assert.equal(missing.ok ? undefined : missing.failure.message, `setInputFiles() found no file at ${join(runFolder, 'none.txt')}.`)
      attempt.close()
    } finally {
      rmSync(runFolder, { recursive: true, force: true })
    }
  })
})

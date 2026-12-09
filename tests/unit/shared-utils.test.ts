import type { TestContext } from 'node:test'
import type { Session } from '../fixtures/cross-platform/service/accounts.ts'
import type { SyncPolicy, TaskView } from '../fixtures/cross-platform/service/store.ts'
import type { OutputRedactor } from '../../src/driver/contract.ts'
import type { CommandResult } from '../../src/native/processes.ts'
import type { RgbaImage } from '../../src/shared/png.ts'
import type { OwnedProcessIdentity } from '../../src/shared/process-ownership.ts'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import fsPromises from 'node:fs/promises'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, test } from 'node:test'
import { crc32, deflateRawSync, deflateSync, gzipSync } from 'node:zlib'
import { TaskStore } from '../fixtures/cross-platform/service/store.ts'
import { CliError } from '../../src/cli/errors.ts'
import { readSkill, readTopic, skillFolder, topicNames } from '../../src/cli/init/skill.ts'
import { compilerErrorLines } from '../../src/cli/install/compiler-errors.ts'
import { takeInstallLock } from '../../src/cli/install/lock.ts'
import { checkMedia } from '../../src/cli/install/media-doctor.ts'
import { rustAtLeast } from '../../src/cli/install/media-tools.ts'
import { readMachine } from '../../src/cli/install/process-start.ts'
import { installSupervisor } from '../../src/cli/install/supervisor-install.ts'
import { minimumSupervisorRust, supervisorSourceDigest } from '../../src/cli/install/supervisor-pins.ts'
import { checkSupervisorSource, inspectSupervisor, supervisorPackageRoot } from '../../src/cli/install/supervisor-record.ts'
import { chromium } from '../../src/config/define.ts'
import { writeRedactedLog } from '../../src/driver/playwright/redacted-log.ts'
import { takeDesktopLock } from '../../src/native/desktop-lock.ts'
import { decodePng } from '../../src/native/png.ts'
import { readProcessTable, systemTools } from '../../src/native/processes.ts'
import { sweepOwnedFolders } from '../../src/native/temporary-folders.ts'
import { Deadline } from '../../src/protocol/deadline.ts'
import {
  appLogFile,
  browserLogFile,
  childLogFile,
  defaultRunFolder,
  diagnosticsFile,
  eventsFile,
  failureScreenshotFile,
  resultFile,
  slug,
  stateFile,
  statesFolder,
  stepFile,
  targetBrowserLogFile,
  testId,
  testTitle,
} from '../../src/protocol/run-folder.ts'
import { processRuns } from '../../src/runner/media-leftovers.ts'
import { Redactor } from '../../src/runner/redactor.ts'
import { comparePixels, defaultThreshold, differencePicture, samePixels } from '../../src/shared/image-diff.ts'
import { PngError, readPng, writePng } from '../../src/shared/png.ts'
import { keepFolderToUser, runOwnedTool } from '../../src/shared/private-file.ts'
import { readHeldProcess } from '../../src/shared/process-system.ts'
import { maximumRecordBytes, openRegularFile, readFileSha256, readRecordText } from '../../src/shared/regular-file.ts'
import { sha256Hex } from '../../src/shared/sha256.ts'
import { referenceProblem } from '../../src/store/artifacts.ts'
import { filesHolding } from '../integration/secret-search.ts'
import { unixOnly, windowsOnly } from '../support/platform-skip.ts'
import { tempProject } from '../support/project.ts'
import { newRunFolder } from '../support/run-harness.ts'
import { tempFolder } from '../support/temp-folder.ts'
import { fakeCli, loadedConfig } from './cli-fixtures.ts'
import { temporaryFolder } from './reporters-fixtures.ts'
import { fakeMediaStarter, recordProject } from './runner-recording-fakes.ts'

describe('png', () => {
  // PNGs built by hand, byte by byte, so the decoder is checked against the format rather than against Retest's own
  // encoder: each row's filter byte and filtered bytes are written out, then deflated and wrapped in checksummed chunks.

  type Row = { filter: number; bytes: number[] }
  type Built = { width: number; height: number; colourType?: number; bitDepth?: number; interlace?: number; rows: Row[]; extra?: Uint8Array[]; split?: boolean }

  const signature = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)

  function chunk(type: string, data: Uint8Array): Uint8Array {
    const length = Buffer.alloc(4)
    length.writeUInt32BE(data.length)
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
    const checksum = Buffer.alloc(4)
    checksum.writeUInt32BE(crc32(body))
    return Buffer.concat([length, body, checksum])
  }

  function header(width: number, height: number, bitDepth: number, colourType: number, interlace: number): Uint8Array {
    const data = Buffer.alloc(13)
    data.writeUInt32BE(width, 0)
    data.writeUInt32BE(height, 4)
    data.set([bitDepth, colourType, 0, 0, interlace], 8)
    return chunk('IHDR', data)
  }

  function built({ width, height, colourType = 2, bitDepth = 8, interlace = 0, rows, extra = [], split = false }: Built): Uint8Array {
    const raw = Uint8Array.from(rows.flatMap((row) => [row.filter, ...row.bytes]))
    const compressed = deflateSync(raw)
    const middle = Math.floor(compressed.length / 2)
    const data = split ? [chunk('IDAT', compressed.subarray(0, middle)), chunk('IDAT', compressed.subarray(middle))] : [chunk('IDAT', compressed)]
    return Buffer.concat([signature, header(width, height, bitDepth, colourType, interlace), ...extra, ...data, chunk('IEND', new Uint8Array(0))])
  }

  function rgba(...pixels: number[][]): number[] {
    return pixels.flat()
  }

  test('an RGB PNG reads as RGBA with every pixel opaque', () => {
    const picture = readPng(built({ width: 2, height: 1, rows: [{ filter: 0, bytes: [10, 20, 30, 40, 50, 60] }] }))
    assert.deepEqual([picture.width, picture.height], [2, 1])
    assert.deepEqual([...picture.data], rgba([10, 20, 30, 255], [40, 50, 60, 255]))
  })

  test('each of the five row filters is undone, wrapping round at 256', () => {
    const pixels = rgba([10, 20, 30, 255], [40, 50, 60, 255], [70, 80, 90, 255], [100, 110, 120, 255])
    const filtered: [string, Row][] = [
      ['up', { filter: 2, bytes: [60, 60, 60, 60, 60, 60] }],
      ['average', { filter: 3, bytes: [65, 70, 75, 45, 45, 45] }],
      ['paeth', { filter: 4, bytes: [60, 60, 60, 30, 30, 30] }],
    ]
    for (const [name, second] of filtered) {
      const picture = readPng(built({ width: 2, height: 2, rows: [{ filter: 1, bytes: [10, 20, 30, 30, 30, 30] }, second] }))
      assert.deepEqual([...picture.data], pixels, `the sub filter, then the ${name} filter`)
    }
    const wrapped = readPng(built({ width: 2, height: 1, rows: [{ filter: 1, bytes: [200, 0, 0, 156, 0, 0] }] }))
    assert.deepEqual([...wrapped.data], rgba([200, 0, 0, 255], [100, 0, 0, 255]))
  })

  test('an RGBA PNG keeps its alpha, and image data split over several chunks reads as one', () => {
    const rows = [{ filter: 0, bytes: [1, 2, 3, 4, 5, 6, 7, 8] }, { filter: 2, bytes: [1, 1, 1, 1, 1, 1, 1, 1] }]
    const picture = readPng(built({ width: 2, height: 2, colourType: 6, rows, split: true }))
    assert.deepEqual([...picture.data], [1, 2, 3, 4, 5, 6, 7, 8, 2, 3, 4, 5, 6, 7, 8, 9])
  })

  test('text chunks are read by keyword, and other ancillary chunks are skipped', () => {
    const text = chunk('tEXt', Buffer.from('retest:scale\u00002', 'latin1'))
    const gamma = chunk('gAMA', Buffer.from([0, 0, 0xb1, 0x8f]))
    const picture = readPng(built({ width: 1, height: 1, rows: [{ filter: 0, bytes: [9, 9, 9] }], extra: [gamma, text] }))
    assert.deepEqual(picture.text, { 'retest:scale': '2' })
  })

  test('what Retest does not read is refused with a sentence naming it', () => {
    const one = [{ filter: 0, bytes: [0, 0, 0] }]
    const refusals: [string, Uint8Array, RegExp][] = [
      ['not a PNG', Buffer.from('GIF89a, not a PNG at all'), /does not start with the PNG signature/],
      ['16-bit', built({ width: 1, height: 1, bitDepth: 16, rows: [{ filter: 0, bytes: [0, 0, 0, 0, 0, 0] }] }), /16-bit channels\. Retest reads 8-bit RGB and RGBA PNGs/],
      ['palette', built({ width: 1, height: 1, colourType: 3, rows: [{ filter: 0, bytes: [0] }] }), /holds a palette of colours/],
      ['greyscale', built({ width: 1, height: 1, colourType: 0, rows: [{ filter: 0, bytes: [0] }] }), /holds greyscale\./],
      ['interlaced', built({ width: 1, height: 1, interlace: 1, rows: one }), /is interlaced/],
      ['unknown filter', built({ width: 1, height: 1, rows: [{ filter: 5, bytes: [0, 0, 0] }] }), /row 1 names filter 5/],
      ['too little data', built({ width: 2, height: 1, rows: one }), /does not inflate|holds 4 bytes/],
      ['unknown critical chunk', built({ width: 1, height: 1, rows: one, extra: [chunk('ABCD', new Uint8Array(1))] }), /ABCD chunk, which Retest does not know/],
    ]
    for (const [name, bytes, message] of refusals) {
      assert.throws(() => readPng(bytes), (error: unknown) => error instanceof PngError && message.test(error.message), name)
    }
    const good = built({ width: 1, height: 1, rows: one })
    const damaged = Uint8Array.from(good)
    damaged[30] = (damaged[30] ?? 0) ^ 0xff
    assert.throws(() => readPng(damaged), /chunk fails its checksum/)
    assert.throws(() => readPng(good.subarray(0, good.length - 12)), /ends before its end chunk/)
    assert.throws(() => readPng(good.subarray(0, good.length - 3)), /cut short inside a chunk/)
  })

  test('a written PNG reads back with the same pixels and text, as RGB when opaque and RGBA when not', () => {
    const width = 37
    const height = 23
    const data = new Uint8Array(width * height * 4)
    // A gradient, flat runs and noise, so every filter the encoder may choose is exercised.
    for (let index = 0; index < width * height; index++) {
      const x = index % width
      const y = Math.floor(index / width)
      data.set([(x * 7) & 0xff, y < 10 ? 128 : (x * y * 31) & 0xff, (index * 2654435761) >>> 24, 255], index * 4)
    }
    const opaque = writePng({ width, height, data }, { text: { 'retest:scale': '2' } })
    assert.equal(opaque[25], 2, 'colour type RGB')
    const read = readPng(opaque)
    assert.deepEqual([read.width, read.height], [width, height])
    assert.deepEqual(read.data, data)
    assert.deepEqual(read.text, { 'retest:scale': '2' })
    const translucent = Uint8Array.from(data)
    translucent[3] = 17
    const written = writePng({ width, height, data: translucent })
    assert.equal(written[25], 6, 'colour type RGBA')
    assert.deepEqual(readPng(written).data, translucent)
    assert.throws(() => writePng({ width: 2, height: 2, data: new Uint8Array(15) }), /take 16 bytes, not 15/)
  })

  test('real screenshots from Chrome, Firefox and WebKit read as the native decoder reads them, and survive a round trip', () => {
    const folder = new URL('../fixtures/evaluation-corpus/captures/screenshots/', import.meta.url)
    for (const name of ['chromium-saved.png', 'firefox-saved.png', 'webkit-saved.png']) {
      const bytes = readFileSync(new URL(name, folder))
      const picture = readPng(bytes)
      const reference = decodePng(bytes)
      assert.deepEqual([picture.width, picture.height], [reference.width, reference.height], name)
      const expected = new Uint8Array(reference.width * reference.height * 4)
      for (let pixel = 0; pixel < reference.width * reference.height; pixel++) {
        for (let channel = 0; channel < reference.channels; channel++) expected[pixel * 4 + channel] = reference.pixels[pixel * reference.channels + channel] ?? 0
        if (reference.channels === 3) expected[pixel * 4 + 3] = 255
      }
      assert.ok(Buffer.from(picture.data).equals(Buffer.from(expected)), `${name} reads as the native decoder reads it`)
      assert.ok(Buffer.from(readPng(writePng(picture)).data).equals(Buffer.from(picture.data)), `${name} survives a round trip`)
    }
  })
})

describe('image diff', () => {
  type Colour = readonly [number, number, number, number?]

  // A picture painted pixel by pixel from a function of its column and row.
  function picture(width: number, height: number, paint: (x: number, y: number) => Colour): RgbaImage {
    const data = new Uint8Array(width * height * 4)
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const [red, green, blue, alpha = 255] = paint(x, y)
        data.set([red, green, blue, alpha], (y * width + x) * 4)
      }
    }
    return { width, height, data }
  }

  const white: Colour = [255, 255, 255]
  const black: Colour = [0, 0, 0]

  function pixel(image: RgbaImage, x: number, y: number): number[] {
    const at = (y * image.width + x) * 4
    return [...image.data.subarray(at, at + 4)]
  }

  test('identical pictures differ in no pixel, and pictures of different sizes are not compared', () => {
    const plain = picture(8, 8, () => white)
    assert.ok(samePixels(plain, picture(8, 8, () => white)))
    assert.deepEqual(comparePixels(plain, picture(8, 8, () => white)), { differentPixels: 0, antiAliasedPixels: 0 })
    assert.equal(samePixels(plain, picture(8, 9, () => white)), false)
    assert.throws(() => comparePixels(plain, picture(9, 8, () => white)), /one size, not 8 by 8 and 9 by 8/)
  })

  test('a changed block counts each of its pixels, and a change below the threshold counts none', () => {
    const base = picture(10, 10, () => white)
    const blocked = picture(10, 10, (x, y) => (x >= 2 && x < 5 && y >= 2 && y < 5 ? [200, 30, 30] : white))
    assert.deepEqual(comparePixels(base, blocked), { differentPixels: 9, antiAliasedPixels: 0 })
    const faint = picture(10, 10, () => [250, 250, 250])
    assert.equal(comparePixels(base, faint).differentPixels, 0, 'a faint tint stays under the default threshold')
    assert.equal(comparePixels(base, faint, 0).differentPixels, 100, 'a threshold of 0 counts every changed pixel')
    assert.equal(comparePixels(base, blocked, 1).differentPixels, 0, 'a threshold of 1 lets every colour through')
    assert.equal(defaultThreshold, 0.2)
    assert.throws(() => comparePixels(base, blocked, 1.5), /from 0 to 1, not 1.5/)
  })

  test('an anti-aliased edge drawn a shade differently is left out, and the same change on a flat area is counted', () => {
    // A black and a white half, with a grey column between them where the edge is smoothed: one shade in the baseline
    // and another in the picture, as a font or a curve renders a little differently between two runs.
    const edge = (grey: number) => picture(7, 7, (x) => (x < 3 ? black : x === 3 ? [grey, grey, grey] : white))
    const smoothed = comparePixels(edge(128), edge(60))
    assert.deepEqual(smoothed, { differentPixels: 0, antiAliasedPixels: 7 })
    const flat = (grey: number) => picture(7, 7, (x) => (x === 3 ? [grey, grey, grey] : white))
    assert.deepEqual(comparePixels(flat(128), flat(60)), { differentPixels: 7, antiAliasedPixels: 0 }, 'a column on white is no edge')
  })

  test('a transparent pixel compares as the white it would show on', () => {
    const opaque = picture(3, 3, () => white)
    const clear = picture(3, 3, () => [0, 0, 0, 0])
    assert.equal(comparePixels(opaque, clear).differentPixels, 0)
    assert.equal(comparePixels(opaque, picture(3, 3, () => [0, 0, 0, 128])).differentPixels, 9)
  })

  test('the difference picture marks differing pixels in red over the faded picture', () => {
    const base = picture(6, 4, () => white)
    const changed = picture(6, 4, (x, y) => (x === 4 && y === 1 ? black : [0, 0, 255]))
    const drawn = differencePicture(base, changed, 0.2)
    assert.equal(drawn.differentPixels, 24)
    const quiet = differencePicture(base, picture(6, 4, (x, y) => (x === 4 && y === 1 ? black : white)), 0.2)
    assert.equal(quiet.differentPixels, 1)
    assert.deepEqual(pixel(quiet.picture, 4, 1), [255, 0, 0, 255])
    const faded = pixel(quiet.picture, 0, 0)
    assert.deepEqual(faded, [255, 255, 255, 255], 'white fades to white')
    const greyed = pixel(differencePicture(picture(1, 1, () => black), picture(1, 1, () => black), 0.2).picture, 0, 0)
    assert.ok(greyed[0] !== undefined && greyed[0] > 200 && greyed[0] < 255 && greyed[0] === greyed[1] && greyed[1] === greyed[2], 'black fades to a light grey')
  })

  test('pictures of different sizes are drawn on the larger canvas, and what only one covers is red', () => {
    const small = picture(2, 2, () => white)
    const wide = picture(3, 2, () => white)
    const drawn = differencePicture(small, wide, 0.2)
    assert.deepEqual([drawn.picture.width, drawn.picture.height, drawn.differentPixels], [3, 2, 2])
    assert.deepEqual(pixel(drawn.picture, 2, 0), [255, 0, 0, 255])
    assert.deepEqual(pixel(drawn.picture, 1, 1), [255, 255, 255, 255])
  })
})

describe('regular file', () => {
  // Something put at a path between the check that found a regular file there and the open. Each case swaps the file at
  // that moment through the reader's own hook, and each defence of the open is what catches one of them: O_NONBLOCK a
  // FIFO, O_NOFOLLOW a link to the very file that was checked, the inode comparison another regular file.

  function mkfifo(path: string): void {
    assert.equal(spawnSync('/usr/bin/mkfifo', [path]).status, 0, 'mkfifo made the FIFO')
  }

  function recordAt(text = '{"kept":true}\n'): string {
    const path = join(tempFolder('retest-regular-file-'), 'build.json')
    writeFileSync(path, text)
    return path
  }

  describe('opening a file that is swapped between its check and its open', () => {
    test('a FIFO put there is opened without waiting and refused as replaced', { timeout: 10_000, skip: unixOnly('a Windows file system has no FIFOs') }, async () => {
      const path = recordAt()
      const opened = await openRegularFile(path, { afterCheck: async () => { rmSync(path); mkfifo(path) } })
      assert.equal(opened.kind, 'replaced')
    })

    test('a link put there to the very file that was checked is never followed', async () => {
      const path = recordAt()
      const moved = `${path}.moved`
      const opened = await openRegularFile(path, { afterCheck: async () => { renameSync(path, moved); symlinkSync(moved, path) } })
      if (opened.kind === 'opened') await opened.handle.close()
      assert.equal(opened.kind, 'replaced', 'the link led to the same file, so only refusing to follow it tells')
    })

    test('another regular file renamed over it is refused, since it is not the file that was checked', async () => {
      const path = recordAt()
      const opened = await openRegularFile(path, { afterCheck: async () => { writeFileSync(`${path}.new`, '{"other":true}\n'); renameSync(`${path}.new`, path) } })
      if (opened.kind === 'opened') await opened.handle.close()
      assert.equal(opened.kind, 'replaced')
    })
  })

  test('a sparse binary past its byte bound is refused before a descriptor read', async t => {
    const path = recordAt('')
    const maximumBytes = 64 * 1024 * 1024
    const handle = await fsPromises.open(path, 'w')
    await handle.truncate(maximumBytes + 1)
    await handle.close()
    const original = fsPromises.open
    let reads = 0
    t.mock.method(fsPromises, 'open', async (...args: Parameters<typeof original>) => {
      const file = await original(...args)
      const read = file.read.bind(file)
      t.mock.method(file, 'read', async (buffer: Buffer, offset: number, length: number, position: number | null) => { reads++; return read(buffer, offset, length, position) })
      return file
    })
    syncBuiltinESMExports()
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
    const reading = await readFileSha256(path, { maximumBytes })
    assert.equal(reading.kind, 'other')
    assert.ok(reading.kind === 'other')
    assert.ok(reading.problem.includes(path))
    assert.match(reading.problem, /bytes.*(?:limit|maximum|more than)/)
    assert.equal(reads, 0)
  })

  for (const mode of ['growth', 'cancellation', 'deadline'] as const) {
    test(`hashing refuses ${mode} inside the read loop and closes the descriptor`, async t => {
      const path = recordAt('')
      writeFileSync(path, Buffer.alloc(2 * 1024 * 1024))
      const controller = new AbortController()
      let now = 0
      const deadline = new Deadline(10, { clock: () => now })
      const original = fsPromises.open
      let reads = 0
      let closed = false
      t.mock.method(fsPromises, 'open', async (...args: Parameters<typeof original>) => {
        const file = await original(...args)
        const read = file.read.bind(file)
        const close = file.close.bind(file)
        t.mock.method(file, 'read', async (buffer: Buffer, offset: number, length: number, position: number | null) => {
          const result = await read(buffer, offset, length, position)
          reads++
          if (mode === 'growth' && reads < 4) appendFileSync(path, Buffer.alloc(1024 * 1024))
          if (mode === 'cancellation') controller.abort()
          if (mode === 'deadline') now = 20
          return result
        })
        t.mock.method(file, 'close', async () => { closed = true; await close() })
        return file
      })
      syncBuiltinESMExports()
      t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
      const options = { maximumBytes: 64 * 1024 * 1024, signal: controller.signal, deadline }
      const reading = await readFileSha256(path, options)
      assert.equal(reading.kind, 'other')
      assert.ok(reading.kind === 'other')
      assert.ok(reading.problem.includes(path))
      assert.match(reading.problem, mode === 'growth' ? /grew|changed size/ : mode === 'cancellation' ? /stopped|cancel/ : /deadline|budget/)
      assert.equal(reads, 1, 'no further read is issued after refusal')
      assert.equal(closed, true)
    })
  }

  describe('reading a record', () => {
    test('a record a writer renamed into place during the read is read again, and the new one is what is read', async () => {
      const path = recordAt('{"generation":1}\n')
      const reading = await readRecordText(path, { afterCheck: async (attempt) => { if (attempt === 1) { writeFileSync(`${path}.new`, '{"generation":2}\n'); renameSync(`${path}.new`, path) } } })
      assert.deepEqual(reading, { kind: 'text', text: '{"generation":2}\n' })
      const hashed = await readFileSha256(path, { afterCheck: async (attempt) => { if (attempt === 1) { writeFileSync(`${path}.new`, 'three'); renameSync(`${path}.new`, path) } } })
      const stats = statSync(path, { bigint: true })
      assert.deepEqual(hashed, { kind: 'file', sha256: sha256Hex('three'), identity: { device: stats.dev.toString(), inode: stats.ino.toString() } })
    })

    test('a path swapped for a FIFO is judged at the second look, for what it has become', { timeout: 10_000, skip: unixOnly('a Windows file system has no FIFOs') }, async () => {
      const path = recordAt()
      let attempts = 0
      const reading = await readRecordText(path, { afterCheck: async () => { attempts += 1; rmSync(path); mkfifo(path) } })
      assert.deepEqual(reading, { kind: 'unreadable', problem: 'it is a FIFO, not a file' })
      assert.equal(attempts, 1, 'the second look found the FIFO before any open')
    })

    test('a path that stays swapped is judged after a bounded number of attempts, for what it has become', async () => {
      let swaps = 0
      const churning = recordAt()
      const settled = await readRecordText(churning, { afterCheck: async () => { swaps += 1; writeFileSync(`${churning}.new`, `{"swap":${swaps}}\n`); renameSync(`${churning}.new`, churning) } })
      assert.deepEqual(settled, { kind: 'unreadable', problem: 'it was replaced while Retest read it' })
      assert.equal(swaps, 3, 'three attempts, then a judgement')
    })

    test('a record that grows after it was opened is refused, never read whole', async () => {
      const path = recordAt('{}')
      const reading = await readRecordText(path, { afterOpen: async () => appendFileSync(path, Buffer.alloc(3 * 1024 * 1024, 0x20)) })
      assert.deepEqual(reading, { kind: 'unreadable', problem: `it grew past the ${maximumRecordBytes} bytes a record Retest writes may take while Retest read it` })
    })
  })
})

describe('private file', () => {
  // The Windows tools that keep a folder to its user run through the launch seam and are waited for; how each ended is
  // the detail of the failure a person reads. Node stands in for them here.

  test('on macOS and Linux a folder is kept to its user by its mode, and nothing runs', async () => {
    await keepFolderToUser(tempFolder('private-'), 'darwin')
    await keepFolderToUser(tempFolder('private-'), 'linux')
  })

  test('a tool that ends with 0 is done, and what it printed is given back', { skip: windowsOnly('the tools run through retest-supervisor on Windows') }, async () => {
    const output: string[] = []
    assert.equal(await runOwnedTool(process.execPath, ['-e', "process.stdout.write('S-1-5-21-1-1001')"], { output }), undefined)
    assert.deepEqual(output, ['S-1-5-21-1-1001'])
  })

  test('a tool that fails is named by its exit code and its first line', { skip: windowsOnly('the tools run through retest-supervisor on Windows') }, async () => {
    assert.equal(await runOwnedTool(process.execPath, ['-e', "process.stderr.write('Access is denied.\\nmore\\n'); process.exit(5)"]), 'ended with exit code 5: Access is denied.')
  })

  test('a tool that outlasts its time is ended and says so', { skip: windowsOnly('the tools run through retest-supervisor on Windows') }, async () => {
    const started = performance.now()
    assert.equal(await runOwnedTool(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'], { timeoutMs: 1000 }), 'did not finish within 1000 ms and was ended')
    assert.ok(performance.now() - started < 10_000, 'the run returned once the tool was ended')
  })
})

describe('run folder', () => {
  const safeSlug = /^(?:[a-z0-9]+(?:-[a-z0-9]+)*-)?[a-z0-9]{13}$/

  function assertSafe(text: string): string {
    const result = slug(text)
    assert.match(result, safeSlug, `slug of ${JSON.stringify(text.slice(0, 80))}`)
    assert.ok(result.length <= 60, `${result} is ${result.length} characters`)
    return result
  }

  describe('testId', () => {
    test('joins the file and the name', () => {
      assert.equal(testId('examples/task.retest.ts', 'saves a task'), 'examples/task.retest.ts > saves a task')
    })

    test('keeps the name exactly as declared', () => {
      assert.equal(testId('a.retest.ts', ' spaced > nested ünï '), 'a.retest.ts >  spaced > nested ünï ')
      assert.equal(testId('a.retest.ts', ''), 'a.retest.ts > ')
    })

    test('takes a full title with the describe blocks in it', () => {
      assert.equal(testId('tests/archive.retest.ts', testTitle('archives a task', ['archive'])), 'tests/archive.retest.ts > archive > archives a task')
    })
  })

  describe('testTitle', () => {
    test('is the describe blocks, outermost first, then the name', () => {
      assert.equal(testTitle('saves a task'), 'saves a task')
      assert.equal(testTitle('saves a task', []), 'saves a task')
      assert.equal(testTitle('archives a task', ['tasks', 'archive']), 'tasks > archive > archives a task')
    })
  })

  describe('slug', () => {
    test('keeps a readable prefix and ends with a hash', () => {
      const result = assertSafe('Saves a task')
      assert.match(result, /^saves-a-task-[a-z0-9]{13}$/)
      assert.equal(slug('Saves a task'), result)
    })

    test('gives different texts different slugs', () => {
      const variants = ['Task', 'task', 'TASK', 'a b', 'a-b', 'a_b', 'a  b', 'a/b', 'a.b', 'café', 'cafe\u0301', 'cafe', '']
      const slugs = variants.map(assertSafe)
      assert.equal(new Set(slugs).size, variants.length)
    })

    test('gives ten thousand distinct test ids ten thousand distinct slugs', () => {
      const slugs = new Set<string>()
      for (let index = 0; index < 10_000; index++) slugs.add(slug(testId(`tests/file-${index % 7}.retest.ts`, `case ${index}`)))
      assert.equal(slugs.size, 10_000)
    })

    test('texts that differ only past the readable prefix still differ', () => {
      const prefix = 'a'.repeat(200)
      const first = assertSafe(`${prefix}-first`)
      const second = assertSafe(`${prefix}-second`)
      assert.notEqual(first, second)
      assert.equal(first.slice(0, 46), second.slice(0, 46))
    })

    test('removes everything unsafe in a path', () => {
      for (const text of ['../../etc/passwd', 'C:\\Windows\\System32', 'a\u0000b', 'con', 'a:b*c?d"e<f>g|h', '  ', '---', '.']) {
        const result = assertSafe(text)
        assert.doesNotMatch(result, /[./\\:\s]/)
      }
      assert.match(slug('../../etc/passwd'), /^etc-passwd-/)
      assert.match(slug('---'), /^[a-z0-9]{13}$/)
    })

    test('caps very long text at 60 characters', () => {
      assert.equal(assertSafe('a'.repeat(100_000)).length, 60)
      assert.equal(assertSafe('é'.repeat(10_000)).length, 60)
      assert.ok(assertSafe(`${'word '.repeat(20)}end`).length <= 60)
    })

    test('takes a shorter limit, down to the hash alone, and keeps it unique', () => {
      assert.match(slug('examples/task.retest.ts > saves a task', 40), /^examples-task-retest-ts-sa-[a-z0-9]{13}$/)
      assert.equal(slug('a'.repeat(1000), 40).length, 40)
      assert.match(slug('Saves a task', 13), /^[a-z0-9]{13}$/)
      assert.match(slug('Saves a task', 14), /^[a-z0-9]{13}$/)
      assert.match(slug('Saves a task', 15), /^s-[a-z0-9]{13}$/)
      assert.notEqual(slug('same start, first', 20), slug('same start, second', 20))
      for (const maxLength of [12, 0, -1, 40.5, Number.NaN]) {
        assert.throws(() => slug('x', maxLength), RangeError, String(maxLength))
      }
    })

    test('folds accents and compatibility forms, and drops other scripts', () => {
      assert.match(assertSafe('Café déjà vu'), /^cafe-deja-vu-/)
      assert.match(assertSafe('İstanbul'), /^istanbul-/)
      assert.match(assertSafe('ﬁle ＡＢＣ'), /^file-abc-/)
      assert.match(assertSafe('🚀 launch'), /^launch-/)
      assert.match(assertSafe('日本語のテスト'), /^[a-z0-9]{13}$/)
      assertSafe('\ud800 lone surrogate')
    })
  })

  describe('run folder paths', () => {
    test('fixed files', () => {
      assert.equal(eventsFile, 'events.jsonl')
      assert.equal(resultFile, 'result.json')
      assert.equal(browserLogFile, 'logs/browser.log')
    })

    test('each test file has its own log, which never takes the browser log', () => {
      assert.match(childLogFile('examples/task.retest.ts'), /^logs\/examples-task-retest-ts-[a-z0-9]{13}\.log$/)
      assert.notEqual(childLogFile('browser'), browserLogFile)
      assert.notEqual(childLogFile('a/b.retest.ts'), childLogFile('a-b.retest.ts'))
    })

    test("an attempt's files are named by the test's title, the attempt id, then the app and its target", () => {
      const id = testId('examples/task.retest.ts', 'saves a task')
      assert.equal(failureScreenshotFile(id, 'k3v9q0x2mb'), 'artifacts/saves-a-task-k3v9q0x2mb-failure.png')
      assert.equal(failureScreenshotFile(id, 'k3v9q0x2mb', 'web'), 'artifacts/saves-a-task-k3v9q0x2mb-web-failure.png')
      assert.equal(failureScreenshotFile(id, 'k3v9q0x2mb', 'desktop', 'chromium'), 'artifacts/saves-a-task-k3v9q0x2mb-desktop_chromium-failure.png')
      assert.equal(diagnosticsFile(id, 'k3v9q0x2mb', 'web'), 'diagnostics/saves-a-task-k3v9q0x2mb-web.jsonl')
      assert.equal(stepFile(testId('examples/task.retest.ts', testTitle('archives a task', ['archive'])), 'k3v9q0x2mb', '1.png'), 'artifacts/archive-archives-a-task-k3v9q0x2mb-steps/1.png')
      const long = failureScreenshotFile(testId('tests/a/very/deep/folder/file.retest.ts', 'checks every field of the very long sign up form'), 'k3v9q0x2mb', 'web')
      assert.equal(long, 'artifacts/checks-every-field-of-the-very-k3v9q0x2mb-web-failure.png', 'a long title is cut at a word, never the id')
      assert.equal(failureScreenshotFile(testId('a.retest.ts', 'x'.repeat(500)), 'k3v9q0x2mb'), `artifacts/${'x'.repeat(32)}-k3v9q0x2mb-failure.png`)
      assert.equal(failureScreenshotFile(testId('a.retest.ts', '日本語のテスト'), 'k3v9q0x2mb'), 'artifacts/test-k3v9q0x2mb-failure.png')
    })

    test('no two files of a run share a name, even on a file system that ignores case', () => {
      const title = testId('a.retest.ts', 'saves a task')
      const names = [
        // Two files, two describe blocks, two targets, a retry, a repeat and another share are each an attempt of their own.
        failureScreenshotFile(title, 'k3v9q0x2mb'),
        failureScreenshotFile(testId('b.retest.ts', 'saves a task'), 'k3v9q0x2mc'),
        failureScreenshotFile(testId('a.retest.ts', testTitle('saves a task', ['owner'])), 'k3v9q0x2md'),
        failureScreenshotFile(testId('a.retest.ts', testTitle('saves a task', ['member'])), 'k3v9q0x2me'),
        failureScreenshotFile(title, 'Attempt'),
        failureScreenshotFile(title, 'attempt'),
        // One attempt's apps and targets.
        ...[['web'], ['Web'], ['desktop', 'chrome'], ['desktop', 'chromium'], ['desktop', 'Chrome'], ['desktop-chrome'], ['web/popup-1'], ['../../etc']].map(([app, target]) => failureScreenshotFile(title, 'k3v9q0x2mb', app, target)),
      ]
      assert.equal(new Set(names.map((name) => name.toLowerCase())).size, names.length, names.join('\n'))
      for (const name of names) assert.equal(name, name.toLowerCase())
      assert.doesNotMatch(failureScreenshotFile(title, 'k3v9q0x2mb', '../../etc'), /\.\./)
    })

    test('names are safe on Windows, macOS and Linux', () => {
      const titles = ['CON', 'aux.', 'nul', 'a:b*c?d"e<f>g|h', 'ends with a dot.', 'ends with a space ', '../../etc/passwd', 'C:\\Windows\\System32', 'Café déjà vu', '']
      for (const title of titles) {
        for (const [app, target] of [[], ['web'], ['LPT1', 'COM1.'], ['a:b', ' x ']]) {
          for (const path of [failureScreenshotFile(testId('tests/x.retest.ts', title), 'k3v9q0x2mb', app, target), diagnosticsFile(testId('tests/x.retest.ts', title), 'k3v9q0x2mb', app, target), stepFile(testId('tests/x.retest.ts', title), 'k3v9q0x2mb', 'steps.json')]) {
            assert.equal(referenceProblem(path), undefined, path)
            for (const part of path.split('/')) {
              assert.match(part, /^[a-z0-9][a-z0-9_-]*(\.[a-z]+)?$/, path)
              assert.doesNotMatch(part.split('.')[0] ?? '', /^(con|prn|aux|nul|com\d|lpt\d)$/, path)
            }
          }
        }
      }
    })

    test('app servers and further browsers each get a log of their own', () => {
      assert.match(appLogFile('web'), /^logs\/app-web-[a-z0-9]{13}\.log$/)
      assert.notEqual(appLogFile('web'), appLogFile('Web'))
      assert.notEqual(appLogFile('web'), childLogFile('app web'))
      assert.match(targetBrowserLogFile('web=beta'), /^logs\/browser-web-beta-[a-z0-9]{13}\.log$/)
      assert.notEqual(targetBrowserLogFile('web=beta'), browserLogFile)
    })

    test('each state and target pair has its own state file, which no two pairs share', () => {
      assert.equal(statesFolder, 'states')
      assert.match(stateFile('signed-in', 'beta'), /^states\/signed-in-beta-[a-z0-9]{13}\.json$/)
      assert.notEqual(stateFile('signed-in', 'beta'), stateFile('signed', 'in-beta'))
      assert.notEqual(stateFile('signed-in', 'beta'), stateFile('signed-in', 'edge'))
      assert.doesNotMatch(stateFile('../x', '../y'), /\.\./)
    })

    test('an attempt id that is not already safe in a file name becomes a slug', () => {
      const unsafe = failureScreenshotFile('../../x > y', '../z')
      assert.match(unsafe, /^artifacts\/[a-z0-9-]+-failure\.png$/)
      assert.doesNotMatch(unsafe, /\.\.|\/.*\//)
      assert.notEqual(failureScreenshotFile('a > b', 'Attempt'), failureScreenshotFile('a > b', 'attempt'))
    })

    test('the default run folder is named by start time without colons', () => {
      assert.equal(defaultRunFolder(new Date('2026-09-30T09:15:00.000Z')), '.retest/runs/2026-09-30T09-15-00.000Z')
      assert.throws(() => defaultRunFolder(new Date(Number.NaN)), RangeError)
    })
  })
})

describe('redacted log finish', () => {
  // The redacted log's own finish, as an Electron app's log uses it when Retest stops reading output a process left: a
  // known secret's start is never written at the cut, and every loss, failure and bound is named.

  const cutoff = '\n[retest] Browser output reading stopped after verified process shutdown; later inherited output was not collected.\n'

  function capturedLog() {
    const lines: string[] = []
    let closed = false
    return { lines, closed: () => closed, writeFile: async (text: string) => { lines.push(text) }, close: async () => { closed = true } }
  }

  function observedOutput(streams: readonly PassThrough[], file: ReturnType<typeof capturedLog>, redactor?: Redactor) {
    const supplied = redactor ?? new Redactor()
    const output = writeRedactedLog(streams, file, (text) => supplied.redact(text), () => supplied.stream())
    const finished = Promise.withResolvers<void>()
    let finishes = 0
    let cancellations = 0
    return {
      finished: finished.promise,
      finishes: () => finishes,
      cancellations: () => cancellations,
      output: {
        closed: output.closed,
        writersRemain: () => streams.some((stream) => !stream.readableEnded && !stream.destroyed),
        finishReading: () => {
          finishes += 1
          assert.ok('finishReading' in output && typeof output.finishReading === 'function')
          output.finishReading()
          finished.resolve()
        },
        cancel: () => { cancellations += 1; output.cancel() },
      },
    }
  }

  test('reader finish preserves full multiline secrets and ordinary partial lines without releasing known prefixes', async () => {
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const file = capturedLog()
    const redactor = new Redactor()
    redactor.learn('password', 'sensitive-prefix\nsensitive-suffix')
    redactor.learn('token', 'tok-5512')
    const observed = observedOutput([stdout, stderr], file, redactor)
    stdout.write('typed sensitive-prefix\n')
    stdout.write('sensitive-suffix\nnormal tail')
    stderr.write('another tok-55')
    observed.output.finishReading()
    assert.deepEqual(await observed.output.closed, [])
    assert.equal(file.lines.join(''), `typed {{password}}\nnormal tailanother ${cutoff}`)
    assert.equal(file.lines.join('').includes('sensitive'), false)
    assert.equal(file.lines.join('').includes('tok-55'), false)
    assert.equal(file.closed(), true)
  })

  test('a redactor without safe cutoff support reports its withheld tail rather than releasing it', async () => {
    const stream = new PassThrough()
    const file = capturedLog()
    const redacting: OutputRedactor = { write: (text) => text, end: () => 'unsafe-prefix' }
    const output = writeRedactedLog([stream], file, (text) => text, () => redacting)
    stream.write('unsafe-prefix')
    assert.ok('finishReading' in output && typeof output.finishReading === 'function')
    output.finishReading()
    assert.deepEqual(await output.closed, [
      'The browser output redactor cannot safely finish a cut stream; its tail was dropped.',
      'The browser output redactor cannot safely redact a cutoff report; the report was dropped.',
    ])
    assert.equal(file.lines.join(''), '')
  })

  test('a line-only redactor cannot release a cut partial line that may be an unfinished known value', async () => {
    const stream = new PassThrough()
    const file = capturedLog()
    const redactor = new Redactor()
    redactor.learn('password', 'hunter2')
    const output = writeRedactedLog([stream], file, (text) => redactor.redact(text))
    stream.write('complete hunter2\nsafe hunt')
    assert.ok('finishReading' in output && typeof output.finishReading === 'function')
    output.finishReading()
    assert.deepEqual(await output.closed, [
      'A cut output line could not be checked for an unfinished secret without a streaming redactor, so it was dropped.',
      'The browser output redactor cannot safely redact a cutoff report; the report was dropped.',
    ])
    assert.equal(file.lines.join(''), 'complete {{password}}\n')
    assert.equal(file.lines.join('').includes('hunt'), false)
  })

  test('reader finish retains read errors while flushing accepted redacted lines and closing the log', async () => {
    const stream = new PassThrough()
    const file = capturedLog()
    const redactor = new Redactor()
    redactor.learn('password', 'hunter2')
    const observed = observedOutput([stream], file, redactor)
    stream.write('accepted hunter2\n')
    stream.emit('error', new Error('fixture read failed'))
    observed.output.finishReading()
    assert.deepEqual(await observed.output.closed, ["Could not read the browser's output: fixture read failed"])
    assert.equal(file.lines.join(''), `accepted {{password}}\n${cutoff}`)
    assert.equal(file.closed(), true)
  })

  test('reader finish preserves redactor failures at construction, data, cutoff and its own marker', async (context) => {
    for (const stage of ['construct', 'data', 'cut', 'marker'] as const) {
      await context.test(stage, async () => {
        const stream = new PassThrough()
        const file = capturedLog()
        const output = writeRedactedLog([stream], file, (text) => {
          if (stage === 'marker' && text === cutoff) throw new Error('private marker data')
          return text
        }, () => {
          if (stage === 'construct') throw new Error('private construction data')
          return {
            write: (text: string) => {
              if (stage === 'data' || (stage === 'marker' && text === cutoff)) throw new Error('private data')
              return text
            },
            end: () => '',
            cut: () => { if (stage === 'cut') throw new Error('private cutoff data'); return '' },
          }
        })
        stream.write('ordinary line\n')
        assert.ok('finishReading' in output && typeof output.finishReading === 'function')
        output.finishReading()
        assert.deepEqual(await output.closed, ['The browser output redactor failed; its output was dropped.'])
        assert.equal(file.lines.join('').includes('private'), false)
        assert.equal(file.closed(), true)
      })
    }
  })

  test('a failed redactor stays disabled for later partial secret text at cutoff', async (context) => {
    for (const stage of ['construct', 'data'] as const) {
      await context.test(stage, async () => {
        const stream = new PassThrough()
        const file = capturedLog()
        const writes: string[] = []
        let constructions = 0
        const output = writeRedactedLog([stream], file, (text) => text, () => {
          constructions += 1
          if (constructions > 1) return new Redactor().stream()
          if (stage === 'construct') throw new Error('private constructor failure')
          return {
            write: (text: string) => { writes.push(text); if (writes.length === 1) throw new Error('private data failure'); return text },
            end: () => '',
            cut: () => '',
          }
        })
        if (stage === 'data') stream.write('first\n')
        stream.write('hunter2')
        assert.ok('finishReading' in output && typeof output.finishReading === 'function')
        output.finishReading()
        const problems = await output.closed
        assert.deepEqual(problems, ['The browser output redactor failed; its output was dropped.'])
        assert.deepEqual(writes, stage === 'data' ? ['first\n'] : [])
        assert.equal(file.lines.join(''), cutoff)
        assert.equal(file.lines.join('').includes('hunter2'), false)
        assert.equal(problems.join(' ').includes('private'), false)
      })
    }
  })

  test('cutoff and loss markers use streaming cut so a known incomplete prefix is withheld', async () => {
    const stream = new PassThrough()
    const file = capturedLog()
    const redactor = new Redactor()
    redactor.learn('first', 'output was not collected.\nremaining-secret')
    redactor.learn('second', 'from the browser log.\nremaining-secret')
    const observed = observedOutput([stream], file, redactor)
    stream.write('x'.repeat(70 * 1024))
    observed.output.finishReading()
    assert.match((await observed.output.closed).join(' '), /oversized/)
    assert.equal(file.lines.join('').includes('output was not collected.'), false)
    assert.equal(file.lines.join('').includes('from the browser log.'), false)
    assert.ok(file.lines[0]?.endsWith('later inherited '))
    assert.ok(file.lines[1]?.endsWith(' '))
  })

  test('a loss-marker redactor exception is reported without retaining its private exception text', async () => {
    const stream = new PassThrough()
    const file = capturedLog()
    const output = writeRedactedLog([stream], file, (text) => {
      if (text.startsWith('[retest] Retest dropped')) throw new Error('private loss marker exception')
      return text
    })
    stream.end(`${'x'.repeat(70 * 1024)}\n`)
    const problems = await output.closed
    assert.match(problems.join(' '), /oversized/)
    assert.ok(problems.includes('The browser output redactor failed; its output was dropped.'))
    assert.equal(problems.join(' ').includes('private'), false)
    assert.equal(file.lines.join('').includes('private'), false)
  })

  test('reader finish returns file write, cutoff report and close errors', async () => {
    const stream = new PassThrough()
    const output = writeRedactedLog([stream], {
      writeFile: async () => { throw new Error('disk full') },
      close: async () => { throw new Error('close failed') },
    }, (text) => text, () => new Redactor().stream())
    stream.write('one\n')
    assert.ok('finishReading' in output && typeof output.finishReading === 'function')
    output.finishReading()
    assert.deepEqual(await output.closed, [
      "Could not write the browser's redacted output: disk full",
      "Could not write the browser log's cutoff report: disk full",
      'Could not close the browser log: close failed',
    ])
  })

  test('reader finish retains the queue byte and line bounds and reports both overflow and cutoff', async () => {
    const stream = new PassThrough()
    const first = Promise.withResolvers<void>()
    const file = capturedLog()
    const output = writeRedactedLog([stream], { writeFile: async (text) => { await first.promise; await file.writeFile(text) }, close: file.close }, (text) => text, () => new Redactor().stream())
    for (let line = 0; line < 4000; line += 1) stream.write(`${'x'.repeat(1000)}\n`)
    assert.ok('finishReading' in output && typeof output.finishReading === 'function')
    output.finishReading()
    first.resolve()
    assert.match((await output.closed).join(' '), /pending log limit/)
    assert.ok(file.lines.length <= 1026)
    assert.ok(Buffer.byteLength(file.lines.join('')) < 1024 * 1024 + 1024)
    assert.ok(file.lines.includes(cutoff), 'the one bounded cutoff marker survives queue overflow')
    assert.match(file.lines.at(-1) ?? '', /Retest dropped/)
  })

  test('reader finish preserves oversized-line loss and never joins a held secret prefix across the loss', async () => {
    const stream = new PassThrough()
    const file = capturedLog()
    const redactor = new Redactor()
    redactor.learn('password', 'sensitive-prefix\nsensitive-suffix')
    const observed = observedOutput([stream], file, redactor)
    stream.write('typed sensitive-prefix\n')
    stream.write('x'.repeat(70 * 1024))
    observed.output.finishReading()
    assert.match((await observed.output.closed).join(' '), /1 oversized output lines/)
    assert.equal(file.lines.join('').includes('sensitive-prefix'), false)
    assert.ok(file.lines.includes(cutoff))
    assert.match(file.lines.at(-1) ?? '', /Retest dropped/)
  })
})

describe('secret search', () => {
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
})

describe('desktop legacy record', () => {
  const desktopOnly = { skip: process.platform === 'darwin' ? false : 'the desktop kernel lock requires macOS' }
  // Native apps run on macOS only, so their readers' records exist nowhere else Retest runs.
  const macReaders = { skip: unixOnly('native apps do not run on Windows') }

  async function fixture(t: TestContext, gone: boolean): Promise<{ root: string; process: OwnedProcessIdentity }> {
    const root = await mkdtemp(join(await realpath(tmpdir()), 'retest-record-recovery-'))
    const child = process.platform === 'win32' ? spawn(process.execPath, ['-e', 'setTimeout(() => {}, 300_000)'], { stdio: 'ignore' }) : spawn('/bin/sleep', ['300'], { stdio: 'ignore' })
    const ended = once(child, 'exit')
    assert.ok(child.pid !== undefined)
    const identity = await identityOf(child.pid)
    assert.ok(identity !== undefined)
    const end = async (): Promise<void> => {
      if (child.exitCode !== null || child.signalCode !== null) return
      const current = await identityOf(identity.pid)
      assert.ok(current !== undefined && current.startedAt === identity.startedAt && current.command === identity.command)
      child.kill('SIGTERM')
      await ended
    }
    t.after(async () => { await end(); await rm(root, { recursive: true, force: true }) })
    if (gone) await end()
    return { root, process: identity }
  }

  // The fixture's process as this platform reads it: `ps` on Unix, retest-supervisor on Windows.
  async function identityOf(pid: number): Promise<OwnedProcessIdentity | undefined> {
    if (process.platform !== 'win32') return (await readProcessTable()).find(entry => entry.pid === pid)
    const read = readHeldProcess(pid)
    return read === undefined ? undefined : { pid: read.pid, parentPid: read.parentPid ?? 0, groupId: 0, startedAt: read.startedAt, command: read.image ?? '' }
  }

  for (const marker of [undefined, 1, 2]) {
    test(`desktop record version ${String(marker)} with an absent holder is replaced with a current record`, desktopOnly, async t => {
      const { root, process: identity } = await fixture(t, true)
      const path = join(root, 'desktop.lock')
      const file = join(root, 'desktop.json')
      await writeFile(file, JSON.stringify({ startTimeVersion: marker, pid: identity.pid, startedAt: new Date().toISOString(), holderStartedAt: 'old-zone start', holderCommand: identity.command, runnerApps: [] }))
      const taken = await takeDesktopLock({ path, tools: systemTools })
      try {
        assert.equal(taken.ok, true, taken.ok ? '' : taken.failure.message)
        const record: unknown = JSON.parse(await readFile(file, 'utf8'))
        assert.ok(typeof record === 'object' && record !== null && 'startTimeVersion' in record && record.startTimeVersion === 1 && 'pid' in record && record.pid === globalThis.process.pid)
      } finally { if (taken.ok) await taken.lock.release() }
    })
  }

  for (const marker of [undefined, 1, 2]) {
    test(`desktop record version ${String(marker)} with a present mismatched holder is refused by file without replacing it`, desktopOnly, async t => {
      const { root, process: identity } = await fixture(t, false)
      const path = join(root, 'desktop.lock')
      const file = join(root, 'desktop.json')
      const original = JSON.stringify({ startTimeVersion: marker, pid: identity.pid, startedAt: new Date().toISOString(), holderStartedAt: 'old-zone start', holderCommand: identity.command, runnerApps: [] })
      await writeFile(file, original)
      const taken = await takeDesktopLock({ path, tools: systemTools })
      try {
        assert.equal(taken.ok, false)
        if (!taken.ok) {
          assert.ok(taken.failure.message.includes(file))
          assert.match(taken.failure.message, /Remove .*once no runner is running/)
          if (marker !== 1) assert.match(taken.failure.message, /cannot confirm.*time zone/)
        }
        assert.equal(await readFile(file, 'utf8'), original)
      } finally { if (taken.ok) await taken.lock.release() }
    })
  }

  test('a legacy desktop record keeps a present runner even when its holder is absent', desktopOnly, async t => {
    const holder = await fixture(t, true)
    const runner = await fixture(t, false)
    const path = join(holder.root, 'desktop.lock')
    const file = join(holder.root, 'desktop.json')
    const original = JSON.stringify({ pid: holder.process.pid, startedAt: new Date().toISOString(), holderCommand: holder.process.command, holderStartedAt: holder.process.startedAt, runnerApps: [{ pid: runner.process.pid, command: runner.process.command, startedAt: 'old-zone start' }] })
    await writeFile(file, original)
    const taken = await takeDesktopLock({ path, tools: systemTools })
    try {
      assert.equal(taken.ok, false)
      if (!taken.ok) assert.ok(taken.failure.message.includes(file))
      assert.equal(await readFile(file, 'utf8'), original)
    } finally { if (taken.ok) await taken.lock.release() }
  })

  for (const gone of [true, false]) {
    test(`legacy native folder record whose PID is ${gone ? 'absent is removed' : 'present is retained with its file'}`, macReaders, async t => {
      const { root, process: identity } = await fixture(t, gone)
      const folder = join(root, 'retest-executor-legacy')
      const file = join(folder, 'retest-owner.json')
      await mkdir(folder)
      await writeFile(file, JSON.stringify({ pid: identity.pid, startedAt: 'old-zone start' }))
      const report = await sweepOwnedFolders(systemTools, root)
      assert.equal(existsSync(folder), !gone)
      if (gone) assert.deepEqual(report.removed, [folder])
      else { assert.ok(report.problems.join(' ').includes(file)); assert.match(report.problems.join(' '), /once no runner is running/) }
    })
    test(`legacy media owner whose PID is ${gone ? 'absent is gone' : 'present stays unconfirmed'}`, async t => {
      const { process: identity } = await fixture(t, gone)
      assert.equal(await processRuns({ pid: identity.pid, startedAt: 'old-zone start' }), gone ? false : undefined)
    })
    test(`legacy local install generation whose PID is ${gone ? 'absent is passed over' : 'present is refused by file'}`, async t => {
      const { root, process: identity } = await fixture(t, gone)
      const machine = await readMachine({ platform: process.platform })
      assert.ok(machine.ok)
      const folder = join(root, 'install.lock')
      const file = join(folder, '1.json')
      await mkdir(folder)
      const original = JSON.stringify({ version: 1, token: 'legacy', machine: machine.machine.id, host: machine.machine.host, pid: identity.pid, start: 123456, since: new Date().toISOString(), command: identity.command })
      await writeFile(file, original)
      const taken = await takeInstallLock(folder)
      try {
        assert.equal(taken.ok, gone, taken.ok ? '' : taken.message)
        if (gone) assert.ok(existsSync(join(folder, '2.json')))
        else { assert.ok(!taken.ok && taken.message.includes(file)); assert.equal(await readFile(file, 'utf8'), original) }
      } finally { if (taken.ok) await taken.release() }
    })
  }

  for (const reader of ['native', 'media', 'install'] as const) {
    test(`current ${reader} record with a present PID and mismatched start cannot free anything`, { skip: reader === 'native' ? macReaders.skip : false }, async t => {
      const { root, process: identity } = await fixture(t, false)
      if (reader === 'media') {
        assert.equal(await processRuns({ startTimeVersion: 1, pid: identity.pid, startedAt: 'mismatched start' }), undefined)
        return
      }
      if (reader === 'install') {
        const machine = await readMachine({ platform: process.platform })
        assert.ok(machine.ok)
        const path = join(root, 'install.lock')
        await mkdir(path)
        await writeFile(join(path, '1.json'), JSON.stringify({ version: 2, token: 'current', machine: machine.machine.id, host: machine.machine.host, pid: identity.pid, start: { clock: 'utc-seconds', value: 1 }, since: new Date().toISOString(), command: identity.command }))
        const taken = await takeInstallLock(path)
        try { assert.equal(taken.ok, false) } finally { if (taken.ok) await taken.release() }
        assert.ok(!existsSync(join(path, '2.json')))
        return
      }
      const path = join(root, 'retest-executor-current')
      await mkdir(path)
      await writeFile(join(path, 'retest-owner.json'), JSON.stringify({ startTimeVersion: 1, pid: identity.pid, startedAt: 'mismatched start' }))
      assert.deepEqual((await sweepOwnedFolders(systemTools, root)).removed, [])
      assert.ok(existsSync(path))
    })
  }

  for (const gone of [true, false]) {
    test(`pre-machine-tag local install generation with a string start and ${gone ? 'absent' : 'present'} PID follows the absence rule`, async t => {
      const { root, process: identity } = await fixture(t, gone)
      const folder = join(root, 'install.lock')
      const file = join(folder, '1.json')
      await mkdir(folder)
      await writeFile(file, JSON.stringify({ version: 1, token: 'legacy-local', pid: identity.pid, startedAt: 'old-zone start', command: identity.command }))
      const taken = await takeInstallLock(folder)
      try {
        assert.equal(taken.ok, gone)
        if (!gone) assert.ok(!taken.ok && taken.message.includes(file))
        else assert.ok(existsSync(join(folder, '2.json')))
      } finally { if (taken.ok) await taken.release() }
    })
  }

  test('an absent foreign install holder is never treated as a gone local holder', async t => {
    const { root, process: identity } = await fixture(t, true)
    const folder = join(root, 'install.lock')
    await mkdir(folder)
    await writeFile(join(folder, '1.json'), JSON.stringify({ version: 1, token: 'foreign', machine: 'another boot namespace', host: 'another host', pid: identity.pid, start: 'old-zone start', command: identity.command }))
    const taken = await takeInstallLock(folder)
    try { assert.equal(taken.ok, false) } finally { if (taken.ok) await taken.release() }
    assert.ok(!existsSync(join(folder, '2.json')))
  })

  test('a media sweep refuses a present legacy owner by its exact events file and safe removal condition', async () => {
    const root = tempProject({
      'retest.config.ts': `import { chromium, defineConfig } from '@rehearsal-labs/retest'; export default defineConfig({apps:{web:chromium({baseUrl:'http://127.0.0.1:4173',executablePath:'/fake/chrome'})},recording:{record:true}})`,
      'tests/one.retest.ts': `import { expect,test } from '@rehearsal-labs/retest'; test('one', async({page})=>{await page.goto('/');await expect(page.getByTestId('save-task')).toBeVisible()})`,
    })
    const previous = await recordProject(root, { files: ['tests/one.retest.ts'], startMedia: fakeMediaStarter().start })
    const current = newRunFolder()
    const old = join(dirname(current), 'legacy')
    renameSync(previous.folder, old)
    rmSync(join(old, 'result.json'))
    const original = previous.events.map(event => JSON.stringify(event.type === 'media.started' ? { ...event, media: { ...event.media, owner: { pid: process.pid, startedAt: 'old-zone start' } } } : event)).join('\n') + '\n'
    const file = join(old, 'events.jsonl')
    writeFileSync(file, original)
    const fake = fakeMediaStarter()
    const run = await recordProject(root, { files: ['tests/one.retest.ts'], startMedia: fake.start, folder: current })
    assert.deepEqual(fake.started[0]?.leftoverRequests, [])
    const notes = run.events.filter(event => event.type === 'media.leftovers')
    assert.equal(notes.length, 1)
    assert.equal(notes[0]?.status, 'unconfirmed')
    assert.ok(notes[0]?.problem?.includes(file))
    assert.match(notes[0]?.problem ?? '', /Remove .*once no runner is running/)
    assert.equal(readFileSync(file, 'utf8'), original)
  })
})

describe('cross-platform task store', () => {
  // The fixture service's task store on a clock the test moves, so what each client sees can be read at any moment.

  const phone: Session = { id: 'session-phone', account: 'ada', client: 'ios' }
  const web: Session = { id: 'session-web', account: 'ada', client: 'web' }
  const desk: Session = { id: 'session-desk', account: 'ada', client: 'macos' }

  function store(sync: SyncPolicy, stateFile?: string): { tasks: TaskStore; advance(ms: number): void } {
    let now = 1_000_000
    const tasks = new TaskStore({ sync, now: () => now, ...(stateFile === undefined ? {} : { stateFile }) })
    return { tasks, advance: (ms) => { now += ms } }
  }

  function shape(view: TaskView | undefined): Pick<TaskView, 'title' | 'done' | 'revision'> | undefined {
    return view === undefined ? undefined : { title: view.title, done: view.done, revision: view.revision }
  }

  const webToDesk: SyncPolicy = { delayMs: 100, broken: { kind: 'links', links: [{ from: 'web', to: 'macos' }] } }

  describe('a change that never reaches a client', () => {
    test('stays hidden from it under a later change merged onto it', () => {
      const { tasks, advance } = store(webToDesk)
      const created = tasks.create(phone, 'Made on the phone')
      advance(200)
      tasks.update(web, created.id, { done: true })
      advance(200)
      assert.deepEqual(shape(tasks.update(phone, created.id, { title: 'Renamed on the phone' })), { title: 'Renamed on the phone', done: true, revision: 3 }, 'the phone saw the web change')
      advance(200)
      assert.deepEqual(shape(tasks.read(desk, created.id)), { title: 'Renamed on the phone', done: false, revision: 3 }, "the web's done never reaches the desktop, not even through the phone's rename")
      assert.deepEqual(shape(tasks.list(desk).find((task) => task.id === created.id)), { title: 'Renamed on the phone', done: false, revision: 3 })
      assert.deepEqual(shape(tasks.read(web, created.id)), { title: 'Renamed on the phone', done: true, revision: 3 })
    })

    test('keeps a task it created away from that client whatever later changes the others make', () => {
      const { tasks, advance } = store(webToDesk)
      const created = tasks.create(web, 'Made on the web')
      advance(200)
      tasks.update(phone, created.id, { done: true })
      advance(200)
      assert.equal(tasks.read(desk, created.id), undefined)
      assert.equal(tasks.list(desk).some((task) => task.id === created.id), false)
      assert.equal(tasks.update(desk, created.id, { title: 'From the desk' }), undefined, 'the desktop cannot change a task it cannot see')
    })

    test('is kept so after a restart from the state file', async (t) => {
      const folder = await mkdtemp(join(tmpdir(), 'retest-store-'))
      t.after(() => rm(folder, { recursive: true, force: true }))
      const stateFile = join(folder, 'state.json')
      const first = store(webToDesk, stateFile)
      const created = first.tasks.create(phone, 'Made on the phone')
      first.advance(200)
      first.tasks.update(web, created.id, { done: true })
      first.tasks.update(phone, created.id, { title: 'Renamed on the phone' })
      const restarted = store(webToDesk, stateFile)
      restarted.advance(10_000)
      assert.deepEqual(shape(restarted.tasks.read(desk, created.id)), { title: 'Renamed on the phone', done: false, revision: 3 })
    })
  })

  describe('a change only waiting out its delay', () => {
    test('is kept under a change merged onto it, which its maker sees at once', () => {
      const { tasks, advance } = store({ delayMs: 800, broken: { kind: 'off' } })
      const created = tasks.create(web, 'Shared task')
      advance(1000)
      tasks.update(web, created.id, { done: true })
      assert.equal(tasks.read(phone, created.id)?.done, false, 'the phone has not seen the web change yet')
      assert.deepEqual(shape(tasks.update(phone, created.id, { title: 'Shared task, renamed' })), { title: 'Shared task, renamed', done: true, revision: 3 })
      advance(1000)
      for (const session of [web, phone, desk]) assert.deepEqual(shape(tasks.read(session, created.id)), { title: 'Shared task, renamed', done: true, revision: 3 })
    })
  })
})

describe('doctor media', () => {
  // Doctor's recording row follows what a run records with: Playwright's own ffmpeg, for a web app, a phone or a Mac
  // app. The environment finds no ffmpeg, so nothing is started.

  const appPath = join(tempFolder('retest-doctor-media-app-'), 'Tasks.app')
  mkdirSync(join(appPath, 'Contents'), { recursive: true })
  // Playwright looks for its ffmpeg in this empty folder alone, and PATH holds no tool.
  const env = { PATH: '', PLAYWRIGHT_BROWSERS_PATH: tempFolder('retest-doctor-media-browsers-') }
  function subjects(rows: readonly { readonly subject: string }[]): string[] {
    return rows.map((row) => row.subject)
  }

  describe('the recording rows doctor gives', () => {
    test('nothing when the config records no app', async () => {
      const config = loadedConfig(tempFolder('retest-doctor-media-'), { apps: { web: chromium() }, recording: { record: false } })
      assert.deepEqual(await checkMedia(config, env), [])
    })

    test("a recorded web app needs Playwright's ffmpeg alone, and the fix is retest install", async () => {
      const config = loadedConfig(tempFolder('retest-doctor-media-'), { apps: { web: chromium() }, recording: { record: true } })
      const rows = await checkMedia(config, env)
      assert.deepEqual(subjects(rows), ['ffmpeg'])
      const [row] = rows
      assert.equal(row?.ok, false)
      assert.match(row?.text ?? '', /^Playwright's ffmpeg \d+ is not at /)
      assert.equal(row?.fix, 'Run npx retest install chromium, which installs ffmpeg beside the browser.')
    })

    test("a recorded Mac app needs Playwright's ffmpeg too, and a web app beside it adds no second row", async () => {
      const mac = loadedConfig(tempFolder('retest-doctor-media-'), { apps: { desk: { platform: 'macos', appPath } }, recording: { record: true } })
      const rows = await checkMedia(mac, env)
      assert.deepEqual(subjects(rows), ['ffmpeg'])
      assert.equal(rows[0]?.fix, 'Run npx retest install chromium, which installs ffmpeg beside the browser.')
      const both = loadedConfig(tempFolder('retest-doctor-media-'), { apps: { desk: { platform: 'macos', appPath }, web: chromium() }, recording: { record: true } })
      assert.deepEqual(subjects(await checkMedia(both, env)), ['ffmpeg'])
    })

    test('an app the config does not record adds no row', async () => {
      const config = loadedConfig(tempFolder('retest-doctor-media-'), { apps: { desk: { platform: 'macos', appPath }, web: chromium() }, recording: { record: false, apps: { web: true } } })
      assert.deepEqual(subjects(await checkMedia(config, env)), ['ffmpeg'])
    })
  })
})

describe('guide command', () => {
  async function call(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    const fake = fakeCli({ cwd: temporaryFolder() })
    const code = await fake.cli(args)
    return { code, stdout: fake.stdout.text, stderr: fake.stderr.text }
  }

  function skillText(path: string): string {
    return readFileSync(join(skillFolder, ...path.split('/')), 'utf8')
  }

  describe('retest guide', () => {
    test('with no topic, prints SKILL.md without its front matter: what the skill is for, then each topic on one line', async () => {
      const { code, stdout, stderr } = await call(['guide'])
      assert.equal(code, 0, stderr)
      assert.equal(stderr, '')
      assert.match(stdout, /^# Retest\n/)
      assert.ok(skillText('SKILL.md').endsWith(stdout), 'the rest of SKILL.md, as it is')
      assert.doesNotMatch(stdout, /^---$|^name: |^description: /m)
      assert.match(stdout, /Never change a check to get green\./)
      for (const topic of topicNames()) {
        assert.match(stdout, new RegExp(`^- \\[${topic}\\]\\(references/${topic}\\.md\\): \\S.*$`, 'm'), topic)
      }
      const lines = skillText('SKILL.md').trimEnd().split('\n')
      assert.ok(lines.length < 60, `SKILL.md has ${lines.length} lines, expected under 60`)
      assert.match(stdout, /^# Retest\n\n[\s\S]*?## Write, run and read one test\n/)
      assert.doesNotMatch(stdout.slice(0, 300), /fix the app/i)
      assert.match(stdout, /secrets:\s*\{\s*password:\s*env\('[^']+'\)\s*\}/)
      assert.match(stdout, /fill\(secret\('password'\)\)/)
      assert.match(stdout, /a red check means the app is wrong until you prove otherwise/)
      assert.match(stdout, /tool_timeout_sec = 600/)
      assert.match(stdout, /write `npx retest` for every call/)
      assert.match(stdout, /`look` tool with `session: "s1"`/)
      assert.match(stdout, /no raw Playwright access is a clean pass/)
      assert.doesNotMatch(stdout, /\buser\b|;/)
      assert.doesNotMatch(skillText('references/shape.md'), /env\('APP_PASSWORD'\)/)
    })

    test('prints each topic exactly as its file holds it', async () => {
      assert.deepEqual(topicNames(), ['fix', 'playwright', 'refused', 'rules', 'shape', 'write'])
      for (const topic of topicNames()) {
        const { code, stdout, stderr } = await call(['guide', topic])
        assert.equal(code, 0, `${topic}: ${stderr}`)
        assert.equal(stdout, skillText(`references/${topic}.md`), topic)
      }
      assert.match((await call(['guide', 'rules'])).stdout, /^# The nine rules\n/)
    })

    test('lists and prints the user documentation pages under docs/', async () => {
      const index = await call(['guide', 'docs'])
      assert.equal(index.code, 0, index.stderr)
      assert.match(index.stdout, /^# Documentation pages\n/)
      assert.match(index.stdout, /^- docs\/start: Get started$/m)
      assert.match(index.stdout, /^- docs\/write: Write tests$/m)
      assert.match(index.stdout, /^- docs\/reference\/cli: CLI reference$/m)
      assert.doesNotMatch(index.stdout, /releasing|architecture|migrating-to-0\.6|compatibility/)
      const start = await call(['guide', 'docs/start'])
      assert.equal(start.code, 0, start.stderr)
      assert.match(start.stdout, /^# Get started\n/)
      const docsWrite = await call(['guide', 'docs/write'])
      assert.equal(docsWrite.code, 0, docsWrite.stderr)
      assert.match(docsWrite.stdout, /^# Write tests\n/)
      const refCli = await call(['guide', 'docs/reference/cli'])
      assert.equal(refCli.code, 0, refCli.stderr)
      assert.match(refCli.stdout, /^# CLI reference\n/)
      const bare = await call(['guide', 'start'])
      assert.equal(bare.code, 2)
    })

    test('an unknown topic fails, with the topic it is close to or else every topic', async () => {
      const close = await call(['guide', 'rlues'])
      assert.equal(close.code, 2)
      assert.equal(close.stdout, '')
      assert.equal(close.stderr, 'error: Unknown topic rlues. Did you mean rules?\nSee retest help guide.\n')
      const far = await call(['guide', 'deploy'])
      assert.equal(far.code, 2)
      assert.equal(far.stderr, 'error: Unknown topic deploy. The topics are fix, playwright, refused, rules, shape and write.\nSee retest help guide.\n')
    })

    test('takes one topic at most, and no options', async () => {
      const two = await call(['guide', 'fix', 'rules'])
      assert.equal(two.code, 2)
      assert.equal(two.stderr, 'error: guide takes one topic at most.\nSee retest help guide.\n')
      const option = await call(['guide', '--json'])
      assert.equal(option.code, 2)
      assert.match(option.stderr, /^error: Unknown option --json\./)
    })

    test('is in the list of commands, which points coding agents to it', async () => {
      const { stdout } = await call(['--help'])
      assert.match(stdout, /\n {2}guide \[topic\] {13}Print a skill topic or a documentation page\n/)
      assert.match(stdout, /\nCoding agents learn to fix and write tests with retest guide\.\n/)
    })
  })

  describe('reading the skill', () => {
    test('a skill folder that is not there is named, with what to do', () => {
      const missing = join(temporaryFolder(), 'skill')
      for (const read of [() => topicNames(missing), () => readSkill(missing), () => readTopic(undefined, missing)]) {
        assert.throws(read, (error: unknown) => error instanceof CliError && error.message.startsWith(`Retest's skill could not be read from ${missing}: `) && error.message.endsWith('. Install Retest again.'))
      }
    })

    test('the files init copies are SKILL.md and the topics, and nothing else in the folder', () => {
      assert.deepEqual(
        readSkill().map((file) => file.path),
        ['SKILL.md', ...topicNames().map((topic) => `references/${topic}.md`)],
      )
    })
  })
})

describe('install compiler errors', () => {
  // What cargo prints on standard error when rustc refuses the crate: its progress, a warning, the error with its file,
  // line, source and help, rustc's pointer to the explanation and cargo's closing line.
  const typeError = [
    '   Compiling windows-link v0.2.1',
    '   Compiling windows-sys v0.61.2',
    '   Compiling retest-supervisor v0.1.0 (C:\\Users\\ada\\AppData\\Local\\retest\\supervisor\\source\\supervisor)',
    'warning: unused import: `HashSet`',
    '  --> src\\jobs.rs:10:33',
    '   |',
    '10 | use std::collections::{HashMap, HashSet};',
    '   |                                 ^^^^^^^',
    '   |',
    '   = note: `#[warn(unused_imports)]` on by default',
    '',
    'error[E0308]: mismatched types',
    '   --> src\\jobs.rs:412:24',
    '    |',
    '412 |     let count: usize = list.NumberOfProcessIdsInList;',
    '    |                -----   ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^ expected `usize`, found `u32`',
    '    |                |',
    '    |                expected due to this',
    '    |',
    "help: you can convert a `u32` to a `usize` and panic if the converted value doesn't fit",
    '    |',
    '412 |     let count: usize = list.NumberOfProcessIdsInList.try_into().unwrap();',
    '    |                                                     ++++++++++++++++++++',
    '',
    'For more information about this error, try `rustc --explain E0308`.',
    'warning: `retest-supervisor` (bin "retest-supervisor") generated 1 warning',
    'error: could not compile `retest-supervisor` (bin "retest-supervisor") due to 1 previous error; 1 warning emitted',
    '',
  ].join('\r\n')

  const typeErrorLines = [
    'error[E0308]: mismatched types',
    '   --> src\\jobs.rs:412:24',
    '    |',
    '412 |     let count: usize = list.NumberOfProcessIdsInList;',
    '    |                -----   ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^ expected `usize`, found `u32`',
    '    |                |',
    '    |                expected due to this',
    '    |',
    "help: you can convert a `u32` to a `usize` and panic if the converted value doesn't fit",
    '    |',
    '412 |     let count: usize = list.NumberOfProcessIdsInList.try_into().unwrap();',
    '    |                                                     ++++++++++++++++++++',
  ]

  // What cargo 1.100.0 printed on standard error for `retest install supervisor` on GitHub's Windows runner, word for word.
  const linkerError = [
    '   Compiling windows-link v0.2.1',
    '   Compiling retest-supervisor v0.1.0 (C:\\Users\\runneradmin\\AppData\\Local\\retest\\supervisor\\supervisor-0.1.0-x86_64-pc-windows-msvc.staging-2484-c47f2a46-6b24-4ece-9145-0df1e5df7e9e\\source\\supervisor)',
    '   Compiling windows-sys v0.61.2',
    'error: linking with `link.exe` failed: exit code: 1104',
    '  |',
    '  = note: "C:\\\\Program Files\\\\Microsoft Visual Studio\\\\18\\\\Enterprise\\\\VC\\\\Tools\\\\MSVC\\\\14.52.37025\\\\bin\\\\HostX64\\\\x64\\\\link.exe" "/NOLOGO" "<1 object files omitted>" "C:\\\\Users\\\\runneradmin\\\\AppData\\\\Local\\\\retest\\\\supervisor\\\\supervisor-0.1.0-x86_64-pc-windows-msvc.staging-2484-c47f2a46-6b24-4ece-9145-0df1e5df7e9e\\\\target\\\\x86_64-pc-windows-msvc\\\\release\\\\build\\\\retest-supervisor/373eac92e6da5441\\\\out\\\\rustczSbTKe/{libwindows_sys-fa11dbc0912446d5,libstd-389636fd4dca543a}.rlib" "<sysroot>\\\\lib\\\\rustlib\\\\x86_64-pc-windows-msvc\\\\lib/libcompiler_builtins-*.rlib" "kernel32.lib" "kernel32.lib" "ntdll.lib" "userenv.lib" "ws2_32.lib" "dbghelp.lib" "synchronization.lib" "/defaultlib:msvcrt" "/NXCOMPAT" "/OUT:C:\\\\Users\\\\runneradmin\\\\AppData\\\\Local\\\\retest\\\\supervisor\\\\supervisor-0.1.0-x86_64-pc-windows-msvc.staging-2484-c47f2a46-6b24-4ece-9145-0df1e5df7e9e\\\\target\\\\x86_64-pc-windows-msvc\\\\release\\\\build\\\\retest-supervisor/373eac92e6da5441\\\\out\\\\retest_supervisor.exe" "/OPT:REF,ICF" "/DEBUG" "/PDBALTPATH:%_PDB%" "/NATVIS:<sysroot>\\\\lib\\\\rustlib\\\\etc\\\\intrinsic.natvis" "/NATVIS:<sysroot>\\\\lib\\\\rustlib\\\\etc\\\\liballoc.natvis" "/NATVIS:<sysroot>\\\\lib\\\\rustlib\\\\etc\\\\libcore.natvis" "/NATVIS:<sysroot>\\\\lib\\\\rustlib\\\\etc\\\\libstd.natvis"',
    '  = note: some arguments are omitted. use `--verbose` to show all linker arguments',
    '  = note: LINK : fatal error LNK1104: cannot open file \'C:\\Users\\runneradmin\\AppData\\Local\\retest\\supervisor\\supervisor-0.1.0-x86_64-pc-windows-msvc.staging-2484-c47f2a46-6b24-4ece-9145-0df1e5df7e9e\\target\\x86_64-pc-windows-msvc\\release\\build\\retest-supervisor\\373eac92e6da5441\\out\\rustczSbTKe\\libwindows_sys-fa11dbc0912446d5.rlib\'',
    '          ',
    '',
    'error: could not compile `retest-supervisor` (bin "retest-supervisor") due to 1 previous error',
  ].join('\n')

  const linkerErrorLines = linkerError.split('\n').slice(3, 8)

  function failedBuild(stderr: string): CommandResult {
    return { code: 101, signal: null, stdout: '', stderr, timedOut: false, stopped: false, started: true, cleanupProblems: [] }
  }

  const succeeded: CommandResult = { code: 0, signal: null, stdout: '', stderr: '', timedOut: false, stopped: false, started: true, cleanupProblems: [] }

  test("a failed build's compiler errors are kept with their file, line and help, without progress, warnings or cargo's closing line", () => {
    assert.deepEqual(compilerErrorLines(typeError), typeErrorLines)
    assert.deepEqual(compilerErrorLines(typeError.replaceAll('\r\n', '\n')), typeErrorLines)
  })

  test("a linker's error keeps its notes, and the linker's command line is cut to a bounded line", () => {
    const [error, bar, command, omitted, link, ...rest] = compilerErrorLines(linkerError)
    assert.deepEqual([error, bar, omitted, link, rest], [linkerErrorLines[0], linkerErrorLines[1], linkerErrorLines[3], linkerErrorLines[4], []])
    assert.equal(command, `${(linkerErrorLines[2] ?? '').slice(0, 400)} ...`)
    const advised = linkerError.replace('          \n\n', '          \n\nnote: `link.exe` returned an unexpected error\n\n')
    assert.deepEqual(compilerErrorLines(advised).slice(-2), ['', 'note: `link.exe` returned an unexpected error'])
  })

  test("cargo's own error keeps the causes it gives, a build script's output included, and stops at cargo's progress", () => {
    const stderr = [
      '   Compiling retest-supervisor v0.1.0 (/home/ada/.cache/retest/supervisor/source/supervisor)',
      'error: failed to run custom build command for `retest-supervisor v0.1.0 (/home/ada/.cache/retest/supervisor/source/supervisor)`',
      '',
      'Caused by:',
      "  process didn't exit successfully: `/home/ada/.cache/retest/supervisor/target/release/build/retest-supervisor-1/build-script-build` (exit status: 101)",
      '  --- stdout',
      '  cargo:rerun-if-changed=build.rs',
      '',
      '  --- stderr',
      "  thread 'main' panicked at build.rs:12:5:",
      '  no revision',
      '',
      '    Building [=======================> ] 61/62: retest-supervisor(build)',
      '   Compiling image v0.25.6',
    ].join('\n')
    assert.deepEqual(compilerErrorLines(stderr), [
      'error: failed to run custom build command for `retest-supervisor v0.1.0 (/home/ada/.cache/retest/supervisor/source/supervisor)`',
      '',
      'Caused by:',
      "  process didn't exit successfully: `/home/ada/.cache/retest/supervisor/target/release/build/retest-supervisor-1/build-script-build` (exit status: 101)",
      '  --- stdout',
      '  cargo:rerun-if-changed=build.rs',
      '',
      '  --- stderr',
      "  thread 'main' panicked at build.rs:12:5:",
      '  no revision',
    ])
  })

  test('many errors print within the bound and say how many lines are left out; control characters are escaped', () => {
    const error = (index: number): string => [`error[E0425]: cannot find value \`value${index}\` in this scope`, `  --> src/main.rs:${index}:5`, '   |', `${index} |     value${index}`, '   |     ^^^^^^ not found in this scope', ''].join('\n')
    const lines = compilerErrorLines(`${Array.from({ length: 20 }, (_, index) => error(index + 1)).join('\n')}error: could not compile \`x\` (bin "x") due to 20 previous errors\n`)
    assert.equal(lines.length, 41)
    assert.equal(lines.at(-1), "79 more lines of the compiler's errors are not shown.")
    assert.deepEqual(compilerErrorLines('error: \u001b[2Jcleared\n'), ['error: \\u001b[2Jcleared'])
    assert.deepEqual(compilerErrorLines(''), [])
    assert.deepEqual(compilerErrorLines('warning: unused import\n  --> src/main.rs:1:5\n'), [])
  })

  test("retest install supervisor prints the compiler's errors above the line that says nothing was installed", { skip: windowsOnly("retest-supervisor's cache folder is a Windows path") }, async (t) => {
    const home = await mkdtemp(join(tmpdir(), 'retest-supervisor-errors-')); t.after(() => rm(home, { recursive: true, force: true }))
    const tools = join(home, 'tools'); await mkdir(tools)
    for (const name of ['cargo.exe', 'rustc.exe']) await writeFile(join(tools, name), '')
    const env = { LOCALAPPDATA: home, PATH: tools }
    const reported: string[] = []
    let build = ''
    const result = await installSupervisor({ env, signal: new AbortController().signal, version: '2.0.0', target: 'x86_64-pc-windows-msvc', report: (line) => reported.push(line), run: async (_command, args) => {
      if (args[0] === '--version') return { ...succeeded, stdout: 'cargo 1.100.0 (abc 2026-11-09)' }
      if (args[0] === '-vV') return { ...succeeded, stdout: 'rustc 1.100.0 (0ef1bc386 2026-11-09)\r\nhost: x86_64-pc-windows-msvc\r\n' }
      build = args[args.indexOf('--target-dir') + 1] ?? assert.fail('a target folder')
      await mkdir(join(build, 'x86_64-pc-windows-msvc', 'release'), { recursive: true })
      return failedBuild(linkerError)
    } })
    assert.equal(result.ok, false)
    if (!result.ok) assert.equal(result.message, 'cargo build --release --locked ended with exit code 101: error: could not compile `retest-supervisor` (bin "retest-supervisor") due to 1 previous error. Nothing was installed.')
    assert.equal(reported[0], 'Building retest-supervisor 0.1.0 with rustc 1.100.0 (0ef1bc386 2026-11-09); Cargo.lock is pinned.')
    assert.deepEqual(reported.slice(1), compilerErrorLines(linkerError))
    assert.ok(reported.some((line) => line.includes('LNK1104: cannot open file')))
    assert.equal((await inspectSupervisor(env, { target: 'x86_64-pc-windows-msvc' }))?.state, 'missing')
    // Cargo builds in a short folder of the system's own, outside the cache, and the folder goes with the failed install.
    assert.equal(dirname(build), tmpdir())
    assert.ok(!build.startsWith(home))
    await assert.rejects(stat(build), { code: 'ENOENT' })
  })

  test("retest-supervisor's Rust minimum refuses older, unreadable and prerelease toolchains", () => {
    for (const version of ['rustc 1.81.0', 'rustc 1.87.9', 'rustc 1.88.0-nightly', 'not rustc']) assert.equal(rustAtLeast(version, minimumSupervisorRust), false, version)
    assert.equal(rustAtLeast('rustc 1.88.0 (abc 2025-06-26)', minimumSupervisorRust), true)
    assert.equal(rustAtLeast('cargo 1.98.1 (abc 2026-09-30)', minimumSupervisorRust), true)
  })

  test("the package's supervisor source matches its pins under the digest supervisors installed by 0.3.0 to 0.6.0 recorded", async () => {
    assert.equal(supervisorSourceDigest, '7790e5960f4247f8370a6b361d7f183b2b153f938c3a3fc091e723edd7f4e8a8')
    assert.equal(await checkSupervisorSource(supervisorPackageRoot()), undefined)
  })
})

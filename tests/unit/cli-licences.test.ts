import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { join, normalize } from 'node:path'
import { describe, test } from 'node:test'
import { buildFolder, buildPlatform, findPin, pinnedBuilds } from '../../src/browser/builds.ts'
import { listLicencePins, readCheckedNotice, readLicenceNotices } from '../../src/cli/commands/licences.ts'
import { systemUnpackTools } from '../../src/cli/install/unpack.ts'
import { windowsOnly } from '../support/platform-skip.ts'
import { tempFolder } from '../support/temp-folder.ts'
import { unpinnedBuilds } from '../support/unpinned-host.ts'
import { homeEnvironment, installStandIn, standInLicence, standInPin, temporaryCache, writeEntries } from './builds-fixtures.ts'
import { fakeCli } from './cli-fixtures.ts'
import { fileSha256 } from '../../src/browser/builds.ts'
import { runCommand } from '../../src/native/processes.ts'
import { sha256Hex } from '../../src/shared/sha256.ts'

const signal = (): AbortSignal => new AbortController().signal

test('licences alone lists notice-bearing pins and explains the read command, without reading a cache', async () => {
  const fake = fakeCli({ cwd: tempFolder('retest-licences-list-') })
  assert.equal(await fake.cli(['licences']), 0)
  assert.equal(fake.stderr.text, '')
  assert.equal(fake.stdout.text, listLicencePins(pinnedBuilds))
  assert.match(fake.stdout.text, /^Licence notices are kept with these pinned builds:\n/)
  assert.match(fake.stdout.text, /  electron \(mac-arm64\)  Electron 44\.5\.1: MIT and BSD, notices kept with the build\n/)
  assert.match(fake.stdout.text, /Run `retest licences <engine>` to read them\.\n$/)
  assert.doesNotMatch(fake.stdout.text, /SHA-256|[a-f0-9]{64}|licenses\//)
  assert.equal(fake.runs.length, 0)
  assert.equal(fake.loads.length, 0)
})

test('notices are named when the build is not installed, with the install command and where its source is published', async () => {
  const real = findPin('electron', 'mac-arm64')
  assert.ok(real?.kind === 'archive' && real.licences.inspected)
  const { folders } = temporaryCache()
  const result = await readLicenceNotices(real, folders, signal())
  assert.equal(result.complete, false)
  for (const file of real.licences.files) assert.ok(result.text.includes(`${file.path}: notice text is available only with the installed build.`))
  assert.doesNotMatch(result.text, /^--- /m)
  assert.ok(result.text.endsWith(`Run \`retest install electron\` to install the pinned build.\n\nSource ${real.archive.url}\n`), result.text)
})

test('an installed notice prints its exact text, and a missing or changed installed notice refuses reading', async () => {
  const { folders } = temporaryCache()
  const pin = standInPin({ sha256: 'a'.repeat(64) })
  const { folder } = await installStandIn(folders, pin, { size: 7, sha256: 'a'.repeat(64) })
  const result = await readLicenceNotices(pin, folders, signal())
  assert.deepEqual(result, { complete: true, text: `Licence notices for Stand-in 1.0.0 (mac-arm64)\n\n--- LICENSE (MIT) ---\n${standInLicence}\nSource https://example.invalid/releases/stand-in-1.0.0.zip\n` })
  await writeFile(join(folder, 'build/LICENSE'), 'different notice text')
  const changed = await readLicenceNotices(pin, folders, signal())
  assert.equal(changed.complete, false)
  assert.match(changed.text, /LICENSE.*SHA-256/)
  assert.ok(!changed.text.includes('different notice text'))
  await rm(join(folder, 'build/LICENSE'))
  const missing = await readLicenceNotices(pin, folders, signal())
  assert.equal(missing.complete, false)
  assert.match(missing.text, /LICENSE is missing\./)
})

test("an installed notice of any size prints whole once its checksum holds, as Electron's 20 MB Chromium licence page on each platform's pin", async () => {
  for (const platform of ['mac-arm64', 'win-x64'] as const) {
    const electron = findPin('electron', platform)
    assert.ok(electron?.kind === 'archive' && electron.licences.inspected)
    // Notices of the sizes Electron's are, standing in for their bytes: its page is past the 16 MiB a notice was once held to.
    // LICENSE is the stand-in build's own, which installStandIn writes.
    const texts = new Map(electron.licences.files.map((file) => [file.path, file.path === 'LICENSES.chromium.html' ? `<html>${'licence text, '.repeat(1_600_000)}</html>\n` : standInLicence]))
    assert.ok((texts.get('LICENSES.chromium.html') ?? '').length > 20 * 1024 * 1024)
    const { folders } = temporaryCache()
    const pin = standInPin({ sha256: 'f'.repeat(64) }, { platform, licences: { inspected: true, files: electron.licences.files.map((file) => ({ ...file, sha256: sha256Hex(texts.get(file.path) ?? '') })) } })
    await writeEntries(join(buildFolder(folders, pin), 'build'), Object.fromEntries(texts))
    await installStandIn(folders, pin, { size: 7, sha256: 'f'.repeat(64) })
    const result = await readLicenceNotices(pin, folders, signal())
    assert.equal(result.complete, true, result.text.slice(-500))
    for (const file of electron.licences.files) assert.ok(result.text.includes(`--- ${file.path} (${file.licence}) ---\n${texts.get(file.path) ?? ''}`), `${platform} ${file.path} is printed whole`)
  }
})

describe('reading a notice against its checksum', () => {
  // A notice's bytes as an opened file reads them, by position, with every read it was asked for written down.
  function reader(first: Buffer, second: Buffer = first): { readonly read: Parameters<typeof readCheckedNotice>[0]; readonly lengths: number[] } {
    const lengths: number[] = []
    let passes = 0
    return {
      lengths,
      read: async (buffer, offset, length, position) => {
        if (position === 0) passes += 1
        lengths.push(length)
        const bytes = passes > 1 ? second : first
        const count = Math.max(0, Math.min(length, bytes.length - position))
        bytes.copy(buffer, offset, position, position + count)
        return { bytesRead: count }
      },
    }
  }
  const notice = Buffer.from('x'.repeat(3 * 1024 * 1024 + 5))
  const checksum = sha256Hex(notice)

  test('keeps the bytes when both readings have the checksum', async () => {
    const { read } = reader(notice)
    const checked = await readCheckedNotice(read, notice.length, checksum, signal())
    assert.ok(checked.ok)
    assert.ok(checked.bytes.equals(notice))
  })

  test('holds no more than a chunk of bytes with another checksum, and never reads them a second time', async () => {
    const other = Buffer.from('y'.repeat(notice.length))
    const { read, lengths } = reader(other)
    assert.deepEqual(await readCheckedNotice(read, other.length, checksum, signal()), { ok: false, problem: 'notice checksum does not match' })
    assert.ok(lengths.every((length) => length <= 1024 * 1024), `reads of ${lengths.join(', ')} bytes`)
  })

  test('refuses bytes that changed between the readings, a file that grew or shrank, and a stopped reading', async () => {
    const { read } = reader(notice, Buffer.from('z'.repeat(notice.length)))
    assert.deepEqual(await readCheckedNotice(read, notice.length, checksum, signal()), { ok: false, problem: 'notice changed while read' })
    assert.deepEqual(await readCheckedNotice(reader(notice).read, notice.length - 1, checksum, signal()), { ok: false, problem: 'notice changed size while read' })
    assert.deepEqual(await readCheckedNotice(reader(notice).read, notice.length + 1, checksum, signal()), { ok: false, problem: 'notice changed size while read' })
    const controller = new AbortController()
    controller.abort()
    assert.deepEqual(await readCheckedNotice(reader(notice).read, notice.length, checksum, controller.signal), { ok: false, problem: 'reading was stopped' })
  })
})

test('a notice symlink refuses reading instead of following it', async () => {
  const { folders } = temporaryCache()
  const pin = standInPin({ sha256: 'c'.repeat(64) })
  const { folder } = await installStandIn(folders, pin, { size: 7, sha256: 'c'.repeat(64) })
  const outside = join(tempFolder('retest-notice-outside-'), 'secret.txt')
  await writeFile(outside, 'outside contents must not be printed')
  await rm(join(folder, 'build/LICENSE'))
  await symlink(outside, join(folder, 'build/LICENSE'))
  const result = await readLicenceNotices(pin, folders, signal())
  assert.equal(result.complete, false)
  assert.match(result.text, /LICENSE.*link/)
  assert.ok(!result.text.includes('outside contents must not be printed'))
})

test('licences help and usage errors describe only the implemented command', async () => {
  for (const args of [['help', 'licences'], ['licences', '--help']]) {
    const fake = fakeCli({ cwd: tempFolder('retest-licences-help-') })
    assert.equal(await fake.cli(args), 0)
    assert.match(fake.stdout.text, /^Usage\n  retest licences \[engine\]\n/)
    assert.match(fake.stdout.text, /Nothing is downloaded\./)
    assert.doesNotMatch(fake.stdout.text, /--json|--install/)
  }
  for (const [args, message] of [
    [['licences', 'electron', 'mac2'], 'licences takes one engine at most.'],
    [['licences', 'electorn'], 'Unknown engine electorn. Did you mean electron?'],
    [['licences', '--json'], 'Unknown option --json.'],
  ] as const) {
    const fake = fakeCli({ cwd: tempFolder('retest-licences-usage-') })
    assert.equal(await fake.cli(args), 2)
    assert.equal(fake.stdout.text, '')
    assert.equal(fake.stderr.text, `error: ${message}\nSee retest help licences.\n`)
  }
})

test('the licences CLI uses the caller cache and never starts a run', { skip: unpinnedBuilds }, async () => {
  const platform = buildPlatform()
  assert.ok(platform !== undefined)
  const { home, folders } = temporaryCache()
  const pin = findPin('electron', platform) ?? findPin('electron', 'mac-arm64')
  assert.ok(pin !== undefined)
  await mkdir(buildFolder(folders, pin), { recursive: true })
  const fake = fakeCli({ cwd: tempFolder('retest-licences-cache-'), env: homeEnvironment(home) })
  assert.equal(await fake.cli(['licences', 'electron']), 2)
  assert.ok(fake.stdout.text.includes(buildFolder(folders, pin)))
  assert.match(fake.stdout.text, /holds no build\.json/)
  assert.doesNotMatch(fake.stdout.text, /^--- /m)
  assert.equal(fake.runs.length, 0)
  assert.equal(fake.loads.length, 0)
})

test('licences returns interrupted before reading or printing when already cancelled', async () => {
  const controller = new AbortController()
  controller.abort()
  for (const args of [['licences'], ['licences', 'electron']]) {
    const fake = fakeCli({ cwd: tempFolder('retest-licences-cancelled-'), signal: controller.signal })
    assert.equal(await fake.cli(args), 130)
    assert.equal(fake.stdout.text, '')
    assert.equal(fake.stderr.text, '')
    assert.equal(fake.runs.length, 0)
  }
})

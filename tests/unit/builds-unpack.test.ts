import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { systemUnpackTools, unpackArchive } from '../../src/cli/install/unpack.ts'
import { tempFolder } from '../support/temp-folder.ts'

// The installer unpacks the zip of a pinned Electron build with the system's own tools. On Windows that is its own
// tar.exe, libarchive's bsdtar; macOS's tar is one too, and so is Linux's bsdtar where it is installed, so the Windows
// way runs on each.

const bsdtar = process.platform === 'win32' ? systemUnpackTools.tar : process.platform === 'darwin' ? '/usr/bin/tar' : '/usr/bin/bsdtar'
const noBsdtar = existsSync(bsdtar) ? false : `unverified: these cases unpack with libarchive's bsdtar, as Windows does with its own tar.exe, and this machine has none at ${bsdtar}`
const windowsTools = { ...systemUnpackTools, tar: bsdtar }

describe('unpacking a zip with tar, as Windows does', { skip: noBsdtar }, () => {
  test('unpacks a zip whole with tar', async () => {
    const source = tempFolder('retest-zip-source-')
    await mkdir(join(source, 'electron-win64', 'locales'), { recursive: true })
    await writeFile(join(source, 'electron-win64', 'electron.exe'), 'the stand-in app')
    await writeFile(join(source, 'electron-win64', 'locales', 'en-US.pak'), 'words')
    const archive = join(tempFolder('retest-zip-'), 'electron-win64.zip')
    execFileSync(bsdtar, ['--format', 'zip', '-c', '-f', archive, '-C', source, 'electron-win64'])
    const into = tempFolder('retest-into-')
    assert.equal(await unpackArchive({ archive, format: { format: 'zip' }, into, platform: 'win32', tools: windowsTools, signal: new AbortController().signal, timeoutMs: 60_000 }), undefined)
    assert.equal(readFileSync(join(into, 'electron-win64', 'locales', 'en-US.pak'), 'utf8'), 'words')
  })
})

describe('what Windows unpacking refuses', () => {
  test('a Windows unpack without tar.exe', async () => {
    const archive = join(tempFolder('retest-zip-'), 'empty.zip')
    await writeFile(archive, 'PK')
    const missing = join(tempFolder('retest-no-tar-'), 'tar.exe')
    const problem = await unpackArchive({ archive, format: { format: 'zip' }, into: tempFolder('retest-into-'), platform: 'win32', tools: { ...systemUnpackTools, tar: missing }, signal: new AbortController().signal, timeoutMs: 10_000 })
    assert.equal(problem, `Unpacking on Windows needs its own tar.exe at ${missing}, which Windows includes from Windows 10 version 1803.`)
  })

  test("names Windows' own tar.exe, never the tar a Git shell puts first on PATH", () => {
    assert.match(systemUnpackTools.tar, /^[A-Za-z]:\\(?:[^\\]+\\)*System32\\tar\.exe$/i)
  })
})

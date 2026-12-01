import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { checkMedia } from '../../src/cli/install/media-doctor.ts'
import { chromium } from '../../src/config/define.ts'
import { tempFolder } from '../support/temp-folder.ts'
import { loadedConfig } from './cli-fixtures.ts'

// Doctor's recording rows follow what a run records with: Playwright's own ffmpeg for a web app, retest-media and the
// machine's ffmpeg for a phone's or a Mac app's screen. The environment finds neither tool, so nothing is started.

const appPath = join(tempFolder('retest-doctor-media-app-'), 'Tasks.app')
mkdirSync(join(appPath, 'Contents'), { recursive: true })
// Playwright looks for its ffmpeg in this empty folder alone, and PATH holds no tool.
const env = { PATH: '', PLAYWRIGHT_BROWSERS_PATH: tempFolder('retest-doctor-media-browsers-') }
const signal = new AbortController().signal

function subjects(rows: readonly { readonly subject: string }[]): string[] {
  return rows.map((row) => row.subject)
}

describe('the recording rows doctor gives', () => {
  test('nothing when the config records no app', async () => {
    const config = loadedConfig(tempFolder('retest-doctor-media-'), { apps: { web: chromium() }, recording: { record: false } })
    assert.deepEqual(await checkMedia(config, env, signal), [])
  })

  test("a recorded web app needs Playwright's ffmpeg alone, and the fix is retest install", async () => {
    const config = loadedConfig(tempFolder('retest-doctor-media-'), { apps: { web: chromium() }, recording: { record: true } })
    const rows = await checkMedia(config, env, signal)
    assert.deepEqual(subjects(rows), ['ffmpeg'])
    const [row] = rows
    assert.equal(row?.ok, false)
    assert.match(row?.text ?? '', /^Playwright's ffmpeg \d+ is not at /)
    assert.equal(row?.fix, 'Run npx retest install chromium, which installs ffmpeg beside the browser.')
  })

  test('a recorded Mac app needs retest-media and the machine\'s ffmpeg, and a web app beside it adds its own row', async () => {
    const mac = loadedConfig(tempFolder('retest-doctor-media-'), { apps: { desk: { platform: 'macos', appPath } }, recording: { record: true } })
    const macRows = subjects(await checkMedia(mac, env, signal))
    assert.equal(macRows[0], 'retest-media')
    assert.equal(macRows.at(-1), 'ffmpeg')
    const both = loadedConfig(tempFolder('retest-doctor-media-'), { apps: { desk: { platform: 'macos', appPath }, web: chromium() }, recording: { record: true } })
    assert.deepEqual(subjects(await checkMedia(both, env, signal)), ['ffmpeg', ...macRows])
  })

  test('an app the config does not record adds no row', async () => {
    const config = loadedConfig(tempFolder('retest-doctor-media-'), { apps: { desk: { platform: 'macos', appPath }, web: chromium() }, recording: { record: false, apps: { web: true } } })
    assert.deepEqual(subjects(await checkMedia(config, env, signal)), ['ffmpeg'])
  })
})

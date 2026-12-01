import type { BuildInspection, BuildPin } from '../../src/cli/install/builds.ts'
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { test } from 'node:test'
import { buildFolder, buildPlatform, findPin, pinnedBuilds } from '../../src/cli/install/builds.ts'
import { installLicenceText, renderInspections } from '../../src/cli/install/report.ts'
import { renderMediaListing } from '../../src/cli/install/media-report.ts'
import { createStyle } from '../../src/reporters/style.ts'
import { tempFolder } from '../support/temp-folder.ts'
import { unpinnedBuilds } from '../support/unpinned-host.ts'
import { homeEnvironment, temporaryCache } from './builds-fixtures.ts'
import { fakeCli } from './cli-fixtures.ts'

const style = createStyle(false)
const summaries = [
  'MIT and BSD, notices kept with the build',
  'BSD and Apache 2.0, notices kept with the build',
  'Apache 2.0 and BSD, notices kept with the build',
]

test('install notice wording is exact', () => {
  const expected = [
    ['electron', 'Electron is open source; its licence notices are kept with the build, and `retest licences electron` prints them.'],
    ['webdriveragent', 'WebDriverAgent is open source; its licence notices are kept with the build, and `retest licences webdriveragent` prints them.'],
    ['mac2', 'The macOS executor is open source; its licence notices are kept with the build, and `retest licences mac2` prints them.'],
  ] as const
  for (const [engine, wording] of expected) {
    const pin = findPin(engine, 'mac-arm64')
    assert.ok(pin !== undefined)
    const text = installLicenceText(pin)
    assert.equal(text, wording)
    assert.doesNotMatch(text, /\/|SHA-256|[a-f0-9]{64}/)
  }
})

// A machine Retest pins no build for, such as Linux x64, has no pin to name here.
const noPins = pinnedBuilds.some((pin) => pin.platform === buildPlatform()) ? false : `unverified here: Retest pins no build for ${process.platform} ${process.arch}`

test('the install CLI prints its notice message once per named pin and hides detailed notice events', { skip: unpinnedBuilds || noPins }, async () => {
  const platform = buildPlatform()
  assert.ok(platform !== undefined)
  const { home, folders } = temporaryCache()
  const pins = pinnedBuilds.filter(pin => pin.platform === platform)
  // Each folder is deliberately damaged before the install, so no archive or source build can start.
  for (const pin of pins) await mkdir(buildFolder(folders, pin), { recursive: true })
  const fake = fakeCli({ cwd: tempFolder('retest-notice-cli-'), env: { ...homeEnvironment(home), NO_COLOR: '1' } })
  assert.equal(await fake.cli(['install', ...pins.flatMap(pin => [pin.engine, pin.engine])]), 2)
  assert.equal(fake.stderr.text, '')
  for (const pin of pins) {
    const message = installLicenceText(pin)
    assert.ok(message !== undefined)
    assert.equal(fake.stdout.text.split(message).length - 1, 1)
  }
  assert.doesNotMatch(fake.stdout.text, /Licence |Source https:|[a-f0-9]{64}/)
  assert.equal(fake.runs.length, 0)
})

test('the plain list gives exactly one short licence line per pin, without notice paths or hashes', () => {
  const folders = { browsers: '/cache/browsers', executors: '/cache/executors' }
  const pins = pinnedBuilds.filter(pin => pin.platform === 'mac-arm64')
  const inspections: BuildInspection[] = pins.map(pin => ({ pin, folder: buildFolder(folders, pin), state: 'missing', problems: [] }))
  const text = renderInspections({ platform: 'mac-arm64', folders, inspections, json: false, style })
  assert.deepEqual(text.split('\n').filter(line => line.includes('notices kept')).map(line => line.trim()), summaries)
  assert.doesNotMatch(text, /Licence |SHA-256|[a-f0-9]{64}|licenses\/|Source https:/)
  for (const pin of pins) if (pin.licences.inspected) for (const file of pin.licences.files) assert.ok(!text.includes(file.path))
})

test('the Windows list names the licences of the one Windows build, Electron', () => {
  const folders = { browsers: '/cache/browsers', executors: '/cache/executors' }
  const pins = pinnedBuilds.filter(pin => pin.platform === 'win-x64')
  const inspections: BuildInspection[] = pins.map(pin => ({ pin, folder: buildFolder(folders, pin), state: 'missing', problems: [] }))
  const text = renderInspections({ platform: 'win-x64', folders, inspections, json: false, style })
  assert.match(text, /^ {2}Pinned builds for Windows x64, in /m)
  assert.deepEqual(text.split('\n').filter(line => line.includes('notices kept')).map(line => line.trim()), ['MIT and BSD, notices kept with the build'])
})

test('the JSON list retains every notice fact when media is appended', () => {
  const folders = { browsers: '/cache/browsers', executors: '/cache/executors' }
  const pins = pinnedBuilds.filter(pin => pin.platform === 'mac-arm64')
  const inspections: BuildInspection[] = pins.map(pin => ({ pin, folder: buildFolder(folders, pin), state: 'missing', problems: [] }))
  const text = renderInspections({ platform: 'mac-arm64', folders, inspections, json: true, style })
  const media = { engine: 'media', version: '0.1.0', protocol: 2, target: 'aarch64-apple-darwin', state: 'missing', folder: '/cache/media', executablePath: '/cache/media/retest-media', problems: [] } as const
  const merged = renderMediaListing(text, media, true)
  const document = JSON.parse(merged) as { builds: { engine: string; licences?: BuildPin['licences'] }[] }
  assert.equal(document.builds.length, pins.length + 1)
  for (const pin of pins) {
    const build = document.builds.find(build => build.engine === pin.engine)
    assert.deepEqual(build?.licences, pin.licences)
  }
  const malformed = JSON.parse(text) as { builds: { licences: { files: { sha256: string }[] } }[] }
  const first = malformed.builds[0]?.licences.files[0]
  assert.ok(first !== undefined)
  Object.assign(first, { sha256: 42 })
  assert.throws(() => renderMediaListing(JSON.stringify(malformed), media, true), /versioned document/)
})

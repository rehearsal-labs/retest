import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { checkEngineProgram, checkExecutable } from '../../src/driver/playwright/executable.ts'
import { tempFolder } from '../support/temp-folder.ts'

// The programs a target names, checked before Playwright starts one: Playwright drives only its own builds of Firefox and
// WebKit, so Mozilla's Firefox and a folder are refused at once with what to name instead, where Playwright would wait out
// its time. Stand-in builds lay their files out as Playwright's do on Linux and on macOS.

function program(path: string): string {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, '#!/bin/sh\n')
  chmodSync(path, 0o755)
  return path
}

const firefoxFix = "Leave executablePath out to run the Firefox npx retest install firefox installs, or name the firefox program inside Playwright's build of it."

describe('a Firefox program a target names', () => {
  test("is taken when it is Playwright's build: its playwright.cfg beside it, or in the app's Resources folder on macOS", async () => {
    const linux = tempFolder('retest-firefox-build-')
    const linuxProgram = program(join(linux, 'firefox', 'firefox'))
    writeFileSync(join(linux, 'firefox', 'playwright.cfg'), '')
    assert.equal(await checkEngineProgram('firefox', linuxProgram), linuxProgram)
    const mac = tempFolder('retest-firefox-build-')
    const macProgram = program(join(mac, 'Nightly.app', 'Contents', 'MacOS', 'firefox'))
    mkdirSync(join(mac, 'Nightly.app', 'Contents', 'Resources'))
    writeFileSync(join(mac, 'Nightly.app', 'Contents', 'Resources', 'playwright.cfg'), '')
    assert.equal(await checkEngineProgram('firefox', macProgram), macProgram)
  })

  test("is refused by name when it is Mozilla's Firefox, which Playwright starts and never hears from", async () => {
    const release = tempFolder('retest-firefox-release-')
    const firefox = program(join(release, 'Firefox.app', 'Contents', 'MacOS', 'firefox'))
    mkdirSync(join(release, 'Firefox.app', 'Contents', 'Resources'))
    writeFileSync(join(release, 'Firefox.app', 'Contents', 'Resources', 'omni.ja'), '')
    await assert.rejects(checkEngineProgram('firefox', firefox), { name: 'LaunchError', message: `${firefox} is not Playwright's build of Firefox, the one Firefox Playwright starts. ${firefoxFix}` })
  })

  test('is refused by name when it is a folder or not there', async () => {
    const folder = tempFolder('retest-firefox-folder-')
    await assert.rejects(checkEngineProgram('firefox', folder), { message: `${folder} is a folder, not a program. ${firefoxFix}` })
    const missing = join(folder, 'firefox')
    await assert.rejects(checkEngineProgram('firefox', missing), { message: `No Firefox at ${missing}. ${firefoxFix}` })
  })
})

describe('a WebKit program a target names', () => {
  test("is taken when it is a program, and a build's folder is refused with the program to name inside it", async () => {
    const build = tempFolder('retest-webkit-build-')
    const run = program(join(build, 'pw_run.sh'))
    assert.equal(await checkEngineProgram('webkit', run), run)
    await assert.rejects(checkEngineProgram('webkit', build), {
      message: `${build} is a folder, not a program. Leave executablePath out to run the WebKit npx retest install webkit installs, or name the program inside Playwright's build of it: pw_run.sh on Linux, Playwright.app/Contents/MacOS/Playwright on macOS, Playwright.exe on Windows.`,
    })
  })
})

describe('a Chromium program a target names', () => {
  test('is refused by name when it is not there or is a folder', async () => {
    const folder = tempFolder('retest-chromium-folder-')
    await assert.rejects(checkExecutable(folder), { message: `${folder} is a folder. Pass the path to a Chromium or Chrome executable.` })
    await assert.rejects(checkExecutable(join(folder, 'chrome')), { message: `No browser at ${join(folder, 'chrome')}. Pass the path to a Chromium or Chrome executable.` })
  })
})

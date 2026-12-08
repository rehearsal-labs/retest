import type { NativeTools } from '../../src/native/processes.ts'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { findPin } from '../../src/cli/install/builds.ts'
import { installExecutor } from '../../src/cli/install/install-executor.ts'
import { systemTools } from '../../src/native/processes.ts'
import { temporaryCache } from './builds-fixtures.ts'

describe('installing a native executor', () => {
  // Tools that are not there: any tool run would fail, so a result that needs none shows no tool was run.
  const absent: NativeTools = {
    ...systemTools,
    xcrun: '/nonexistent/xcrun',
    xcodebuild: '/nonexistent/xcodebuild',
    plutil: '/nonexistent/plutil',
    git: '/nonexistent/git',
    codesign: '/nonexistent/codesign',
    ps: '/nonexistent/ps',
    lsappinfo: '/nonexistent/lsappinfo',
    swVers: '/nonexistent/sw_vers',
    automationModeTool: '/nonexistent/automationmodetool',
    osascript: '/nonexistent/osascript',
    lsof: '/nonexistent/lsof',
    lockf: '/nonexistent/lockf',
  }

  test('leaves a recorded build alone without running a tool, and passes on why one cannot be built', async () => {
    const { home, folders } = temporaryCache()
    const pin = findPin('mac2', 'mac-arm64')
    assert.ok(pin !== undefined)
    const lines: string[] = []
    const refused = await installExecutor({ pin, folders, home, signal: new AbortController().signal, report: (line) => lines.push(line), tools: absent, now: () => new Date('2026-10-05T01:02:03.456Z') })
    assert.equal(refused.ok, false)
    // The executors are pinned for arm64 alone. On arm64 the build goes as far as the Xcode check, whose tool is absent;
    // on any other machine it is refused by the architecture first, before a tool could run.
    const why = process.arch === 'arm64' ? /^Xcode is needed for native apps and xcodebuild -version ended with exit code 127/ : new RegExp(`^The native executors are pinned and tested on arm64, not on ${process.arch}\\.$`)
    assert.match(refused.ok ? '' : refused.message, why)
    assert.deepEqual(lines, [`Building WebDriverAgentMac (appium-mac2-driver) 4.3.6 from ${join(home, 'Library/Caches/retest-proofs/appium-mac2-driver')} at ${pin.commit}; the log is ${join(folders.executors, 'logs', 'mac2-install-2026-10-05T01-02-03Z.log')}`])
  })
})

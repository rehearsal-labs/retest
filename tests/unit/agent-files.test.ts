import type { TestContext } from 'node:test'
import type { ChooserArm } from '../../src/driver/contract.ts'
import type { AgentSession } from '../../src/agent/session.ts'
import type { AgentFakePage } from './agent-fakes.ts'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { AgentHost, withStandInBrowsers } from '../../src/agent/host.ts'
import { readCommand } from '../../src/agent/session.ts'
import { SessionBudget } from '../../src/runner/sessions.ts'
import { agentFakeLauncher } from './agent-fakes.ts'

// C-111 in an agent session, on the fake browser: a session gives a file input files and the picker a click opens its
// files, each file by its absolute path, and drags one element to another, through the commands a test sends. A file
// given by its content is refused by name, so no bytes cross a session's calls. Closing the page and a screenshot
// comparison are refused by name as the action is read. tests/integration/agent-sessions.test.ts proves the same on a
// real browser.

async function openSession(t: TestContext): Promise<{ session: AgentSession; page: AgentFakePage }> {
  const { launch, browsers } = agentFakeLauncher()
  const host = withStandInBrowsers(new AgentHost({
    targets: { chrome: { engine: 'chromium', executablePath: '/fake/chrome' } },
    budget: new SessionBudget({ perOwner: 4, host: 8 }),
    logFolder: '/tmp/retest-agent-unit-logs',
    timeouts: { setup: 2000, action: 1000, navigation: 1000, assertion: 300, cleanup: 300 },
  }), { chromium: launch })
  t.after(() => host.close())
  const opened = await host.open({ owner: 'agent-1', app: 'owner', purpose: 'discovery', target: 'chrome', engine: 'chromium', baseUrl: 'http://127.0.0.1:4173' })
  assert.ok(opened.ok, opened.ok ? '' : opened.failure.message)
  const page = browsers.at(-1)?.pages.at(-1)
  assert.ok(page !== undefined)
  page.show([
    { testId: 'report', role: 'textbox', name: 'Report', text: '' },
    { testId: 'upload', role: 'button', name: 'Upload', text: 'Upload' },
    { testId: 'card', text: 'Card' },
    { testId: 'slot', text: 'Drop here' },
  ])
  return { session: opened.session, page }
}

function fileIn(t: TestContext, name: string, content: string): string {
  const folder = mkdtempSync(join(tmpdir(), 'retest-agent-files-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const path = join(folder, name)
  writeFileSync(path, content)
  return path
}

// Gives the fake page file pickers: each arm hands over the picker `opens` gives, and says when it was let go of.
function withPickers(page: AgentFakePage, opens: () => Promise<{ id: string; multiple: boolean }>): { released: number } {
  const counted = { released: 0 }
  const armFileChooser = (): ChooserArm => ({ opened: opens(), release: () => (counted.released += 1) })
  Object.defineProperty(page, 'files', { value: { armFileChooser }, configurable: true })
  return counted
}

describe("an agent session's files and drags (C-111)", () => {
  test('reads files as absolute paths, a list as a list, and refuses a file by content by name and a relative path as usage', () => {
    const one = readCommand({ kind: 'setInputFiles', locator: { by: 'testId', value: 'report' }, files: '/work/report.pdf' })
    assert.ok(one.ok)
    assert.deepEqual(one.command, { kind: 'setInputFiles', locator: { by: 'testId', value: 'report' }, files: [{ path: '/work/report.pdf', folder: '/work' }] })
    const list = readCommand({ kind: 'setInputFiles', locator: { by: 'testId', value: 'report' }, files: ['/work/a.txt', '/work/b.txt'] })
    assert.ok(list.ok && list.command.kind === 'setInputFiles')
    assert.equal(list.command.list, true)
    const content = readCommand({ kind: 'setInputFiles', locator: { by: 'testId', value: 'report' }, files: { name: 'a.txt', mimeType: 'text/plain', buffer: 'aGVsbG8=' } })
    assert.ok(!content.ok)
    assert.deepEqual([content.failure.class, content.failure.details?.['refused']], ['unsupported', 'file-content'])
    assert.equal(content.failure.message, 'setInputFiles() in an agent session takes files by absolute path only, so Retest gave none. Write the file to disk and give its path.')
    const relative = readCommand({ kind: 'chooseFiles', locator: { by: 'testId', value: 'upload' }, files: 'report.pdf' })
    assert.ok(!relative.ok)
    assert.equal(relative.failure.class, 'usage')
    const chosen = readCommand({ kind: 'chooseFiles', locator: { by: 'testId', value: 'upload' }, files: '/work/report.pdf' })
    assert.ok(chosen.ok)
    assert.deepEqual([chosen.command, chosen.chosen], [{ kind: 'click', locator: { by: 'testId', value: 'upload' } }, { files: [{ path: '/work/report.pdf', folder: '/work' }], list: false }])
  })

  test('closing the page and a screenshot comparison are refused by name as the action is read', () => {
    const close = readCommand({ kind: 'close' })
    assert.ok(!close.ok)
    assert.deepEqual([close.failure.class, close.failure.details?.['refused'], close.failure.message], ['unsupported', 'close', 'An agent session does not close its page: the page stays open for its lease. End the session with end().'])
    const compared = readCommand({ kind: 'observeScreenshot', name: 'home' })
    assert.ok(!compared.ok)
    assert.deepEqual([compared.failure.class, compared.failure.details?.['refused']], ['unsupported', 'observeScreenshot'])
    assert.match(compared.failure.message, /^An agent session does not compare screenshots: a comparison is a test's check, which keeps its baseline\./)
  })

  test('setInputFiles sends the paths a test would send, through a reference pinned to the input; a missing file sends nothing', async (t) => {
    const { session, page } = await openSession(t)
    const report = fileIn(t, 'report.txt', 'bytes-canary-2047')
    const looked = await session.observe({ by: 'testId', value: 'report' })
    assert.ok(looked.ok)
    const [input] = looked.look.elements
    assert.ok(input !== undefined)
    const given = await session.act({ kind: 'setInputFiles', ref: input.ref, files: [report] })
    assert.ok(given.result.ok, given.result.ok ? '' : given.result.failure.message)
    const sent = page.commands.filter((command) => command.kind === 'setInputFiles')
    assert.deepEqual(sent.map((command) => ('paths' in command ? [command.paths, command.mimeTypes] : [])), [[[report], [null]]])
    assert.equal(JSON.stringify(given).includes('bytes-canary-2047'), false, "the answer holds no file's bytes")
    const missing = await session.act({ kind: 'setInputFiles', locator: { by: 'testId', value: 'report' }, files: join(tmpdir(), 'retest-no-such-file.txt') })
    assert.ok(!missing.result.ok)
    assert.deepEqual([missing.result.failure.class, missing.input], ['usage', 'not_sent'])
    assert.match(missing.result.failure.message, /^setInputFiles\(\) found no file at /)
    assert.equal(page.commands.filter((command) => command.kind === 'setInputFiles').length, 1, 'nothing more was sent')
  })

  test('chooseFiles arms for a picker before its click and gives the picker the paths; a click that opens none gives nothing and says so', async (t) => {
    const { session, page } = await openSession(t)
    const report = fileIn(t, 'report.txt', 'bytes-canary-2047')
    withPickers(page, () => Promise.resolve({ id: 'picker-1', multiple: false }))
    const chosen = await session.act({ kind: 'chooseFiles', locator: { by: 'testId', value: 'upload' }, files: report })
    assert.ok(chosen.result.ok, chosen.result.ok ? '' : chosen.result.failure.message)
    assert.equal(chosen.input, 'sent')
    const sent = page.commands.filter((command) => command.kind === 'click' || command.kind === 'setChooserFiles')
    assert.deepEqual(sent.map((command) => (command.kind === 'setChooserFiles' ? [command.kind, command.chooser, command.paths] : [command.kind])), [['click'], ['setChooserFiles', 'picker-1', [report]]])

    const none = withPickers(page, () => new Promise(() => undefined))
    const unopened = await session.act({ kind: 'chooseFiles', locator: { by: 'testId', value: 'upload' }, files: report }, { timeoutMs: 200 })
    assert.ok(!unopened.result.ok)
    assert.deepEqual([unopened.result.failure.class, unopened.result.failure.details?.['picker'], unopened.input], ['timeout', 'none', 'sent'])
    assert.match(unopened.result.failure.message, /No file picker opened within \d+ ms of the click, so Retest gave no files\./)
    assert.equal(none.released, 1, 'the arm was let go of')
    assert.equal(page.commands.filter((command) => command.kind === 'setChooserFiles').length, 1, 'no files went to any picker the second time')
  })

  test('dragTo sends a test\'s drag, its target named by a reference resolved to its look\'s element by its place', async (t) => {
    const { session, page } = await openSession(t)
    const looked = await session.observe({ by: 'testId', value: 'slot' })
    assert.ok(looked.ok)
    const [slot] = looked.look.elements
    assert.ok(slot !== undefined)
    await session.act({ kind: 'dragTo', locator: { by: 'testId', value: 'card' }, target: slot.ref })
    const dragged = page.commands.filter((command) => command.kind === 'dragTo')
    assert.deepEqual(dragged.map((command) => ('target' in command ? [command.locator, command.target] : [])), [[{ by: 'testId', value: 'card' }, { by: 'testId', value: 'slot', pick: 0 }]])
  })
})

import type { TestContext } from 'node:test'
import type { AgentHostOptions, AgentOpenRequest } from '../../src/agent/host.ts'
import type { AgentSession } from '../../src/agent/session.ts'
import type { AgentTarget } from '../../src/agent/targets.ts'
import type { AgentFakeOptions, AgentFakePage, FakeFiles } from './agent-fakes.ts'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { downloadEntryLimit } from '../../src/agent/downloads.ts'
import { AgentHost, openProblem } from '../../src/agent/host.ts'
import { readCommand } from '../../src/agent/session.ts'
import { SessionBudget } from '../../src/runner/sessions.ts'
import { agentFakeLauncher, settle } from './agent-fakes.ts'

// What an agent session does with files, with a fake browser: the folder a session's downloads are saved in reaches its
// new context, each download is told until a read has told how it ended, redacted when read, bounded, and stopped with
// the session, and a session without a folder or a driver without downloads is refused by name; a file input and a file
// picker take absolute paths, checked as the runner checks a test's, each refusal naming the path and sending nothing,
// a picker the click opens is armed for before the click goes, a click that opens none fails with its click sent, and a
// caught picker given no files is closed, or the failure says the driver has no way to close it, or why the close failed.

type Opened = { session: AgentSession; page: AgentFakePage }

const home = 'http://127.0.0.1:4173'

function request(asked: Partial<AgentOpenRequest> = {}): AgentOpenRequest {
  return { owner: 'agent-1', app: 'owner', purpose: 'discovery', target: 'browser', engine: 'chromium', baseUrl: home, ...asked }
}

function fakeHost(t: TestContext, fake: AgentFakeOptions = {}, options: Partial<AgentHostOptions> = {}): { host: AgentHost; lastPage: () => AgentFakePage | undefined } {
  const { launch, browsers } = agentFakeLauncher(fake)
  const host = new AgentHost({
    targets: { browser: { engine: 'chromium', executablePath: '/fake/chromium' } },
    budget: new SessionBudget({ perOwner: 4, host: 8 }),
    logFolder: '/tmp/retest-agent-unit-logs',
    launchers: { chromium: launch },
    timeouts: { setup: 2000, action: 1000, navigation: 1000, assertion: 300, cleanup: 300 },
    ...options,
  })
  t.after(() => host.close())
  return { host, lastPage: () => browsers.at(-1)?.pages.at(-1) }
}

async function openOn(t: TestContext, fake: AgentFakeOptions = {}, asked: Partial<AgentOpenRequest> = {}, options: Partial<AgentHostOptions> = {}): Promise<Opened> {
  const { host, lastPage } = fakeHost(t, fake, options)
  const opened = await host.open(request(asked))
  assert.ok(opened.ok, opened.ok ? '' : opened.failure.message)
  const page = lastPage()
  assert.ok(page !== undefined)
  return { session: opened.session, page }
}

function filesOf(page: AgentFakePage): FakeFiles {
  const files = page.fakeFiles
  assert.ok(files !== undefined, 'the fake page gives files')
  return files
}

// A folder of the test's own, removed after it, with a file of each name in it.
function folderWith(t: TestContext, names: readonly string[]): string {
  const folder = mkdtempSync(join(tmpdir(), 'retest-agent-files-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  for (const name of names) writeFileSync(join(folder, name), 'contents')
  return folder
}

describe("a session's downloads folder", () => {
  test("reaches the page's new context as given", async (t) => {
    const { page } = await openOn(t, { files: true }, { downloads: '/tmp/retest-agent-downloads' })
    assert.equal(page.options.downloads, '/tmp/retest-agent-downloads')
  })

  test('a folder that is not absolute, or not text, is refused by name before anything starts', async (t) => {
    const { host, lastPage } = fakeHost(t, { files: true })
    const relative = await host.open(request({ downloads: 'downloads' }))
    assert.ok(!relative.ok)
    assert.equal(relative.failure.class, 'usage')
    assert.equal(relative.failure.message, `The open request: downloads: expected the absolute folder the session's downloads are saved in, received "downloads".`)
    const targets = new Map<string, AgentTarget>([['browser', { engine: 'chromium', executablePath: '/fake/chromium' }]])
    const typed = openProblem({ ...request(), downloads: 7 }, targets)
    assert.equal(typed?.message, `The open request: downloads: expected the absolute folder the session's downloads are saved in, received 7.`)
    assert.equal(lastPage(), undefined, 'no page was opened')
  })
})

describe('the downloads a session tells of', () => {
  async function saving(t: TestContext, options: Partial<AgentHostOptions> = {}): Promise<Opened & { files: FakeFiles }> {
    const opened = await openOn(t, { files: true }, { downloads: '/downloads' }, options)
    const files = filesOf(opened.page)
    assert.equal(files.listening, 1, 'the host listens for downloads as the session opens')
    return { ...opened, files }
  }

  test('a download is told in progress with the bytes so far, again until it ends, and once as ended', async (t) => {
    const { session, files } = await saving(t)
    const csv = files.begin({ url: `${home}/export/tasks.csv?token=abc`, suggestedFilename: 'tasks.csv' })
    csv.progressed(10, 100)
    const first = session.downloads()
    assert.ok(first.ok, first.ok ? '' : first.failure.message)
    assert.deepEqual(first.downloads, {
      sessionId: session.sessionId,
      entries: [{ downloadId: 'd1', suggestedFilename: 'tasks.csv', url: `${home}/export/tasks.csv?…`, state: 'in_progress', receivedBytes: 10, totalBytes: 100 }],
      entriesDropped: 0,
    })
    csv.progressed(60, 100)
    const second = session.downloads()
    assert.ok(second.ok)
    assert.deepEqual(second.downloads.entries.map((entry) => [entry.downloadId, entry.state, entry.state === 'in_progress' ? entry.receivedBytes : undefined]), [['d1', 'in_progress', 60]], 'one still on its way is told again')
    csv.completed('/downloads/guid-1', 100)
    await settle()
    const third = session.downloads()
    assert.ok(third.ok)
    assert.deepEqual(third.downloads.entries, [{ downloadId: 'd1', suggestedFilename: 'tasks.csv', url: `${home}/export/tasks.csv?…`, state: 'completed', path: '/downloads/guid-1', size: 100 }])
    const fourth = session.downloads()
    assert.ok(fourth.ok)
    assert.deepEqual(fourth.downloads.entries, [], 'one told as ended is told no more')
  })

  test('a download that begins and ends between two reads is told once, as it ended, and a stopped one gives the browser’s reason and counts', async (t) => {
    const { session, files } = await saving(t)
    files.begin({ url: `${home}/a.pdf`, suggestedFilename: 'a.pdf' }).completed('/downloads/guid-1', 5)
    files.begin({ url: `${home}/b.zip`, suggestedFilename: 'b.zip', startedIn: 'popup' }).canceled({ receivedBytes: 2, totalBytes: 9, reason: 'The server broke off' })
    files.begin({ url: `${home}/c.txt`, suggestedFilename: 'c.txt', tellsProgress: false }).canceled()
    await settle()
    const read = session.downloads()
    assert.ok(read.ok)
    assert.deepEqual(read.downloads.entries, [
      { downloadId: 'd1', suggestedFilename: 'a.pdf', url: `${home}/a.pdf`, state: 'completed', path: '/downloads/guid-1', size: 5 },
      { downloadId: 'd2', suggestedFilename: 'b.zip', url: `${home}/b.zip`, startedIn: 'popup', state: 'canceled', receivedBytes: 2, totalBytes: 9, reason: 'The server broke off' },
      { downloadId: 'd3', suggestedFilename: 'c.txt', url: `${home}/c.txt`, state: 'canceled' },
    ])
    const next = session.downloads()
    assert.ok(next.ok)
    assert.deepEqual(next.downloads.entries, [])
  })

  test('a download from a browser that tells no progress is told in progress with no bytes', async (t) => {
    const { session, files } = await saving(t)
    files.begin({ url: `${home}/a.pdf`, suggestedFilename: 'a.pdf', tellsProgress: false })
    const read = session.downloads()
    assert.ok(read.ok)
    assert.deepEqual(read.downloads.entries, [{ downloadId: 'd1', suggestedFilename: 'a.pdf', url: `${home}/a.pdf`, state: 'in_progress' }])
  })

  test("every text is redacted with the owner's secrets as it is read, a secret set between two reads included", async (t) => {
    const { session, files } = await saving(t, { secrets: { values: { password: { value: 'hunter22' } } } })
    const report = files.begin({ url: `${home}/files/hunter22/report`, suggestedFilename: 'hunter22.pdf' })
    const first = session.downloads()
    assert.ok(first.ok)
    const [told] = first.downloads.entries
    assert.equal(told?.suggestedFilename, '{{password}}.pdf')
    assert.equal(told?.url, `${home}/files/{{password}}/report`)
    assert.deepEqual(session.setSecret('late', { secret: { value: 'late-value-9' }, origins: [home] }), { ok: true })
    report.canceled({ reason: 'Stopped late-value-9 at the door' })
    files.begin({ url: `${home}/late-value-9.csv`, suggestedFilename: 'late-value-9.csv' }).completed('/downloads/late-value-9/guid-2', 3)
    await settle()
    const second = session.downloads()
    assert.ok(second.ok)
    assert.deepEqual(second.downloads.entries.map((entry) => [entry.suggestedFilename, entry.url, entry.state === 'canceled' ? entry.reason : entry.state === 'completed' ? entry.path : undefined]), [
      ['{{password}}.pdf', `${home}/files/{{password}}/report`, 'Stopped {{late}} at the door'],
      ['{{late}}.csv', `${home}/{{late}}.csv`, '/downloads/{{late}}/guid-2'],
    ])
    assert.equal(/hunter22|late-value-9/.test(JSON.stringify(second)), false)
  })

  test(`a read tells of the newest ${downloadEntryLimit}, and counts the older ones it left out, which no read tells of again`, async (t) => {
    const { session, files } = await saving(t)
    const begun = 2 * downloadEntryLimit + 3
    for (let index = 0; index < begun; index += 1) files.begin({ url: `${home}/file-${index}`, suggestedFilename: `file-${index}` })
    const read = session.downloads()
    assert.ok(read.ok)
    assert.equal(read.downloads.entries.length, downloadEntryLimit)
    assert.equal(read.downloads.entriesDropped, begun - downloadEntryLimit)
    assert.equal(read.downloads.entries[0]?.suggestedFilename, `file-${begun - downloadEntryLimit}`)
    const next = session.downloads()
    assert.ok(next.ok)
    assert.equal(next.downloads.entries.length, downloadEntryLimit, 'the newest, still on their way, are told again')
    assert.equal(next.downloads.entriesDropped, 0, 'each read counts only what it left out')
  })

  test('past the limit, downloads that ended are left out first, and every one still on its way is told again', async (t) => {
    const { session, files } = await saving(t)
    const going = downloadEntryLimit / 2 + 10
    const ending = downloadEntryLimit / 2 + 10
    for (let index = 0; index < going; index += 1) files.begin({ url: `${home}/going-${index}`, suggestedFilename: `going-${index}` })
    for (let index = 0; index < ending; index += 1) files.begin({ url: `${home}/ended-${index}`, suggestedFilename: `ended-${index}` }).completed(`/downloads/ended-${index}`, 1)
    await settle()
    const over = going + ending - downloadEntryLimit
    const read = session.downloads()
    assert.ok(read.ok)
    const names = read.downloads.entries.map((entry) => entry.suggestedFilename)
    assert.equal(names.length, downloadEntryLimit)
    assert.equal(read.downloads.entriesDropped, over)
    assert.equal(names.filter((name) => name.startsWith('going-')).length, going, 'every one on its way is told')
    assert.deepEqual([names.includes('ended-0'), names.includes(`ended-${over - 1}`), names.includes(`ended-${over}`)], [false, false, true], 'the oldest that had ended were left out')
    const next = session.downloads()
    assert.ok(next.ok)
    assert.deepEqual(next.downloads.entries.map((entry) => entry.suggestedFilename), Array.from({ length: going }, (_unused, index) => `going-${index}`), 'those on their way are told again, and nothing else')
    assert.equal(next.downloads.entriesDropped, 0)
  })

  test('listening stops as the session ends, and a read after the end is refused', async (t) => {
    const { session, files } = await saving(t)
    assert.ok((await session.end()).ok)
    assert.equal(files.listening, 0)
    const read = session.downloads()
    assert.ok(!read.ok)
    assert.equal(read.failure.class, 'usage')
  })

  test('a session opened without a folder is refused by name, and says to give one at open', async (t) => {
    const { session, page } = await openOn(t, { files: true })
    assert.equal(filesOf(page).listening, 0, 'nothing listens: the browser refuses every download')
    const read = session.downloads()
    assert.ok(!read.ok)
    assert.equal(read.failure.class, 'usage')
    assert.equal(read.failure.details?.['refused'], 'no-downloads-folder')
    assert.match(read.failure.message, /was opened without a downloads folder, so its browser refuses every download and Retest has none to tell of\. Give an absolute folder as downloads when the session opens\.$/)
  })

  test('a driver that tells of no download is refused by name with its engine, and one that refuses downloads in its own words', async (t) => {
    const plain = await openOn(t, {}, { downloads: '/downloads' })
    const none = plain.session.downloads()
    assert.ok(!none.ok)
    assert.equal(none.failure.class, 'unsupported')
    assert.equal(none.failure.details?.['engine'], 'chromium')
    assert.match(none.failure.message, /^The chromium driver tells Retest of no download of this page, so session [a-z0-9]{10}:owner has none to tell of\.$/)
    const refusal = { class: 'unsupported' as const, message: 'This Electron window saves no downloads in a session of its own.' }
    const electron = await openOn(t, { files: true, downloadsRefused: refusal }, { downloads: '/downloads' })
    const refused = electron.session.downloads()
    assert.ok(!refused.ok)
    assert.deepEqual(refused.failure, refusal)
  })
})

describe('a file input given files by path', () => {
  test('takes the absolute paths, checked, and answers with the files it took; an empty list clears it', async (t) => {
    const folder = folderWith(t, ['report.pdf'])
    const { session, page } = await openOn(t, { files: true })
    page.show([{ testId: 'attachment', text: '' }])
    const locator = { by: 'testId', value: 'attachment' } as const
    const given = await session.act({ kind: 'setInputFiles', locator, files: [join(folder, 'report.pdf')] })
    assert.ok(given.result.ok, given.result.ok ? '' : given.result.failure.message)
    assert.deepEqual(given.result, { ok: true, kind: 'setInputFiles', files: [{ name: 'report.pdf', size: 0 }] })
    assert.equal(given.input, 'sent')
    assert.deepEqual(given.locator, locator)
    const cleared = await session.act({ kind: 'setInputFiles', locator, files: [] })
    assert.ok(cleared.result.ok)
    assert.deepEqual(page.given, [
      { to: 'attachment', paths: [join(folder, 'report.pdf')] },
      { to: 'attachment', paths: [] },
    ])
    const [sent] = page.commands
    assert.ok(sent?.kind === 'setInputFiles')
    assert.deepEqual([sent.files, sent.list, sent.mimeTypes], [[{ path: join(folder, 'report.pdf'), folder }], true, [null]], 'each path beside its own folder, with no type named')
  })

  test('a path that is not absolute, one with no file at it, and a folder are each refused, naming the path, and nothing is sent', async (t) => {
    const folder = folderWith(t, [])
    mkdirSync(join(folder, 'inner'))
    const { session, page } = await openOn(t, { files: true })
    page.show([{ testId: 'attachment', text: '' }])
    const locator = { by: 'testId', value: 'attachment' } as const
    const relative = await session.act({ kind: 'setInputFiles', locator, files: ['report.pdf'] })
    assert.ok(!relative.result.ok)
    assert.equal(relative.result.failure.message, 'setInputFiles: files.0 is "report.pdf", and an agent session gives a page files by their absolute paths.')
    const missing = await session.act({ kind: 'setInputFiles', locator, files: [join(folder, 'missing.pdf')] })
    assert.ok(!missing.result.ok)
    assert.deepEqual(missing.result.failure, { class: 'usage', message: `setInputFiles() found no file at ${join(folder, 'missing.pdf')}.`, details: { path: join(folder, 'missing.pdf'), inputSent: false } })
    const inner = await session.act({ kind: 'chooseFiles', locator, files: [join(folder, 'inner')] })
    assert.ok(!inner.result.ok)
    assert.equal(inner.result.failure.message, `chooseFiles() received ${join(folder, 'inner')}, which is not a file.`)
    for (const refused of [relative, missing, inner]) assert.equal(refused.input, 'not_sent')
    assert.deepEqual(page.commands, [], 'the page was asked nothing')
    assert.equal(filesOf(page).armed, 0, 'and no picker was armed for')
  })

  test('a reference, on a driver that pins, gives the files to the very input its look listed, of two alike', async (t) => {
    const folder = folderWith(t, ['report.pdf'])
    const { session, page } = await openOn(t, { files: true, identity: true })
    page.show([{ role: 'button', testId: 'first', text: 'Upload' }, { role: 'button', testId: 'second', text: 'Upload' }])
    const observed = await session.observe({ by: 'role', role: 'button' })
    assert.ok(observed.ok)
    const ref = observed.look.elements[1]?.ref
    assert.ok(ref !== undefined)
    const given = await session.act({ kind: 'setInputFiles', ref, files: [join(folder, 'report.pdf')] })
    assert.ok(given.result.ok, given.result.ok ? '' : given.result.failure.message)
    assert.equal(given.input, 'sent')
    assert.deepEqual(given.locator, { by: 'role', role: 'button', pick: 1 })
    assert.deepEqual(page.given, [{ to: 'second', paths: [join(folder, 'report.pdf')] }])
  })

  test('a reference whose input the page replaced while the files went is refused as moved, and the input gets none', async (t) => {
    const folder = folderWith(t, ['report.pdf'])
    const { session, page } = await openOn(t, { files: true, identity: true, hold: 'setInputFiles' })
    page.show([{ testId: 'attachment', text: '' }])
    const observed = await session.observe({ by: 'testId', value: 'attachment' })
    assert.ok(observed.ok)
    const ref = observed.look.elements[0]?.ref
    assert.ok(ref !== undefined)
    const giving = session.act({ kind: 'setInputFiles', ref, files: [join(folder, 'report.pdf')] })
    await new Promise((resolve) => setImmediate(resolve))
    page.show([{ testId: 'attachment', text: '' }])
    page.release()
    const refused = await giving
    assert.ok(!refused.result.ok)
    assert.equal(refused.result.failure.details?.['refused'], 'moved')
    assert.equal(refused.input, 'not_sent')
    assert.deepEqual(page.given, [])
  })

  test('a reference, on a driver that cannot pin, gives files only when its look listed that one input, through its own locator', async (t) => {
    const folder = folderWith(t, ['report.pdf'])
    const { session, page } = await openOn(t, { files: true })
    page.show([{ role: 'button', testId: 'first', text: 'Upload' }, { role: 'button', testId: 'second', text: 'Upload' }])
    const both = await session.observe({ by: 'role', role: 'button' })
    assert.ok(both.ok)
    const second = both.look.elements[1]?.ref
    assert.ok(second !== undefined)
    const refused = await session.act({ kind: 'setInputFiles', ref: second, files: [join(folder, 'report.pdf')] })
    assert.ok(!refused.result.ok)
    assert.equal(refused.result.failure.details?.['refused'], 'unpinned')
    assert.equal(refused.input, 'not_sent')
    const alone = await session.observe({ by: 'testId', value: 'second' })
    assert.ok(alone.ok)
    const only = alone.look.elements[0]?.ref
    assert.ok(only !== undefined)
    const given = await session.act({ kind: 'setInputFiles', ref: only, files: [join(folder, 'report.pdf')] })
    assert.ok(given.result.ok, given.result.ok ? '' : given.result.failure.message)
    assert.deepEqual(given.locator, { by: 'testId', value: 'second' })
    assert.deepEqual(page.given, [{ to: 'second', paths: [join(folder, 'report.pdf')] }])
  })

  test('a driver that gives a page no files is refused by name with its engine, before any path is read', async (t) => {
    const { session, page } = await openOn(t)
    page.show([{ testId: 'attachment', text: '' }])
    for (const kind of ['setInputFiles', 'chooseFiles'] as const) {
      const refused = await session.act({ kind, locator: { by: 'testId', value: 'attachment' }, files: ['/nowhere/report.pdf'] })
      assert.ok(!refused.result.ok)
      assert.equal(refused.result.failure.class, 'unsupported')
      assert.equal(refused.result.failure.message, 'The chromium driver gives this page no files, so Retest sent nothing.')
      assert.equal(refused.result.failure.details?.['engine'], 'chromium')
      assert.equal(refused.input, 'not_sent')
    }
    assert.deepEqual(page.commands, [])
  })

  test("the names of the files an input took, and a path's refusal, hide the owner's secrets", async (t) => {
    const folder = folderWith(t, ['hunter22.txt'])
    const { session, page } = await openOn(t, { files: true }, {}, { secrets: { values: { password: { value: 'hunter22' } } } })
    page.show([{ testId: 'notes', text: '' }])
    const locator = { by: 'testId', value: 'notes' } as const
    const given = await session.act({ kind: 'setInputFiles', locator, files: [join(folder, 'hunter22.txt')] })
    assert.ok(given.result.ok && given.result.kind === 'setInputFiles')
    assert.deepEqual(given.result.files, [{ name: '{{password}}.txt', size: 0 }])
    const missing = await session.act({ kind: 'setInputFiles', locator, files: [join(folder, 'hunter22-gone.txt')] })
    assert.ok(!missing.result.ok)
    assert.equal(JSON.stringify(missing).includes('hunter22'), false, 'the refusal holds no secret, in its message or its details')
  })
})

describe('a file picker a click opens', () => {
  test('is armed for before the click goes, and takes the files once the click opened it', async (t) => {
    const folder = folderWith(t, ['a.png', 'b.png'])
    const { session, page } = await openOn(t, { files: true })
    page.show([{ testId: 'add-photos', text: 'Add photos', picker: 'several' }])
    const locator = { by: 'testId', value: 'add-photos' } as const
    const chosen = await session.act({ kind: 'chooseFiles', locator, files: [join(folder, 'a.png'), join(folder, 'b.png')] })
    assert.ok(chosen.result.ok, chosen.result.ok ? '' : chosen.result.failure.message)
    assert.deepEqual(chosen.result, { ok: true, kind: 'setChooserFiles', files: [{ name: 'a.png', size: 0 }, { name: 'b.png', size: 0 }] })
    assert.equal(chosen.input, 'sent')
    assert.deepEqual(chosen.locator, locator)
    assert.deepEqual(page.commands.map((command) => command.kind), ['click', 'setChooserFiles'])
    assert.deepEqual(page.given, [{ to: 'chooser-1', paths: [join(folder, 'a.png'), join(folder, 'b.png')] }])
    const files = filesOf(page)
    assert.deepEqual([files.armed, files.released], [1, 0], 'one arm, taken by the picker')
    assert.deepEqual(files.closes, [], 'a picker that took its files is not closed')
  })

  test('takes a reference from a look at the whole page, the click pinned to its element', async (t) => {
    const folder = folderWith(t, ['report.pdf'])
    const { session, page } = await openOn(t, { files: true, tree: true })
    page.show([
      { role: 'button', name: 'Upload', testId: 'upload-1', text: 'Upload', picker: 'one' },
      { role: 'button', name: 'Upload', testId: 'upload-2', text: 'Upload', picker: 'one' },
    ])
    const observed = await session.observeTree()
    assert.ok(observed.ok, observed.ok ? '' : observed.failure.message)
    const ref = observed.tree.root.children[1]?.ref
    assert.ok(ref !== undefined)
    const chosen = await session.act({ kind: 'chooseFiles', ref, files: [join(folder, 'report.pdf')] })
    assert.ok(chosen.result.ok, chosen.result.ok ? '' : chosen.result.failure.message)
    assert.deepEqual(chosen.locator, { by: 'role', role: 'button', name: 'Upload', pick: 1 })
    assert.deepEqual(page.given, [{ to: 'chooser-1', paths: [join(folder, 'report.pdf')] }])
  })

  test('a click that opens no picker fails with its click sent, and the arm is let go', async (t) => {
    const folder = folderWith(t, ['report.pdf'])
    const { session, page } = await openOn(t, { files: true })
    page.show([{ testId: 'save', text: 'Save' }])
    const chosen = await session.act({ kind: 'chooseFiles', locator: { by: 'testId', value: 'save' }, files: [join(folder, 'report.pdf')] }, { timeoutMs: 50 })
    assert.ok(!chosen.result.ok)
    assert.equal(chosen.input, 'sent')
    assert.equal(chosen.result.failure.class, 'timeout')
    assert.match(chosen.result.failure.message, /^No file picker opened within \d+ ms of the click on getByTestId\('save'\)\. The click was sent, and no files were given\.$/)
    assert.equal(chosen.result.failure.details?.['inputSent'], true)
    assert.deepEqual(page.commands.map((command) => command.kind), ['click'])
    const files = filesOf(page)
    assert.deepEqual([files.armed, files.released], [1, 1])
    assert.deepEqual(files.closes, [], 'no picker was caught, so none is closed')
  })

  test('files refused once the picker was caught say the click was sent, and the picker is closed within the action’s time', async (t) => {
    const folder = folderWith(t, ['a.png', 'b.png'])
    const { session, page } = await openOn(t, { files: true })
    page.show([{ testId: 'avatar', text: 'Avatar', picker: 'one' }])
    const files = filesOf(page)
    files.refusal = { class: 'usage', message: 'Could not give the file picker files: it takes one file, and it was given 2.', details: { files: 2, inputSent: false } }
    const chosen = await session.act({ kind: 'chooseFiles', locator: { by: 'testId', value: 'avatar' }, files: [join(folder, 'a.png'), join(folder, 'b.png')] })
    assert.ok(!chosen.result.ok)
    assert.equal(chosen.input, 'sent')
    assert.equal(chosen.result.failure.class, 'usage')
    assert.deepEqual(chosen.result.failure.details, { files: 2, inputSent: true }, 'the click went, so the answer never says nothing did')
    assert.equal(
      chosen.result.failure.message,
      'Could not give the file picker files: it takes one file, and it was given 2. The click was sent, and the file picker it opened was given no files. Retest closed the picker, so the page heard cancel.',
    )
    assert.deepEqual(page.given, [])
    assert.deepEqual(files.closes.map((close) => close.chooser), ['chooser-1'])
    const asked = files.closes[0]?.timeoutMs ?? 0
    assert.ok(asked > 0 && asked <= 1000, `the close had what was left of the action's 1000 ms, and was given ${asked}`)
  })

  test('a click that fails after its picker was caught says the picker got no files, and closes it', async (t) => {
    const folder = folderWith(t, ['report.pdf'])
    const { session, page } = await openOn(t, { files: true })
    page.show([{ testId: 'upload', text: 'Upload', picker: 'one', failsAfterPicker: true }])
    const chosen = await session.act({ kind: 'chooseFiles', locator: { by: 'testId', value: 'upload' }, files: [join(folder, 'report.pdf')] })
    assert.ok(!chosen.result.ok)
    assert.equal(chosen.input, 'sent', "the click's own input")
    assert.equal(chosen.result.failure.details?.['inputSent'], true)
    assert.equal(
      chosen.result.failure.message,
      "The page showed an alert dialog as Retest clicked getByTestId('upload'). Retest dismissed it. The file picker the click opened was given no files. Retest closed the picker, so the page heard cancel.",
    )
    assert.deepEqual(page.commands.map((command) => command.kind), ['click'], 'no files were sent')
    assert.deepEqual(filesOf(page).closes.map((close) => close.chooser), ['chooser-1'])
  })

  test('a driver with no way to close a caught picker is named, and the failure says the page heard no cancel', async (t) => {
    const folder = folderWith(t, ['a.png', 'b.png'])
    const { session, page } = await openOn(t, { files: true })
    page.show([{ testId: 'avatar', text: 'Avatar', picker: 'one' }])
    const files = filesOf(page)
    files.closing = 'none'
    files.refusal = { class: 'usage', message: 'Could not give the file picker files: it takes one file, and it was given 2.', details: { files: 2, inputSent: false } }
    const chosen = await session.act({ kind: 'chooseFiles', locator: { by: 'testId', value: 'avatar' }, files: [join(folder, 'a.png'), join(folder, 'b.png')] })
    assert.ok(!chosen.result.ok)
    assert.equal(chosen.input, 'sent')
    assert.equal(
      chosen.result.failure.message,
      'Could not give the file picker files: it takes one file, and it was given 2. The click was sent, and the file picker it opened was given no files. The chromium driver cannot close a picker it caught, so the picker stays as the page opened it, and the page heard no cancel.',
    )
    assert.deepEqual(chosen.result.failure.details, { files: 2, inputSent: true })
    assert.deepEqual(files.closes, [], 'nothing was asked of a driver that has no way')
  })

  test('a close that fails says so in its own words, and that the page may not have heard cancel', async (t) => {
    const folder = folderWith(t, ['report.pdf'])
    const { session, page } = await openOn(t, { files: true })
    page.show([{ testId: 'upload', text: 'Upload', picker: 'one', failsAfterPicker: true }])
    const files = filesOf(page)
    files.closing = { class: 'not_actionable', message: 'Could not close the file picker: the input it opened for is gone from the page, so Retest fired no cancel.' }
    const chosen = await session.act({ kind: 'chooseFiles', locator: { by: 'testId', value: 'upload' }, files: [join(folder, 'report.pdf')] })
    assert.ok(!chosen.result.ok)
    assert.equal(chosen.input, 'sent')
    assert.equal(chosen.result.failure.class, 'not_actionable', "the click's own failure, which the close does not replace")
    assert.equal(chosen.result.failure.details?.['inputSent'], true)
    assert.equal(
      chosen.result.failure.message,
      "The page showed an alert dialog as Retest clicked getByTestId('upload'). Retest dismissed it. The file picker the click opened was given no files. Retest could not close the picker, so the page may not have heard cancel. Could not close the file picker: the input it opened for is gone from the page, so Retest fired no cancel.",
    )
    assert.deepEqual(files.closes.map((close) => close.chooser), ['chooser-1'])
  })

  test('a click that fails gives its own failure, sends no files and lets the arm go', async (t) => {
    const folder = folderWith(t, ['report.pdf'])
    const { session, page } = await openOn(t, { files: true })
    const chosen = await session.act({ kind: 'chooseFiles', locator: { by: 'testId', value: 'upload' }, files: [join(folder, 'report.pdf')] })
    assert.ok(!chosen.result.ok)
    assert.equal(chosen.result.failure.class, 'not_found')
    assert.equal(chosen.input, 'not_sent')
    assert.doesNotMatch(chosen.result.failure.message, /picker/, 'no picker opened, so none is named')
    assert.deepEqual(page.commands.map((command) => command.kind), ['click'])
    assert.equal(filesOf(page).released, 1)
  })

  test("a picker that belongs to no input fails in the driver's words, with the click sent", async (t) => {
    const folder = folderWith(t, ['report.pdf'])
    const { session, page } = await openOn(t, { files: true })
    page.show([{ testId: 'open-picker', text: 'Open', picker: 'no-input' }])
    const chosen = await session.act({ kind: 'chooseFiles', locator: { by: 'testId', value: 'open-picker' }, files: [join(folder, 'report.pdf')] })
    assert.ok(!chosen.result.ok)
    assert.equal(chosen.input, 'sent')
    assert.equal(chosen.result.failure.class, 'unsupported')
    assert.match(chosen.result.failure.message, /belongs to no <input type="file">/)
  })

  test('a picker an ordinary click opened, which nobody waited for, says how an agent session gives one files', async (t) => {
    const { session, page } = await openOn(t, { files: true })
    page.show([{ testId: 'upload', text: 'Upload', picker: 'one' }])
    const clicked = await session.act({ kind: 'click', locator: { by: 'testId', value: 'upload' } })
    assert.ok(!clicked.result.ok)
    assert.equal(clicked.result.failure.message, "The page opened a file picker as Retest went to click getByTestId('upload'), and nothing was waiting for one. Retest closed the picker. An agent session gives a file picker files with chooseFiles, which clicks the element and waits for the picker that click opens.")
  })
})

describe('reading a files action', () => {
  test('files are a list of absolute paths; chooseFiles is read as its click, with its files beside it', () => {
    const upload = { by: 'role', role: 'button', name: 'Upload' } as const
    const read = readCommand({ kind: 'chooseFiles', locator: upload, files: ['/work/a.pdf'] })
    assert.ok(read.ok, read.ok ? '' : read.failure.message)
    assert.deepEqual(read.command, { kind: 'click', locator: upload })
    assert.deepEqual(read.files, { method: 'chooseFiles', records: [{ path: '/work/a.pdf', folder: '/work' }] })
    const input = readCommand({ kind: 'setInputFiles', locator: upload, files: ['/work/a.pdf'] })
    assert.ok(input.ok)
    assert.deepEqual(input.command, { kind: 'setInputFiles', locator: upload, files: [{ path: '/work/a.pdf', folder: '/work' }], list: true })
    const notList = readCommand({ kind: 'setInputFiles', locator: upload, files: '/work/a.pdf' })
    assert.ok(!notList.ok)
    assert.equal(notList.failure.message, 'setInputFiles takes files, a list of absolute paths, received "/work/a.pdf".')
    const notText = readCommand({ kind: 'chooseFiles', locator: upload, files: [7] })
    assert.ok(!notText.ok)
    assert.equal(notText.failure.message, 'chooseFiles: files.0 is 7, and an agent session gives a page files by their absolute paths.')
    const extra = readCommand({ kind: 'chooseFiles', locator: upload, files: [], multiple: true })
    assert.ok(!extra.ok)
    assert.match(extra.failure.message, /multiple unknown key/)
    assert.ok(readCommand({ kind: 'chooseFiles', ref: { sessionId: 'a:b', observationId: 'o1', element: 0 }, files: [] }).ok, 'a reference reads, and the session decides')
  })
})

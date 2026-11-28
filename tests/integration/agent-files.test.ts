import type { TestContext } from 'node:test'
import type { AgentDownload } from '../../src/agent/downloads.ts'
import type { AgentTreeNode } from '../../src/agent/page-tree.ts'
import type { AgentSession } from '../../src/agent/session.ts'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { TASKS_CSV } from '../../fixtures/task-app/files-page.ts'
import { openApp, scratchFolder, servePages } from './browser-harness.ts'
import { agentHost, assertActed, engineName, openOn, waitForText } from './agent-harness.ts'

// What an agent session does with files on Chrome: a link to a file downloads it into the folder the session was opened
// with, and the reads tell it on its way and once completed, with the file the browser saved, and one the server breaks
// off as canceled; a file input takes a file by its absolute path, which reaches the server, and by the reference of a
// look, held to the very input the look listed; and a button that opens a
// file picker, by a locator, after its click has answered, or by a reference from a look at the whole page, gives the
// picker the files, while a click that opens none fails with its click sent, and a picker given more files than it takes
// is closed, so the page hears cancel and its next picker opens. Other engines' drivers have files too, and
// the unit tests show the refusals; each case here runs on Chrome and skips another engine by name.

function onChrome(t: TestContext): boolean {
  if (engineName() === 'chromium') return true
  t.skip(`these cases run on Chrome, and the engine under test is ${engineName()}`)
  return false
}

const report = Buffer.from('%PDF-1.4 a small report\n')

// Reads a session's downloads until what the reads told, all together, holds what `done` looks for, and gives the last
// thing each download was told as.
async function downloadsUntil(session: AgentSession, done: (told: ReadonlyMap<string, AgentDownload>) => boolean): Promise<ReadonlyMap<string, AgentDownload>> {
  const told = new Map<string, AgentDownload>()
  const deadline = performance.now() + 10_000
  for (;;) {
    const read = session.downloads()
    assert.ok(read.ok, read.ok ? '' : read.failure.message)
    for (const entry of read.downloads.entries) told.set(entry.downloadId, entry)
    if (done(told)) return told
    if (performance.now() > deadline) assert.fail(`the reads never told what was looked for: ${JSON.stringify([...told.values()])}`)
    await sleep(50) // the browser tells how a download goes on its own time, which no call of Retest's waits for
  }
}

// Waits until the page's own listeners have written `text` into its record of what each file input heard.
async function heard(session: AgentSession, text: string): Promise<void> {
  const deadline = performance.now() + 10_000
  for (;;) {
    const observed = await session.observe({ by: 'testId', value: 'heard' })
    assert.ok(observed.ok, observed.ok ? '' : observed.failure.message)
    if (observed.look.observation.text?.includes(text) === true) return
    if (performance.now() > deadline) assert.fail(`the page never heard ${JSON.stringify(text)}; it heard ${JSON.stringify(observed.look.observation.text)}`)
    await sleep(50) // the page's own change listener writes what it heard, which no call of Retest's waits for
  }
}

function nodesOf(root: AgentTreeNode): AgentTreeNode[] {
  return [root, ...root.children.flatMap(nodesOf)]
}

test('a link to a file downloads it into the folder the session was opened with, and the reads tell it until it completed, then no more', async (t) => {
  if (!onChrome(t)) return
  const app = await openApp(t)
  const folder = await scratchFolder(t)
  const { host } = await agentHost(t)
  const session = await openOn(host, { app: 'web', purpose: 'discovery', baseUrl: app.url, downloads: folder })
  assertActed(await session.act({ kind: 'goto', url: '/files' }), 'opened the files page')
  assertActed(await session.act({ kind: 'click', locator: { by: 'testId', value: 'export' } }), 'clicked Export CSV')
  const told = await downloadsUntil(session, (entries) => [...entries.values()].some((entry) => entry.state === 'completed'))
  const [download] = [...told.values()]
  assert.ok(download?.state === 'completed', JSON.stringify(download))
  assert.equal(download.suggestedFilename, 'tasks.csv')
  assert.equal(download.url, `${app.url}/files/tasks.csv`)
  assert.equal(resolve(dirname(download.path)), resolve(folder), 'the browser saved it in the folder the session was opened with')
  assert.equal(readFileSync(download.path, 'utf8'), TASKS_CSV)
  assert.equal(download.size, Buffer.byteLength(TASKS_CSV))
  const after = session.downloads()
  assert.ok(after.ok)
  assert.deepEqual(after.downloads.entries, [], 'a download told as completed is told no more')

  assertActed(await session.act({ kind: 'click', locator: { by: 'testId', value: 'export-broken' } }), 'clicked Export broken CSV')
  const broken = await downloadsUntil(session, (entries) => [...entries.values()].some((entry) => entry.state === 'canceled'))
  const [stopped] = [...broken.values()].filter((entry) => entry.state === 'canceled')
  assert.ok(stopped?.state === 'canceled', JSON.stringify([...broken.values()]))
  assert.equal(stopped.suggestedFilename, 'broken.csv')
  assert.equal(stopped.totalBytes, 100000)
  assert.equal(stopped.reason, undefined, 'Chrome gives no reason of its own')
})

test('a session opened without a downloads folder refuses to tell of downloads, and says to give one', async (t) => {
  if (!onChrome(t)) return
  const app = await openApp(t)
  const { host } = await agentHost(t)
  const session = await openOn(host, { app: 'web', purpose: 'discovery', baseUrl: app.url })
  const read = session.downloads()
  assert.ok(!read.ok)
  assert.equal(read.failure.details?.['refused'], 'no-downloads-folder')
})

test('a file input takes a file by its absolute path, and the file reaches the server with its name, type and bytes', async (t) => {
  if (!onChrome(t)) return
  const app = await openApp(t)
  const path = join(await scratchFolder(t), 'report.pdf')
  writeFileSync(path, report)
  const { host } = await agentHost(t)
  const session = await openOn(host, { app: 'web', purpose: 'discovery', baseUrl: app.url })
  assertActed(await session.act({ kind: 'goto', url: '/files' }), 'opened the files page')
  const given = await session.act({ kind: 'setInputFiles', locator: { by: 'label', text: 'Attachment' }, files: [path] })
  assertActed(given, 'gave the attachment input the report')
  assert.ok(given.result.ok && given.result.kind === 'setInputFiles')
  assert.deepEqual(given.result.files, [{ name: 'report.pdf', size: report.length, type: 'application/pdf' }])
  await heard(session, `attachment change: report.pdf ${report.length}`)
  assertActed(await session.act({ kind: 'click', locator: { by: 'testId', value: 'send' } }), 'sent the form')
  await waitForText(session, { by: 'testId', value: 'received-count' }, '1')
  await waitForText(session, { by: 'testId', value: 'received' }, `attachment: report.pdf, application/pdf, ${report.length} bytes`)
})

test('a file input takes files by the reference of a look of many inputs, held to the very input that look listed', async (t) => {
  if (!onChrome(t)) return
  const app = await openApp(t)
  const path = join(await scratchFolder(t), 'report.pdf')
  writeFileSync(path, report)
  const { host } = await agentHost(t)
  const session = await openOn(host, { app: 'web', purpose: 'discovery', baseUrl: app.url })
  assertActed(await session.act({ kind: 'goto', url: '/files' }), 'opened the files page')
  const inputs = await session.observe({ by: 'css', selector: 'input[type=file]' })
  assert.ok(inputs.ok, inputs.ok ? '' : inputs.failure.message)
  assert.ok(inputs.look.observation.count > 3, 'the page has several file inputs')
  const notes = inputs.look.elements[2]?.ref
  assert.ok(notes !== undefined)
  const given = await session.act({ kind: 'setInputFiles', ref: notes, files: [path] })
  assertActed(given, 'gave the third file input, the notes input, the report by its reference')
  assert.deepEqual(given.locator, { by: 'css', selector: 'input[type=file]', pick: 2 })
  await heard(session, `notes change: report.pdf ${report.length}`)
  const label = await session.observe({ by: 'label', text: 'Attachment' })
  assert.ok(label.ok, label.ok ? '' : label.failure.message)
  const attachment = label.look.elements[0]?.ref
  assert.ok(attachment !== undefined)
  assertActed(await session.act({ kind: 'setInputFiles', ref: attachment, files: [path] }), 'gave the attachment input the report by the reference of a look by its label')
  await heard(session, `attachment change: report.pdf ${report.length}`)
})

test('a button that opens a file picker gives it the files, by a locator, after its click has answered, and by a reference', async (t) => {
  if (!onChrome(t)) return
  const app = await openApp(t)
  const path = join(await scratchFolder(t), 'report.pdf')
  writeFileSync(path, report)
  const { host } = await agentHost(t)
  const session = await openOn(host, { app: 'web', purpose: 'discovery', baseUrl: app.url })
  assertActed(await session.act({ kind: 'goto', url: '/files' }), 'opened the files page')
  const chosen = await session.act({ kind: 'chooseFiles', locator: { by: 'testId', value: 'upload-button' }, files: [path] })
  assertActed(chosen, 'gave the picker of the upload button the report')
  assert.ok(chosen.result.ok && chosen.result.kind === 'setChooserFiles')
  assert.deepEqual(chosen.result.files, [{ name: 'report.pdf', size: report.length, type: 'application/pdf' }])
  await heard(session, `hidden-upload change: report.pdf ${report.length}`)

  assertActed(await session.act({ kind: 'chooseFiles', locator: { by: 'testId', value: 'late-picker' }, files: [path] }), 'gave the picker that opened after its click answered the report')

  const look = await session.observeTree()
  assert.ok(look.ok, look.ok ? '' : look.failure.message)
  const photos = nodesOf(look.tree.root).find((node) => node.role === 'button' && node.name === 'Add photos')
  assert.ok(photos?.ref !== undefined, 'the look lists the Add photos button')
  const second = join(dirname(path), 'second.pdf')
  writeFileSync(second, report)
  const byRef = await session.act({ kind: 'chooseFiles', ref: photos.ref, files: [path, second] })
  assertActed(byRef, 'gave the photos picker two files through the reference of its button')
  assert.ok(byRef.result.ok && byRef.result.kind === 'setChooserFiles')
  assert.deepEqual(byRef.result.files?.map((file) => file.name), ['report.pdf', 'second.pdf'])
  await heard(session, `photos change: report.pdf ${report.length}, second.pdf ${report.length}`)
})

test('a click that opens no file picker fails saying so, with its click sent, and a picker no action waits for after it fails the click that opens it', async (t) => {
  if (!onChrome(t)) return
  const app = await openApp(t)
  const path = join(await scratchFolder(t), 'report.pdf')
  writeFileSync(path, report)
  const { host } = await agentHost(t)
  const session = await openOn(host, { app: 'web', purpose: 'discovery', baseUrl: app.url })
  assertActed(await session.act({ kind: 'goto', url: '/files' }), 'opened the files page')
  const chosen = await session.act({ kind: 'chooseFiles', locator: { by: 'label', text: 'Key' }, files: [path] }, { timeoutMs: 2000 }) // a field opens no picker, so the whole wait is spent; two seconds shows it
  assert.ok(!chosen.result.ok)
  assert.equal(chosen.input, 'sent')
  assert.equal(chosen.result.failure.class, 'timeout')
  assert.match(chosen.result.failure.message, /^No file picker opened within \d+ ms of the click on getByLabel\('Key'\)\. The click was sent, and no files were given\.$/)
  assert.equal(chosen.result.failure.details?.['inputSent'], true, 'the click went, and its answer says so')
  const clicked = await session.act({ kind: 'click', locator: { by: 'testId', value: 'upload-button' } })
  assert.ok(!clicked.result.ok, 'the arm was let go, so a picker an ordinary click opens is one nobody waited for')
  assert.equal(clicked.result.failure.message, "The page opened a file picker as Retest went to click getByTestId('upload-button'), and nothing was waiting for one. Retest closed the picker. An agent session gives a file picker files with chooseFiles, which clicks the element and waits for the picker that click opens.")
})

// One input that takes one file, behind a button, as a styled upload button opens it. The page writes down each `cancel`
// and `change` its input fires, with whether the browser made the event and the files the input then holds.
const onePicker = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Avatar</title></head>
<body>
<input type="file" hidden data-testid="avatar-input">
<button type="button" data-testid="avatar">Choose an avatar</button>
<pre data-testid="heard"></pre>
<script>
const input = document.querySelector('[data-testid=avatar-input]')
const heard = document.querySelector('[data-testid=heard]')
for (const type of ['cancel', 'change']) input.addEventListener(type, (event) => { heard.textContent += type + ' isTrusted=' + event.isTrusted + [...input.files].map((file) => ' ' + file.name).join('') + '\\n' })
document.querySelector('[data-testid=avatar]').addEventListener('click', () => input.click())
</script>
</body></html>`

test('a picker of one file given two is closed, so the page hears cancel, and the next picker the button opens takes one file', async (t) => {
  if (!onChrome(t)) return
  const site = await servePages(t, { '/avatar': onePicker })
  const folder = await scratchFolder(t)
  const first = join(folder, 'report.pdf')
  const second = join(folder, 'second.pdf')
  writeFileSync(first, report)
  writeFileSync(second, report)
  const { host } = await agentHost(t)
  const session = await openOn(host, { app: 'web', purpose: 'discovery', baseUrl: site.url })
  assertActed(await session.act({ kind: 'goto', url: '/avatar' }), 'opened the avatar page')
  const chosen = await session.act({ kind: 'chooseFiles', locator: { by: 'testId', value: 'avatar' }, files: [first, second] })
  assert.ok(!chosen.result.ok)
  assert.equal(chosen.input, 'sent')
  assert.equal(chosen.result.failure.class, 'usage')
  assert.equal(
    chosen.result.failure.message,
    'Could not give the file picker files: it takes one file, and it was given 2. Pass one file, or add the multiple attribute to the input. The click was sent, and the file picker it opened was given no files. Retest closed the picker, so the page heard cancel.',
  )
  assert.deepEqual(chosen.result.failure.details, { files: 2, inputSent: true })
  // Chrome closes a picker only as it opens, so the cancel of one it caught is Retest's own, which the page can tell.
  await heard(session, 'cancel isTrusted=false')

  assertActed(await session.act({ kind: 'chooseFiles', locator: { by: 'testId', value: 'avatar' }, files: [first] }), 'gave the next picker one file')
  await heard(session, 'change isTrusted=true report.pdf')
  const record = await session.observe({ by: 'testId', value: 'heard' })
  assert.ok(record.ok, record.ok ? '' : record.failure.message)
  assert.equal(record.look.observation.text?.match(/cancel/g)?.length, 1, `the page heard one cancel: ${JSON.stringify(record.look.observation.text)}`)
})

import type { TestContext } from 'node:test'
import type { WebRuntime } from '../../src/driver/contract.ts'
import type { Failure } from '../../src/protocol/failures.ts'
import type { Schema } from '../../src/protocol/schema.ts'
import type { LastHolder } from '../../src/session/wire.ts'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { launchPlaywright } from '../../src/driver/playwright/index.ts'
import { endGroup } from '../../src/driver/playwright/runtime.ts'
import { isPlainObject, parse } from '../../src/protocol/schema.ts'
import { holderPlace, thisSystem } from '../../src/session/place.ts'
import { closeAnswerSchema, lastHolderSchema, listAnswerSchema, openAnswerSchema } from '../../src/session/wire.ts'
import { errorCode } from '../../src/shared/error-code.ts'
import { awaitPosts, browserPath, byTestId, closeMs, groupExists, openApp, scratchFolder as browserScratchFolder, servePages, setupMs } from './browser-harness.ts'
import { answersAt, configSource, environmentOutsideJob, freePort, isRunning, linkPackage, repositoryRoot, scratchFolder, sourceCommand, waitFor, writeFiles } from './cli-harness.ts'

// Posts to /pressed with a synchronous request, so the server knows the press arrived, then never returns.
const FREEZE_ON_PRESS = `<!doctype html><button data-testid="freeze" style="width: 200px; height: 60px">Freeze</button><script>
  document.querySelector('[data-testid="freeze"]').addEventListener('mousedown', () => {
    const request = new XMLHttpRequest()
    request.open('POST', '/pressed', false)
    request.send()
    for (;;) {}
  })
</script>`

// Tells the server the press arrived, then keeps the page busy long enough for Retest to be stopped mid-click. The
// status says what the button heard.
const BUSY_ON_PRESS = `<!doctype html><button data-testid="hold" style="width: 200px; height: 60px">Hold</button>
<p data-testid="status">idle</p><script>
  const hold = document.querySelector('[data-testid="hold"]')
  const status = document.querySelector('[data-testid="status"]')
  hold.addEventListener('mousedown', () => {
    status.textContent = 'pressed'
    const request = new XMLHttpRequest()
    request.open('POST', '/pressed', false)
    request.send()
    const end = performance.now() + 1500
    while (performance.now() < end) {}
  })
  hold.addEventListener('mouseup', () => { status.textContent += ' released' })
  hold.addEventListener('click', () => { status.textContent += ' clicked' })
</script>`

const rawTest = `import { expect, test } from '@rehearsal-labs/retest'

test('reads the heading through Playwright', { raw: true }, async ({ page }) => {
  await page.goto('/')
  const playwrightPage = await page.raw()
  await playwrightPage.title()
  await expect(page.getByRole('heading')).toHaveText('Not this heading')
})
`

const interrupted: Failure = { class: 'interrupted', message: 'The run was interrupted.' }
const shopFolder = join(repositoryRoot, 'examples/door-sample')

type Command = { code: number | null; stdout: string; stderr: string }
type Project = { folder: string; env: NodeJS.ProcessEnv }
type Shop = { folder: string; env: NodeJS.ProcessEnv; port: number; record: string }

// A Chromium launched on the Playwright driver as a web runtime, closed and its process group checked after the test.
async function runtime(t: TestContext): Promise<WebRuntime> {
  const folder = await browserScratchFolder(t)
  const browser = await launchPlaywright({ engine: 'chromium', executablePath: browserPath(), logFile: join(folder, 'browser.log'), headless: true }, setupMs)
  t.after(async () => {
    await browser.close(closeMs)
    assert.equal(groupExists(browser.pid), false, `process group ${browser.pid} should be gone`)
  })
  return browser
}

// A project whose one app, web, is the browser the tests run, in a folder that resolves Retest by its package name, with
// a temporary folder of its own that every command of the test shares, as the commands of one terminal do.
async function sessionProject(t: TestContext, extra: Readonly<Record<string, string>> = {}): Promise<Project> {
  const folder = await scratchFolder(t, 'retest-session-')
  await writeFiles(folder, { 'retest.config.ts': configSource(`{ apps: { web: chromium({ executablePath: ${JSON.stringify(browserPath())} }) } }`) })
  await linkPackage(folder, '@rehearsal-labs/retest', repositoryRoot)
  const tmp = join(folder, 'tmp')
  await mkdir(tmp, { recursive: true })
  const env: NodeJS.ProcessEnv = { ...environmentOutsideJob(), TMPDIR: tmp, ...(process.platform === 'win32' ? { TEMP: tmp, TMP: tmp } : {}), ...extra }
  return { folder, env }
}

async function shopProject(t: TestContext): Promise<Shop> {
  const folder = await scratchFolder(t, 'retest-servers-')
  const files: Record<string, string> = {}
  for (const path of readdirSync(shopFolder, { recursive: true, encoding: 'utf8' })) {
    const file = join(shopFolder, path)
    if (statSync(file).isFile()) files[path.split(sep).join('/')] = readFileSync(file, 'utf8')
  }
  await writeFiles(folder, files)
  await linkPackage(folder, '@rehearsal-labs/retest', repositoryRoot)
  const tmp = join(folder, 'tmp')
  await mkdir(tmp, { recursive: true })
  const port = await freePort()
  const env: NodeJS.ProcessEnv = { ...environmentOutsideJob(), TMPDIR: tmp, ...(process.platform === 'win32' ? { TEMP: tmp, TMP: tmp } : {}), SHOP_PORT: String(port) }
  const place = holderPlace(realpathSync.native(folder), { ...thisSystem(), tmpdir: tmp })
  return { folder, env, port, record: place.record }
}

// One `retest` command from source, run to its end. It resolves only once the command has exited and its output has
// closed, so a command that left a process holding its output would never resolve.
function retest(folder: string, env: NodeJS.ProcessEnv, args: readonly string[], withinMs = 120_000): Promise<Command> {
  const [executable = process.execPath, ...leading] = sourceCommand
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [...leading, ...args], { cwd: folder, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (text: string) => (stdout += text))
    child.stderr.setEncoding('utf8').on('data', (text: string) => (stderr += text))
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`retest ${args.join(' ')} did not end within ${withinMs} ms. stderr:\n${stderr}`))
    }, withinMs)
    child.once('error', reject)
    child.once('close', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
  })
}

// The answer a `--json` command printed, read with its call's schema.
function answerOf<T>(command: Command, schema: Schema<T>): { answer: T; lastHolder: LastHolder | undefined } {
  assert.equal(command.code, 0, `the command succeeded. stdout:\n${command.stdout}\nstderr:\n${command.stderr}`)
  const printed: unknown = JSON.parse(command.stdout)
  assert.ok(isPlainObject(printed) && printed['ok'] === true, command.stdout)
  const read = parse(schema, printed['answer'])
  assert.ok(read.ok, read.ok ? '' : JSON.stringify(read.issues))
  const last = printed['lastHolder'] === undefined ? undefined : parse(lastHolderSchema, printed['lastHolder'])
  if (last !== undefined) assert.ok(last.ok, 'lastHolder is one of the wire')
  return { answer: read.value, lastHolder: last?.ok === true ? last.value : undefined }
}

// The refusal a `--json` command printed.
function refusalOf(command: Command): { refused: unknown; message: unknown } {
  assert.equal(command.code, 2, `the command was refused. stdout:\n${command.stdout}\nstderr:\n${command.stderr}`)
  const printed: unknown = JSON.parse(command.stdout)
  assert.ok(isPlainObject(printed) && printed['ok'] === false && isPlainObject(printed['failure']), command.stdout)
  const failure = printed['failure']
  return { refused: isPlainObject(failure['details']) ? failure['details']['refused'] : undefined, message: failure['message'] }
}

// Whether a browser has ended: its main process, and on macOS and Linux every process of the group it leads.
function browserGone(pid: number): boolean {
  if (isRunning(pid)) return false
  if (process.platform === 'win32') return true
  try {
    process.kill(-pid, 0)
    return false
  } catch (error) {
    return errorCode(error) === 'ESRCH'
  }
}

// After the test, whatever this test's holder and browser left running is ended, so a failure leaves nothing behind.
function endAfter(t: TestContext, holderPid: number, browserPids: readonly number[]): void {
  t.after(async () => {
    if (isRunning(holderPid)) {
      process.kill(holderPid, 'SIGTERM')
      await sleep(5000) // a holder told to stop gets a moment to close its browsers before it is killed
      if (isRunning(holderPid)) process.kill(holderPid, 'SIGKILL')
    }
    for (const pid of browserPids) {
      if (browserGone(pid)) continue
      if (process.platform !== 'win32') process.kill(-pid, 'SIGKILL')
      else if (isRunning(pid)) process.kill(pid, 'SIGKILL')
    }
  })
}

function holderPid(shop: Shop): number | undefined {
  if (!existsSync(shop.record)) return undefined
  const record: unknown = JSON.parse(readFileSync(shop.record, 'utf8'))
  return isPlainObject(record) && typeof record['pid'] === 'number' ? record['pid'] : undefined
}

function shown(t: TestContext, what: string, command: Command): void {
  t.diagnostic(`${what}, exit ${String(command.code)}:`)
  for (const line of `${command.stdout}${command.stderr}`.trimEnd().split('\n')) t.diagnostic(line)
}

// --- WebRuntime contract (session-contract) ---

test('Chromium web runtime: identity, command input status, and mid-press interruption', async (t) => {
  const browser = await runtime(t)

  await t.test('a Chromium browser is a web runtime that names what it runs on', () => {
    const { product, version, executablePath, pid } = browser
    assert.deepEqual(browser.identity, { kind: 'web', engine: 'chromium', product, version, executablePath, processIds: [pid] })
    assert.match(version, /^\d+\.\d+\.\d+\.\d+$/)
    assert.equal(executablePath, browserPath())
  })

  await t.test('a Chromium page says how far each command’s input got: none for a look, all of it for input the browser took', async (sub) => {
    const app = await openApp(sub)
    const page = await browser.newPage({ baseUrl: app.url }, setupMs)
    sub.after(() => page.dispose(closeMs))
    const opened = await page.dispatch({ kind: 'goto', url: '/' }, 5000)
    assert.deepEqual([opened.result.ok, opened.input], [true, 'sent'])
    const look = await page.dispatch({ kind: 'observe', locator: byTestId('saved-task') }, 2000)
    assert.deepEqual([look.result.ok, look.input], [true, 'not_sent'])
    const typed = await page.dispatch({ kind: 'fill', locator: byTestId('task-title'), value: 'Release checklist' }, 2000)
    assert.deepEqual([typed.result.ok, typed.input], [true, 'sent'])
    const stop = new AbortController()
    stop.abort(interrupted)
    const stopped = await page.dispatch({ kind: 'click', locator: byTestId('save-task') }, 2000, stop.signal)
    assert.deepEqual([stopped.result.ok, stopped.input], [false, 'not_sent'])
    const saved = await page.dispatch({ kind: 'click', locator: byTestId('save-task') }, 2000)
    assert.deepEqual([saved.result.ok, saved.input], [true, 'sent'])
  })

  await t.test('a click stopped while its press is unanswered leaves the input unknown, and is not taken back', async (sub) => {
    const site = await servePages(sub, { '/': BUSY_ON_PRESS })
    const page = await browser.newPage({ baseUrl: site.url }, setupMs)
    sub.after(() => page.dispose(closeMs))
    assert.equal((await page.dispatch({ kind: 'goto', url: '/' }, 5000)).result.ok, true)
    const stop = new AbortController()
    const clicking = page.dispatch({ kind: 'click', locator: byTestId('hold') }, 10_000, stop.signal)
    await awaitPosts(site, '/pressed', 1)
    stop.abort(interrupted)
    const { result, input } = await clicking
    assert.equal(input, 'unknown')
    assert.ok(!result.ok)
    assert.equal(result.failure.class, 'interrupted')
    assert.match(result.failure.message, /Input it sent is not taken back, so it may have taken effect\.$/)
    // The page answers once its press handler returns. Playwright may already have sent the release, which the page then
    // takes as a click; the press itself is never taken back, and a look sends nothing.
    for (const look of [1, 2]) {
      const status = await page.dispatch({ kind: 'observe', locator: byTestId('status') }, 5000)
      assert.ok(status.result.ok && status.result.kind === 'observe', `look ${look}`)
      const shownText = status.result.observation.text
      assert.ok(shownText === 'pressed' || shownText === 'pressed released clicked', `look ${look}: the page shows ${shownText}`)
      assert.equal(status.input, 'not_sent')
    }
  })
})

test('a browser killed after the press was sent answers outcome unknown, with the input unknown', async (t) => {
  const site = await servePages(t, { '/': FREEZE_ON_PRESS })
  const browser = await runtime(t)
  const page = await browser.newPage({ baseUrl: site.url }, setupMs)
  assert.equal((await page.dispatch({ kind: 'goto', url: '/' }, 5000)).result.ok, true)
  const clicking = page.dispatch({ kind: 'click', locator: byTestId('freeze') }, 10_000)
  await awaitPosts(site, '/pressed', 1)
  // Every process of the browser's group ends at once, as a crash would.
  endGroup(browser.pid)
  const { result, input } = await clicking
  assert.equal(input, 'unknown')
  assert.ok(!result.ok)
  assert.equal(result.failure.class, 'outcome_unknown')
  assert.match(result.failure.message, /^Retest lost the page after it began to click getByTestId\('freeze'\), so it cannot tell/)
  assert.equal(site.posts('/pressed'), 1, 'the press was never sent again')
})

// --- Session holder lifecycle (session-holder) ---

test('three separate commands reach one open browser, and the browser is gone after the close', { timeout: 240_000 }, async (t) => {
  const project = await sessionProject(t)
  const opened = answerOf(await retest(project.folder, project.env, ['session', 'open', '--json'], 90_000), openAnswerSchema)
  const { session, holder } = opened.answer
  endAfter(t, holder.pid, session.browser.processIds)
  assert.deepEqual([session.id, session.app, session.target, session.engine], ['s1', 'web', 'chromium', 'chromium'])
  assert.ok(session.browser.processIds.length > 0)
  assert.ok(isRunning(holder.pid), 'the holder outlived the command that started it')
  assert.ok(session.browser.processIds.every(isRunning), 'the browser is open after its command exited')

  const listed = answerOf(await retest(project.folder, project.env, ['session', 'list', '--json'], 90_000), listAnswerSchema)
  assert.deepEqual(listed.answer.sessions.map((each) => [each.id, each.browser.processIds]), [[session.id, session.browser.processIds]], 'a second process sees the same session in the same browser')
  assert.equal(listed.answer.holder?.pid, holder.pid, 'and reaches the same holder')

  const closed = answerOf(await retest(project.folder, project.env, ['session', 'close', session.id, '--json'], 90_000), closeAnswerSchema)
  assert.deepEqual(closed.answer, { session: { id: session.id, ending: 'ended' }, holderEnding: true })
  await waitFor('the browser to end after the close', () => session.browser.processIds.every(browserGone), 30_000)
  await waitFor('the holder to end with its last session', () => !isRunning(holder.pid), 30_000)

  const after = answerOf(await retest(project.folder, project.env, ['session', 'list', '--json'], 90_000), listAnswerSchema)
  assert.deepEqual(after.answer, { sessions: [], holder: null })
  assert.equal(after.lastHolder?.kind, 'ended')
  assert.deepEqual(after.lastHolder?.kind === 'ended' ? [after.lastHolder.why, after.lastHolder.sessions] : [], ['last-session-ended', [{ id: session.id, app: 'web', ending: 'ended' }]])
})

test('a holder killed outright leaves no browser, the next command says it died, and the next open starts a new one', { timeout: 240_000 }, async (t) => {
  const project = await sessionProject(t)
  const opened = answerOf(await retest(project.folder, project.env, ['session', 'open', '--json'], 90_000), openAnswerSchema)
  const { session, holder } = opened.answer
  endAfter(t, holder.pid, session.browser.processIds)
  process.kill(holder.pid, 'SIGKILL')
  await waitFor('the killed holder to end', () => !isRunning(holder.pid), 10_000)
  const deadline = performance.now() + 30_000
  while (!session.browser.processIds.every(browserGone) && performance.now() < deadline) await sleep(100) // looks again until the deadline, which is what bounds the wait
  const left = session.browser.processIds.filter((pid) => !browserGone(pid))
  if (process.platform === 'win32') t.diagnostic(`windows: 30 s after the holder was killed outright, ${left.length === 0 ? 'its browser had ended' : `browser processes ${left.join(', ')} were still running`}`)
  else assert.deepEqual(left, [], 'no browser outlived the killed holder')

  const listed = answerOf(await retest(project.folder, project.env, ['session', 'list', '--json'], 90_000), listAnswerSchema)
  assert.deepEqual(listed.answer, { sessions: [], holder: null })
  assert.deepEqual(listed.lastHolder, { kind: 'died', pid: holder.pid, startedAt: holder.startedAt })
  const closing = refusalOf(await retest(project.folder, project.env, ['session', 'close', session.id, '--json'], 90_000))
  assert.equal(closing.refused, 'holder-died')

  const reopened = answerOf(await retest(project.folder, project.env, ['session', 'open', '--json'], 90_000), openAnswerSchema)
  endAfter(t, reopened.answer.holder.pid, reopened.answer.session.browser.processIds)
  assert.deepEqual(reopened.lastHolder, { kind: 'died', pid: holder.pid, startedAt: holder.startedAt }, 'the open says the holder before died')
  assert.notEqual(reopened.answer.holder.pid, holder.pid, 'a new holder answers')
  assert.equal(reopened.answer.session.id, 's2', 'the new holder hands out no id the dead one used')
  const closed = answerOf(await retest(project.folder, project.env, ['session', 'close', '--json'], 90_000), closeAnswerSchema)
  assert.equal(closed.answer.session?.id, 's2')
  await waitFor('the new browser to end after the close', () => reopened.answer.session.browser.processIds.every(browserGone), 30_000)
  await waitFor('the new holder to end', () => !isRunning(reopened.answer.holder.pid), 30_000)
})

test('a session nothing calls ends after its idle time, a setting of the command that started the holder', { timeout: 240_000 }, async (t) => {
  const project = await sessionProject(t, { RETEST_SESSION_IDLE_MS: '3000' })
  const opened = answerOf(await retest(project.folder, project.env, ['session', 'open', '--json'], 90_000), openAnswerSchema)
  const { session, holder } = opened.answer
  endAfter(t, holder.pid, session.browser.processIds)
  await waitFor('the idle session to end, and its holder and browser with it', () => !isRunning(holder.pid) && session.browser.processIds.every(browserGone), 60_000)
  const listed = answerOf(await retest(project.folder, project.env, ['session', 'list', '--json'], 90_000), listAnswerSchema)
  assert.equal(listed.lastHolder?.kind, 'ended')
  const endings = listed.lastHolder?.kind === 'ended' ? listed.lastHolder.sessions.map((each) => each.ending) : []
  assert.ok(endings[0] === 'caller_silent' || endings[0] === 'stopped', `the session ended for want of a call, as ${endings.join(', ')}`)
  const closing = refusalOf(await retest(project.folder, project.env, ['session', 'close', session.id, '--json'], 90_000))
  assert.equal(closing.refused, 'session-ended')
})

// --- Raw Playwright access boundary (session-raw) ---

test('a raw test keeps no screen and says why, and a session line that calls page.raw() is refused by name', { timeout: 600_000 }, async (t) => {
  const site = await servePages(t, { '/': '<!doctype html><title>Raw</title><h1>The heading</h1>' })
  const folder = await scratchFolder(t, 'retest-session-raw-')
  await writeFiles(folder, {
    'retest.config.ts': configSource(`{ apps: { web: chromium({ executablePath: ${JSON.stringify(browserPath())}, baseUrl: ${JSON.stringify(site.url)} }) } }`),
    'tests/raw.retest.ts': rawTest,
  })
  await linkPackage(folder, '@rehearsal-labs/retest', repositoryRoot)
  // A short temporary folder of the project's own: raw access shares the browser through a socket in it, and on macOS a
  // socket's path holds at most 104 bytes, which a folder inside the scratch folder passes.
  const tmp = await mkdtemp(join(tmpdir(), 'rt-'))
  t.after(() => rm(tmp, { recursive: true, force: true }))
  const env: NodeJS.ProcessEnv = { ...environmentOutsideJob(), TMPDIR: tmp, ...(process.platform === 'win32' ? { TEMP: tmp, TMP: tmp } : {}) }

  const ran = await retest(folder, env, ['run', 'tests/raw.retest.ts:3', '--keep', '--no-strict'])
  shown(t, 'retest run --keep of a raw test', ran)
  assert.equal(ran.code, 1, `the test is red. stderr:\n${ran.stderr}`)
  assert.match(ran.stdout, /^retest: 1 failed \(1\) in .+, exit 1\nFailed reads the heading through Playwright /)
  assert.match(ran.stdout.replace(/\s+/g, ' '), /screen not kept: This test asked for raw Playwright access, so its screen is not kept: a session holds only a page Retest alone drove\./)
  const listed = await retest(folder, env, ['session', 'list'])
  assert.match(listed.stdout, /\bNo session is open\./, 'nothing was kept')

  assert.equal((await retest(folder, env, ['session', 'open'])).code, 0)
  assert.equal((await retest(folder, env, ['session', 'try', "await page.goto('/')"])).code, 0)
  const raw = await retest(folder, env, ['session', 'try', 'await page.raw()'])
  shown(t, 'retest session try page.raw()', raw)
  assert.equal(raw.code, 1)
  assert.match(raw.stdout, /\nRefused: raw-access\n/)
  assert.match(raw.stdout.replace(/\s+/g, ' '), /A line of a session never gets raw Playwright access, so page\.raw\(\) is refused here\./)
  assert.equal((await retest(folder, env, ['session', 'close'])).code, 0)
  // The holder removes its browser's profile as it ends, inside the folder this test removes after it.
  const record = holderPlace(realpathSync.native(folder), { ...thisSystem(), tmpdir: tmp }).record
  await waitFor('the holder to end with its last session', () => !existsSync(record), 30_000)
})

// --- Session vs run app server isolation (session-servers) ---

test("an opened session starts the shop's server, a holder killed outright takes it along, and a plain run ends the holder and starts its own", { timeout: 900_000 }, async (t) => {
  const shop = await shopProject(t)
  const shopAddress = `http://127.0.0.1:${shop.port}/`
  t.after(() => {
    const pid = holderPid(shop)
    if (pid !== undefined && isRunning(pid)) process.kill(pid, 'SIGKILL')
  })
  assert.equal(await answersAt(shopAddress), false, 'nothing answers on the shop’s port before the session opens')

  const opened = await retest(shop.folder, shop.env, ['session', 'open'], 180_000)
  shown(t, 'retest session open', opened)
  assert.equal(opened.code, 0, opened.stderr)
  const went = await retest(shop.folder, shop.env, ['session', 'try', "await page.goto('/')"], 180_000)
  shown(t, 'retest session try goto', went)
  assert.equal(went.code, 0, 'the first try reaches the shop, whose server the holder started')
  assert.equal(await answersAt(shopAddress), true)

  const holder = holderPid(shop)
  assert.ok(holder !== undefined, 'a holder runs')
  process.kill(holder, 'SIGKILL')
  await waitFor('the killed holder to be gone', () => !isRunning(holder), 30_000)
  const ends = performance.now() + 30_000
  while ((await answersAt(shopAddress)) && performance.now() < ends) await new Promise((resolve) => setTimeout(resolve, 250)) // the watcher ends the server's group as the holder goes
  assert.equal(await answersAt(shopAddress), false, 'no server is left on the port for a later run to reuse')

  const kept = await retest(shop.folder, shop.env, ['run', 'tests/checkout.retest.ts:3', '--keep'], 180_000)
  shown(t, 'retest run --keep', kept)
  assert.equal(kept.code, 1, kept.stderr)
  const session = /kept open as session (s\d+)/.exec(kept.stdout)?.[1]
  assert.ok(session !== undefined, kept.stdout)
  const output = join(shop.folder, 'plain-run')
  const plain = await retest(shop.folder, shop.env, ['run', 'tests/checkout.retest.ts:3', '--output', output], 180_000)
  shown(t, 'retest run, plain', plain)
  assert.equal(plain.code, 1, `the shop's test is red on its own server too. stderr:\n${plain.stderr}`)
  const events = readFileSync(join(output, 'events.jsonl'), 'utf8').trim().split('\n').map((line): unknown => JSON.parse(line))
  const types = events.flatMap((event) => (isPlainObject(event) && typeof event['type'] === 'string' && event['type'].startsWith('app.') ? [event['type']] : []))
  assert.deepEqual(types, ['app.started'], 'the plain run started the server itself, and reused none')
  const look = await retest(shop.folder, shop.env, ['session', 'look', session], 180_000)
  shown(t, `retest session look ${session}`, look)
  assert.equal(look.code, 2)
  assert.match(look.stderr, new RegExp(`Session ${session} has ended: a retest run of this project closed it, so that the run starts the app server itself`))
})

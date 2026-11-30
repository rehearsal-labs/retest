import type { AppPage } from '../../src/api/app-page.ts'
import type { LoadedApp, LoadedTarget } from '../../src/config/loaded.ts'
import type { Failure } from '../../src/protocol/failures.ts'
import type { RetestEvent } from '../../src/protocol/events.ts'
import type { TestContext } from 'node:test'
import type { ChildMessage, ParentMessage } from '../../src/protocol/messages.ts'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { describe, test as check } from 'node:test'
import { ReceivedMessage } from '../../src/api/inbox.ts'
import { secret } from '../../src/api/secret.ts'
import { bindPrivately, descriptorFolder, forgetDescriptor, prepareSocketFolder, socketFolders } from '../../src/driver/playwright/raw.ts'
import { launchingInto } from '../../src/driver/playwright/runtime-folders.ts'
import { playwrightCapabilities } from '../../src/driver/playwright/capabilities.ts'
import { childMessageSchema, parentMessageSchema } from '../../src/protocol/messages.ts'
import { countRawPassed, describeRawAccess, passedWithRawAccess, rawAccessHas, rawAccessHowTo, rawAccessRecordSchema, rawAccessStamp, rawAccessUsed } from '../../src/protocol/raw-access.ts'
import { mustCheckWarning } from '../../src/protocol/warnings.ts'
import { createAgentReporter } from '../../src/reporters/agent.ts'
import { countParts } from '../../src/reporters/format.ts'
import { buildReport } from '../../src/reporters/html/build-report.ts'
import { createHumanReporter } from '../../src/reporters/human.ts'
import { createStyle } from '../../src/reporters/style.ts'
import { renderTimeline } from '../../src/cli/inspect/test-timeline.ts'
import { parse } from '../../src/protocol/schema.ts'
import { AttemptRaw, isShareable, rawRefusal } from '../../src/runner/raw-access.ts'
import { collectedTest, collectionFailure, collectSource } from '../support/api/collect-source.ts'
import { inProcessRun, pageWithText } from '../support/api/in-process-run.ts'
import { FakeBrowser } from '../support/fake-browser.ts'
import { scriptedTest } from '../support/scripted-process.ts'
import { capture, passingRun, projectFolder, resultOf } from './reporters-fixtures.ts'
import { tempFolder } from '../support/temp-folder.ts'

// Lane D9, raw Playwright access, as far as it can be seen without a browser: how a test asks for it, what its process
// refuses before anything reaches the parent, what the parent refuses before a browser starts, how the parent answers
// `page.raw()`, the stamp a result carries, and the file of a bound browser Retest removes. The browser itself, on
// Chromium, Firefox and WebKit, is tests/integration/driver-playwright-raw.test.ts.

const file = 'tests/unit/raw-access.test.ts'

describe('the sentence a refusal ends with when raw Playwright access has what Retest leaves out', () => {
  check('names the thing and how to turn raw access on', () => {
    assert.equal(rawAccessHas('page.on()'), 'Raw Playwright access has page.on(): give the test { raw: true } and call page.raw().')
    assert.equal(rawAccessHas('>>'), 'Raw Playwright access has >>: give the test { raw: true } and call page.raw().')
  })

  check('says how to turn it on in the words the guide uses', () => {
    assert.equal(rawAccessHowTo, 'give the test { raw: true } and call page.raw()')
    assert.ok(rawAccessHas('it').endsWith(`${rawAccessHowTo}.`))
  })
})

describe('asking for raw access', () => {
  check('a test asks with { raw: true }, and its registration says so', async () => {
    const source = await collectSource(`test('reads the cart', { raw: true }, async () => {})\ntest('plain', async () => {})`)
    assert.equal(collectedTest(source, 'reads the cart').raw, true)
    assert.equal(collectedTest(source, 'plain').raw, undefined)
  })

  check('only true asks for it, so a value that only looks like one fails collection by name', async () => {
    for (const given of ['1', "'yes'", 'false']) {
      const failure = collectionFailure(await collectSource(`test('x', { raw: ${given} }, () => {})`))
      assert.equal(failure.class, 'usage')
      assert.match(failure.message, /^The raw option asks for raw Playwright access and takes only true, received .+\. Leave it out for a test without raw access\.$/)
    }
  })

  check('a setup and a block of tests do not take it', async () => {
    const setup = collectionFailure(await collectSource(`test.setup('signed-in', { raw: true }, () => {})`))
    assert.equal(setup.message, 'Unknown test.setup option "raw". test.setup() options are apps and timeout.')
    const block = collectionFailure(await collectSource(`test.describe('cart', { raw: true }, () => {})`))
    assert.match(block.message, /^Unknown test\.describe option "raw"\./)
  })

  check('the registration and the request cross the wire as the protocol reads them', () => {
    const collected = { type: 'collected', tests: [{ name: 'x', location: { file: 'a.retest.ts', line: 1, column: 1 }, raw: true }] } as const
    assert.deepEqual(parse(childMessageSchema, collected), { ok: true, value: collected })
    const asked = { type: 'raw', testId: 't', attemptId: 'a', id: 3, app: 'web', timeoutMs: 5000 } as const
    assert.deepEqual(parse(childMessageSchema, asked), { ok: true, value: asked })
    const answered = { type: 'raw-result', id: 3, answer: { ok: true, endpoint: '/tmp/rr-1/playwright/browser/x.sock', engine: 'webkit' } } as const
    assert.deepEqual(parse(parentMessageSchema, answered), { ok: true, value: answered })
    assert.equal(parse(parentMessageSchema, { type: 'raw-result', id: 3, answer: { ok: true, endpoint: 'x', engine: 'electron' } }).ok, false)
  })
})

describe("the test's process", () => {
  check('page.raw() in a test that did not ask for raw access fails by name and asks the parent nothing', async () => {
    const harness = inProcessRun(file, pageWithText('Cart'))
    const verdict = await harness.runPage(async ({ page }) => {
      await page.raw()
    })
    assert.equal(verdict.status, 'failed')
    assert.equal(verdict.failure?.class, 'usage')
    assert.equal(verdict.failure?.message, 'page.raw() needs raw Playwright access, which this test did not ask for. Give the test { raw: true } in its options: test(name, { raw: true }, fn).')
    assert.deepEqual(harness.messages.filter((message) => message.type !== 'event'), [])
  })

  check("page.raw() in a raw test asks the parent for the app's browser, and the parent's refusal fails the test", async () => {
    const harness = inProcessRun(file, pageWithText('Cart'), { raw: true })
    const refused: Failure = { class: 'unsupported', message: 'Nothing to share here.' }
    const asking = harness.runPage(async ({ page }) => {
      await page.raw()
    })
    const asked = await waitFor(() => harness.messages.find((message): message is Extract<ChildMessage, { type: 'raw' }> => message.type === 'raw'))
    assert.equal(asked.app, 'page')
    harness.run.resolveRaw(asked.id, { ok: false, failure: refused })
    const verdict = await asking
    assert.equal(verdict.failure?.message, 'Nothing to share here.')
  })

  check('secret() in a raw test fails by name, before any value is read, and sends nothing', async () => {
    const harness = inProcessRun(file, pageWithText('Sign in'), { raw: true })
    const verdict = await harness.runPage(async ({ page }) => {
      await page.getByLabel('Password').fill(secret('password'))
    })
    assert.equal(verdict.failure?.class, 'usage')
    assert.equal(verdict.failure?.details?.['rule'], 'R1')
    assert.equal(
      verdict.failure?.message,
      "Refused: R1 secret-stays-out\nsecret(\"password\") is refused: this test has raw Playwright access, and a test that holds Playwright's page can read every field and address. Retest types no secret there.\nType it in a test without { raw: true }.",
    )
    assert.deepEqual(harness.commands, [])
  })

  check('a secret named before the test, and an inbox message\'s code and link, are refused in a raw test and sent nowhere', async () => {
    const named = secret('password')
    const message = new ReceivedMessage({ id: 'm1', inbox: 'owner', subject: 'Your code', from: 'noreply@tasks.test', text: 'Code {{code}}, or {{link:1}}', codes: 1, links: [{ text: 'Sign in', origin: 'http://127.0.0.1:4173', path: '/magic/{{link:1}}', token: true }], receivedAt: '2026-11-30T09:00:00.000Z' })
    const tried: { what: string; failure: Failure | undefined }[] = []
    const acts: [string, (page: AppPage) => Promise<void>][] = [
      ['a secret', (page) => page.getByLabel('Password').fill(named)],
      ['a code', (page) => page.getByLabel('Code').fill(message.code)],
      ['a link', (page) => page.goto(message.link())],
    ]
    for (const [what, act] of acts) {
      const harness = inProcessRun(file, pageWithText('Sign in'), { raw: true })
      const verdict = await harness.runPage(async ({ page }) => {
        await act(page)
      })
      tried.push({ what, failure: verdict.failure })
      assert.deepEqual(harness.commands, [], `${what} reached no page`)
    }
    assert.deepEqual(tried.map(({ failure }) => failure?.details?.['rule']), ['R1', 'R1', 'R1'])
    assert.match(tried[0]?.failure?.message ?? '', /^Refused: R1 secret-stays-out\nfill\(\) of secret\("password"\) is refused: this test has raw Playwright access/)
    assert.match(tried[1]?.failure?.message ?? '', /^Refused: R1 secret-stays-out\nfill\(\) of an inbox message's code is refused/)
    assert.match(tried[2]?.failure?.message ?? '', /^Refused: R1 secret-stays-out\ngoto\(\) of a link from an inbox is refused/)
  })
})

describe('the parent before a raw test starts', () => {
  const web: LoadedTarget = { name: 'chromium', browser: 'chromium', headless: true }
  const app = (name: string, target: LoadedTarget): LoadedApp => ({ name, targets: new Map([[target.name, target]]) })
  const start = (target: LoadedTarget, overrides: { strict?: boolean; playwrightDriver?: boolean; raw?: boolean } = {}): Failure | undefined =>
    rawRefusal({ raw: overrides.raw ?? true, strict: overrides.strict ?? false, playwrightDriver: overrides.playwrightDriver ?? true, targets: { web: target.name }, apps: new Map([['web', app('web', target)]]) })

  check('lets a raw test on a browser of the Playwright driver start, and has nothing to say of a test without it', () => {
    assert.equal(start(web), undefined)
    assert.equal(start(web, { raw: false, strict: true, playwrightDriver: false }), undefined)
  })

  check('refuses it in a strict run, before anything else, since it is never a clean pass', () => {
    const refused = start(web, { strict: true, playwrightDriver: false })
    assert.equal(refused?.class, 'unsupported')
    assert.equal(
      refused?.message,
      'Not run: this test asks for raw Playwright access, and this run is strict, so it refuses the test before it starts. A test with raw access is never a clean pass. Run it without --strict, or take { raw: true } out of the test.',
    )
  })

  check("refuses it with the one error where the driver does not declare raw: Retest's own drivers, an Electron app, a native app", () => {
    const own = start(web, { playwrightDriver: false })
    assert.equal(own?.message, "Not supported: raw\nRetest's own Chromium driver cannot hand a test its own driver object.\nSet RETEST_DRIVER=playwright, or take { raw: true } out of the test.")
    assert.deepEqual(own?.details, { app: 'web', target: 'chromium', capability: 'raw', driver: 'retest', drives: 'chromium', inputSent: false })
    const electron: LoadedTarget = { name: 'desktop', browser: 'electron', executablePath: '/app/Electron', appPath: '/app', args: [] }
    assert.equal(start(electron)?.message, "Not supported: raw\nThe Playwright driver on an Electron app cannot share the app with the test's process, which Playwright has no way to do.\nTake { raw: true } out of the test.")
    assert.match(start(electron, { playwrightDriver: false })?.message ?? '', /^Not supported: raw\nRetest's own driver of an Electron app cannot hand a test its own driver object\./)
    const mac: LoadedTarget = { name: 'mac', platform: 'macos', appPath: '/Applications/Tasks.app' }
    assert.match(start(mac)?.message ?? '', /^Not supported: raw\nRetest's macOS app driver cannot hand a test its own driver object\./)
  })

  check('refuses it on a target that gives its pages HTTP credentials from a secret', () => {
    const guarded: LoadedTarget = { ...web, context: { httpCredentials: { username: 'qa', password: { secret: 'password' } } } }
    const refused = start(guarded)
    assert.equal(refused?.details?.['rule'], 'R1')
    assert.match(refused?.message ?? '', /gives its pages HTTP credentials from a secret, and a test with raw Playwright access is typed no secret\./)
  })
})

describe("the parent's answer to page.raw()", () => {
  const playwright = playwrightCapabilities('chromium', 'linux')
  const shareable = (endpoint: string): FakeBrowser & { shareRaw: (timeoutMs: number) => Promise<{ endpoint: string; engine: 'chromium' }> } =>
    Object.assign(new FakeBrowser({ capabilities: playwright }, { executablePath: '/fake/chromium', logFile: '/dev/null', headless: true }), { shareRaw: async () => ({ endpoint, engine: 'chromium' as const }) })

  check('shares the browser launched for the test alone, says where the process joins it, and marks the test as having used raw access', async () => {
    const browser = shareable('/tmp/rr-abc/playwright/browser/b.sock')
    assert.ok(isShareable(browser))
    assert.equal(isShareable(new FakeBrowser({}, { executablePath: '/fake/chromium', logFile: '/dev/null', headless: true })), false)
    const raw = new AttemptRaw(new Map([['page', browser]]), (text) => text)
    const run = await scriptedTest({ raw, fake: { capabilities: playwright } })
    assert.equal(run.running.rawUsed, false)
    run.process.deliver({ type: 'raw', testId: run.testId, attemptId: run.attemptId, id: 7, app: 'page', timeoutMs: 1000 })
    const answer = await waitFor(() => rawResult(run.process.sent, 7))
    assert.deepEqual(answer, { ok: true, endpoint: '/tmp/rr-abc/playwright/browser/b.sock', engine: 'chromium' })
    assert.equal(run.running.rawUsed, true)
    const report = await run.finish()
    assert.equal(report.failure, undefined)
  })

  check('refuses page.raw() of a test that did not ask for raw access, and the refusal fails the test', async () => {
    const run = await scriptedTest()
    run.process.deliver({ type: 'raw', testId: run.testId, attemptId: run.attemptId, id: 8, app: 'page', timeoutMs: 1000 })
    const answer = await waitFor(() => rawResult(run.process.sent, 8))
    assert.equal(answer.ok, false)
    const report = await run.finish()
    assert.deepEqual(report.observed?.map((failure) => failure.message), ['page.raw() needs raw Playwright access, which this test did not ask for. Give the test { raw: true } in its options: test(name, { raw: true }, fn).'])
    assert.equal(run.running.rawUsed, false)
  })

  check('refuses page.raw() with the one error on a page whose driver does not declare raw, and shares nothing', async () => {
    let shared = 0
    const browser = Object.assign(new FakeBrowser({}, { executablePath: '/fake/chromium', logFile: '/dev/null', headless: true }), { shareRaw: async () => {
      shared += 1
      return { endpoint: '/tmp/x.sock', engine: 'chromium' as const }
    } })
    const run = await scriptedTest({ raw: new AttemptRaw(new Map([['page', browser]]), (text) => text) })
    run.process.deliver({ type: 'raw', testId: run.testId, attemptId: run.attemptId, id: 9, app: 'page', timeoutMs: 1000 })
    const answer = await waitFor(() => rawResult(run.process.sent, 9))
    assert.equal(!answer.ok && answer.failure.message.split('\n')[0], 'Not supported: raw')
    assert.equal(shared, 0)
    assert.equal(run.running.rawUsed, false)
    await run.finish()
  })

  check("types no secret in a raw test, whatever the test's process sends, and reads no value", async () => {
    let read = 0
    const raw = new AttemptRaw(new Map([['page', shareable('/tmp/x.sock')]]), (text) => text)
    const run = await scriptedTest({ raw, fillSecret: async () => {
      read += 1
      return { ok: true, command: { kind: 'fill', locator: { by: 'testId', value: 'password' }, value: 'never' } }
    } })
    const answer = await run.command(1, { kind: 'fill', locator: { by: 'testId', value: 'password' }, value: { secret: 'password' } })
    assert.equal(answer.ok, false)
    assert.equal(!answer.ok && answer.failure.details?.['rule'], 'R1')
    assert.equal(read, 0)
    assert.deepEqual(run.page.typed, [])
    await run.finish()
  })
})

describe('the stamp a result carries', () => {
  check('names what a test that used raw access loses, and reads as one sentence in a report', () => {
    const stamp = rawAccessStamp()
    assert.deepEqual(stamp, { loses: ['R7', 'R8', 'calls', 'secrets'] })
    assert.deepEqual(parse(rawAccessRecordSchema, stamp), { ok: true, value: stamp })
    assert.equal(parse(rawAccessRecordSchema, { loses: ['R9'] }).ok, false)
    assert.equal(
      describeRawAccess(stamp),
      "R7's guard let the test's own typing through Playwright reach the page; R8 is not enforced for the dialogs, windows and file pickers the test took itself; Retest recorded what the page did, not each call the test made through Playwright; and the test was typed no secret.",
    )
  })

  check('rides on a result and its test.finished as an optional key of its own', () => {
    assert.ok(rawAccessUsed({ rawAccess: rawAccessStamp() }))
    assert.equal(rawAccessUsed({}), false)
    const finished = { type: 'test.finished', testId: 't', attemptId: 'a', status: 'passed', durationMs: 1, assertionCount: 1, rawAccess: rawAccessStamp() }
    assert.ok(rawAccessUsed(finished))
  })
})

describe('a test that passed with raw access, in every report (review of phases C and D, finding 3)', () => {
  const root = projectFolder()
  const events = passingRun(root).map((event): RetestEvent => (event.type === 'test.finished' && event.status === 'passed' && event.attemptId === 'attempt-1' ? { ...event, rawAccess: rawAccessStamp() } : event))
  const result = resultOf(events)
  const raw = result.files.flatMap((each) => each.tests).find((test) => test.rawAccess !== undefined)
  const lost = describeRawAccess(rawAccessStamp())
  const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

  check('is counted apart from the clean passes and the warned ones, and the run exits 0', () => {
    assert.ok(raw !== undefined)
    assert.equal(passedWithRawAccess(raw), true)
    assert.equal(passedWithRawAccess({ ...raw, warning: mustCheckWarning('page_not_checked') }), false, 'a raw test with a warning is counted with the warned ones')
    assert.equal(passedWithRawAccess({ ...raw, status: 'failed' }), false)
    assert.deepEqual(countParts(result.counts, { warned: 0, raw: countRawPassed(result.files.flatMap((each) => each.tests)) }), ['1 passed', '1 passed with raw access'])
    assert.deepEqual([result.exitCode, result.status], [0, 'passed'])
  })

  check('the human report marks it ~ and never ticks it, and lists it at the end under its own heading', () => {
    const stdout = capture()
    const reporter = createHumanReporter({ stdout, stderr: capture(), color: false, runFolder: 'run' })
    for (const event of events) reporter.onEvent(event)
    reporter.onRunEnd(result)
    const text = stdout.text
    assert.match(text, new RegExp(`\\n {4}~ saves a task {2}[^\\n]+ {2}passed with raw access\\n {6}~ raw Playwright access used {2}${escaped(lost)}\\n`))
    assert.doesNotMatch(text, /✓ saves a task/)
    assert.match(text, new RegExp(`\\n {2}Raw access {2}1 test passed with raw access\\.\\n {4}~ examples/task\\.retest\\.ts › saves a task {2}examples/task\\.retest\\.ts:\\d+\\n {6}${escaped(lost)}\\n`))
    assert.match(text, /\n {2}Tests +1 passed · 1 passed with raw access\n/)
    assert.match(text, /\n {2}Exit +0\n/)
  })

  check('the agent report counts it apart and says it passed with raw access, with what it lost', () => {
    const stdout = capture()
    const reporter = createAgentReporter({ stdout, runFolder: 'run' })
    for (const event of events) reporter.onEvent(event)
    reporter.onRunEnd(result)
    assert.match(stdout.text, /^retest: 1 passed, 1 passed with raw access \(2\) in [^\n]+, exit 0\nraw: 1 test passed with raw access\.\n/)
    assert.match(stdout.text, new RegExp(`\\nraw examples/task\\.retest\\.ts:\\d+ saves a task\\n {2}passed with raw access: ${escaped(lost)}\\n`))
  })

  check('the HTML report shows it open under its own heading, with its own mark and never the tick', async () => {
    const page = await buildReport({ directory: tempFolder('raw-report-'), shown: 'run', source: 'result.json', result, events, warnings: [] })
    assert.match(page, /<h2 id="raw-access">Passed with raw access<\/h2><p>1 test passed with raw access\.<\/p><article class="test raw-passed"/)
    assert.equal(page.match(/<span class="status status-raw">~ Passed with raw access<\/span>/g)?.length, 2, "in the test's heading and in the table")
    assert.match(page, /<a href="#raw-access">1 test passed with raw access\.<\/a>/)
    assert.match(page, /Tests<\/span> 1 passed · 1 passed with raw access/)
    assert.match(page, /<article class="test raw-passed"[^>]*data-raw-access="true"[^>]*><div class="test-head"><h3><span class="status status-raw">~ Passed with raw access<\/span> <span class="test-title">examples\/task\.retest\.ts › saves a task<\/span>/, 'its heading has its own mark, not the tick')
    assert.match(page, /<tr><td><span class="status status-raw">~ Passed with raw access<\/span><\/td><td><a class="words" href="#[^"]+">examples\/task\.retest\.ts › saves a task<\/a>/, 'so does its row in the table')
  })

  check('retest inspect says it passed with raw access, and what it lost', () => {
    assert.ok(raw !== undefined)
    const shown = renderTimeline(raw, [], { style: createStyle(false), runFolder: 'run', targets: { browsers: new Map(), apps: new Map() } })
    assert.match(shown, /\n {2}Passed with raw access · [^\n]+\n/)
    assert.ok(shown.includes(`\n  ~ raw Playwright access used  ${lost}\n`))
  })
})

describe('the file a bound browser leaves', () => {
  check("is removed by its endpoint from Playwright's folder of bound browsers, and nothing else there is", () => {
    const folder = join(tempFolder('raw-registry-'), 'b')
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'browser@one'), JSON.stringify({ endpoint: '/tmp/rr-1/playwright/browser/one.sock', browser: { launchOptions: { env: { PATH: '/usr/bin' } } } }))
    writeFileSync(join(folder, 'browser@two'), JSON.stringify({ endpoint: '/tmp/rr-2/playwright/browser/two.sock' }))
    writeFileSync(join(folder, 'notes'), 'not json')
    const environment = { PWTEST_SERVER_REGISTRY: folder }
    assert.equal(forgetDescriptor('/tmp/rr-1/playwright/browser/one.sock', environment, 'linux'), true)
    assert.deepEqual(readdirSync(folder).sort(), ['browser@two', 'notes'])
    assert.equal(forgetDescriptor('/tmp/rr-9/none.sock', environment, 'linux'), false)
  })

  check("is looked for where Playwright 1.65.1 writes it on each system", () => {
    assert.equal(descriptorFolder({ XDG_CACHE_HOME: '/cache' }, 'linux'), join('/cache', 'ms-playwright', 'b'))
    assert.equal(descriptorFolder({ LOCALAPPDATA: 'C:\\Users\\qa\\AppData\\Local' }, 'win32'), join('C:\\Users\\qa\\AppData\\Local', 'ms-playwright', 'b'))
    assert.match(descriptorFolder({}, 'darwin'), /Library[\\/]Caches[\\/]ms-playwright[\\/]b$/)
    assert.equal(descriptorFolder({ PWTEST_SERVER_REGISTRY: '/elsewhere' }, 'darwin'), '/elsewhere')
  })
})

const posixOnly = process.platform === 'win32' ? 'Windows shares through a pipe, with no folder' : false

// A folder short enough for a socket's path on every system: the temporary folder of a macOS runner is too long for
// one with these cases' names under it, which would take them down the too-long route.
function shortFolder(t: TestContext): string {
  const folder = mkdtempSync('/tmp/rs-')
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  return folder
}

describe("the folder of a shared browser's socket (review of phases C and D, finding 14)", () => {
  check('is the one Playwright 1.65.1 reads from the environment and the temporary folder, in its order', () => {
    const hash = (user: string): string => createHash('sha1').update(user).digest('hex').slice(0, 8)
    assert.deepEqual(socketFolders({ USER: 'ada' }, 'linux', '/tmp'), [join('/tmp', `pw-${hash('ada')}`, 'browser')])
    assert.deepEqual(socketFolders({ USERNAME: 'grace', USER: 'ada' }, 'darwin', '/var/t'), [join('/var/t', `pw-${hash('grace')}`, 'browser')])
    assert.deepEqual(socketFolders({}, 'linux', '/tmp'), [join('/tmp', `pw-${hash('default')}`, 'browser')])
    assert.deepEqual(socketFolders({ USER: 'ada', XDG_RUNTIME_DIR: '/run/user/1000' }, 'linux', '/tmp'), [join('/run/user/1000', 'playwright', 'browser'), join('/tmp', `pw-${hash('ada')}`, 'browser')])
    assert.deepEqual(socketFolders({ USER: 'ada', XDG_RUNTIME_DIR: 'run' }, 'linux', '/tmp'), [join('/tmp', `pw-${hash('ada')}`, 'browser')], 'a relative XDG_RUNTIME_DIR is ignored, as Playwright ignores it')
    assert.deepEqual(socketFolders({ PWTEST_SOCKETS_DIR: '/s', XDG_RUNTIME_DIR: '/run/user/1000' }, 'linux', '/tmp'), [join('/s', 'browser')])
    assert.deepEqual(socketFolders({ USER: 'ada' }, 'win32', 'C:\\Temp'), [])
  })

  check('is made 700 where it is missing, and an own folder others can open is closed to them', { skip: posixOnly }, (t) => {
    const parent = shortFolder(t)
    const folder = join(parent, 'pw-abc', 'browser')
    assert.deepEqual(prepareSocketFolder([folder]), { ok: true, folder })
    assert.equal(statSync(folder).mode & 0o777, 0o700)
    assert.equal(statSync(dirname(folder)).mode & 0o777, 0o700)
    chmodSync(folder, 0o755)
    assert.deepEqual(prepareSocketFolder([folder]), { ok: true, folder })
    assert.equal(statSync(folder).mode & 0o777, 0o700)
  })

  check('is refused by name when it is a link, or another user could change a folder above it', { skip: posixOnly }, (t) => {
    const parent = shortFolder(t)
    mkdirSync(join(parent, 'real'))
    mkdirSync(join(parent, 'pw-link'))
    symlinkSync(join(parent, 'real'), join(parent, 'pw-link', 'browser'))
    assert.deepEqual(prepareSocketFolder([join(parent, 'pw-link', 'browser')]), { ok: false, problem: `${join(parent, 'pw-link', 'browser')}, where the browser's socket would lie, is not a folder but a link or a file` })
    const open = join(parent, 'open')
    mkdirSync(open)
    chmodSync(open, 0o777)
    const below = join(open, 'pw-abc', 'browser')
    assert.deepEqual(prepareSocketFolder([below]), { ok: false, problem: `another user can change ${realpathSync(open)}, which holds the folder of the browser's socket` })
    chmodSync(open, 0o1777)
    assert.deepEqual(prepareSocketFolder([below]), { ok: true, folder: below }, "a sticky folder keeps others from moving what this user owns, as /tmp's does")
  })

  check('falls back to the next folder when Playwright would, and not when the first is only unsafe', { skip: posixOnly }, (t) => {
    const parent = shortFolder(t)
    const fallback = join(parent, 'pw-abc', 'browser')
    writeFileSync(join(parent, 'file'), '')
    assert.deepEqual(prepareSocketFolder([join(parent, 'file', 'playwright', 'browser'), fallback]), { ok: true, folder: fallback }, 'a folder that cannot be made')
    const long = join(parent, 'x'.repeat(90), 'browser')
    assert.deepEqual(prepareSocketFolder([long, fallback]), { ok: true, folder: fallback }, 'a folder too long for a socket')
    assert.deepEqual(prepareSocketFolder([long]), { ok: false, problem: `the folder ${long} is too long for a socket's path` }, 'the last one too long is refused in words of its own')
    assert.equal(existsSync(long), false)
    const open = join(parent, 'open')
    mkdirSync(open)
    chmodSync(open, 0o777)
    assert.equal(prepareSocketFolder([join(open, 'playwright', 'browser'), fallback]).ok, false)
  })

  check("is bound with the environment as it was and the system's temporary folder, after a launch that pointed it elsewhere", { skip: posixOnly }, async (t) => {
    const parent = shortFolder(t)
    const launchFolder = { path: join(parent, 'launch') }
    mkdirSync(launchFolder.path)
    const system = os.tmpdir()
    const before = process.env['XDG_RUNTIME_DIR']
    const order: string[] = []
    const launching = launchingInto(launchFolder, async () => {
      order.push(`launch ${os.tmpdir() === launchFolder.path ? 'pointed' : 'not pointed'}`)
      await delay(200) // the launch holds the temporary folder for a while, as Playwright's does until its profile is made
      order.push('launch ended')
    })
    const fake = {
      bind: async (): Promise<{ endpoint: string }> => {
        order.push(`bind with ${os.tmpdir() === system ? "the system's" : 'another'} temporary folder and XDG_RUNTIME_DIR ${process.env['XDG_RUNTIME_DIR'] === before ? 'as it was' : 'changed'}`)
        return { endpoint: '/socket' }
      },
    }
    const endpoint = await bindPrivately(fake, () => [join(parent, 'pw-abc', 'browser')])
    await launching
    assert.equal(endpoint, '/socket')
    assert.deepEqual(order, ['launch pointed', 'launch ended', "bind with the system's temporary folder and XDG_RUNTIME_DIR as it was"])
    assert.equal(process.env['XDG_RUNTIME_DIR'], before)
  })

  check('binds nothing when the folder is unsafe, and says so', { skip: posixOnly }, async (t) => {
    const parent = shortFolder(t)
    const open = join(parent, 'open')
    mkdirSync(open)
    chmodSync(open, 0o777)
    let bound = false
    const fake = {
      bind: async (): Promise<{ endpoint: string }> => {
        bound = true
        return { endpoint: '/socket' }
      },
    }
    await assert.rejects(bindPrivately(fake, () => [join(open, 'pw-abc', 'browser')]), { message: `Retest shared nothing: another user can change ${realpathSync(open)}, which holds the folder of the browser's socket. Set XDG_RUNTIME_DIR to a short folder only you can open.` })
    assert.equal(bound, false)
  })
})

function rawResult(sent: readonly ParentMessage[], id: number): Extract<ParentMessage, { type: 'raw-result' }>['answer'] | undefined {
  const found = sent.find((message): message is Extract<ParentMessage, { type: 'raw-result' }> => message.type === 'raw-result' && message.id === id)
  return found?.answer
}

async function waitFor<T>(read: () => T | undefined, timeoutMs = 2000): Promise<T> {
  const end = performance.now() + timeoutMs
  for (;;) {
    const value = read()
    if (value !== undefined) return value
    if (performance.now() > end) throw new Error('Nothing arrived in time.')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

import type { AppPage } from '../../src/api/app-page.ts'
import type { LoadedApp, LoadedTarget } from '../../src/config/loaded.ts'
import type { Failure } from '../../src/protocol/failures.ts'
import type { ChildMessage, ParentMessage } from '../../src/protocol/messages.ts'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { describe, test as check } from 'node:test'
import { ReceivedMessage } from '../../src/api/inbox.ts'
import { secret } from '../../src/api/secret.ts'
import { descriptorFolder, forgetDescriptor, sweepSocketFolders } from '../../src/driver/playwright/raw.ts'
import { playwrightCapabilities } from '../../src/driver/playwright/capabilities.ts'
import { folderOwner } from '../../src/driver/playwright/runtime-folders.ts'
import { childMessageSchema, parentMessageSchema } from '../../src/protocol/messages.ts'
import { describeRawAccess, rawAccessHas, rawAccessHowTo, rawAccessRecordSchema, rawAccessStamp, rawAccessUsed } from '../../src/protocol/raw-access.ts'
import { parse } from '../../src/protocol/schema.ts'
import { AttemptRaw, isShareable, rawRefusal } from '../../src/runner/raw-access.ts'
import { collectedTest, collectionFailure, collectSource } from '../support/api/collect-source.ts'
import { inProcessRun, pageWithText } from '../support/api/in-process-run.ts'
import { FakeBrowser } from '../support/fake-browser.ts'
import { scriptedTest } from '../support/scripted-process.ts'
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

describe('the folder a shared socket lay in', () => {
  check("is removed once its run is gone, and only then, and only when it is Retest's", { skip: process.platform === 'win32' ? 'Windows shares through a pipe, with no folder' : false }, () => {
    const parent = tempFolder('raw-sockets-')
    const gone = spawnSync(process.execPath, ['-e', '']).pid
    assert.ok(gone !== undefined)
    const owned = (pid: number, name: string): string => {
      const folder = join(parent, `rr-${pid}-${name}`)
      mkdirSync(folder)
      writeFileSync(join(folder, '.retest-raw-owner.json'), JSON.stringify({ ...folderOwner(), pid }))
      return folder
    }
    owned(gone, 'abcdef')
    owned(process.pid, 'ghijkl')
    mkdirSync(join(parent, `rr-${gone}-noownr`))
    const other = owned(gone, 'mnopqr')
    writeFileSync(join(other, '.retest-raw-owner.json'), JSON.stringify({ ...folderOwner(), pid: gone + 1 }))
    // Lane D7, review finding 9: a folder of another host, or of the record an earlier build wrote, is a doubt, and stays.
    const elsewhere = owned(gone, 'stuvwx')
    writeFileSync(join(elsewhere, '.retest-raw-owner.json'), JSON.stringify({ ...folderOwner(), pid: gone, host: `not-${hostname()}` }))
    const older = owned(gone, 'yzabcd')
    writeFileSync(join(older, '.retest-raw-owner.json'), JSON.stringify({ version: 1, pid: gone }))
    mkdirSync(join(parent, 'rr-elsewhere'))
    assert.deepEqual(sweepSocketFolders(parent), [])
    assert.deepEqual(readdirSync(parent).sort(), [`rr-${gone}-mnopqr`, `rr-${gone}-noownr`, `rr-${gone}-stuvwx`, `rr-${gone}-yzabcd`, `rr-${process.pid}-ghijkl`, 'rr-elsewhere'].sort())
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

import type { AppPage } from '../../src/api/app-page.ts'
import type { LoadedApp, LoadedTarget } from '../../src/config/loaded.ts'
import type { Failure } from '../../src/protocol/failures.ts'
import type { ChildMessage, ParentMessage } from '../../src/protocol/messages.ts'
import assert from 'node:assert/strict'
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test as check } from 'node:test'
import { ReceivedMessage } from '../../src/api/inbox.ts'
import { secret } from '../../src/api/secret.ts'
import { descriptorFolder, forgetDescriptor } from '../../src/driver/playwright/raw.ts'
import { mustCheckWarning } from '../../src/protocol/warnings.ts'
import { childMessageSchema, parentMessageSchema } from '../../src/protocol/messages.ts'
import { rawAccessHas, rawAccessHowTo, rawAccessUsed, rawAccessWarning, rawTestSecret, withRawAccess } from '../../src/protocol/raw-access.ts'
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
      "secret(\"password\") is refused: this test has raw Playwright access, and a test that holds Playwright's page can read every field and address. Retest types no secret there. Type it in a test without { raw: true }.",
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
    assert.match(tried[0]?.failure?.message ?? '', /^fill\(\) of secret\("password"\) is refused: this test has raw Playwright access/)
    assert.match(tried[1]?.failure?.message ?? '', /^fill\(\) of an inbox message's code is refused/)
    assert.match(tried[2]?.failure?.message ?? '', /^goto\(\) of a link from an inbox is refused/)
  })
})

describe('the parent before a raw test starts', () => {
  const web: LoadedTarget = { name: 'chromium', browser: 'chromium', headless: true }
  const app = (name: string, target: LoadedTarget): LoadedApp => ({ name, targets: new Map([[target.name, target]]) })
  const start = (target: LoadedTarget, overrides: { failOnWarnings?: boolean; playwrightDriver?: boolean; raw?: boolean } = {}): Failure | undefined =>
    rawRefusal({ raw: overrides.raw ?? true, failOnWarnings: overrides.failOnWarnings ?? false, playwrightDriver: overrides.playwrightDriver ?? true, targets: { web: target.name }, apps: new Map([['web', app('web', target)]]) })

  check('lets a raw test on a browser of the Playwright driver start, and has nothing to say of a test without it', () => {
    assert.equal(start(web), undefined)
    assert.equal(start(web, { raw: false, failOnWarnings: true, playwrightDriver: false }), undefined)
  })

  check('refuses it in a run that fails on warnings, before anything else, since it is never a clean pass', () => {
    const refused = start(web, { failOnWarnings: true, playwrightDriver: false })
    assert.equal(refused?.class, 'unsupported')
    assert.equal(
      refused?.message,
      'Not run: this test asks for raw Playwright access, and this run fails on warnings, so it refuses the test before it starts. A test with raw access is never a clean pass. Run it without --fail-on-warnings, or take { raw: true } out of the test.',
    )
  })

  check("refuses it on Retest's own drivers, in an Electron app, in a native app and with HTTP credentials from a secret", () => {
    assert.match(start(web, { playwrightDriver: false })?.message ?? '', /^Not run: raw Playwright access needs the Playwright driver, .* Set RETEST_DRIVER=playwright, or take \{ raw: true \} out of the test\.$/)
    const electron: LoadedTarget = { name: 'desktop', browser: 'electron', executablePath: '/app/Electron', appPath: '/app', args: [] }
    assert.match(start(electron)?.message ?? '', /^Not run: raw Playwright access is refused in an Electron app, and the app web is one\./)
    const mac: LoadedTarget = { name: 'mac', platform: 'macos', appPath: '/Applications/Tasks.app' }
    assert.equal(start(mac)?.message, 'Not run: raw Playwright access needs a browser, and the app web is a native app.')
    const guarded: LoadedTarget = { ...web, context: { httpCredentials: { username: 'qa', password: { secret: 'password' } } } }
    const refused = start(guarded)
    assert.equal(refused?.details?.['rule'], 'R1')
    assert.match(refused?.message ?? '', /gives its pages HTTP credentials from a secret, and a test with raw Playwright access is typed no secret\./)
  })
})

describe("the parent's answer to page.raw()", () => {
  const shareable = (endpoint: string): FakeBrowser & { shareRaw: (timeoutMs: number) => Promise<{ endpoint: string; engine: 'chromium' }> } =>
    Object.assign(new FakeBrowser({}, { executablePath: '/fake/chromium', logFile: '/dev/null', headless: true }), { shareRaw: async () => ({ endpoint, engine: 'chromium' as const }) })

  check('shares the browser launched for the test alone, says where the process joins it, and marks the test as having used raw access', async () => {
    const browser = shareable('/tmp/rr-abc/playwright/browser/b.sock')
    assert.ok(isShareable(browser))
    const raw = new AttemptRaw(new Map([['page', browser]]), (text) => text)
    const run = await scriptedTest({ raw })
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
  const location = { file: 'cart.retest.ts', line: 3, column: 1 }

  check('a passed test carries it as its warning, which names what it lost and what to do', () => {
    const stamped = withRawAccess(undefined, 'passed', location)
    assert.deepEqual(stamped, rawAccessWarning(location))
    assert.deepEqual(stamped?.message.split('\n'), [
      'Warning: raw Playwright access used',
      "This test held Playwright's own page, so Retest let it answer dialogs and keep windows itself (R8), typed no secret in it, and recorded what the page did, not each call the test made through Playwright.",
      "Use Retest's own page where it can do the job, and keep raw access for the rest.",
    ])
    assert.ok(rawAccessUsed({ failure: stamped }))
  })

  check("a passed test with R2's warning carries both, the stamp first, and keeps R2's class and rule", () => {
    const warned = mustCheckWarning('page_not_checked', location)
    const stamped = withRawAccess(warned, 'passed', location)
    assert.equal(stamped?.class, 'no_assertions')
    assert.equal(stamped?.details?.['rule'], 'R2')
    assert.ok(stamped?.message.startsWith('Warning: raw Playwright access used\n'))
    assert.ok(stamped?.message.endsWith(warned.message))
    assert.ok(rawAccessUsed({ failure: stamped }))
  })

  check('a failed test keeps its own failure, class and words, marked as raw', () => {
    const failed: Failure = { class: 'check_failed', message: 'Expected "Paid" and the page shows "Card declined".', location }
    const stamped = withRawAccess(failed, 'failed', location)
    assert.equal(stamped?.class, 'check_failed')
    assert.equal(stamped?.message, failed.message)
    assert.ok(rawAccessUsed({ failure: stamped }))
    assert.equal(rawAccessUsed({ failure: failed }), false)
    assert.equal(rawAccessUsed({}), false)
  })

  check("a refusal of a secret is not itself a stamp: only a test whose browser was shared used raw access", () => {
    assert.equal(rawAccessUsed({ failure: rawTestSecret("secret('password')") }), false)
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

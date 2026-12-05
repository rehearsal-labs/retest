import type { DiagnosticsSummary } from '../../src/protocol/diagnostics.ts'
import type { RetestEvent } from '../../src/protocol/events.ts'
import type { NativeInfo, RunResult, TestResult } from '../../src/protocol/result.ts'
import type { Reporter } from '../../src/reporters/reporter.ts'
import type { EventOfType } from '../../src/reporters/run-record.ts'
import type { RunOptions } from '../../src/runner/contract.ts'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { configFileName, loadConfig } from '../../src/config/load.ts'
import { rawAccessStamp } from '../../src/protocol/raw-access.ts'
import { createAgentReporter } from '../../src/reporters/agent.ts'
import { formatKeepCommand } from '../../src/reporters/commands.ts'
import { keepOffer, keepWords } from '../../src/reporters/keep-offer.ts'
import { recordEvents } from '../../src/reporters/run-record.ts'
import { runTargets } from '../../src/reporters/targets.ts'
import { traceDiagnosticsLines } from '../../src/reporters/trace.ts'
import { runFilesWith } from '../../src/runner/run.ts'
import { resolveSecrets } from '../../src/runner/secrets.ts'
import { fakeLauncher } from '../support/fake-browser.ts'
import { newRunFolder, quickTimeouts } from '../support/run-harness.ts'
import { tempFolder } from '../support/temp-folder.ts'
import { capture } from './reporters-fixtures.ts'
import { lineOf, runConfig, runFile, runProject } from './session-run-fixtures.ts'

// What a run that kept no screen offers to keep: the agent report of `retest run` without `--keep` ends with the command
// that runs its first failed test again and keeps the screen, when `--keep` can keep that test's, and each failed test's
// block gives the console and network lines of the short trace. The runs are real runs of the runner on the fake
// browser; the cases the fake cannot make, a phone, an Electron app or a test that asked for raw access, change what a
// real run left.

type Ran = { readonly result: RunResult; readonly events: RetestEvent[]; readonly lines: string[]; readonly root: string }

type RunShape = {
  /** Further files of the project, by path. */
  readonly files?: Readonly<Record<string, string>>
  /** The config the run reads. Default: the project's `retest.config.ts`. */
  readonly config?: string
  /** The test files the run reads. Default: the project's own. */
  readonly testFiles?: readonly string[]
  readonly grep?: string
  readonly strict?: boolean
  /** Print as `retest run` without `--keep` does. Default: true. */
  readonly plain?: boolean
}

const twoTargets = `import { app, chromium, defineConfig } from '@rehearsal-labs/retest'
export default defineConfig({
  apps: { web: app({ baseUrl: 'http://127.0.0.1:4173', targets: { stable: chromium({ executablePath: '/fake/stable' }), beta: chromium({ executablePath: '/fake/beta' }) } }) },
  timeouts: { action: 500, navigation: 1000, assertion: 300, test: 8000, cleanup: 1000 },
})
`

const rowsFile = 'tests/rows.retest.ts'

const rowsTests = `import { expect, test } from '@rehearsal-labs/retest'

test.for([{ title: 'Draft' }, { title: 'Final' }])('saves $title', async ({ page }, row) => {
  await page.goto('/')
  await page.getByTestId('task-title').fill(row.title)
  await page.getByTestId('save-task').click()
  await expect(page.getByTestId('saved-task')).toHaveText('Release checklist')
})
`

const failedLine = lineOf("test('saves a draft'")

// A run of the project on the fake browser, printed by the agent report as `retest run` prints it.
async function ran(shape: RunShape = {}): Promise<Ran> {
  const project = runProject(shape.files)
  const loaded = await loadConfig(join(project.root, shape.config ?? configFileName))
  assert.ok(loaded.ok, loaded.ok ? '' : loaded.failure.message)
  const secrets = resolveSecrets(loaded.config, {})
  assert.ok(secrets.ok)
  const folder = newRunFolder()
  const { launch } = fakeLauncher()
  const events: RetestEvent[] = []
  const collector: Reporter = { name: 'collector', onEvent: (event) => void events.push(event), onRunEnd: () => undefined }
  const stdout = capture()
  const plain = shape.plain === false ? {} : { plain: { directory: folder, strict: shape.strict === true } }
  const agent = createAgentReporter({ stdout, runFolder: folder, ...plain })
  const options: RunOptions = {
    files: [...(shape.testFiles ?? [runFile])],
    rootDir: project.root,
    apps: { kind: 'config', config: loaded.config, secrets: secrets.secrets },
    timeouts: { ...quickTimeouts, test: 8000 },
    outputDir: folder,
    headless: true,
    workers: 1,
    lastRunFile: false,
    signal: new AbortController().signal,
    ...(shape.grep === undefined ? {} : { selection: { grep: shape.grep } }),
    ...(shape.strict === true ? { strict: true } : {}),
  }
  const result = await runFilesWith(options, [agent, collector], launch)
  return { result, events, lines: stdout.text.trimEnd().split('\n'), root: project.root }
}

function offerOf(result: RunResult, events: readonly RetestEvent[]): ReturnType<typeof keepOffer> {
  const record = recordEvents(events)
  return keepOffer(result, record, runTargets(record, result))
}

function withTests(result: RunResult, change: (test: TestResult) => TestResult): RunResult {
  return { ...result, files: result.files.map((file) => ({ ...file, tests: file.tests.map(change) })) }
}

function withStarted(events: readonly RetestEvent[], change: (options: EventOfType<'run.started'>['options']) => EventOfType<'run.started'>['options']): RetestEvent[] {
  return events.map((event) => (event.type === 'run.started' ? { ...event, options: change(event.options) } : event))
}

function withApps(events: readonly RetestEvent[], apps: string[]): RetestEvent[] {
  return events.map((event) => (event.type === 'collection.completed' ? { ...event, tests: event.tests.map((each) => ({ ...each, apps })) } : event))
}

// The failure moved to a page the record does not name, as a popup the test's page opened.
function failedOnPopup(events: readonly RetestEvent[]): RetestEvent[] {
  return events.map((event) => (event.type === 'assertion.failed' ? { ...event, session: 'web-popup' } : event))
}

describe('the command that keeps the screen of a failed run', () => {
  test('a failed run without --keep ends with the command that keeps its screen, after the inspect line', async () => {
    const { lines } = await ran({ grep: 'saves a draft' })
    assert.match(lines.at(-3) ?? '', /^next: npx retest inspect /, lines.join('\n'))
    assert.deepEqual(lines.slice(-2), [`next: npx retest run ${runFile}:${failedLine} --keep`, '      keeps the failing screen open, to look at and try a line on'])
  })

  test("the failed test's block gives the short trace's console and network lines, before its screenshot", async () => {
    const { lines } = await ran({ grep: 'saves a draft' })
    const block = lines.findIndex((line) => line.startsWith('fail '))
    const consoleLine = lines.findIndex((line) => line.startsWith('  console  '))
    const networkLine = lines.findIndex((line) => line.startsWith('  network  '))
    const screenshot = lines.findIndex((line) => line.startsWith('  screenshot '))
    assert.ok(block !== -1 && block < consoleLine && consoleLine < networkLine, lines.join('\n'))
    assert.ok(screenshot === -1 || networkLine < screenshot, lines.join('\n'))
  })

  test('a page text is redacted whole before the console line is cut, so a secret the cut splits is still hidden', () => {
    const folder = tempFolder('keep-offer-')
    const path = 'diagnostics/late.jsonl'
    mkdirSync(join(folder, 'diagnostics'))
    const counts = { dropped: 0, truncated: 0, bytes: 0 }
    const summary: DiagnosticsSummary = {
      app: 'web',
      sessionId: 'a1-web',
      path,
      console: { state: 'complete', entries: 1, errors: 1, warnings: 0, runtimeErrors: 0, handledLater: 0, ...counts },
      network: { state: 'complete', requests: 0, httpErrors: 0, transportFailures: 0, canceled: 0, pending: 0, outOfScope: 0, ...counts },
    }
    const secret = 'Ada Canary 93f1'
    const hidden = (text: string): string => text.replaceAll(secret, '{{cardholder}}')
    // The padding that puts the cut inside the secret, found by trying each one.
    const split = Array.from({ length: 40 }, (_, padding) => {
      const text = `Payment failed for ${'x'.repeat(padding)} ${secret} declined the order at the bank`
      const record = { testId: 'tests/tasks.retest.ts > pays', attemptId: 'a1', app: 'web', sessionId: 'a1-web', type: 'console', id: 'c1', consoleType: 'error', level: 'error', origin: 'page', text: { text, truncated: false, length: text.length }, time: '2026-12-05T22:00:00.000Z' }
      writeFileSync(join(folder, path), `${JSON.stringify(record)}\n`)
      return { shown: traceDiagnosticsLines(folder, [summary], (text) => text), redacted: traceDiagnosticsLines(folder, [summary], hidden) }
    }).find(({ shown }) => shown.join('\n').includes('Ada') && !shown.some((line) => line.includes(secret)))
    assert.ok(split !== undefined, 'a padding cuts the console line inside the secret')
    assert.equal(split.redacted.some((line) => /Ada|Canary|93f1/.test(line)), false, split.redacted.join('\n'))
    assert.ok(split.redacted.join('\n').includes('{{cardholder}}'), split.redacted.join('\n'))
  })

  test('with several failed tests it names the first and says how many failed', async () => {
    const { lines } = await ran()
    assert.deepEqual(lines.slice(-2), [`next: npx retest run ${runFile}:${failedLine} --keep`, '      keeps the first of 2 failing screens open, to look at and try a line on'])
    assert.equal(lines.filter((line) => line.startsWith('  console  ')).length, 2, 'each failed block has its console line')
  })

  test('the command repeats --strict and a config other than the default one', async () => {
    const { lines } = await ran({ grep: 'saves a draft', strict: true, files: { 'shop.config.ts': runConfig }, config: 'shop.config.ts' })
    assert.equal(lines.at(-2), `next: npx retest run ${runFile}:${failedLine} --keep --config shop.config.ts --strict`)
  })

  test('a test.for row on one of two targets is named by its row and its target', async () => {
    const { lines, result } = await ran({ files: { [configFileName]: twoTargets, [rowsFile]: rowsTests }, testFiles: [rowsFile] })
    const first = result.files.flatMap((file) => file.tests).find((each) => each.status === 'failed')
    assert.deepEqual(first?.variant, { web: 'stable' }, 'the first failed test ran on stable')
    assert.deepEqual(lines.slice(-2), [`next: npx retest run "${rowsFile}:3#1" --keep --target web=stable`, '      keeps the first of 4 failing screens open, to look at and try a line on'])
    assert.equal(lines.filter((line) => line.startsWith('  console  ')).length, 4, 'each row on each target has its console line')
  })

  test('a run that passed, and a report not told the run kept no screen, print what they printed before', async () => {
    const passed = await ran({ grep: 'shows the save button' })
    assert.match(passed.lines.at(-1) ?? '', /^next: npx retest inspect /, passed.lines.join('\n'))
    assert.equal(passed.lines.some((line) => line.includes('--keep')), false)
    const kept = await ran({ grep: 'saves a draft', plain: false })
    assert.match(kept.lines.at(-1) ?? '', /^next: npx retest inspect /, kept.lines.join('\n'))
    assert.equal(kept.lines.some((line) => line.startsWith('  console  ') || line.startsWith('  network  ')), false)
  })
})

describe('which failed test --keep can keep', () => {
  test('the first test that did not pass, by its file and line, with how many did not pass', async () => {
    const { result, events } = await ran()
    assert.deepEqual(offerOf(result, events), { file: runFile, line: failedLine, failed: 2 })
  })

  test('no screen of a phone, of an Electron app, or of an app no browser ran', async () => {
    const { result, events } = await ran({ grep: 'saves a draft' })
    const record = recordEvents(events)
    const targets = runTargets(record, result)
    const [entry] = [...targets.browsers]
    assert.ok(entry !== undefined)
    const [key, browser] = entry
    assert.ok(keepOffer(result, record, targets) !== undefined, 'a browser of its own keeps its screen')
    const phone: NativeInfo = {
      app: 'web',
      target: browser.target?.name ?? 'default',
      product: 'TaskPhone',
      sessionId: 'web-session',
      identity: {
        platform: 'ios-simulator',
        app: { bundleId: 'dev.retest.fixtures.taskphone', version: '1.0', build: '1', path: '/work/build/TaskPhone.app', sha256: 'a'.repeat(64) },
        os: { name: 'iOS', version: '26.5', build: '23F77' },
        device: { name: 'Retest iPhone 17', type: 'iPhone 17', udid: '6F1C2D3E-0000-4000-8000-000000000001' },
        executor: { name: 'WebDriverAgent', version: '16.13.6', commit: 'c'.repeat(40), commitVerified: false, productsSha256: 'd'.repeat(64), origin: 'adopted' },
        xcode: { version: '26.5', build: '17F42' },
      },
    }
    assert.equal(keepOffer(result, record, { ...targets, natives: new Map([[key, phone]]) }), undefined, 'a phone')
    const electron = { ...browser, target: { name: phone.target, electron: { version: '39.2.0', chromium: '142.0.7444.59' } } }
    assert.equal(keepOffer(result, record, { ...targets, browsers: new Map([[key, electron]]) }), undefined, 'an Electron app')
    assert.equal(keepOffer(result, record, { ...targets, browsers: new Map() }), undefined, 'an app no browser ran')
  })

  test('no screen of a test that asked for raw Playwright access, or whose body never reached its page', async () => {
    const { result, events } = await ran({ grep: 'saves a draft' })
    assert.equal(offerOf(withTests(result, (each) => ({ ...each, rawAccess: rawAccessStamp() })), events), undefined, 'raw access')
    const noCalls = events.filter((event) => !event.type.startsWith('action.') && !event.type.startsWith('assertion.'))
    assert.equal(offerOf(result, noCalls), undefined, 'no call reached a page')
  })

  test('the screen of the app the test failed on; a failure on a popup needs every app to be a browser', async () => {
    const { result, events } = await ran({ grep: 'saves a draft' })
    const twoApps = withApps(events, ['web', 'admin'])
    assert.ok(offerOf(result, twoApps) !== undefined, 'it failed on web, a browser')
    assert.ok(offerOf(result, failedOnPopup(events)) !== undefined, "a popup of web, the test's one app")
    assert.equal(offerOf(result, failedOnPopup(twoApps)), undefined, 'a popup of web or admin, and admin ran in no browser')
  })

  test('only a run the command line can repeat with --keep: from a config file, with no base URL, budget or Playwright file it gave', async () => {
    const { result, events, root } = await ran({ grep: 'saves a draft' })
    assert.ok(offerOf(result, events) !== undefined)
    assert.equal(offerOf(result, withStarted(events, (options) => ({ ...options, baseUrls: { web: 'http://127.0.0.1:4174' } }))), undefined, 'a base URL')
    assert.equal(offerOf(result, withStarted(events, (options) => ({ ...options, commandLineTimeouts: { action: 900 } }))), undefined, 'a budget')
    assert.equal(offerOf(result, withStarted(events, (options) => ({ ...options, playwright: true }))), undefined, 'Playwright test files')
    const withoutConfig = withStarted(events, (options) => {
      const { config, ...others } = options
      assert.equal(config, configFileName)
      return others
    })
    assert.equal(offerOf(result, withoutConfig), undefined, 'a run with --browser and no config')
    rmSync(join(root, configFileName))
    assert.equal(offerOf(result, events), undefined, 'a config file that is gone')
  })

  test('the targets named are those of an app with more than one, or every app when the collection is not known', async () => {
    const { result, events } = await ran({ grep: 'saves a draft' })
    const [test] = result.files.flatMap((file) => file.tests)
    assert.ok(test?.variant !== undefined)
    assert.equal(offerOf(result, events)?.targets, undefined, 'web has one target')
    const unknown = events.filter((event) => event.type !== 'collection.completed')
    assert.deepEqual(offerOf(result, unknown)?.targets, test.variant)
  })
})

describe('formatKeepCommand', () => {
  test('names the test with its row, the config when it is not the default, the targets and --strict', () => {
    assert.equal(formatKeepCommand({ file: 'tests/checkout.retest.ts', line: 3, strict: false }, 'linux'), 'npx retest run tests/checkout.retest.ts:3 --keep')
    assert.equal(formatKeepCommand({ file: 'tests/checkout.retest.ts', line: 3, row: 2, strict: false }, 'linux'), 'npx retest run "tests/checkout.retest.ts:3#2" --keep')
    assert.equal(formatKeepCommand({ file: 'tests/checkout.retest.ts', line: 3, config: 'retest.config.ts', strict: false }, 'linux'), 'npx retest run tests/checkout.retest.ts:3 --keep')
    assert.equal(
      formatKeepCommand({ file: 'tests/my shop/checkout.retest.ts', line: 3, config: 'configs/shop.config.ts', targets: { web: 'beta', admin: 'stable' }, strict: true }, 'linux'),
      'npx retest run "tests/my shop/checkout.retest.ts:3" --keep --config configs/shop.config.ts --target admin=stable --target web=beta --strict',
    )
  })

  test('on Windows a path keeps its forward slashes', () => {
    assert.equal(formatKeepCommand({ file: 'tests\\checkout.retest.ts', line: 3, config: 'configs\\shop.config.ts', strict: false }, 'win32'), 'npx retest run tests/checkout.retest.ts:3 --keep --config configs/shop.config.ts')
  })

  test('keepWords says whether the screen is the first of several', () => {
    assert.equal(keepWords(1), 'keeps the failing screen open, to look at and try a line on')
    assert.equal(keepWords(3), 'keeps the first of 3 failing screens open, to look at and try a line on')
  })
})

import type { RunOptions } from '../../src/runner/contract.ts'
import type { ShortTrace, TraceRequest, TraceScreen, TraceStep } from '../../src/reporters/trace.ts'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { configFileName, loadConfig } from '../../src/config/load.ts'
import { parse } from '../../src/protocol/schema.ts'
import { shortLocator, shortTrace, shortTraceSchema, traceHeight, traceLines, traceWidth } from '../../src/reporters/trace.ts'
import { runFiles } from '../../src/runner/run.ts'
import { resolveSecrets } from '../../src/runner/secrets.ts'
import { readRunFolder } from '../../src/store/read-run-folder.ts'
import { fakeLauncher } from '../support/fake-browser.ts'
import { fakeExecutable } from '../support/project.ts'
import { newRunFolder, quickTimeouts } from '../support/run-harness.ts'
import { keptRunAnswer, lineOf, runFile, runProject } from './session-run-fixtures.ts'

// The short trace: what an agent reads after a failure, one screen of at most `traceHeight` lines, each shorter than
// 80 columns, whatever the test did. Its words come from the trace's data alone; its data comes from a finished run's
// result, events and run folder, here from real runs of the runner on the fake browser.

const kept: TraceScreen = { kind: 'kept', session: 's1' }

function lamp(): ShortTrace {
  const { trace } = keptRunAnswer
  assert.ok(trace !== null)
  return trace
}

function fitsOneScreen(lines: readonly string[]): void {
  assert.ok(lines.length <= traceHeight, `${lines.length} lines, more than ${traceHeight}:\n${lines.join('\n')}`)
  for (const line of lines) assert.ok([...line].length <= traceWidth, `a line of ${[...line].length} characters:\n${line}`)
}

// A run of one test of the project on the fake browser, read back from its run folder as `retest inspect` reads it.
async function ranFolder(name: string): Promise<{ trace: ShortTrace | undefined; folder: string }> {
  const project = runProject()
  const loaded = await loadConfig(join(project.root, configFileName))
  assert.ok(loaded.ok, loaded.ok ? '' : loaded.failure.message)
  const secrets = resolveSecrets(loaded.config, {})
  assert.ok(secrets.ok)
  const folder = newRunFolder()
  const { launch } = fakeLauncher()
  const options: RunOptions = {
    files: [runFile],
    rootDir: project.root,
    apps: { kind: 'config', config: loaded.config, secrets: secrets.secrets },
    timeouts: { ...quickTimeouts, test: 8000 },
    outputDir: folder,
    headless: true,
    workers: 1,
    lastRunFile: false,
    signal: new AbortController().signal,
    selection: { grep: name },
  }
  await runFiles(options, [], launch, fakeExecutable)
  const read = readRunFolder(folder)
  return { trace: shortTrace({ result: read.result, events: read.events, runFolder: folder }), folder }
}

describe('the short trace', () => {
  test('reads as SURFACE part 6: the failing line, the steps, what the check saw, the console, the network, the rule and the screen', () => {
    assert.deepEqual(traceLines(lamp(), kept), [
      'FAIL pays for a cart                     tests/checkout.retest.ts:42   0:07',
      '  step 1   open the shop                 passed',
      '  step 2   pay                           passed',
      '  step 3   see the paid order            failed after 5.0s',
      '           expect testId "notice" toHaveText',
      '           expected: "/^Order #\\\\d+ is paid\\\\.$/"',
      '           saw: "Card declined"',
      '  console  1 error   Payment failed: POST /orders answered 500: Something went',
      '                     wrong. (checkout.js:57)',
      '  network  POST /orders 500',
      '  rule     none',
      '  screen   kept open as session s1       next: look s1',
    ])
  })

  test("names the rule a refusal carries in its details, and says why a screen was not kept", () => {
    const refused: ShortTrace = { ...lamp(), rule: 'R7 real-input', failure: { call: 'click button "Pay now"', problem: 'not_actionable: "Pay now" is covered by "Cookie banner".' } }
    const lines = traceLines(refused, { kind: 'not-kept', reason: 'The browser of shop was gone when the test ended, so no page was kept.' })
    assert.ok(lines.includes('  rule     R7 real-input'), lines.join('\n'))
    assert.ok(lines.includes('           not_actionable: "Pay now" is covered by "Cookie banner".'), lines.join('\n'))
    assert.deepEqual(lines.slice(-2), ['  screen   not kept: The browser of shop was gone when the test ended, so no', '           page was kept.'])
  })

  test('says what was not captured, rather than that nothing went wrong', () => {
    const blind: ShortTrace = { ...lamp(), console: { state: 'not-captured', reason: 'Firefox gives no console to Retest' }, network: { state: 'captured', failed: [], count: 0 } }
    const lines = traceLines(blind, kept)
    assert.ok(lines.includes('  console  not captured: Firefox gives no console to Retest'), lines.join('\n'))
    assert.ok(lines.includes('  network  no failed requests'), lines.join('\n'))
  })

  test('fits on one screen whatever the test did: forty long steps, long values, many errors and requests, warnings and other tests', () => {
    const long = 'a step whose name runs on and on, past any column a terminal has, and further still'
    const crowded: ShortTrace = {
      status: 'error',
      title: `a test with a title far longer than a terminal line ${'and longer '.repeat(8)}`,
      file: `tests/${'very/deep/'.repeat(8)}checkout.retest.ts`,
      line: 4242,
      durationMs: 3_725_000,
      steps: Array.from({ length: 40 }, (_, index): TraceStep => ({ label: `${long} ${index + 1}`, outcome: index === 39 ? 'failed' : 'passed', durationMs: 1234 })),
      failedStep: 39,
      failure: { call: `expect text ${'"Order"'.repeat(20)} toHaveText`, expected: `"${'x'.repeat(300)}"`, saw: `"${'y '.repeat(300)}"`, problem: 'timeout: the test ran longer than its budget '.repeat(10) },
      console: { state: 'captured', errors: 312, first: { text: 'TypeError: '.repeat(40), place: `${'bundle-'.repeat(12)}.js:88` }, partial: 'a long reason the capture lost some messages '.repeat(5) },
      network: { state: 'captured', failed: Array.from({ length: 10 }, (_, index): TraceRequest => ({ method: 'POST', path: `/${'segment/'.repeat(20)}${index}`, status: 500 })), count: 37 },
      rule: 'R8 nothing-unasked',
      warnings: ['An advisory AI check did not pass: the page should look like a receipt and it does not, by a long way.', 'A second warning', 'A third'],
      otherTests: 12,
    }
    fitsOneScreen(traceLines(crowded, { kind: 'not-kept', reason: 'A reason that goes on far past the end of the line, and on, and on, and on, and on, and on, and on, again and again.' }))
    const lines = traceLines(crowded, kept)
    fitsOneScreen(lines)
    assert.ok(lines.includes('  36 earlier steps left out'), lines.join('\n'))
    assert.ok(lines.some((line) => line.startsWith('  step 40  ') && line.endsWith('failed after 1.2s')), lines.join('\n'))
    assert.ok(lines.some((line) => line.startsWith('           and 35 more')), lines.join('\n'))
    assert.ok(lines.includes('  rule     R8 nothing-unasked'), lines.join('\n'))
    assert.ok(lines.some((line) => line.startsWith('  console  312 errors   ') || line.includes('(bundle-')), lines.join('\n'))
  })

  test('travels as data the wire reads with its schema', () => {
    assert.deepEqual(parse(shortTraceSchema, JSON.parse(JSON.stringify(lamp()))), { ok: true, value: lamp() })
  })

  test('writes a locator short: its role and name, its test id, label, text, placeholder or selector', () => {
    assert.equal(shortLocator({ by: 'role', role: 'button', name: 'Pay now' }), 'button "Pay now"')
    assert.equal(shortLocator({ by: 'testId', value: 'notice', within: [{ by: 'css', selector: 'main' }] }), 'testId "notice"')
    assert.equal(shortLocator({ by: 'text', text: { pattern: '^Order #', flags: 'i' }, pick: 'first' }), 'text /^Order #/i.first()')
    assert.equal(shortLocator({ by: 'label', text: 'Card number' }), 'label "Card number"')
    assert.equal(shortLocator({ by: 'altText', text: 'Company logo' }), 'altText "Company logo"')
    assert.equal(shortLocator({ by: 'xpath', selector: '//main' }), 'xpath "//main"')
  })

  test('writes a locator whose last step narrows the one before whole, since that step says nothing alone', () => {
    assert.equal(shortLocator({ by: 'filter', hasText: 'Milk', within: [{ by: 'role', role: 'listitem' }] }), "getByRole('listitem').filter({ hasText: 'Milk' })")
  })
})

describe('the short trace of a run', () => {
  test("names the failing check's line, each step by its name, and what the check expected and saw", async () => {
    const { trace } = await ranFolder('saves a draft')
    assert.ok(trace !== undefined, 'the test failed, so it has a trace')
    assert.deepEqual([trace.status, trace.title, trace.file, trace.line], ['failed', 'saves a draft', runFile, lineOf("getByTestId('saved-task')).toHaveText('Release checklist')")])
    assert.deepEqual(trace.steps.map((step) => [step.label, step.outcome]), [['open the tasks', 'passed'], ['write a title', 'passed'], ['save it', 'passed'], ['see it saved', 'failed']])
    assert.equal(trace.failedStep, 3)
    assert.deepEqual(trace.failure, { call: 'expect testId "saved-task" toHaveText', expected: '"Release checklist"', saw: '"Draft"' })
    assert.equal(trace.rule, null)
    fitsOneScreen(traceLines(trace, kept))
  })

  test('of a test that fails after forty steps fits on one screen, and names the fortieth', async () => {
    const { trace } = await ranFolder('looks forty times')
    assert.ok(trace !== undefined, 'the test failed, so it has a trace')
    assert.equal(trace.steps.length, 41, 'the goto outside a step, then forty steps')
    assert.equal(trace.failedStep, 40)
    const lines = traceLines(trace, kept)
    fitsOneScreen(lines)
    assert.match(lines[0] ?? '', new RegExp(`^FAIL looks forty times +${runFile.replaceAll('.', '\\.')}:${lineOf("'Never saved")} +0:0\\d$`))
    assert.ok(lines.includes('  37 earlier steps left out'), lines.join('\n'))
    assert.ok(lines.some((line) => line.startsWith('  step 41  see a task that was never saved')), lines.join('\n'))
  })

  test('is undefined for a run whose tests all passed cleanly', async () => {
    const { trace } = await ranFolder('shows the save button')
    assert.equal(trace, undefined)
  })

  test('names a test that passed with a warning as WARNING, with the rule and what to do, never as a clean pass', async () => {
    const { trace } = await ranFolder('opens the page and checks nothing')
    assert.ok(trace !== undefined, 'a test that proved nothing has a trace')
    assert.deepEqual([trace.status, trace.rule, trace.failedStep, trace.failure], ['warned', 'R2', null, {}])
    const lines = traceLines(trace, { kind: 'not-kept', reason: 'Every test passed, so no page was kept.' })
    fitsOneScreen(lines)
    assert.match(lines[0] ?? '', new RegExp(`^WARNING opens the page and checks nothing +${runFile.replaceAll('.', '\\.')}:${lineOf("test('opens the page and checks nothing'")} +0:0\\d$`))
    assert.ok(lines.includes('  rule     R2 must-check'), lines.join('\n'))
    const warning = lines.slice(lines.findIndex((line) => line.startsWith('  warning')))
    assert.match(warning.join(' ').replace(/\s+/g, ' '), /warning R2 must-check: There are no checks in this test\. Add an expect\(\) on the page for what the person should see at the end\./)
  })
})

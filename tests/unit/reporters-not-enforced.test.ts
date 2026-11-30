import type { NotEnforced } from '../../src/protocol/execution.ts'
import type { RunResult, TestResult } from '../../src/protocol/result.ts'
import type { RetestEvent } from '../../src/protocol/events.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { createAgentReporter } from '../../src/reporters/agent.ts'
import { createHumanReporter } from '../../src/reporters/human.ts'
import { describeNotEnforced, unenforcedTargets } from '../../src/reporters/targets.ts'
import { capture, temporaryFolder } from './reporters-fixtures.ts'
import { execution, reportOf, writeFolder } from './reporters-html-fixtures.ts'
import { variantProject, variantResult, variantRun } from './reporters-variant-fixtures.ts'

const root = variantProject()
const runFolder = '.retest/runs/2026-09-30T09-15-00.000Z'
const windowPart: NotEnforced = { rule: 'R8', part: 'window', capability: 'popupBlocker' }
const keyPart: NotEnforced = { rule: 'R7', part: 'key', capability: 'keyGuard' }

// The run of the variant fixtures, each attempt with its execution record: the sessions on web=pixel name the parts
// given, on each of its two tests, and those on web=chromium name none.
function runWith(onPixel: readonly NotEnforced[]): { events: RetestEvent[]; result: RunResult } {
  const events = variantRun(root)
  const result = variantResult(events)
  const withExecution = (test: TestResult): TestResult => {
    const parts = test.variant?.['web'] === 'pixel' && onPixel.length > 0 ? { notEnforced: [...onPixel] } : {}
    const session = { app: 'web', sessionId: `${test.attemptId}:web`, engine: 'chromium', product: 'Chrome', version: '154.0.7195.41', ...parts }
    return { ...test, execution: { ...execution, sessions: [session] } }
  }
  return { events, result: { ...result, files: result.files.map((file) => ({ ...file, tests: file.tests.map(withExecution) })) } }
}

function human(run: { events: RetestEvent[]; result: RunResult }): string {
  const stdout = capture()
  const reporter = createHumanReporter({ stdout, stderr: capture(), color: false, runFolder })
  for (const event of run.events) reporter.onEvent(event)
  reporter.onRunEnd(run.result)
  return stdout.text
}

function agent(run: { events: RetestEvent[]; result: RunResult }): string {
  const stdout = capture()
  const reporter = createAgentReporter({ stdout, runFolder })
  for (const event of run.events) reporter.onEvent(event)
  reporter.onRunEnd(run.result)
  return stdout.text
}

describe('a target whose driver does not enforce every part of R7 and R8', () => {
  test('each part is said in plain words, the rule first', () => {
    assert.equal(describeNotEnforced({ rule: 'R8', part: 'dialog', capability: 'alerts' }), 'R8 nothing-unasked: Retest does not fail an action on an alert nobody waited for.')
    assert.equal(describeNotEnforced({ rule: 'R8', part: 'dialog', capability: 'dialogs' }), 'R8 nothing-unasked: Retest does not fail an action on a dialog nobody waited for.')
    assert.equal(describeNotEnforced({ rule: 'R8', part: 'file-picker', capability: 'filePicker' }), 'R8 nothing-unasked: Retest does not fail an action on a file picker nobody waited for.')
    assert.equal(describeNotEnforced(windowPart), 'R8 nothing-unasked: Retest does not block a window the page opens with no click.')
    assert.equal(describeNotEnforced(keyPart), 'R7 real-input: Retest does not stop a key that would land on another element.')
  })

  test('is named once, with each part once, however many of its tests ran', () => {
    assert.deepEqual(unenforcedTargets(runWith([windowPart, keyPart]).result), [{ target: 'web=pixel', parts: [windowPart, keyPart] }])
    assert.deepEqual(unenforcedTargets(runWith([]).result), [])
  })

  test('the human report names it once, above the warnings and the summary', () => {
    const shown = human(runWith([windowPart, keyPart]))
    const block = [
      '  ! Not enforced on web=pixel',
      '        R8 nothing-unasked: Retest does not block a window the page opens with no click.',
      '        R7 real-input: Retest does not stop a key that would land on another element.',
    ].join('\n')
    assert.equal(shown.split('Not enforced').length, 2, shown)
    assert.ok(shown.includes(`\n${block}\n`), shown)
    assert.ok(shown.indexOf(block) < shown.indexOf('\n  Tests '), shown)
  })

  test('the agent report names each part on a line of its own, near the top', () => {
    const lines = agent(runWith([windowPart, keyPart])).split('\n')
    const named = lines.filter((line) => line.startsWith('not enforced '))
    assert.deepEqual(named, [
      'not enforced web=pixel R8 nothing-unasked: Retest does not block a window the page opens with no click.',
      'not enforced web=pixel R7 real-input: Retest does not stop a key that would land on another element.',
    ])
    assert.ok(lines.indexOf(named[0] ?? '') < lines.findIndex((line) => line.startsWith('next: ')))
  })

  test('the HTML report names it once, at the top', async () => {
    const run = runWith([windowPart, keyPart])
    const html = await reportOf(writeFolder(temporaryFolder(), 'not-enforced', run))
    assert.equal(html.split('Not enforced on web=pixel').length, 2)
    assert.ok(html.includes('<div class="notice notice-error words"><p>Not enforced on web=pixel</p><p class="small">R8 nothing-unasked: Retest does not block a window the page opens with no click.</p><p class="small">R7 real-input: Retest does not stop a key that would land on another element.</p></div>'), html)
    assert.ok(html.indexOf('Not enforced on web=pixel') < html.indexOf('<table'))
  })

  test('a run whose drivers enforce every part shows nothing new', async () => {
    const run = runWith([])
    const plain = { events: run.events, result: variantResult(run.events) }
    assert.equal(human(run), human(plain))
    assert.equal(agent(run), agent(plain))
    const html = await reportOf(writeFolder(temporaryFolder(), 'enforced', run))
    assert.equal(html.includes('Not enforced'), false)
  })
})

import type { TestContext } from 'node:test'
import type { NativeKind } from '../../src/browser/contract.ts'
import type { AgentDevicePort } from '../../src/native/agent-device/package.ts'
import type { SnapshotNode } from '../../src/native/agent-device/tree.ts'
import type { NativeObservation } from '../../src/native/assertions.ts'
import type { EventBody } from '../../src/protocol/events.ts'
import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import type { FakeElement } from './native-interaction-fake.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AgentDeviceInteraction } from '../../src/native/agent-device/interaction.ts'
import { buildTree } from '../../src/native/agent-device/tree.ts'
import { nativeCheck, observeTree } from '../../src/native/assertions.ts'
import { observedRecord } from '../../src/protocol/observation-record.ts'
import { NativePageAdapter } from '../../src/runner/native-pool.ts'
import { RunningTest } from '../../src/runner/running-test.ts'
import { unixOnly } from '../support/platform-skip.ts'
import { ScriptedProcess } from '../support/scripted-process.ts'
import { deskSignIn, openFake, phoneSignIn } from './native-interaction-fake.ts'

// R1 (D143): the value of a phone's or a Mac app's secure text field is withheld from every record, whatever the
// platform gave for it: plain text, bullets or nothing. Each native driver is read in its own format, through its own
// reader: WebDriverAgent's tree and the macOS runner's from the fake executor, and agent-device's snapshot from its test
// double. Retest's own process judges the value as the platform gave it. No simulator, emulator or Mac app ran.

const canary = 'pw-canary-4471-xj'
const password: LocatorRecipe = { by: 'testId', value: 'password-field' }
const withheldActual = 'withheld: the value of a secure text field (R1)'
const withheldWords = `getByTestId('password-field') has a value Retest does not write down, since it is the value of a secure text field (R1), expected "nothing like it".`
const macDriver = { skip: unixOnly("the macOS driver's own machinery") }

// What every record of a look at a secure field says: the field is a secure text field, its value is withheld, and the
// check is judged on the value the platform gave.
function assertWithheld(observation: NativeObservation, given: string | null): void {
  assert.deepEqual([observation.value, observation.valueWithheld], [given, 'secure'], 'the look keeps the value for judging and marks it')
  const record = observedRecord(observation)
  assert.deepEqual([record.value, record.valueWithheld], [null, 'secure'])
  const failing = nativeCheck({ matcher: 'toHaveValue', value: 'nothing like it' })
  assert.equal(failing.passes(observation), false)
  assert.equal(failing.actual(observation), withheldActual)
  assert.equal(JSON.stringify(record).includes(canary), false)
  // A platform that gave no value still has the field marked; there is nothing to judge.
  if (given === null) return
  assert.equal(failing.mismatch(observation, "getByTestId('password-field')"), withheldWords)
  assert.equal(nativeCheck({ matcher: 'toHaveValue', value: given }).passes(observation), true, 'judged on the value as it is')
}

// A sign-in screen whose secure field holds `text` as typed, which the executor shows as its platform does, or a value
// of its own, which it shows as it is.
function screenWith(base: () => FakeElement[], field: Partial<FakeElement>): () => FakeElement[] {
  return () =>
    base().map((element) => {
      if (element.type !== 'SecureTextField') return element
      const { text: _typed, ...rest } = element
      return { ...rest, ...field }
    })
}

async function observedOn(t: TestContext, platform: NativeKind, screen: () => FakeElement[]): Promise<NativeObservation> {
  const { interaction } = await openFake(t, { platform, screen })
  const looked = await interaction.observe(password, 2000)
  assert.ok(looked.ok, looked.ok ? '' : looked.failure.message)
  return looked.look.observation
}

test("WebDriverAgent (iOS): a secure field's value is withheld, given as bullets, as plain text, empty or not at all", async (t) => {
  for (const [field, given] of [
    [{ text: 'hunter2' }, '\u2022'.repeat(7)],
    [{ value: canary }, canary],
    [{ value: '' }, ''],
    [{ value: canary, omit: ['value'] }, null],
  ] as const) {
    assertWithheld(await observedOn(t, 'ios-simulator', screenWith(phoneSignIn, field)), given)
  }
})

test("the macOS runner: a secure field's value is withheld, as nothing, as plain text and as AppKit's masking characters", macDriver, async (t) => {
  for (const [field, given] of [
    [{ text: 'hunter2' }, ''],
    [{ value: canary }, canary],
    [{ value: '\uf79a'.repeat(7) }, '\uf79a'.repeat(7)],
  ] as const) {
    assertWithheld(await observedOn(t, 'macos', screenWith(deskSignIn, field)), given)
  }
})

const iosSnapshot: readonly SnapshotNode[] = [
  { index: 0, type: 'Other', label: 'TaskPhone', rect: { x: 0, y: 0, width: 402, height: 874 }, enabled: true, ref: 'e1' },
  { index: 1, parentIndex: 0, type: 'SecureTextField', value: '••••', placeholder: 'Password', identifier: 'password-field', rect: { x: 32, y: 365, width: 338, height: 23 }, enabled: true, password: true, ref: 'e2' },
]

const androidSnapshot: readonly SnapshotNode[] = [
  { index: 0, type: 'android.widget.FrameLayout', rect: { x: 0, y: 0, width: 1080, height: 2400 }, visibleToUser: true, ref: 'e1' },
  { index: 1, parentIndex: 0, type: 'android.widget.EditText', value: canary, password: true, identifier: 'password-field', rect: { x: 40, y: 340, width: 1000, height: 120 }, enabled: true, visibleToUser: true, ref: 'e2' },
]

test("agent-device: a secure field's value is withheld on iOS, given as bullets, and on Android, given as plain text", () => {
  const keep = (text: string): string => text
  for (const [nodes, platform, given] of [
    [iosSnapshot, 'ios-simulator', '••••'],
    [androidSnapshot, 'android', canary],
  ] as const) {
    const observed = observeTree(buildTree({ nodes, truncated: false }, platform, keep).tree, password)
    assert.ok(observed.ok, observed.ok ? '' : observed.failure.message)
    assertWithheld(observed.observation, given)
  }
})

test("agent-device on Android, through the runner: a secure field's plain text reaches no event and not the test's process, and its checks are judged on it", async (t) => {
  const port: AgentDevicePort = {
    call: (method) => {
      if (method === 'capture.snapshot') return Promise.resolve({ status: 'answered', value: { nodes: androidSnapshot, appBundleId: 'dev.retest.bench.tasks', refsGeneration: 1 }, durationMs: 1 })
      return Promise.resolve({ status: 'answered', value: method === 'apps.open' ? { appBundleId: 'dev.retest.bench.tasks' } : {}, durationMs: 1 })
    },
  }
  const interaction = new AgentDeviceInteraction({
    port,
    session: 'retest-1-session',
    sessionId: 'attempt:tasks',
    platform: 'android',
    device: { platform: 'android', serial: 'emulator-5554' },
    bundleId: 'dev.retest.bench.tasks',
    launch: { arguments: [], environment: {} },
    redact: (text) => text,
    install: () => Promise.resolve({ result: { ok: true }, input: 'sent' }),
    processes: () => Promise.resolve({ ok: false, problem: 'not read' }),
    screen: () => Promise.resolve({ ok: false, failure: { class: 'not_actionable', message: 'no screen' } }),
  })
  t.after(() => interaction.dispose(5000))
  assert.ok((await interaction.launch(5000)).result.ok)
  const process = new ScriptedProcess()
  const events: EventBody[] = []
  const budgets = { collection: 2000, setup: 2000, action: 2000, assertion: 2000, navigation: 2000, cleanup: 2000, test: 5000 }
  const running = new RunningTest({ process, pages: new Map([['tasks', new NativePageAdapter(interaction)]]), testId: 'test', attemptId: 'attempt', timeouts: budgets, emit: (body) => events.push(body) })
  const report = running.run()
  process.deliver({ type: 'command', ...process.scope, id: 1, app: 'tasks', command: { kind: 'observe', locator: password }, timeoutMs: 2000 })
  const look = await process.answer(1)
  assert.ok(look.ok && look.kind === 'observe')
  assert.deepEqual([look.observation.value, look.observation.valueWithheld], [null, 'secure'], "the test's process gets no value")
  const base = { testId: 'test', attemptId: 'attempt', session: 'tasks', observationId: look.observationId, sessionId: look.sessionId, locator: password, attempts: 1, expected: null, actual: null, durationMs: 1 }
  const failing = { matcher: 'toHaveValue', value: 'nothing like it' } as const
  process.deliver({ type: 'event', event: { type: 'assertion.failed', ...base, matcher: failing.matcher, check: failing, failure: { class: 'check_failed', message: 'The process says it failed.' } } })
  const matching = { matcher: 'toHaveValue', pattern: { pattern: '^pw-', flags: '' } } as const
  process.deliver({ type: 'event', event: { type: 'assertion.passed', ...base, matcher: matching.matcher, check: matching } })
  process.deliver({ type: 'test-finished', testId: 'test', attemptId: 'attempt', status: 'failed', failure: { class: 'check_failed', message: 'The process says it failed.' }, assertionCount: 2, durationMs: 0 })
  await report
  running.close()
  const observation = events.find((body) => body.type === 'observation')
  assert.ok(observation?.type === 'observation')
  assert.deepEqual([observation.observed.value, observation.observed.valueWithheld], [null, 'secure'])
  const failed = events.find((body) => body.type === 'assertion.failed')
  assert.equal(failed?.type === 'assertion.failed' ? failed.actual?.text : undefined, withheldActual)
  const passed = events.find((body) => body.type === 'assertion.passed')
  assert.equal(passed?.type === 'assertion.passed' ? passed.actual?.text : undefined, withheldActual, 'the pass was judged on the plain text, and records none of it')
  assert.equal(JSON.stringify(events).includes(canary), false, 'no event holds the plain text')
})

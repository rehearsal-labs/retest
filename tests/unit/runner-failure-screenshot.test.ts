import type { TestContext } from 'node:test'
import type { SessionIdentity } from '../../src/browser/contract.ts'
import type { EventBody } from '../../src/protocol/events.ts'
import type { Evidence } from '../../src/protocol/result.ts'
import type { PagesContext } from '../../src/runner/test-pages.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { captureFailure } from '../../src/runner/test-pages.ts'
import { RunStore } from '../../src/store/run-store.ts'
import { FakeBrowser } from '../support/fake-browser.ts'
import { newRunFolder } from '../support/run-harness.ts'

// A failure screenshot on timers the test moves itself, of a page whose capture never answers, as a page between
// documents can, or answers at once. A web page's capture that never answers holds the attempt for the cleanup budget
// and no more (C-062), whatever document the page was opening.

const testId = 'tests/orders.retest.ts > opens the order'
const attemptId = 'k3v9q0x2mb'
const cleanupMs = defaultTimeouts.cleanup

type Capturing = { evidence: Promise<Evidence[]>; settled: () => boolean; messages: () => string[]; captured: () => number }
type Case = { opening: boolean; hangs: boolean }

// Lets the capture's promises and the events they emit settle, on the real event loop: only setTimeout is mocked.
async function settle(): Promise<void> {
  for (let turn = 0; turn < 10; turn++) await new Promise((resolve) => setImmediate(resolve))
}

async function capturing(t: TestContext, { opening, hangs }: Case): Promise<Capturing> {
  const store = RunStore.create(newRunFolder())
  t.after(() => store.close())
  const browser = new FakeBrowser({ screenshotHangs: hangs }, { executablePath: '/fake/chromium', logFile: '/dev/null', headless: true })
  const page = await browser.newPage({}, defaultTimeouts.setup)
  page.navigating = opening
  const emitted: EventBody[] = []
  const context: PagesContext = {
    store,
    timeouts: { ...defaultTimeouts },
    stopped: new Promise(() => {}),
    interruption: () => undefined,
    connected: () => true,
    release: () => {},
    named: false,
    emit: (body) => {
      emitted.push(body)
    },
    redact: (text) => text,
    testId,
    attemptId,
  }
  const runtime = { kind: 'web', engine: 'chromium', product: browser.product, version: browser.version, executablePath: browser.executablePath, processIds: [browser.pid] } as const
  const session: SessionIdentity = { sessionId: `${attemptId}:page`, owner: { runId: 'run', testId, attemptId, app: 'page' }, runtime }
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let settled = false
  const evidence = captureFailure(context, [{ app: 'page', page, browser, touch: false, session }]).finally(() => {
    settled = true
  })
  await settle()
  const messages = (): string[] => emitted.flatMap((body) => (body.type === 'evidence.failed' ? [body.message] : []))
  const captured = (): number => emitted.filter((body) => body.type === 'evidence.captured').length
  return { evidence, settled: () => settled, messages, captured }
}

// Moves the mocked clock to a moment before the screenshot's wait is over, then to its end.
async function waitsTheBudget(t: TestContext, capture: Capturing): Promise<void> {
  assert.equal(capture.settled(), false, 'the capture waits for its picture')
  t.mock.timers.tick(cleanupMs - 1)
  await settle()
  assert.equal(capture.settled(), false, 'it is still waiting a millisecond before the cleanup budget is over')
  t.mock.timers.tick(1)
  await settle()
  assert.equal(capture.settled(), true)
  assert.deepEqual(await capture.evidence, [])
  assert.deepEqual(capture.messages(), [`Taking a screenshot took longer than ${cleanupMs} ms.`])
}

describe('the failure screenshot', () => {
  test('a page whose picture never comes is waited for within the cleanup budget, then says why it has none', async (t) => {
    await waitsTheBudget(t, await capturing(t, { opening: false, hangs: true }))
  })

  test('a page still opening another document is waited for no longer than the cleanup budget', async (t) => {
    await waitsTheBudget(t, await capturing(t, { opening: true, hangs: true }))
  })

  test('a page still opening another document keeps the picture it gives', async (t) => {
    const capture = await capturing(t, { opening: true, hangs: false })
    assert.equal(capture.settled(), true, 'the picture came before the clock moved')
    assert.equal((await capture.evidence).length, 1)
    assert.deepEqual([capture.captured(), capture.messages()], [1, []])
  })
})

import type { CaptureStats, CapturedFrame, FrameSource, StartCapture } from '../../src/media/capture.ts'
import type { FieldFact, FieldRead, PixelPolicyRecord, PixelRequest } from '../../src/media/policy.ts'
import type { RecordIdentity } from '../../src/protocol/identity.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { CaptureSuspension } from '../../src/media/capture.ts'
import { defaultAppPixelRules, fieldMasking, PixelCapturePolicy, refusedNow } from '../../src/media/policy.ts'
import { PolicedSource } from '../../src/runner/policed-source.ts'

// Lane D7 (C-063, C-064): a fill whose driver reads its field. A password field's captures are kept once a read after
// them says it still masks; a field that shows its text is withheld until a read sees it empty, gone or masking; a
// change no read can see after the fact withholds the whole time since the read before.

const web: RecordIdentity = { testId: 'tests/login.retest.ts > signs in', attemptId: 'k3v9q0x2mb', app: 'web', sessionId: 'k3v9q0x2mb:web' }
const other: RecordIdentity = { testId: 'tests/login.retest.ts > signs in', attemptId: 'k3v9q0x2mb', app: 'admin', sessionId: 'k3v9q0x2mb:admin' }
const password: FieldFact = { kind: 'web', engine: 'webkit', element: 'input', inputType: 'password' }
const text: FieldFact = { kind: 'web', engine: 'firefox', element: 'input', inputType: 'text' }

function policy(): { policy: PixelCapturePolicy; records: PixelPolicyRecord[]; at: (us: number) => void } {
  let now = 0
  const records: PixelPolicyRecord[] = []
  const made = new PixelCapturePolicy({ rules: () => defaultAppPixelRules, clock: () => now, record: (record) => records.push(record) })
  return { policy: made, records, at: (us) => { now = us } }
}

// A frame of the recording, taken from `fromUs` and back at `toUs`.
function frame(fromUs: number, toUs: number, identity = web): PixelRequest {
  return { identity, use: 'recording', source: 'chromium', span: { earliestUs: fromUs, arrivedUs: toUs } }
}

function read(state: FieldRead['state'], sentUs: number, answeredUs: number, changed = false): FieldRead {
  return { state, changed, sentUs, answeredUs }
}

const kept = (made: PixelCapturePolicy, request: PixelRequest): boolean => made.decide(request).capture
const pending = (made: PixelCapturePolicy, request: PixelRequest): boolean => {
  const decision = made.decide(request)
  return !decision.capture && decision.pending === true
}

describe('a secret typed into a password field', () => {
  test('keeps every capture a read after it confirms, and records a masked entry', () => {
    const { policy: made, records, at } = policy()
    at(1000)
    const entry = made.watchSecretEntry({ identity: web, secret: 'password', field: 'fill-1' })
    assert.equal(pending(made, frame(900, 1100)), true, 'until the driver read the field, a capture waits')
    assert.equal(kept(made, frame(500, 900)), true, 'a capture back before the watch began is kept')
    made.fieldFound(entry, password, 1200)
    assert.equal(kept(made, frame(1000, 1150)), true, 'nothing was typed before the read before the first key')
    assert.equal(pending(made, frame(1000, 1300)), true, 'a capture after it waits for the read after the last key')
    assert.equal(made.fieldRead(entry, read('masks', 1400, 1450)), 'watch')
    assert.equal(kept(made, frame(1000, 1300)), true)
    assert.equal(pending(made, frame(1000, 1420)), true, 'a capture back after the read was sent waits for the next')
    assert.deepEqual(records.map((record) => record.type), ['capture.masked_entry'])
    assert.deepEqual(made.stretches(), [])
  })

  test('a field switched to show its text is withheld from the read before, until a read sees it masked again', () => {
    const { policy: made, records, at } = policy()
    at(1000)
    const entry = made.watchSecretEntry({ identity: web, secret: 'password', field: 'fill-1' })
    made.fieldFound(entry, password, 1000)
    made.fieldRead(entry, read('masks', 2000, 2010))
    at(2500)
    assert.equal(made.fieldRead(entry, read('shows', 3000, 3010)), 'watch')
    assert.equal(kept(made, frame(1500, 1900)), true, 'what a read confirmed stays kept')
    assert.equal(kept(made, frame(1000, 2100)), false, 'a capture after the read before the switch is withheld')
    assert.equal(kept(made, frame(4000, 5000)), false, 'the stretch lasts while the field shows its text')
    made.fieldRead(entry, read('masks', 6000, 6040))
    assert.equal(kept(made, frame(6000, 6030)), false, 'the field may have shown the secret until the read answered')
    assert.equal(pending(made, frame(6050, 6100)), true, 'after it, captures wait for the next read')
    made.fieldRead(entry, read('masks', 6200, 6210))
    assert.equal(kept(made, frame(6050, 6100)), true)
    const [stretch] = made.stretches()
    assert.deepEqual([stretch?.fromUs, stretch?.untilUs, stretch?.endedBy, stretch?.cause], [2000, 6040, 'field_masked', 'text'])
    assert.deepEqual(records.map((record) => record.type), ['capture.masked_entry', 'capture.withheld', 'capture.resumed'])
  })

  test('a change no read can see after the fact withholds the whole time since the read before', () => {
    const { policy: made } = policy()
    const entry = made.watchSecretEntry({ identity: web, secret: 'password', field: 'fill-1' })
    made.fieldFound(entry, password, 0)
    made.fieldRead(entry, read('masks', 100, 110))
    // The page set the type to text and back between two reads: the read sees a password field that changed.
    made.fieldRead(entry, read('masks', 200, 230, true))
    assert.equal(kept(made, frame(0, 90)), true)
    assert.equal(kept(made, frame(100, 150)), false)
    assert.equal(kept(made, frame(150, 225)), false)
    const [stretch] = made.stretches()
    assert.deepEqual([stretch?.fromUs, stretch?.untilUs, stretch?.cause, stretch?.endedBy], [100, 230, 'unknown', 'field_masked'])
  })

  test('a read that did not answer confirms nothing, and a capture still waiting when the time runs out is withheld', async () => {
    const { policy: made, at } = policy()
    const entry = made.watchSecretEntry({ identity: web, secret: 'password', field: 'fill-1' })
    made.fieldFound(entry, password, 0)
    assert.equal(made.fieldRead(entry, read('unread', 100, 1100)), 'watch')
    at(150)
    assert.equal(pending(made, frame(0, 50)), true)
    const settled = await made.settle(frame(0, 50), 20)
    assert.equal(settled.capture, false)
    assert.equal(refusedNow(settled), false, 'still pending, which every caller that does not wait withholds')
  })

  test('settle answers as soon as the read after the capture comes', async () => {
    const { policy: made } = policy()
    const entry = made.watchSecretEntry({ identity: web, secret: 'password', field: 'fill-1' })
    made.fieldFound(entry, password, 0)
    const waiting = made.settle(frame(0, 50), 5000)
    setTimeout(() => made.fieldRead(entry, read('masks', 60, 70)), 5)
    const started = performance.now()
    assert.deepEqual(await waiting, { capture: true })
    assert.ok(performance.now() - started < 1000)
  })
})

describe('a secret typed into a field that shows its text', () => {
  test('is withheld from the read before the first key until a read sees the field gone, and comes back with it', () => {
    const { policy: made, at } = policy()
    at(500)
    const entry = made.watchSecretEntry({ identity: web, secret: 'password', field: 'fill-1' })
    made.fieldFound(entry, text, 800)
    assert.equal(kept(made, frame(0, 700)), true)
    assert.equal(kept(made, frame(700, 900)), false)
    assert.equal(made.fieldRead(entry, read('shows', 1000, 1010)), 'watch')
    // The page signed in and took the form away: the field left its document.
    assert.equal(made.fieldRead(entry, read('gone', 5000, 5020)), 'watch', 'a field out of its document may come back')
    assert.equal(kept(made, frame(4000, 5010)), false)
    assert.equal(pending(made, frame(5030, 5100)), true)
    made.fieldRead(entry, read('gone', 5200, 5210))
    assert.equal(kept(made, frame(5030, 5100)), true, 'a sign-in no longer hides the rest of the test')
    // The page put the same field back.
    made.fieldRead(entry, read('shows', 7000, 7010, true))
    assert.equal(kept(made, frame(5300, 5400)), false, 'withheld from the read before it came back')
    const ends = made.stretches().map((stretch) => [stretch.fromUs, stretch.untilUs, stretch.endedBy])
    assert.deepEqual(ends, [[800, 5020, 'field_gone'], [5200, undefined, undefined]])
  })

  test('a field read empty ends the watch, and nothing of the session waits after it', () => {
    const { policy: made } = policy()
    const entry = made.watchSecretEntry({ identity: web, secret: 'password', field: 'fill-1' })
    made.fieldFound(entry, text, 0)
    assert.equal(made.fieldRead(entry, read('empty', 300, 320)), 'done')
    assert.equal(kept(made, frame(400, 99_000)), true)
    assert.equal(made.fieldRead(entry, read('shows', 400, 410)), 'done', 'a watch that ended stays ended')
  })

  test('a field whose document is gone ends the watch', () => {
    const { policy: made } = policy()
    const entry = made.watchSecretEntry({ identity: web, secret: 'password', field: 'fill-1' })
    made.fieldFound(entry, text, 0)
    assert.equal(made.fieldRead(entry, read('ended', 300, 320)), 'done')
    assert.deepEqual(made.stretches().map((stretch) => stretch.endedBy), ['field_gone'])
  })
})

describe('a watched fill the driver could not finish reading', () => {
  test('a fill that sent no key ends the watch and its stretch', () => {
    const { policy: made } = policy()
    const entry = made.watchSecretEntry({ identity: web, secret: 'password', field: 'fill-1' })
    made.fieldFound(entry, text, 10)
    made.endSecretEntry(entry, { fact: { kind: 'unread', reason: 'none' }, input: 'not_sent' })
    assert.deepEqual(made.stretches().map((stretch) => stretch.endedBy), ['nothing_typed'])
    assert.equal(kept(made, frame(50, 60)), true)
  })

  test('keys that went with no field read are withheld from the watch until the page leaves', () => {
    const { policy: made, at } = policy()
    at(100)
    const entry = made.watchSecretEntry({ identity: web, secret: 'password', field: 'fill-1' })
    at(400)
    made.endSecretEntry(entry, { fact: { kind: 'unread', reason: 'none' }, input: 'unknown' })
    assert.equal(kept(made, frame(150, 300)), false)
    assert.equal(kept(made, frame(9000, 9100)), false)
    made.pageLeft(web, 'new_document')
    at(9500)
    assert.equal(kept(made, frame(9600, 9700)), true)
  })

  test('a field the driver could not read is withheld as one that shows its text', () => {
    const { policy: made } = policy()
    const entry = made.watchSecretEntry({ identity: web, secret: 'password', field: 'fill-1' })
    made.fieldFound(entry, { kind: 'unread', reason: 'the field left its document before Retest read it' }, 10)
    assert.equal(kept(made, frame(20, 30)), false)
    assert.deepEqual(made.stretches().map((stretch) => stretch.cause), ['unknown'])
  })

  test('the page leaving ends every watch of its session and none of another', () => {
    const { policy: made } = policy()
    const entry = made.watchSecretEntry({ identity: web, secret: 'password', field: 'fill-1' })
    made.fieldFound(entry, password, 10)
    const elsewhere = made.watchSecretEntry({ identity: other, secret: 'password', field: 'fill-2' })
    made.fieldFound(elsewhere, password, 10)
    made.pageLeft(web, 'new_document')
    assert.equal(kept(made, frame(20, 30)), true)
    assert.equal(pending(made, frame(20, 30, other)), true)
    assert.equal(made.fieldRead(entry, read('masks', 40, 50)), 'done')
  })
})

describe('frames that wait for a read', () => {
  const stats: CaptureStats = { mode: 'screencast', requestedFps: 10, delivered: 0, superseded: 0, dropped: 0, problems: [] }

  function stream(): { source: FrameSource; send: (frame: CapturedFrame) => void } {
    let deliver: ((frame: CapturedFrame) => void) | undefined
    return {
      source: { name: 'chromium', identity: web, availability: () => ({ available: true, mode: 'screencast' }), start: async (capture) => { deliver = capture.deliver; return { ok: true, mode: 'screencast' } }, stop: async () => stats },
      send: (frame) => deliver?.(frame),
    }
  }

  const jpeg = (timestampUs: number): CapturedFrame => ({ identity: web, format: 'jpeg', bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), timestampUs })

  test('are handed on in order once a read confirms them, and withheld when the field showed its text', async () => {
    const { policy: made } = policy()
    const delivered: number[] = []
    const gaps: number[] = []
    const capture: StartCapture = { fps: 10, clock: () => 0, deliver: (frame) => delivered.push(frame.timestampUs), ended: () => undefined, gap: (gap) => gaps.push(gap.toUs), timeoutMs: 100 }
    const { source, send } = stream()
    const policed = new PolicedSource({ open: () => source, judge: made, suspension: new CaptureSuspension(), clock: () => 0, stopTimeoutMs: 100 })
    await policed.start(capture)
    const entry = made.watchSecretEntry({ identity: web, secret: 'password', field: 'fill-1' })
    made.fieldFound(entry, password, 0)
    send(jpeg(10))
    send(jpeg(20))
    assert.deepEqual(delivered, [], 'both wait for the read after the last key')
    made.fieldRead(entry, read('masks', 25, 26))
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.deepEqual(delivered, [10, 20])
    send(jpeg(30))
    send(jpeg(40))
    made.fieldRead(entry, read('shows', 50, 55))
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.deepEqual(delivered, [10, 20], 'frames after the read before the switch are withheld')
    assert.deepEqual(gaps, [30, 40])
    await policed.stop(100)
  })

  test('the stop decides what came before it, and withholds a frame no read came for', async () => {
    const { policy: made } = policy()
    const delivered: number[] = []
    const capture: StartCapture = { fps: 10, clock: () => 0, deliver: (frame) => delivered.push(frame.timestampUs), ended: () => undefined, timeoutMs: 100 }
    const { source, send } = stream()
    const policed = new PolicedSource({ open: () => source, judge: made, suspension: new CaptureSuspension(), clock: () => 0, stopTimeoutMs: 100 })
    await policed.start(capture)
    const entry = made.watchSecretEntry({ identity: web, secret: 'password', field: 'fill-1' })
    made.fieldFound(entry, password, 0)
    send(jpeg(10))
    await policed.stop(60)
    assert.deepEqual(delivered, [])
    assert.equal(policed.withheld, 1)
  })
})

// Review finding 10: Edge draws its own button in a password field that shows its text, the type unchanged.
test("a password field in a browser whose own button shows its text, as Edge's, counts as one that shows it", () => {
  const masking = fieldMasking({ kind: 'web', engine: 'chromium', element: 'input', inputType: 'password', reveals: true })
  assert.deepEqual([masking.masks, masking.masks ? undefined : masking.shows], [false, 'text'])
  assert.equal(fieldMasking({ kind: 'web', engine: 'chromium', element: 'input', inputType: 'password' }).masks, true)
})

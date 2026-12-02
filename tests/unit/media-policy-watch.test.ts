import type { CaptureStats, CapturedFrame, FrameSource, StartCapture } from '../../src/media/capture.ts'
import type { FieldFact, FieldRead, PageLook, PixelPolicyRecord, PixelRequest } from '../../src/media/policy.ts'
import type { RecordIdentity } from '../../src/protocol/identity.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { CaptureSuspension } from '../../src/media/capture.ts'
import { defaultAppPixelRules, fieldMasking, PixelCapturePolicy, refusedNow, unpaintedLimitMs } from '../../src/media/policy.ts'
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

// A look at the page that finds no field holding a secret, in a top document that has painted and rendered unless said,
// one that finds `secret`, or one that did not answer.
function look(state: 'clear' | 'unread', sentUs: number, answeredUs: number, painted = true, rendered = true): PageLook {
  return state === 'clear' ? { state, painted, rendered, sentUs, answeredUs } : { state, sentUs, answeredUs }
}

function holds(secret: string, sentUs: number, answeredUs: number): PageLook {
  return { state: 'holds', secret, sentUs, answeredUs }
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
    assert.equal(pending(made, frame(6050, 6100)), true, 'once the field showed its text, the page is looked at too')
    made.pageLooked(web, look('clear', 6200, 6210))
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
    assert.equal(pending(made, frame(5030, 5100)), true, 'the field could be put back elsewhere, so the page is looked at too')
    made.pageLooked(web, look('clear', 5150, 5160))
    assert.equal(kept(made, frame(5030, 5100)), true, 'a sign-in no longer hides the rest of the test')
    // The page put the same field back.
    made.fieldRead(entry, read('shows', 7000, 7010, true))
    assert.equal(kept(made, frame(5300, 5400)), false, 'withheld from the read before it came back')
    const ends = made.stretches().map((stretch) => [stretch.fromUs, stretch.untilUs, stretch.endedBy])
    assert.deepEqual(ends, [[800, 5020, 'field_gone'], [5200, undefined, undefined]])
  })

  test('a field read empty ends its watch, and from then on a capture waits for a look at the page after it', () => {
    const { policy: made } = policy()
    const entry = made.watchSecretEntry({ identity: web, secret: 'password', field: 'fill-1' })
    made.fieldFound(entry, text, 0)
    made.endSecretEntry(entry, { fact: { kind: 'unread', reason: 'none' }, input: 'sent' })
    assert.equal(made.fieldRead(entry, read('empty', 300, 320)), 'done')
    assert.equal(pending(made, frame(400, 99_000)), true, 'the field could take the secret back, as an undo does')
    made.pageLooked(web, look('clear', 99_100, 99_110))
    assert.equal(kept(made, frame(400, 99_000)), true)
    assert.equal(made.fieldRead(entry, read('shows', 400, 410)), 'done', 'a watch that ended stays ended')
  })


  test('a field whose document is gone ends its watch, and stays withheld until a look sees the next document painted', () => {
    const { policy: made } = policy()
    const entry = made.watchSecretEntry({ identity: web, secret: 'password', field: 'fill-1' })
    made.fieldFound(entry, text, 0)
    made.endSecretEntry(entry, { fact: { kind: 'unread', reason: 'none' }, input: 'sent' })
    assert.equal(made.fieldRead(entry, read('ended', 300, 320)), 'done')
    assert.deepEqual(made.stretches().map((stretch) => stretch.endedBy), [undefined])
    made.pageLooked(web, look('clear', 400, 410, false))
    assert.equal(kept(made, frame(500, 600)), false, 'the document that went may still be on screen')
    made.pageLooked(web, look('clear', 700, 710))
    assert.deepEqual(made.stretches().map((stretch) => [stretch.untilUs, stretch.endedBy]), [[710, 'field_gone']])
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

  test('keys that went with no field read are withheld from the watch until a look at the page after another document finds no field holding a secret', () => {
    const { policy: made, at } = policy()
    at(100)
    const entry = made.watchSecretEntry({ identity: web, secret: 'password', field: 'fill-1' })
    at(400)
    made.endSecretEntry(entry, { fact: { kind: 'unread', reason: 'none' }, input: 'unknown' })
    assert.equal(kept(made, frame(150, 300)), false)
    assert.equal(made.pageLooked(web, look('clear', 500, 510)), 'watch')
    assert.equal(kept(made, frame(9000, 9100)), false, 'a look at the same document ends nothing: the field may be out of its reach')
    at(9200)
    made.newDocument(web)
    assert.equal(kept(made, frame(9300, 9400)), false, 'another document alone ends nothing')
    made.pageLooked(web, look('clear', 9500, 9510))
    assert.deepEqual(made.stretches().map((stretch) => [stretch.untilUs, stretch.endedBy]), [[9510, 'field_gone']])
    assert.equal(pending(made, frame(9600, 9700)), true, 'from then on a capture waits for the next look')
    made.pageLooked(web, look('clear', 9800, 9810))
    assert.equal(kept(made, frame(9600, 9700)), true)
  })

  test('a field the driver could not read is withheld as one that shows its text', () => {
    const { policy: made } = policy()
    const entry = made.watchSecretEntry({ identity: web, secret: 'password', field: 'fill-1' })
    made.fieldFound(entry, { kind: 'unread', reason: 'the field left its document before Retest read it' }, 10)
    assert.equal(kept(made, frame(20, 30)), false)
    assert.deepEqual(made.stretches().map((stretch) => stretch.cause), ['unknown'])
  })

  test('the session ending ends every watch of its session, its page included, and none of another', () => {
    const { policy: made } = policy()
    const entry = made.watchSecretEntry({ identity: web, secret: 'password', field: 'fill-1' })
    made.fieldFound(entry, password, 10)
    const elsewhere = made.watchSecretEntry({ identity: other, secret: 'password', field: 'fill-2' })
    made.fieldFound(elsewhere, password, 10)
    made.pageLeft(web, 'session_ended')
    assert.equal(kept(made, frame(20, 30)), true)
    assert.equal(pending(made, frame(20, 30, other)), true)
    assert.equal(made.fieldRead(entry, read('masks', 40, 50)), 'done')
    assert.equal(made.pageLooked(web, look('clear', 40, 50)), 'done')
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

describe('a page a secret was typed in, looked at after its field', () => {
  // A text field took the secret at 1100 and showed it; the page then opened another document, which took the field.
  function typedThenLeft(): ReturnType<typeof policy> & { entry: ReturnType<PixelCapturePolicy['watchSecretEntry']> } {
    const made = policy()
    made.at(1000)
    const entry = made.policy.watchSecretEntry({ identity: web, secret: 'apiKey', field: 'fill-1' })
    made.policy.pageLooked(web, look('clear', 1050, 1060))
    made.policy.fieldFound(entry, text, 1100)
    made.policy.endSecretEntry(entry, { fact: { kind: 'unread', reason: 'none' }, input: 'sent' })
    made.policy.fieldRead(entry, read('shows', 1200, 1210))
    assert.equal(made.policy.pageLooked(web, look('clear', 1220, 1230)), 'watch', "the typed field is its own reads' to decide")
    made.at(2000)
    made.policy.newDocument(web)
    assert.equal(made.policy.fieldRead(entry, read('ended', 2050, 2060)), 'done')
    return { ...made, entry }
  }

  test('a field whose document went stays withheld until the next document has painted, and one the browser puts back is withheld again with no new fill', () => {
    const { policy: made, records, at } = typedThenLeft()
    assert.equal(kept(made, frame(2070, 2080)), false, 'the document that went may still be on screen')
    made.pageLooked(web, look('clear', 2100, 2110, false))
    assert.equal(kept(made, frame(2070, 2080)), false, 'a look at a document that has not painted ends nothing')
    made.pageLooked(web, look('clear', 2200, 2210))
    assert.equal(pending(made, frame(2215, 2290)), true, 'from the painted look on, a capture waits for the next look')
    made.pageLooked(web, look('clear', 2300, 2310))
    assert.equal(kept(made, frame(2215, 2290)), true)
    assert.equal(made.pageLooked(web, holds('apiKey', 2350, 2360)), 'watch')
    assert.equal(kept(made, frame(2320, 2340)), false, 'withheld from the look before the one that found it')
    at(2400)
    const decision = made.decide({ identity: web, use: 'failure', source: 'chromium' })
    assert.equal(decision.capture ? '' : decision.message, 'Retest withheld this capture of web by policy: a field of the page that shows its text holds the secret "apiKey", as when the browser puts back what a field held, and no look had seen it gone.')
    made.pageLooked(web, look('clear', 2400, 2410, false))
    assert.equal(made.stretches().at(-1)?.untilUs, undefined, 'the document that held it may still be on screen until the next one paints')
    made.pageLooked(web, look('clear', 2500, 2510))
    assert.equal(kept(made, frame(2450, 2505)), false, 'a field may have shown it until the look that found none answered')
    assert.equal(pending(made, frame(2520, 2530)), true)
    made.pageLooked(web, look('clear', 2600, 2610))
    assert.equal(kept(made, frame(2520, 2530)), true)
    const stretches = made.stretches().map((stretch) => [stretch.secret, stretch.fromUs, stretch.untilUs, stretch.endedBy, stretch.cause])
    assert.deepEqual(stretches, [['apiKey', 1100, 2210, 'field_gone', 'text'], ['apiKey', 2300, 2510, 'field_gone', 'text']])
    assert.deepEqual(records.map((record) => record.type), ['capture.withheld', 'capture.resumed', 'capture.withheld', 'capture.resumed'])
  })

  test('a look that did not answer confirms and ends nothing', () => {
    const { policy: made } = typedThenLeft()
    assert.equal(made.pageLooked(web, look('unread', 2100, 3100)), 'watch')
    assert.equal(made.stretches()[0]?.untilUs, undefined)
  })

  test('a fill whose keys never went ends the page watch it began, and one after keys went keeps it', () => {
    const { policy: made, at } = policy()
    at(10)
    const refused = made.watchSecretEntry({ identity: web, secret: 'apiKey', field: 'fill-1' })
    made.endSecretEntry(refused, { fact: { kind: 'unread', reason: 'none' }, input: 'not_sent' })
    assert.equal(kept(made, frame(20, 30)), true)
    assert.equal(made.pageLooked(web, look('clear', 40, 50)), 'done', 'nothing was typed, so nothing is looked for')
    const typed = made.watchSecretEntry({ identity: web, secret: 'apiKey', field: 'fill-2' })
    made.fieldFound(typed, text, 60)
    made.endSecretEntry(typed, { fact: { kind: 'unread', reason: 'none' }, input: 'sent' })
    const again = made.watchSecretEntry({ identity: web, secret: 'apiKey', field: 'fill-3' })
    made.endSecretEntry(again, { fact: { kind: 'unread', reason: 'none' }, input: 'not_sent' })
    assert.equal(made.pageLooked(web, look('clear', 70, 80)), 'watch', 'a secret went in before, so the page is still looked at')
  })

  test('a page of another session waits for nothing of this one', () => {
    const { policy: made } = typedThenLeft()
    assert.equal(kept(made, frame(2070, 2080, other)), true)
  })
})

describe('when the page is looked at', () => {
  test('a secret typed only into a password field that stays in place never has the page looked at', () => {
    const { policy: made } = policy()
    const entry = made.watchSecretEntry({ identity: web, secret: 'password', field: 'fill-1' })
    made.fieldFound(entry, password, 10)
    made.endSecretEntry(entry, { fact: { kind: 'unread', reason: 'none' }, input: 'sent' })
    made.fieldRead(entry, read('masks', 20, 30))
    assert.equal(made.looksWanted(web), false)
    assert.equal(kept(made, frame(15, 18)), true, 'a read confirms a capture, and no look is waited for')
    assert.equal(made.fieldRead(entry, read('ended', 40, 50)), 'done')
    assert.equal(made.looksWanted(web), false, 'a browser puts no password field back, so its document going brings no look')
    assert.equal(kept(made, frame(60, 70)), true)
  })

  test('a password field taken out of its document while the page stays has the page looked at from then on', () => {
    const { policy: made } = policy()
    const entry = made.watchSecretEntry({ identity: web, secret: 'password', field: 'fill-1' })
    made.fieldFound(entry, password, 10)
    made.endSecretEntry(entry, { fact: { kind: 'unread', reason: 'none' }, input: 'sent' })
    made.fieldRead(entry, read('gone', 20, 30))
    assert.equal(made.looksWanted(web), true, 'a "show password" control can put a text field in its place')
    assert.equal(pending(made, frame(25, 40)), true)
  })

  test('a field found showing its text has the page looked at before the first key', () => {
    const { policy: made } = policy()
    const entry = made.watchSecretEntry({ identity: web, secret: 'apiKey', field: 'fill-1' })
    assert.equal(made.looksWanted(web), false)
    made.fieldFound(entry, text, 10)
    assert.equal(made.looksWanted(web), true)
  })

  test('a field read gone, then a look that finds another field holding the secret, withholds the capture in between', () => {
    const { policy: made } = policy()
    const entry = made.watchSecretEntry({ identity: web, secret: 'apiKey', field: 'fill-1' })
    made.fieldFound(entry, text, 10)
    made.endSecretEntry(entry, { fact: { kind: 'unread', reason: 'none' }, input: 'sent' })
    made.pageLooked(web, look('clear', 15, 18))
    made.fieldRead(entry, read('shows', 20, 25))
    // The page took the step off: the field is out of its document and its stretch ends.
    made.fieldRead(entry, read('gone', 100, 110))
    made.pageLooked(web, look('clear', 120, 125))
    // The page put a new field back with the secret between this look and the next, and a frame came then.
    assert.equal(pending(made, frame(130, 140)), true, 'the read of the gone field confirms nothing of another field')
    made.fieldRead(entry, read('gone', 150, 155))
    assert.equal(pending(made, frame(130, 140)), true)
    made.pageLooked(web, holds('apiKey', 160, 170))
    assert.equal(kept(made, frame(130, 140)), false, 'withheld from the look before the one that found the field')
  })
})

describe('a field whose document went to one that does not paint', () => {
  function left(): ReturnType<typeof policy> & { endedUs: number } {
    const made = policy()
    made.at(0)
    const entry = made.policy.watchSecretEntry({ identity: web, secret: 'apiKey', field: 'fill-1' })
    made.policy.fieldFound(entry, text, 10)
    made.policy.endSecretEntry(entry, { fact: { kind: 'unread', reason: 'none' }, input: 'sent' })
    made.policy.fieldRead(entry, read('shows', 20, 30))
    made.policy.fieldRead(entry, read('ended', 1000, 1010))
    return { ...made, endedUs: 1010 }
  }
  const limitUs = unpaintedLimitMs * 1000

  test('stays withheld until the limit, then a look that finds no field holding the secret ends it', () => {
    const { policy: made, endedUs } = left()
    made.pageLooked(web, look('clear', endedUs + limitUs - 100, endedUs + limitUs - 90, false))
    assert.equal(made.stretches()[0]?.untilUs, undefined, 'before the limit the old document may still be on screen')
    made.pageLooked(web, look('clear', endedUs + limitUs, endedUs + limitUs + 10, false))
    assert.deepEqual(made.stretches().map((stretch) => [stretch.untilUs, stretch.endedBy]), [[endedUs + limitUs + 10, 'field_gone']])
  })

  test('a look that finds a field holding the secret after the limit keeps it withheld', () => {
    const { policy: made, endedUs } = left()
    made.pageLooked(web, holds('apiKey', endedUs + limitUs + 5, endedUs + limitUs + 10))
    assert.equal(made.stretches()[0]?.untilUs, undefined)
    assert.equal(made.stretches().length, 2, "the field the browser put back opens the page's own stretch")
  })

  test('a failure picture waits for the limit and a look, and is taken then', async () => {
    const { policy: made, at, endedUs } = left()
    at(endedUs + 50)
    const asked = made.awaitClear({ identity: web, use: 'failure', source: 'chromium' }, 10_000)
    at(endedUs + limitUs + 20)
    made.pageLooked(web, look('clear', endedUs + limitUs + 20, endedUs + limitUs + 30, false))
    made.pageLooked(web, look('clear', endedUs + limitUs + 40, endedUs + limitUs + 50, false))
    at(endedUs + limitUs + 35)
    const decision = await asked
    assert.equal(decision.capture, true, JSON.stringify(decision))
  })

  test('a failure picture is refused at once while the field itself still shows the secret', async () => {
    const { policy: made, at } = policy()
    at(0)
    const entry = made.watchSecretEntry({ identity: web, secret: 'apiKey', field: 'fill-1' })
    made.fieldFound(entry, text, 10)
    at(100)
    const started = performance.now()
    const decision = await made.awaitClear({ identity: web, use: 'failure', source: 'chromium' }, 10_000)
    assert.equal(decision.capture, false)
    assert.ok(performance.now() - started < 1000, 'no wait for a stretch no look can end')
  })
})

test('a field whose document went to one that has not rendered at all stays withheld past the limit', () => {
  const { policy: made } = policy()
  const entry = made.watchSecretEntry({ identity: web, secret: 'apiKey', field: 'fill-1' })
  made.fieldFound(entry, text, 10)
  made.endSecretEntry(entry, { fact: { kind: 'unread', reason: 'none' }, input: 'sent' })
  made.fieldRead(entry, read('ended', 1000, 1010))
  const laterUs = 1010 + unpaintedLimitMs * 1000 * 3
  made.pageLooked(web, look('clear', laterUs, laterUs + 10, false, false))
  assert.equal(made.stretches()[0]?.untilUs, undefined, 'a document held from rendering leaves the one before on screen')
  made.pageLooked(web, look('clear', laterUs + 100, laterUs + 110, false, true))
  assert.equal(made.stretches()[0]?.untilUs, laterUs + 110)
})

test('a capture withheld for a field put back and for a document not yet painted names the field', () => {
  const { policy: made, at } = policy()
  const entry = made.watchSecretEntry({ identity: web, secret: 'apiKey', field: 'fill-1' })
  made.fieldFound(entry, text, 10)
  made.endSecretEntry(entry, { fact: { kind: 'unread', reason: 'none' }, input: 'sent' })
  made.fieldRead(entry, read('ended', 100, 110))
  made.pageLooked(web, holds('apiKey', 120, 130))
  at(200)
  const decision = made.decide({ identity: web, use: 'failure', source: 'chromium' })
  assert.match(decision.capture ? '' : decision.message, /a field of the page that shows its text holds the secret "apiKey"/)
})

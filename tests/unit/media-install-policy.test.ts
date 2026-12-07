import type { CaptureStats, CapturedFrame, FrameSource, StartCapture } from '../../src/media/capture.ts'
import type { AppPixelRules, FieldFact, FieldRead, PageLook, PixelPolicyRecord, PixelRequest, PixelUse } from '../../src/media/policy.ts'
import type { RecordIdentity } from '../../src/protocol/identity.ts'
import assert from 'node:assert/strict'
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { CaptureSuspension } from '../../src/media/capture.ts'
import { appPixelRules, appPixelRulesSchema, defaultAppPixelRules, fieldMasking, PixelCapturePolicy, refusedNow, unpaintedLimitMs } from '../../src/media/policy.ts'
import { parse } from '../../src/protocol/schema.ts'
import { PolicedSource } from '../../src/runner/policed-source.ts'
import { RunMedia } from '../../src/runner/run-media.ts'
import { tempProject } from '../support/project.ts'
import { newRunFolder } from '../support/run-harness.ts'
import { endedPid } from './native-fake-tools.ts'
import { fakeMediaStarter, recordProject } from './runner-recording-fakes.ts'

describe('media discovery bounds and cancellation', () => {
  test('runner shutdown cancels media discovery in progress and starts no process', async () => {
    const entered = Promise.withResolvers<void>()
    let cancelled = false
    let starts = 0
    let fallback: ReturnType<typeof setTimeout> | undefined
    const media = new RunMedia({
      location: (signal?: AbortSignal) => new Promise((resolve) => {
        entered.resolve()
        const stop = (): void => {
          cancelled = true
          clearTimeout(fallback)
          resolve('Discovery was stopped.')
        }
        signal?.addEventListener('abort', stop, { once: true })
        fallback = setTimeout(() => {
          signal?.removeEventListener('abort', stop)
          resolve('Discovery was not cancelled.')
        }, 100)
      }),
      start: () => {
        starts++
        return Promise.reject(new Error('no process may start'))
      },
      emit: () => undefined,
      timeouts: { start: 1000, close: 100, leftovers: 100 },
      runFolder: newRunFolder(),
    })
    const acquired = media.acquire()
    await entered.promise
    try {
      assert.equal(await media.close(), undefined)
      assert.equal(cancelled, true)
      assert.ok(!(await acquired).ok)
      assert.equal(starts, 0)
    } finally {
      clearTimeout(fallback)
    }
  })

  test('a run interruption cancels its in-progress discovery before a media process or capture starts', async () => {
    const root = tempProject({
      'retest.config.ts': `import {chromium,defineConfig} from '@rehearsal-labs/retest';export default defineConfig({apps:{web:chromium({baseUrl:'http://127.0.0.1:4173',executablePath:'/fake/chrome'})},recording:{record:true}})`,
      'tests/one.retest.ts': `import {test} from '@rehearsal-labs/retest';test('one',async({page})=>{await page.goto('/')})`,
    })
    const controller = new AbortController()
    const fake = fakeMediaStarter()
    let cancelled = false
    let fallback: ReturnType<typeof setTimeout> | undefined
    try {
      const run = await recordProject(root, {
        files: ['tests/one.retest.ts'],
        signal: controller.signal,
        startMedia: fake.start,
        discoverMedia: (_given, _env, _timeoutMs, signal) => new Promise((resolve) => {
          const stop = (): void => {
            cancelled = true
            clearTimeout(fallback)
            resolve('Discovery was stopped.')
          }
          signal?.addEventListener('abort', stop, { once: true })
          fallback = setTimeout(() => {
            signal?.removeEventListener('abort', stop)
            resolve('Discovery was not cancelled.')
          }, 100)
          controller.abort('SIGINT')
        }),
      })
      assert.equal(cancelled, true)
      assert.equal(run.result.exitCode, 130)
      assert.equal(fake.started.length, 0)
      assert.equal(run.browsers.flatMap((browser) => browser.framed.flatMap((page) => page.sources)).length, 0)
      assert.equal(run.result.files[0]?.tests[0]?.recordings?.[0]?.status, 'unavailable')
    } finally {
      clearTimeout(fallback)
    }
  })
})

describe('media leftover sweeps', () => {
  test('a media sweep reports an unmarked live owner and leaves its run and outputs alone', async () => {
    const root = tempProject({ 'retest.config.ts': `import { chromium, defineConfig } from '@rehearsal-labs/retest'; export default defineConfig({apps:{web:chromium({baseUrl:'http://127.0.0.1:4173',executablePath:'/fake/chrome'})},recording:{record:true}})`, 'tests/one.retest.ts': `import { expect,test } from '@rehearsal-labs/retest'; test('one', async({page})=>{await page.goto('/');await expect(page.getByTestId('save-task')).toBeVisible()})` })
    const previous = await recordProject(root, { files: ['tests/one.retest.ts'], startMedia: fakeMediaStarter().start })
    const current = newRunFolder()
    const old = join(dirname(current), 'legacy')
    renameSync(previous.folder, old)
    rmSync(join(old, 'result.json'))
    const original = previous.events.map((event) => JSON.stringify(event.type === 'media.started' ? { ...event, media: { ...event.media, owner: { pid: process.pid, startedAt: 'Thu Jan 1 00:00:00 1970' } } } : event)).join('\n') + '\n'
    writeFileSync(join(old, 'events.jsonl'), original)
    const fake = fakeMediaStarter()
    const run = await recordProject(root, { files: ['tests/one.retest.ts'], startMedia: fake.start, folder: current })
    assert.deepEqual(fake.started[0]?.leftoverRequests, [])
    const notes = run.events.filter((event) => event.type === 'media.leftovers')
    assert.equal(notes.length, 1)
    assert.match(JSON.stringify(notes), /cannot confirm.*time zone/)
    assert.ok(notes.some((note) => note.type === 'media.leftovers' && note.problem?.includes(`Remove ${join(old, 'events.jsonl')} once no runner is running.`) === true))
    assert.equal(readFileSync(join(old, 'events.jsonl'), 'utf8'), original)
    const pid = await endedPid()
    writeFileSync(join(old, 'events.jsonl'), previous.events.map((event) => JSON.stringify(event.type === 'media.started' ? { ...event, media: { ...event.media, owner: { pid, startedAt: 'Thu Jan 1 00:00:00 1970' } } } : event)).join('\n') + '\n')
    const recovered = fakeMediaStarter({ leftovers: (output) => ({ type: 'leftovers', requestId: 'l', status: 'ok', output, files: [{ path: `${output}.mp4.partial`, kind: 'video_partial', byteLength: 512 }], removed: true, skipped: [] }) })
    const swept = Promise.withResolvers<void>()
    const next = await recordProject(root, {
      files: ['tests/one.retest.ts'],
      startMedia: recovered.start,
      folder: join(dirname(current), 'after-absence'),
      onEvent: (event) => {
        if (event.type === 'media.leftovers' && event.status === 'ok') swept.resolve()
      },
      fake: {
        holdAnswer: async (command) => {
          if (command.kind !== 'goto') return
          const bound = setTimeout(() => swept.reject(new Error('the absent legacy owner never produced a leftover observation')), 1000)
          try {
            await swept.promise
          } finally {
            clearTimeout(bound)
          }
        },
      },
    })
    const recording = previous.events.find((event) => event.type === 'recording.started')
    assert.ok(recording?.type === 'recording.started')
    assert.deepEqual(recovered.started[0]?.leftoverRequests, [{ output: join(old, recording.path.replace(/\.mp4$/, '')), remove: true }])
    assert.equal(next.result.files[0]?.tests[0]?.status, 'passed')
    assert.equal(next.events.filter((event) => event.type === 'media.leftovers' && event.status === 'ok').length, 1)
  })
})

describe('pixel capture policy rules', () => {
  const web: RecordIdentity = { testId: 'tests/login.retest.ts > signs in', attemptId: 'k3v9q0x2mb', app: 'web', sessionId: 'k3v9q0x2mb:web' }
  const desk: RecordIdentity = { testId: 'tests/login.retest.ts > signs in', attemptId: 'k3v9q0x2mb', app: 'desk', sessionId: 'k3v9q0x2mb:desk' }
  const otherTest: RecordIdentity = { testId: 'tests/other.retest.ts > runs', attemptId: 'p8n2c4d6fh', app: 'web', sessionId: 'p8n2c4d6fh:web' }
  const textField: FieldFact = { kind: 'web', engine: 'chromium', element: 'input', inputType: 'text' }
  const passwordField: FieldFact = { kind: 'web', engine: 'chromium', element: 'input', inputType: 'password' }

  /** A policy on a clock the test moves, with every record it made. */
  function policy(rules: Record<string, AppPixelRules> = {}): { policy: PixelCapturePolicy; records: PixelPolicyRecord[]; at: (us: number) => void } {
    let now = 0
    const records: PixelPolicyRecord[] = []
    const made = new PixelCapturePolicy({ rules: (app) => rules[app] ?? defaultAppPixelRules, clock: () => now, record: (record) => records.push(record) })
    return { policy: made, records, at: (us) => { now = us } }
  }

  describe('what the config allows', () => {
    test('both are allowed unless the config says never', () => {
      assert.deepEqual(defaultAppPixelRules, { screenshots: 'allowed', recordings: 'allowed' })
      assert.deepEqual(appPixelRules(undefined), defaultAppPixelRules)
      assert.deepEqual(appPixelRules({ recordings: 'never' }), { screenshots: 'allowed', recordings: 'never' })
      assert.equal(parse(appPixelRulesSchema, { screenshots: 'never' }).ok, true)
      assert.equal(parse(appPixelRulesSchema, { screenshots: 'blurred' }).ok, false)
      assert.equal(parse(appPixelRulesSchema, { videos: 'never' }).ok, false)
    })

    test('screenshots: never withholds failure, AI check and agent screenshots; recordings: never withholds saved and live frames', () => {
      const { policy: rules } = policy({ web: { screenshots: 'never', recordings: 'allowed' }, desk: { screenshots: 'allowed', recordings: 'never' } })
      const decide = (identity: RecordIdentity, use: PixelUse): string => {
        const decision = rules.decide({ identity, use, source: 'chromium' })
        return decision.capture ? 'capture' : decision.withheld
      }
      assert.deepEqual((['failure', 'evaluation', 'agent', 'recording', 'live'] as const).map((use) => decide(web, use)), ['app_rules', 'app_rules', 'app_rules', 'capture', 'capture'])
      assert.deepEqual((['failure', 'evaluation', 'agent', 'recording', 'live'] as const).map((use) => decide(desk, use)), ['capture', 'capture', 'capture', 'app_rules', 'app_rules'])
      const decision = rules.decide({ identity: web, use: 'failure', source: 'chromium' })
      assert.equal(decision.capture ? '' : decision.message, 'The config does not allow screenshots of web, so Retest took none.')
    })
  })

  describe('which fields mask a secret', () => {
    test('only a desktop browser password input and a macOS secure field mask every character', () => {
      const cases: [FieldFact, boolean, string?][] = [
        [passwordField, true],
        [{ kind: 'web', engine: 'firefox', element: 'input', inputType: 'password' }, true],
        [{ kind: 'web', engine: 'webkit', element: 'input', inputType: 'PASSWORD' }, true],
        [{ kind: 'native', platform: 'macos', elementType: 'SecureTextField' }, true],
        [textField, false, 'text'],
        [{ kind: 'web', engine: 'chromium', element: 'input', inputType: 'email' }, false, 'text'],
        [{ kind: 'web', engine: 'chromium', element: 'input', inputType: 'password ' }, false, 'text'],
        [{ kind: 'web', engine: 'firefox', element: 'textarea' }, false, 'text'],
        [{ kind: 'web', engine: 'webkit', element: 'editable' }, false, 'text'],
        [{ kind: 'web', engine: 'chromium', element: 'other' }, false, 'text'],
        [{ kind: 'native', platform: 'ios', elementType: 'SecureTextField' }, false, 'typed_characters'],
        [{ kind: 'native', platform: 'macos', elementType: 'TextField' }, false, 'text'],
        [{ kind: 'native', platform: 'ios', elementType: 'TextField' }, false, 'text'],
        [{ kind: 'unread', reason: 'the page did not answer' }, false, 'unknown'],
      ]
      for (const [fact, masks, shows] of cases) {
        const masking = fieldMasking(fact)
        assert.equal(masking.masks, masks, JSON.stringify(fact))
        if (!masking.masks) assert.equal(masking.shows, shows, JSON.stringify(fact))
      }
    })
  })

  describe('a secret typed into a field that shows its text', () => {
    test('capture of that session is withheld from just before the first key until the field is gone, and the stretch is recorded', () => {
      const { policy: rules, records, at } = policy()
      at(1000)
      assert.equal(rules.decide({ identity: web, use: 'recording', source: 'chromium' }).capture, true)
      const entry = rules.beginSecretEntry({ identity: web, secret: 'password', field: 'node-41', fact: textField })
      assert.equal(entry.masked, false)
      at(1500)
      const now = rules.decide({ identity: web, use: 'failure', source: 'chromium' })
      assert.equal(now.capture ? '' : now.withheld, 'secret_entry')
      assert.equal(now.capture ? '' : now.message, 'Retest withheld this capture of web by policy: the secret "password" was typed into a field that shows its text, and the field had not been seen to stop showing it.')
      rules.endSecretEntry(entry, { fact: textField, input: 'sent' })
      at(2000)
      assert.equal(rules.decide({ identity: web, use: 'live', source: 'chromium' }).capture, false, 'still withheld once the keys are in: the field shows the secret')
      rules.fieldChanged(web, 'node-41', 'gone')
      at(2100)
      assert.equal(rules.decide({ identity: web, use: 'recording', source: 'chromium' }).capture, true)
      assert.deepEqual(records, [
        { testId: web.testId, attemptId: web.attemptId, session: 'web', sessionId: web.sessionId, type: 'capture.withheld', secret: 'password', cause: 'text', fromUs: 1000 },
        { testId: web.testId, attemptId: web.attemptId, session: 'web', sessionId: web.sessionId, type: 'capture.resumed', secret: 'password', endedBy: 'field_gone', fromUs: 1000, untilUs: 2000 },
      ])
      assert.deepEqual(rules.stretches(), [
        { testId: web.testId, attemptId: web.attemptId, app: 'web', sessionId: web.sessionId, secret: 'password', field: 'node-41', cause: 'text', fromUs: 1000, untilUs: 2000, endedBy: 'field_gone', withheld: { screenshots: 1, frames: 1 } },
      ])
    })

    test('a capture is kept only when the time it could have been taken does not touch the stretch', () => {
      const { policy: rules, at } = policy()
      at(1000)
      rules.beginSecretEntry({ identity: web, secret: 'password', field: 'node-41', fact: textField })
      at(2000)
      rules.fieldChanged(web, 'node-41', 'empty')
      at(5000)
      const kept = (earliestUs: number, arrivedUs: number): boolean => rules.decide({ identity: web, use: 'recording', source: 'chromium', span: { earliestUs, arrivedUs } }).capture
      assert.equal(kept(100, 999), true, 'arrived before the first key could go')
      assert.equal(kept(100, 1000), false, 'arrived at the moment the stretch began')
      assert.equal(kept(1200, 1300), false, 'taken inside the stretch')
      assert.equal(kept(1900, 2100), false, 'asked for before the field was seen empty, back after')
      assert.equal(kept(0, 4000), false, 'a screencast frame whose capture began before the stretch, though it arrived after')
      assert.equal(kept(2000, 2100), true, 'asked for at the moment the stretch ended')
      assert.equal(kept(3000, 3100), true, 'a screencast started again after the stretch')
      assert.equal(kept(4000, 3000), true, 'an earliest moment after the arrival is moved back to the arrival, which is after the stretch')
      assert.equal(kept(1500, 1200), false, 'and one moved back into the stretch is withheld')
    })

    test('another document ends no stretch whose field no read or look follows; the session ending ends every stretch of that session and no other', () => {
      const { policy: rules, records, at } = policy()
      at(10)
      rules.beginSecretEntry({ identity: web, secret: 'user', field: 'node-1', fact: textField })
      rules.beginSecretEntry({ identity: web, secret: 'password', field: 'node-2', fact: { kind: 'unread', reason: 'the page did not answer' } })
      rules.beginSecretEntry({ identity: otherTest, secret: 'password', field: 'node-1', fact: textField })
      at(20)
      rules.fieldChanged(web, 'node-1', 'masked')
      assert.equal(rules.decide({ identity: web, use: 'recording', source: 'chromium' }).capture, false, 'the field Retest could not read still holds it')
      at(30)
      rules.newDocument(web)
      assert.equal(rules.decide({ identity: web, use: 'recording', source: 'chromium' }).capture, false, 'the browser may put the field back, and nothing looks at this page')
      rules.pageLeft(web, 'session_ended')
      assert.equal(rules.decide({ identity: web, use: 'recording', source: 'chromium' }).capture, true)
      assert.equal(rules.decide({ identity: otherTest, use: 'recording', source: 'chromium' }).capture, false, 'another session keeps its own stretch')
      rules.pageLeft(otherTest, 'session_ended')
      assert.deepEqual(records.filter((record) => record.type === 'capture.resumed').map((record) => [record.sessionId, record.secret, record.type === 'capture.resumed' ? record.endedBy : '']), [
        ['k3v9q0x2mb:web', 'user', 'field_masked'],
        ['k3v9q0x2mb:web', 'password', 'session_ended'],
        ['p8n2c4d6fh:web', 'password', 'session_ended'],
      ])
      assert.deepEqual(rules.stretches().map((stretch) => stretch.cause), ['text', 'unknown', 'text'])
    })

    test('a fill that sent no key ends its stretch; one whose keys may have gone keeps it', () => {
      const { policy: rules, at } = policy()
      at(10)
      const notSent = rules.beginSecretEntry({ identity: web, secret: 'password', field: 'node-1', fact: textField })
      at(20)
      rules.endSecretEntry(notSent, { fact: textField, input: 'not_sent' })
      assert.equal(rules.decide({ identity: web, use: 'recording', source: 'chromium' }).capture, true)
      assert.equal(rules.stretches()[0]?.endedBy, 'nothing_typed')
      const unknown = rules.beginSecretEntry({ identity: web, secret: 'password', field: 'node-1', fact: textField })
      at(30)
      rules.endSecretEntry(unknown, { fact: textField, input: 'unknown' })
      rules.endSecretEntry(unknown, { fact: textField, input: 'not_sent' })
      assert.equal(rules.decide({ identity: web, use: 'recording', source: 'chromium' }).capture, false, 'a second end of the same fill changes nothing')
    })

    test('a native masking label without an owned field-type read remains withheld', () => {
      const { policy: rules } = policy()
      const phone: RecordIdentity = { ...web, app: 'phone', sessionId: 'k3v9q0x2mb:phone' }
      const ios = rules.beginSecretEntry({ identity: phone, secret: 'password', field: 'e1', fact: { kind: 'native', platform: 'ios', elementType: 'SecureTextField' } })
      assert.equal(ios.masked, false)
      const decision = rules.decide({ identity: phone, use: 'evaluation', source: 'simulator-display' })
      assert.equal(decision.capture ? '' : decision.message, 'Retest withheld this capture of phone by policy: the secret "password" was typed into a field that can show the characters typed, and the field had not been seen to stop showing it.')
    })

    test('a window cut from the shared display is withheld while any session of the run is withheld; a page capture of another session is not', () => {
      const { policy: rules, at } = policy()
      at(10)
      rules.beginSecretEntry({ identity: otherTest, secret: 'password', field: 'node-1', fact: textField })
      const crop = rules.decide({ identity: desk, use: 'failure', source: 'window-crop' })
      assert.equal(crop.capture ? '' : crop.message, 'Retest withheld this capture of desk by policy: the secret "password" was on screen in p8n2c4d6fh:web, and a Mac window capture waits while any session of the run has a secret on screen.')
      assert.equal(rules.decide({ identity: web, use: 'failure', source: 'chromium' }).capture, true)
      assert.equal(rules.decide({ identity: desk, use: 'failure', source: 'executor-screen' }).capture, true)
      at(20)
      rules.pageLeft(otherTest, 'session_ended')
      assert.equal(rules.decide({ identity: desk, use: 'failure', source: 'window-crop' }).capture, true)
    })
  })

  describe('a secret typed into a field that masks it', () => {
    test('capture goes on, and the record says a secret was typed into a masked field', () => {
      const { policy: rules, records, at } = policy()
      at(500)
      const entry = rules.beginSecretEntry({ identity: web, secret: 'password', field: 'node-7', fact: passwordField })
      assert.equal(entry.masked, true)
      assert.equal(rules.decide({ identity: web, use: 'recording', source: 'chromium' }).capture, true)
      rules.endSecretEntry(entry, { fact: passwordField, input: 'sent' })
      assert.equal(rules.decide({ identity: web, use: 'failure', source: 'chromium' }).capture, true)
      assert.deepEqual(records, [{ testId: web.testId, attemptId: web.attemptId, session: 'web', sessionId: web.sessionId, type: 'capture.masked_entry', secret: 'password', atUs: 500 }])
      assert.deepEqual(rules.stretches(), [])
    })

    test('a field that no longer masks once the keys are in is withheld from then, and the stretch names when the first key went', () => {
      const { policy: rules, records, at } = policy()
      at(500)
      const entry = rules.beginSecretEntry({ identity: web, secret: 'password', field: 'node-7', fact: passwordField })
      at(800)
      rules.endSecretEntry(entry, { fact: textField, input: 'sent' })
      assert.equal(rules.decide({ identity: web, use: 'recording', source: 'chromium' }).capture, false)
      assert.deepEqual(records.at(-1), { testId: web.testId, attemptId: web.attemptId, session: 'web', sessionId: web.sessionId, type: 'capture.withheld', secret: 'password', cause: 'unmasked_while_typed', fromUs: 800, exposedFromUs: 500 })
      const decision = rules.decide({ identity: web, use: 'failure', source: 'chromium' })
      assert.match(decision.capture ? '' : decision.message, /a field that stopped masking it/)
    })

    test('a masked field read as unreadable after the keys is withheld too, and a fill that sent nothing is not', () => {
      const { policy: rules, at } = policy()
      at(1)
      const unread = rules.beginSecretEntry({ identity: web, secret: 'password', field: 'node-7', fact: passwordField })
      rules.endSecretEntry(unread, { fact: { kind: 'unread', reason: 'the field was gone' }, input: 'sent' })
      assert.equal(rules.stretches().length, 1)
      const nothing = rules.beginSecretEntry({ identity: otherTest, secret: 'password', field: 'node-7', fact: passwordField })
      rules.endSecretEntry(nothing, { fact: textField, input: 'not_sent' })
      assert.equal(rules.decide({ identity: otherTest, use: 'recording', source: 'chromium' }).capture, true)
    })
  })

  describe('the policy refuses what it cannot place', () => {
    test("an identity whose session is not its attempt's and app's is refused", () => {
      const { policy: rules } = policy()
      const wrong: RecordIdentity = { ...web, sessionId: 'k3v9q0x2mb:phone' }
      assert.throws(() => rules.decide({ identity: wrong, use: 'failure', source: 'chromium' }), RangeError)
      assert.throws(() => rules.beginSecretEntry({ identity: wrong, secret: 'password', field: 'n', fact: textField }), RangeError)
      assert.throws(() => rules.newDocument(wrong), RangeError)
      assert.throws(() => rules.pageLooked(wrong, { state: 'clear', painted: true, rendered: true, sentUs: 1, answeredUs: 2 }), RangeError)
    })

    test('a stretch never ends before it began, whatever the clock reads', () => {
      const { policy: rules, at } = policy()
      at(1000)
      rules.beginSecretEntry({ identity: web, secret: 'password', field: 'n', fact: textField })
      at(400)
      rules.pageLeft(web, 'session_ended')
      assert.equal(rules.stretches()[0]?.untilUs, 1000)
    })

    test('a snapshot cannot change what the policy holds', () => {
      const { policy: rules, at } = policy()
      at(1)
      rules.beginSecretEntry({ identity: web, secret: 'password', field: 'n', fact: textField })
      const [stretch] = rules.stretches()
      assert.ok(stretch !== undefined && Object.isFrozen(stretch) && Object.isFrozen(stretch.withheld))
      rules.decide({ identity: web, use: 'failure', source: 'chromium' })
      assert.equal(stretch.withheld.screenshots, 0)
      assert.equal(rules.stretches()[0]?.withheld.screenshots, 1)
    })
  })
})

// Lane D7 (C-063, C-064): a fill whose driver reads its field. A password field's captures are kept once a read after
// them says it still masks; a field that shows its text is withheld until a read sees it empty, gone or masking; a
// change no read can see after the fact withholds the whole time since the read before.
describe('watched secret entry pixel policy', () => {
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

    function stream(): { source: FrameSource; send: (captured: CapturedFrame) => void } {
      let deliver: ((captured: CapturedFrame) => void) | undefined
      return {
        source: { name: 'chromium', identity: web, availability: () => ({ available: true, mode: 'screencast' }), start: async (capture) => { deliver = capture.deliver; return { ok: true, mode: 'screencast' } }, stop: async () => stats },
        send: (captured) => deliver?.(captured),
      }
    }

    const jpeg = (timestampUs: number): CapturedFrame => ({ identity: web, format: 'jpeg', bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), timestampUs })

    test('are handed on in order once a read confirms them, and withheld when the field showed its text', async () => {
      const { policy: made } = policy()
      const delivered: number[] = []
      const gaps: number[] = []
      const capture: StartCapture = { fps: 10, clock: () => 0, deliver: (captured) => delivered.push(captured.timestampUs), ended: () => undefined, gap: (gap) => gaps.push(gap.toUs), timeoutMs: 100 }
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
      const capture: StartCapture = { fps: 10, clock: () => 0, deliver: (captured) => delivered.push(captured.timestampUs), ended: () => undefined, timeoutMs: 100 }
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
})

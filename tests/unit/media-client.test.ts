import type { MediaReply } from '../../src/media/protocol.ts'
import type { MetadataProcessOptions } from '../../src/shared/metadata-process.ts'
import type { OwnedProcessIdentity, ProcessOwnershipSystem } from '../../src/shared/process-ownership.ts'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { captureEncoderOwnership, mediaOwnershipSystem, MediaProcess } from '../../src/media/client.ts'
import { hostVariable } from '../../src/media/host.ts'
import { MAX_REPLY_HEADER_BYTES, MAX_REPLY_PAYLOAD_BYTES, MEDIA_PROTOCOL_VERSION, MediaProtocolError, MediaVersionMismatch, ReplyReader } from '../../src/media/protocol.ts'
import { Deadline } from '../../src/protocol/deadline.ts'
import { OwnedProcessGroup } from '../../src/shared/process-ownership.ts'
import { tempProject } from '../support/project.ts'
import { unpinnedMedia } from '../support/unpinned-host.ts'
import { worker } from './media-client-fixtures.ts'
import { fakeMediaStarter, recordProject } from './runner-recording-fakes.ts'

async function startWorker(mode: string, options: { maxPendingBytes?: number; maxPendingRequests?: number } = {}): Promise<MediaProcess> {
  return MediaProcess.start({ executable: process.execPath, args: [join(import.meta.dirname, 'media-client-worker.ts'), mode], startTimeoutMs: 5000, ...options })
}

async function closeWorker(media: MediaProcess, timeoutMs = 50): Promise<void> {
  await media.close(timeoutMs).catch((error: Error) => {
    assert.match(error.message, /^Media protocol failed:/)
  })
  assert.throws(() => process.kill(media.pid, 0), /ESRCH/)
}

describe('media reply protocol reader', () => {
  // A reply as the process frames it: the header's and the payload's lengths, the header, the payload.
  function message(header: object, payload: Uint8Array = new Uint8Array()): Buffer {
    const json = Buffer.from(JSON.stringify(header), 'utf8')
    const prefix = Buffer.alloc(8)
    prefix.writeUInt32BE(json.byteLength, 0)
    prefix.writeUInt32BE(payload.byteLength, 4)
    return Buffer.concat([prefix, json, payload])
  }

  function live(byteLength: number, sequence = 1) {
    return { type: 'live', recordingId: 'r', frameId: `f${sequence}`, captureUs: 0, width: 1, height: 1, format: 'jpeg', sequence, skipped: 0, dropped: 0, byteLength }
  }

  function chunks(bytes: Buffer, size: number): Buffer[] {
    const parts: Buffer[] = []
    for (let offset = 0; offset < bytes.byteLength; offset += size) parts.push(bytes.subarray(offset, Math.min(offset + size, bytes.byteLength)))
    return parts
  }

  test('a reply split into single bytes is read whole, and two replies in one chunk are both read', () => {
    const reader = new ReplyReader()
    const payload = Uint8Array.of(0xff, 0xd8, 1, 2, 3)
    const replies: MediaReply[] = []
    for (const part of chunks(message(live(payload.byteLength), payload), 1)) replies.push(...reader.push(part))
    assert.equal(replies.length, 1)
    assert.equal(reader.pendingBytes, 0)
    const [first] = replies
    assert.ok(first?.type === 'live')
    assert.deepEqual([...first.bytes], [...payload])
    const both = reader.push(Buffer.concat([message({ type: 'bye', stopped: 0 }), message({ type: 'bye', stopped: 2 })]))
    assert.deepEqual(both, [{ type: 'bye', stopped: 0 }, { type: 'bye', stopped: 2 }])
  })

  test('a large reply arriving in pipe-sized chunks is copied once, not once per chunk', (t) => {
    const payloadBytes = 48 * 1024 * 1024
    const whole = message(live(payloadBytes), new Uint8Array(payloadBytes).fill(7))
    const parts = chunks(whole, 64 * 1024)
    const joins = t.mock.method(Buffer, 'concat')
    const reader = new ReplyReader()
    const replies = parts.flatMap((part) => reader.push(part))
    // A join that threw has no result; the reply would then be missing and the test fails below.
    const copied = joins.mock.calls.reduce((total, call) => total + (call.result?.byteLength ?? 0), 0)
    joins.mock.restore()
    assert.equal(replies.length, 1)
    const [reply] = replies
    assert.ok(reply?.type === 'live')
    assert.equal(reply.bytes.byteLength, payloadBytes)
    assert.equal(reply.bytes[payloadBytes - 1], 7)
    // Joining on every chunk copied about 18 GB for this reply.
    assert.ok(copied <= 2 * whole.byteLength, `the reader copied ${copied} bytes for a reply of ${whole.byteLength}`)
  })

  test('a reply payload holds no view into the chunk it arrived in', () => {
    const reader = new ReplyReader()
    const payload = Uint8Array.of(9, 9, 9)
    const chunk = message(live(payload.byteLength), payload)
    const [reply] = reader.push(chunk)
    chunk.fill(0)
    assert.ok(reply?.type === 'live')
    assert.deepEqual([...reply.bytes], [9, 9, 9])
  })

  test('lengths past the limits, a payload on a reply that carries none and an image shorter than its header says are refused', () => {
    const tooLong = Buffer.alloc(8)
    tooLong.writeUInt32BE(MAX_REPLY_HEADER_BYTES + 1, 0)
    assert.throws(() => new ReplyReader().push(tooLong), MediaProtocolError)
    const tooLarge = Buffer.alloc(8)
    tooLarge.writeUInt32BE(2, 0)
    tooLarge.writeUInt32BE(MAX_REPLY_PAYLOAD_BYTES + 1, 4)
    assert.throws(() => new ReplyReader().push(tooLarge), MediaProtocolError)
    assert.throws(() => new ReplyReader().push(message({ type: 'bye', stopped: 0 }, Uint8Array.of(1))), /carried 1 payload bytes/)
    assert.throws(() => new ReplyReader().push(message(live(4), Uint8Array.of(1, 2))), /names 4 bytes; 2 came/)
  })

  test('a greeting of another protocol version names it and is not otherwise trusted', () => {
    const greeting = { type: 'hello', protocol: MEDIA_PROTOCOL_VERSION + 1, version: `9.9.9${'x'.repeat(100)}`, target: 'macos-aarch64' }
    assert.throws(
      () => new ReplyReader().push(message(greeting)),
      (error: unknown) => error instanceof MediaVersionMismatch && error.protocol === MEDIA_PROTOCOL_VERSION + 1 && error.binaryVersion?.length === 64,
    )
  })

  test('sequence gap-omission and bye reply-loss markers survive protocol parsing and require counts', () => {
    const header = { type: 'frames', requestId: 'q1', recordingId: 'r', status: 'ok', recording: 'ended', fromUs: 2_000_000, toUs: 2_300_000, inInterval: 0, available: 0, frames: [], omitted: { byCount: 0, byBytes: 0, undecodable: 0 }, stretches: [], stretchesFound: 0, captureGapsOmitted: 1 }
    const [sequence] = new ReplyReader().push(message(header))
    assert.ok(sequence?.type === 'frames')
    assert.equal(sequence.captureGapsOmitted, 1)
    const [bye] = new ReplyReader().push(message({ type: 'bye', stopped: 0, repliesDropped: 5 }))
    assert.deepEqual(bye, { type: 'bye', stopped: 0, repliesDropped: 5 })
    assert.throws(() => new ReplyReader().push(message({ ...header, captureGapsOmitted: -1 })), MediaProtocolError)
    assert.throws(() => new ReplyReader().push(message({ type: 'bye', stopped: 0, repliesDropped: 1.5 })), MediaProtocolError)
  })

  test('a poisoned reader retains no rejected prefix or subsequent input', () => {
    const reader = new ReplyReader()
    const prefix = Buffer.alloc(8)
    prefix.writeUInt32BE(MAX_REPLY_HEADER_BYTES + 1)
    assert.throws(() => reader.push(prefix), MediaProtocolError)
    assert.equal(reader.pendingBytes, 0)
    for (let index = 0; index < 32; index++) {
      assert.throws(() => reader.push(Buffer.alloc(64 * 1024)), MediaProtocolError)
      assert.equal(reader.pendingBytes, 0)
    }
  })

  test('EOF with a partial prefix, header or payload is a protocol failure', () => {
    const whole = message(live(4), Buffer.alloc(4))
    for (const length of [3, 9, whole.length - 1]) {
      const reader = new ReplyReader()
      reader.push(whole.subarray(0, length))
      assert.throws(() => reader.end(), /truncated|incomplete/i)
      assert.equal(reader.pendingBytes, 0)
    }
    const reader = new ReplyReader()
    reader.push(message({ type: 'bye', stopped: 0 }))
    assert.doesNotThrow(() => reader.end())
  })
})

describe('media client EOF, binding, and backpressure bounds', () => {
  const start = { recordingId: 'requested-recording', identity: { runId: 'run', attemptId: 'attempt', testId: 'test', app: 'web', sessionId: 'session' }, output: '/requested/video', width: 8, height: 8, fps: 10, deadlineMs: 1000 }

  for (const mode of ['truncated-prefix', 'truncated-header']) {
    test(`a clean child exit with ${mode} stdout rejects close as protocol failure`, async (t) => {
      const media = await worker(t, mode)
      await assert.rejects(media.close(500), /truncated|incomplete/i)
    })
  }

  test('mismatched started and ended replies fail as protocol failures rather than foreign evidence', async () => {
    const modes = ['ended-identity', 'ended-path', 'ended-id', 'started-identity', 'started-path', 'started-id']
    await Promise.all(modes.map(async (mode) => {
      const media = await startWorker(mode)
      try {
        await assert.rejects(media.record(start, 2000), /media protocol|identity|path|never (asked|started)/i, mode)
      } finally {
        await closeWorker(media, 50)
      }
    }))
  })

  test('a frames reply for another recording fails the requested job', async () => {
    const media = await startWorker('frames-id')
    try {
      await assert.rejects(media.frames(start.recordingId, { fromUs: 1, toUs: 2, maxFrames: 1, maxWidth: 8, maxHeight: 8 }, 2000), /recording|protocol/i)
    } finally {
      await closeWorker(media, 50)
    }
  })

  test("the hostile ended reply cannot attach another attempt's existing video inside the same run folder", async (t) => {
    const folder = await mkdtemp(join(tmpdir(), 'retest-hostile-ended-'))
    t.after(() => rm(folder, { recursive: true, force: true }))
    await writeFile(join(folder, 'foreign.mp4'), 'foreign nonempty video')
    const media = await startWorker('ended-hostile')
    try {
      await assert.rejects(media.record({ ...start, output: join(folder, 'requested') }, 2000), /requested identity|requested output/)
    } finally {
      await closeWorker(media, 50)
    }
  })

  test("a hostile ended reply leaves the runner's passed test intact with unavailable recording evidence", { skip: unpinnedMedia }, async (t) => {
    const root = tempProject({ 'retest.config.ts': `import {chromium,defineConfig} from '@rehearsal-labs/retest';export default defineConfig({apps:{web:chromium({baseUrl:'http://127.0.0.1:4173',executablePath:'/fake/chrome'})},recording:{record:true}})`, 'tests/one.retest.ts': `import {test,expect} from '@rehearsal-labs/retest';test('one',async({page})=>{await page.goto('/');await expect(page.getByTestId('save-task')).toBeVisible()})` })
    const run = await recordProject(root, { files: ['tests/one.retest.ts'], startMedia: () => worker(t, 'running-hostile') })
    const result = run.result.files[0]?.tests[0]
    assert.equal(result?.status, 'passed')
    assert.equal(result?.recordings?.[0]?.status, 'unavailable')
    assert.equal(result?.recordings?.[0]?.path, undefined)
    assert.match(result?.recordings?.[0]?.gaps.map((gap) => gap.message).join(' ') ?? '', /requested identity/)
  })

  test('concurrent thumbnails to a stopped consumer obey the byte bound and name refusals', async () => {
    const limit = 2 * 1024 * 1024
    const media = await startWorker('stopped', { maxPendingBytes: limit })
    try {
      const jobs = Array.from({ length: 16 }, (_, index) => media.thumbnail({ output: `/fixture/thumb-${index}`, maxWidth: 8, maxHeight: 8, format: 'png' }, { format: 'png', bytes: Buffer.alloc(1024 * 1024) }, 30).then(() => assert.fail('stopped consumer answered'), (error: Error) => error.message))
      // These calls are concurrent, before drain or any request timeout can release admission.
      assert.ok(media.traffic.imageBytes <= limit, `admitted ${media.traffic.imageBytes} image bytes to a stopped consumer`)
      const errors = await Promise.all(jobs)
      assert.ok(errors.some((error) => /thumbnail.*(byte limit|drain|pending)/i.test(error)), errors.join('\n'))
    } finally {
      await closeWorker(media, 50)
    }
  })

  test('pending requests of every kind have a count cap', async () => {
    const kinds = ['ready', 'start', 'frames', 'leftovers', 'release', 'watch'] as const
    await Promise.all(kinds.map(async (kind) => {
      const media = await startWorker('stopped', { maxPendingRequests: 2 })
      try {
        const request = (index: number): Promise<unknown> => {
          if (kind === 'ready') return media.ready(30)
          if (kind === 'start') return media.record({ recordingId: `r${index}`, identity: { runId: 'run', attemptId: 'attempt', testId: 'test', app: 'web', sessionId: 'session' }, output: `/fixture/r${index}`, width: 8, height: 8, fps: 10, deadlineMs: 1000 }, 30)
          if (kind === 'frames') return media.frames(`r${index}`, { fromUs: 0, toUs: 1, maxFrames: 1, maxWidth: 8, maxHeight: 8 }, 30)
          if (kind === 'leftovers') return media.leftovers(`/fixture/r${index}`, { remove: false }, 30)
          if (kind === 'release') return media.release(`r${index}`, 30)
          return media.watch(`r${index}`, { maxWidth: 8, maxHeight: 8, maxFps: 1 }, () => undefined, 30)
        }
        const first = request(1).catch(() => undefined)
        const second = request(2).catch(() => undefined)
        await assert.rejects(request(3), /pending request limit/i, kind)
        await Promise.all([first, second])
      } finally {
        await closeWorker(media, 50)
      }
    }))
  })

  test('timed-out starts remain bounded while their replies are abandoned', async () => {
    const media = await startWorker('stopped', { maxPendingRequests: 2 })
    try {
      for (let index = 0; index < 2; index++) {
        await assert.rejects(media.record({ recordingId: `r${index}`, identity: { runId: 'run', attemptId: 'attempt', testId: 'test', app: 'web', sessionId: 'session' }, output: `/fixture/r${index}`, width: 8, height: 8, fps: 10, deadlineMs: 1000 }, 5), /did not answer/)
      }
      await assert.rejects(media.record({ recordingId: 'refused', identity: { runId: 'run', attemptId: 'attempt', testId: 'test', app: 'web', sessionId: 'session' }, output: '/fixture/refused', width: 8, height: 8, fps: 10, deadlineMs: 1000 }, 30), /pending request limit/i)
    } finally {
      await closeWorker(media, 50)
    }
  })
})

describe('media process environment isolation', () => {
  test('an explicit media environment excludes a synthetic parent judge variable in the actual child', async (t) => {
    const folder = await mkdtemp(join(tmpdir(), 'retest-media-env-'))
    t.after(() => rm(folder, { recursive: true, force: true }))
    const name = 'RETEST_SYNTHETIC_MEDIA_JUDGE_KEY'
    const previous = process.env[name]
    process.env[name] = 'synthetic-fixture-value'
    t.after(() => {
      if (previous === undefined) delete process.env[name]
      else process.env[name] = previous
    })
    // Node runs the stand-in, so the child is a real process on every platform, Windows included.
    const script = join(folder, 'media.mjs')
    const marker = join(folder, 'environment.json')
    await writeFile(script, `import {writeFileSync} from 'node:fs';
writeFileSync(${JSON.stringify(marker)}, JSON.stringify({judgePresent:Object.hasOwn(process.env,${JSON.stringify(name)}), path:process.env.PATH}));
function send(value){const head=Buffer.from(JSON.stringify(value));const prefix=Buffer.alloc(8);prefix.writeUInt32BE(head.length);process.stdout.write(Buffer.concat([prefix,head]));}
send({type:'hello',protocol:2,version:'0.1.0',build:{target:'aarch64-apple-darwin',profile:'release'},ffmpeg:'/fake/ffmpeg',encoder:{state:'probing'}});
process.stdin.once('data',()=>{send({type:'bye',stopped:0});process.stdin.pause();});
process.stdin.resume();\n`)
    const options = { executable: process.execPath, args: [script], startTimeoutMs: 5000, env: { PATH: '/usr/bin:/bin' } }
    const media = await MediaProcess.start(options)
    try {
      assert.deepEqual(JSON.parse(await readFile(marker, 'utf8')), { judgePresent: false, path: '/usr/bin:/bin' })
    } finally {
      const closed = await media.close(5000)
      assert.equal(closed.forced, false)
      assert.equal(closed.code, 0)
    }
  })

  test('the recording runner carries its judge exclusion into media startup', async (t) => {
    const name = 'RETEST_SYNTHETIC_MEDIA_JUDGE_KEY'
    const previous = process.env[name]
    process.env[name] = 'synthetic-fixture-value'
    t.after(() => {
      if (previous === undefined) delete process.env[name]
      else process.env[name] = previous
    })
    const root = tempProject({
      'retest.config.ts': `import {chromium,defineConfig,env} from '@rehearsal-labs/retest';export default defineConfig({apps:{web:chromium({baseUrl:'http://127.0.0.1:4173',executablePath:'/fake/chrome'})},recording:{record:true},evaluation:{judges:{review:{adapter:${JSON.stringify(join(process.cwd(), 'tests/support/fake-evaluator.ts'))},accepts:['text'],credentials:{apiKey:env('${name}')}}}}})`,
      'tests/one.retest.ts': `import {expect,test} from '@rehearsal-labs/retest';test('one',async({page})=>{await page.goto('/');await expect(page.getByTestId('save-task')).toBeVisible()})`,
    })
    const fake = fakeMediaStarter()
    let environment: Readonly<Record<string, string | undefined>> | undefined
    const run = await recordProject(root, {
      files: ['tests/one.retest.ts'],
      startMedia: async (location, timeoutMs, env) => {
        environment = env
        return fake.start(location, timeoutMs)
      },
    })
    assert.equal(run.result.files[0]?.tests[0]?.status, 'passed')
    assert.ok(environment, 'media startup must receive an explicit environment')
    assert.equal(Object.hasOwn(environment, name), false)
    assert.equal(hostVariable(environment, 'PATH'), process.env['PATH'])
  })
})

describe('media process ownership and cleanup', () => {
  /** A host snapshot and signal recorder. No system process is read or signaled by these tests. */
  class OwnershipHost implements ProcessOwnershipSystem {
    processes: OwnedProcessIdentity[]
    readonly signals: { pid: number; signal: NodeJS.Signals }[] = []
    unreadable = false

    constructor(processes: OwnedProcessIdentity[]) {
      this.processes = processes
    }

    read(): OwnedProcessIdentity[] {
      if (this.unreadable) throw new Error('The process table could not be read.')
      return this.processes.map((entry) => ({ ...entry }))
    }

    signal(pid: number, signal: NodeJS.Signals | 0): void {
      const present = this.processes.some((entry) => (pid < 0 ? entry.groupId === -pid : entry.pid === pid))
      if (!present) throw Object.assign(new Error('The process is gone.'), { code: 'ESRCH' })
      if (signal === 0) return
      assert.ok(pid > 0, 'cleanup must signal a verified pid, never a numeric group')
      this.signals.push({ pid, signal })
      if (signal === 'SIGKILL') this.processes = this.processes.filter((entry) => entry.pid !== pid)
    }
  }

  function ownedProcess(pid: number, parentPid: number, groupId: number, command: string): OwnedProcessIdentity {
    return { pid, parentPid, groupId, command, startedAt: `start-${pid}` }
  }

  function encoderHost(): OwnershipHost {
    return new OwnershipHost([
      ownedProcess(100, 50, 100, '/usr/bin/time retest-media'),
      ownedProcess(101, 100, 100, 'retest-media'),
      ownedProcess(200, 101, 200, 'ffmpeg output.partial'),
      ownedProcess(201, 200, 200, 'encoder-helper'),
    ])
  }

  describe('media cleanup uses recorded launch ownership', () => {
    test('a confirmed zombie is ended even when ps changes its displayed command, and receives no signal', () => {
      const proc = ownedProcess(100, 50, 100, 'retest-media')
      const host = new OwnershipHost([proc])
      const ownedWorker = new OwnedProcessGroup(100, 50, host)
      assert.deepEqual(ownedWorker.capture(), [])
      host.processes = [
        { ...proc, command: '(retest-media)', state: 'Z' },
        { ...ownedProcess(101, 1, 100, '(unrecorded-child)'), state: 'Z' },
      ]
      assert.deepEqual(ownedWorker.capture(), [])
      assert.deepEqual(ownedWorker.signal('SIGKILL'), [])
      assert.deepEqual(host.signals, [])
      host.unreadable = true
      assert.equal(ownedWorker.remains(), true, 'an unanswered reading still cannot prove completion')
      host.unreadable = false
      assert.equal(ownedWorker.remains(), false)
    })

    test('an encoder under a wrapped worker is recorded before worker death, including its verified helper', () => {
      const host = encoderHost()
      const ownedWorker = new OwnedProcessGroup(100, 50, host)
      assert.deepEqual(ownedWorker.capture(), [])
      const ownership = captureEncoderOwnership(ownedWorker, 200)
      assert.deepEqual(ownership.problems, [])
      assert.ok(ownership.owner !== undefined)
      host.processes = host.processes.filter((entry) => entry.pid !== 100 && entry.pid !== 101).map((entry) => (entry.pid === 200 ? { ...entry, parentPid: 1 } : entry))
      assert.deepEqual(ownership.owner.signal('SIGKILL'), [])
      assert.deepEqual(host.signals, [{ pid: 201, signal: 'SIGKILL' }, { pid: 200, signal: 'SIGKILL' }])
      assert.equal(ownership.owner.remains(), false)
    })

    test('a late started reply cannot claim a live encoder after the recorded worker has ended', () => {
      const host = encoderHost()
      const ownedWorker = new OwnedProcessGroup(100, 50, host)
      assert.deepEqual(ownedWorker.capture(), [])
      host.processes = host.processes.filter((entry) => entry.pid !== 100 && entry.pid !== 101).map((entry) => (entry.pid === 200 ? { ...entry, parentPid: 1 } : entry))
      const ownership = captureEncoderOwnership(ownedWorker, 200)
      assert.equal(ownership.owner, undefined)
      assert.match(ownership.problems.join(' '), /worker could not be verified.*cleanup are unknown/)
      assert.deepEqual(host.signals, [])
      assert.equal(host.processes.some((entry) => entry.pid === 200), true)
    })

    test('a reported pid or encoder group that belongs to no recorded launch chain is left alone', () => {
      const host = encoderHost()
      host.processes = host.processes.map((entry) => (entry.pid === 200 ? { ...entry, parentPid: 1 } : entry))
      const ownedWorker = new OwnedProcessGroup(100, 50, host)
      assert.deepEqual(ownedWorker.capture(), [])
      const ownership = captureEncoderOwnership(ownedWorker, 200)
      assert.equal(ownership.owner, undefined)
      assert.match(ownership.problems.join(' '), /not recorded.*left alone.*completion is unknown/)
      assert.deepEqual(host.signals, [])
    })

    test('the final SIGKILL checks both the exact command and the start identity again', () => {
      for (const changed of ['command', 'startedAt'] as const) {
        const host = encoderHost()
        const ownedWorker = new OwnedProcessGroup(100, 50, host)
        assert.deepEqual(ownedWorker.capture(), [])
        const ownership = captureEncoderOwnership(ownedWorker, 200)
        assert.ok(ownership.owner !== undefined)
        assert.deepEqual(ownership.owner.signal('SIGTERM'), [])
        host.processes = host.processes.map((entry) => (entry.pid === 200 ? { ...entry, [changed]: 'another process' } : entry))
        const problems = ownership.owner.signal('SIGKILL')
        assert.match(problems.join(' '), /different identity.*left alone/)
        assert.equal(host.signals.some((entry) => entry.pid === 200 && entry.signal === 'SIGKILL'), false)
        assert.equal(host.processes.some((entry) => entry.pid === 200), true)
        assert.equal(ownership.owner.remains(), changed === 'command', 'an exec with the same birth reading stays unknown and held; a different birth reading is a replacement')
        host.processes.push(ownedProcess(202, 1, 200, 'another group member'))
        assert.equal(ownership.owner.remains(), changed === 'command', 'a reused numeric group cannot revive ended ownership')
      }
    })

    test('an unreadable process table is unknown ownership, and a missed initial launch cannot later claim a reused pid', () => {
      const host = encoderHost()
      const ownedWorker = new OwnedProcessGroup(100, 50, host)
      assert.deepEqual(ownedWorker.capture(), [])
      host.unreadable = true
      assert.equal(ownedWorker.remains(), true, 'a failed reading keeps cleanup unknown')
      const unreadable = captureEncoderOwnership(ownedWorker, 200)
      assert.equal(unreadable.owner, undefined)
      assert.match(unreadable.problems.join(' '), /could not be read|could not be verified/)
      assert.deepEqual(host.signals, [])
      const missed = new OwnershipHost([])
      const unrecorded = new OwnedProcessGroup(100, 50, missed)
      assert.match(unrecorded.capture().join(' '), /could not be recorded/)
      missed.processes = encoderHost().processes.map((entry) => (entry.pid === 100 ? { ...entry, command: 'another media process' } : entry))
      assert.equal(captureEncoderOwnership(unrecorded, 200).owner, undefined)
      assert.deepEqual(missed.signals, [])
      const failed = encoderHost()
      failed.unreadable = true
      const failedFirst = new OwnedProcessGroup(100, 50, failed)
      assert.match(failedFirst.capture().join(' '), /could not be read/)
      failed.unreadable = false
      assert.equal(captureEncoderOwnership(failedFirst, 200).owner, undefined, 'an initially failed read cannot later adopt a launch')
      assert.equal(failedFirst.remains(), true, 'a failed first read cannot make a still-live launch free')
      assert.deepEqual(failed.signals, [])
    })

    test('a child first seen after its recorded parent exits holds cleanup without granting signal authority', () => {
      const host = new OwnershipHost([ownedProcess(100, 50, 100, 'retest-media')])
      const ownedWorker = new OwnedProcessGroup(100, 50, host)
      assert.deepEqual(ownedWorker.capture(), [])
      host.processes = [ownedProcess(101, 1, 100, 'unrecorded-child')]
      assert.match(ownedWorker.capture().join(' '), /ownership could not be verified/)
      assert.equal(ownedWorker.remains(), true)
      assert.match(ownedWorker.signal('SIGKILL').join(' '), /left alone/)
      assert.deepEqual(host.signals, [])
      host.processes = []
      assert.equal(ownedWorker.remains(), false)
    })

    test('natural exit cannot retire ownership before a newly observed group child is gone', () => {
      const host = new OwnershipHost([ownedProcess(100, 50, 100, 'retest-media')])
      const ownedWorker = new OwnedProcessGroup(100, 50, host)
      assert.deepEqual(ownedWorker.capture(), [])
      host.processes = [ownedProcess(101, 1, 100, 'unrecorded-child')]
      assert.equal(ownedWorker.remains(), true, 'liveness alone must retain the unknown child')
      assert.match(ownedWorker.signal('SIGKILL').join(' '), /ownership could not be verified/)
      assert.deepEqual(host.signals, [])
      host.processes = []
      assert.equal(ownedWorker.remains(), false)
    })

    test('a new group leader with a different birth identity cannot hold a fully ended launch', () => {
      const host = new OwnershipHost([ownedProcess(100, 50, 100, 'retest-media')])
      const ownedWorker = new OwnedProcessGroup(100, 50, host)
      assert.deepEqual(ownedWorker.capture(), [])
      host.processes = [{ ...ownedProcess(100, 70, 100, 'another app'), startedAt: 'a later start' }, ownedProcess(101, 100, 100, 'another child')]
      assert.match(ownedWorker.signal('SIGKILL').join(' '), /different identity/)
      assert.deepEqual(host.signals, [])
      assert.equal(ownedWorker.remains(), false)
    })

    test('an already recorded helper survives reparenting before the encoder ownership handoff', () => {
      const host = encoderHost()
      const ownedWorker = new OwnedProcessGroup(100, 50, host)
      assert.deepEqual(ownedWorker.capture(), [])
      host.processes = host.processes.map((entry) => (entry.pid === 201 ? { ...entry, parentPid: 1 } : entry))
      const ownership = captureEncoderOwnership(ownedWorker, 200)
      assert.ok(ownership.owner !== undefined)
      assert.deepEqual(ownership.problems, [])
      host.processes = host.processes.filter((entry) => entry.pid !== 100 && entry.pid !== 101).map((entry) => (entry.pid === 200 ? { ...entry, parentPid: 1 } : entry))
      assert.deepEqual(ownership.owner.signal('SIGKILL'), [])
      assert.deepEqual(host.signals, [{ pid: 201, signal: 'SIGKILL' }, { pid: 200, signal: 'SIGKILL' }])
      assert.equal(ownership.owner.remains(), false)
    })
  })

  describe('asynchronous media ownership queries', () => {
    function machine() {
      const root: OwnedProcessIdentity = { pid: 8101, parentPid: process.pid, groupId: 8101, state: 'S', startedAt: 'Mon Oct  5 01:00:00 2026', command: '/owned/media' }
      let entries = [root, ...Array.from({ length: 100 }, (_, index) => ({ ...root, pid: 8200 + index, parentPid: root.pid, command: `/owned/helper-${index}` }))]
      let cleaning = false
      let fail: 'table' | 'identity' | undefined
      let reused = false
      let tableNext = false
      const calls: string[] = []
      const row = (entry: OwnedProcessIdentity): string => `${entry.pid} ${entry.parentPid} ${entry.groupId} ${entry.state} ${entry.startedAt} ${entry.command}`
      const sentinel = { ...root, pid: process.pid, command: '/reader' }
      const answer = (query: MetadataProcessOptions): string => {
        const list = query.args[1] === 'pid=,ppid=,pgid='
        if (list) {
          tableNext = true
          calls.push('links')
          return [...entries, sentinel].map((entry) => `${entry.pid} ${entry.parentPid} ${entry.groupId}`).join('\n')
        }
        const requested = (query.args[query.args.length - 1] ?? '').split(',').map(Number)
        const individual = !tableNext
        tableNext = false
        calls.push(individual ? `identity ${root.pid}` : 'table')
        if (fail === (individual ? 'identity' : 'table')) throw new Error('metadata reading failed')
        return [...entries.map((entry) => (individual && reused && entry.pid === root.pid ? { ...entry, startedAt: 'Mon Oct  5 02:00:00 2026' } : entry)), sentinel].filter((entry) => requested.includes(entry.pid)).map(row).join('\n')
      }
      const host = mediaOwnershipSystem(root.pid, {
        read: (query) => {
          if (cleaning) throw new Error('cleanup used synchronous metadata')
          return answer(query)
        },
        readAsync: async (query) => answer(query),
      })
      const owner = new OwnedProcessGroup(root.pid, process.pid, { ...host, signal: (pid) => { calls.push(`signal ${pid}`) } })
      assert.deepEqual(owner.capture(), [])
      return { root, owner, calls, clean: () => { entries = [root]; cleaning = true; calls.length = 0 }, fail: (where: typeof fail) => { fail = where }, reuse: () => { reused = true } }
    }

    test('media cleanup prunes 100 dead helpers with one table snapshot and one asynchronous live-root identity reading', async () => {
      const host = machine()
      host.clean()
      const report = await host.owner.signalReportAsync('SIGKILL', new Deadline(1000))
      assert.deepEqual(report.problems, [])
      assert.deepEqual(report.identityRefusals, [])
      assert.deepEqual(host.calls, ['links', 'table', `identity ${host.root.pid}`, `signal ${host.root.pid}`], 'one selected table query and one fresh per-PID query, with no historical helper query')
    })

    test('a failed media snapshot authorises neither an individual reading nor a signal or release', async () => {
      const host = machine()
      host.clean()
      host.fail('table')
      assert.match((await host.owner.signalReportAsync('SIGKILL', new Deadline(1000))).problems.join(' '), /metadata reading failed/)
      assert.equal(host.calls.some((call) => call.startsWith('signal')), false)
      assert.equal(await host.owner.remainsAsync(new Deadline(1000)), true)
    })

    test('a media PID reused at the immediate identity reading is refused', async () => {
      const host = machine()
      host.clean()
      host.reuse()
      const report = await host.owner.signalReportAsync('SIGKILL', new Deadline(1000))
      assert.equal(host.calls.some((call) => call.startsWith('signal')), false)
      assert.match(report.identityRefusals.join(' '), /different identity/)
    })
  })
})

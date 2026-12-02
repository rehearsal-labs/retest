import type { SessionCall } from '../../src/session/wire.ts'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { SessionClient } from '../../src/session/client.ts'
import { endingHolder, markEnding, removeEndedLogs } from '../../src/session/holder-files.ts'
import { checkPlace, currentAddress, holderPlace, listeningAddress, preparePlace } from '../../src/session/place.ts'
import { refusedAs } from '../../src/session/wire.ts'
import { tempFolder } from '../support/temp-folder.ts'

describe("where a project's holder listens", () => {
  test("on Linux it is a short socket in the user's own folder, named after the project", () => {
    const system = { platform: 'linux' as const, tmpdir: '/tmp', uid: 1000, user: 'ada' }
    const place = holderPlace('/work/shop', system)
    assert.equal(place.folder, '/tmp/retest-1000')
    assert.match(place.address, /^\/tmp\/retest-1000\/[0-9a-f]{16}\.sock$/)
    assert.equal(place.record, place.address.replace(/\.sock$/, '.json'))
    assert.equal(holderPlace('/work/shop', system).address, place.address, 'the same project reaches the same holder')
    assert.notEqual(holderPlace('/work/shop-2', system).address, place.address, 'another project has its own')
    assert.notEqual(holderPlace('/work/Shop', system).address, place.address, 'Linux folders differ by case')
  })

  test('on macOS a socket path that would be too long moves to /tmp', () => {
    const short = holderPlace('/work/shop', { platform: 'darwin', tmpdir: '/var/folders/zz/zyxvpxvq6csfxvn_n0000000000000/T/', uid: 501, user: 'ada' })
    assert.equal(short.folder, '/var/folders/zz/zyxvpxvq6csfxvn_n0000000000000/T/retest-501')
    assert.ok(Buffer.byteLength(short.address) <= 100)
    const long = holderPlace('/work/shop', { platform: 'darwin', tmpdir: `/var/folders/${'x'.repeat(90)}/T`, uid: 501, user: 'ada' })
    assert.equal(long.folder, '/tmp/retest-501')
    assert.ok(Buffer.byteLength(long.address) <= 100)
  })

  test("on Windows it is a named pipe that carries the user, and a folder named in any case reaches the same one", () => {
    const system = { platform: 'win32' as const, tmpdir: 'C:\\Users\\ada\\AppData\\Local\\Temp', uid: undefined, user: 'HOME\\ada' }
    const place = holderPlace('C:\\Work\\Shop', system)
    assert.match(place.address, /^\\\\\.\\pipe\\retest-session-[0-9a-f]{8}-[0-9a-f]{16}$/)
    assert.equal(place.folder, 'C:\\Users\\ada\\AppData\\Local\\Temp\\retest-sessions')
    assert.equal(place.log, `C:\\Users\\ada\\AppData\\Local\\Temp\\retest-sessions\\${place.key}.log`)
    assert.equal(holderPlace('c:\\work\\shop', system).address, place.address)
    assert.notEqual(holderPlace('C:\\Work\\Shop', { ...system, user: 'HOME\\grace' }).address, place.address, 'another user has a pipe of their own')
  })

  test('the folder is made for this user alone, and one others may use is refused by name', { skip: process.platform === 'win32' ? 'Windows folders have no mode bits' : false }, () => {
    const uid = process.getuid?.()
    const system = { platform: process.platform, tmpdir: tempFolder('retest-session-place-'), uid, user: '' }
    const place = { ...holderPlace('/work/shop', system), folder: join(system.tmpdir, 'retest-own') }
    assert.equal(preparePlace(place, system), undefined)
    assert.equal(statSync(place.folder).mode & 0o777, 0o700)
    chmodSync(place.folder, 0o755)
    const refused = preparePlace(place, system)
    assert.ok(refused !== undefined)
    assert.equal(refusedAs(refused), 'holder-folder')
    assert.match(refused.message, /others may use it \(mode 755\), so it uses no holder there\./)
    const other = preparePlace(place, { ...system, uid: (uid ?? 0) + 1 })
    assert.ok(other !== undefined)
    assert.match(other.message, /it belongs to user \d+, not to this user/)
  })

  // Review finding 4: another user who made the folder first could answer every call, or write the files a client reads.
  test('a client checks the folder before it connects or reads a record, and uses no holder in one that is not its own', { skip: process.platform === 'win32' ? 'Windows folders have no mode bits' : false }, async () => {
    const uid = process.getuid?.()
    const system = { platform: process.platform, tmpdir: tempFolder('retest-session-place-'), uid, user: '' }
    const place = { ...holderPlace('/work/shop', system), folder: join(system.tmpdir, 'retest-shared') }
    assert.equal(checkPlace(place, system), undefined, 'a folder that is not there holds no holder, and passes')
    mkdirSync(place.folder, { mode: 0o700 })
    assert.equal(checkPlace(place, system), undefined)
    chmodSync(place.folder, 0o777)
    assert.equal(refusedAs(checkPlace(place, system) ?? { class: 'usage', message: '' }), 'holder-folder', 'a folder others may write is refused')
    chmodSync(place.folder, 0o700)
    assert.match(checkPlace(place, { ...system, uid: (uid ?? 0) + 1 })?.message ?? '', /it belongs to user \d+, not to this user/)
    const config = join(tempFolder('retest-session-place-project-'), 'retest.config.ts')
    writeFileSync(config, 'export default {}\n')
    chmodSync(place.folder, 0o777)
    const client = new SessionClient({ config, env: {}, place, start: async () => assert.fail('no holder starts in a folder that is not this user’s alone') })
    const calls: readonly SessionCall[] = [{ call: 'list', args: {} }, { call: 'open', args: {} }, { call: 'run', args: { file: 'a.retest.ts' } }]
    for (const call of calls) {
      const answer = await client.call(call)
      assert.equal(answer.ok ? undefined : refusedAs(answer.failure), 'holder-folder', `${call.call} is refused before it connects`)
    }
    assert.deepEqual(await client.endForRun(), { ok: true }, 'a plain run finds no holder of its own there to end')
  })

  test('on Windows a holder listens on a pipe with a random part, which a client finds in the record', () => {
    const system = { platform: 'win32' as const, tmpdir: tempFolder('retest-session-place-'), uid: undefined, user: 'DOMAIN\\ada' }
    const place = { ...holderPlace('C:\\work\\shop', system), record: join(system.tmpdir, 'holder.json') }
    const first = listeningAddress(place, system)
    assert.match(first, /-[0-9a-f]{24}$/)
    assert.ok(first.startsWith(`${place.address}-`))
    assert.notEqual(listeningAddress(place, system), first, 'each holder picks its own')
    assert.equal(currentAddress(place, system), undefined, 'with no record, no holder runs')
    writeFileSync(place.record, JSON.stringify({ pid: 4242, startedAt: '2026-11-30T10:00:00.000Z', address: first }))
    assert.equal(currentAddress(place, system), first)
    writeFileSync(place.record, JSON.stringify({ pid: 4242, startedAt: '2026-11-30T10:00:00.000Z', address: '\\\\.\\pipe\\someone-else' }))
    assert.equal(currentAddress(place, system), undefined, "a record that names another pipe than the project's is not followed")
    assert.equal(currentAddress(place, { ...system, platform: 'linux' }), place.address, 'elsewhere it is the socket')
  })
})

// The process id no process has on any system these tests run on.
const deadPid = 2 ** 31 - 2

describe("the holders' files beside the socket", () => {
  test("a starting holder removes the logs of every holder that no longer runs, and keeps its own and a running one's", () => {
    const logs = join(tempFolder('retest-holder-logs-'), 'key.logs')
    for (const name of [String(process.pid), String(process.ppid), String(deadPid)]) {
      mkdirSync(join(logs, name), { recursive: true })
      writeFileSync(join(logs, name, 'server-web.log'), 'GET /\n')
    }
    writeFileSync(join(logs, 'server-web.log'), 'left by an older version\n')
    removeEndedLogs(logs, process.pid)
    assert.deepEqual(readdirSync(logs).sort(), [String(process.pid), String(process.ppid)].sort())
    removeEndedLogs(join(logs, 'nowhere'), process.pid)
  })

  test("an ending holder marks its own record, and only its own", () => {
    const place = holderPlace(tempFolder('retest-holder-ending-'), { platform: 'linux', tmpdir: tempFolder('retest-holder-tmp-'), uid: 501, user: 'ada' })
    mkdirSync(place.folder, { recursive: true })
    writeFileSync(place.record, `${JSON.stringify({ pid: 4242, startedAt: '2026-12-02T10:00:00.000Z', retest: '0.6.0', project: place.project, address: place.address })}\n`)
    assert.equal(endingHolder(place), undefined, 'a record with no mark names no ending holder')
    markEnding(place, 4243)
    assert.equal(endingHolder(place), undefined, "another holder's mark is not written on this record")
    const before = Date.now()
    markEnding(place, 4242)
    const ending = endingHolder(place)
    assert.equal(ending?.pid, 4242)
    assert.ok(ending !== undefined && ending.since >= before - 1000 && ending.since <= Date.now(), 'marked from now')
  })
})


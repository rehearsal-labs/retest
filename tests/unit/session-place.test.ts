import assert from 'node:assert/strict'
import { chmodSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { holderPlace, preparePlace } from '../../src/session/place.ts'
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
})

import type { PathLike } from 'node:fs'
import type { TestContext } from 'node:test'
import type { EventBody, RetestEvent } from '../../src/protocol/events.ts'
import type { Failure } from '../../src/protocol/failures.ts'
import type { RecordIdentity } from '../../src/protocol/identity.ts'
import type { RecordingRecord } from '../../src/protocol/recording.ts'
import type { RunResult } from '../../src/protocol/result.ts'
import type { StorageState } from '../../src/protocol/storage-state.ts'
import type {
  ArtifactReference,
  ArtifactRemovalFailedRecord,
  ArtifactRemovalRequestedRecord,
  ArtifactRemovedRecord,
  RetentionPlan,
  RetentionRecorder,
} from '../../src/store/artifacts.ts'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import fs, { appendFileSync, chmodSync, closeSync, existsSync, linkSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync, writeSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, join, sep } from 'node:path'
import { after, describe, mock, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { retestEventSchema } from '../../src/protocol/events.ts'
import { stateFile, statesFolder } from '../../src/protocol/run-folder.ts'
import { parse } from '../../src/protocol/schema.ts'
import { buildReport } from '../../src/reporters/html/build-report.ts'
import { EventLog } from '../../src/runner/event-log.ts'
import { Redactor } from '../../src/runner/redactor.ts'
import { currentUserSid } from '../../src/shared/private-file.ts'
import {
  applyRetention,
  ArtifactSequences,
  artifactPath,
  checkArtifact,
  CheckedArtifact,
  createArtifactFolder,
  eventArtifactReferences,
  inventoryArtifacts,
  planRetention,
  portableReference,
  readArtifactFile,
  recordingOutput,
  referenceProblem,
  resolveReference,
  resultArtifactReferences,
} from '../../src/store/artifacts.ts'
import { readEvents } from '../../src/store/read-run-folder.ts'
import { rebuildResult } from '../../src/store/rebuild-result.ts'
import { RunFolderError, RunStore } from '../../src/store/run-store.ts'
import { unixOnly, windowsOnly } from '../support/platform-skip.ts'
import { isRunning } from '../support/run-harness.ts'
import { tempFolder } from '../support/temp-folder.ts'
import { projectFolder, resultOf } from './reporters-fixtures.ts'
import { configFiles, evaluationDiagnosticsPath, evaluationFramePath, extendedEvidenceRun, missingEvaluationFramePath, mp4, recordedRun, recordingPath } from './reporters-html-fixtures.ts'

describe('artifacts: paths, references, safe reads and inventory', () => {
  const identity: RecordIdentity = { testId: 'tests/login.retest.ts > signs in as {{password}}', attemptId: 'k3v9q0x2mb', app: 'web', sessionId: 'k3v9q0x2mb:web', observationId: 'o7' }
  const megabyte = 1024 * 1024
  const temporary: string[] = []
  after(() => {
    for (const dir of temporary) rmSync(dir, { recursive: true, force: true })
  })

  function folder(name: string): string {
    const made = mkdtempSync(join(tmpdir(), `retest-artifacts-${name}-`))
    temporary.push(made)
    return made
  }

  function put(root: string, reference: string, text: string): string {
    const path = join(root, ...reference.split('/'))
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, text)
    return path
  }

  function nameOf(answer: { readonly ok: true } | { readonly ok: false; readonly reason: string }): string {
    return answer.ok ? 'ok' : answer.reason
  }

  describe('artifact paths', () => {
    test('each kind has its place inside the run folder, named only from the attempt, the app, the kind and a number', () => {
      const app = artifactPath({ kind: 'screenshot', identity, purpose: 'failure', sequence: 1, format: 'png' }).split('/')[2] ?? ''
      assert.match(app, /^web-[a-z0-9]{13}$/)
      const folderOf = `artifacts/k3v9q0x2mb/${app}`
      assert.equal(artifactPath({ kind: 'screenshot', identity, purpose: 'failure', sequence: 1, format: 'png' }), `${folderOf}/screenshot-failure-1.png`)
      assert.equal(artifactPath({ kind: 'screenshot', identity, purpose: 'evaluation', sequence: 12, format: 'jpeg' }), `${folderOf}/screenshot-evaluation-12.jpg`)
      assert.equal(artifactPath({ kind: 'thumbnail', identity, of: { kind: 'screenshot', purpose: 'failure', sequence: 1 }, format: 'jpeg' }), `${folderOf}/thumbnail-screenshot-failure-1.jpg`)
      assert.equal(artifactPath({ kind: 'thumbnail', identity, of: { kind: 'recording', sequence: 2 }, format: 'png' }), `${folderOf}/thumbnail-recording-2.png`)
      assert.equal(artifactPath({ kind: 'recording', identity, sequence: 2, container: 'webm' }), `${folderOf}/recording-2.webm`)
      assert.equal(artifactPath({ kind: 'frames', identity, sequence: 1, index: 7, format: 'jpeg' }), `${folderOf}/frames-1/000007.jpg`)
      assert.equal(artifactPath({ kind: 'frames', identity, sequence: 1, index: 1_234_567, format: 'png' }), `${folderOf}/frames-1/1234567.png`)
      assert.equal(artifactPath({ kind: 'diagnostics', identity }), `diagnostics/k3v9q0x2mb.${app}.jsonl`)
      assert.equal(artifactPath({ kind: 'report' }), 'report.html')
      assert.equal(recordingOutput(identity, 3), `${folderOf}/recording-3`)
    })

    test('no test title, look id or secret placeholder reaches a name, and every name is a portable reference', () => {
      const hostile: RecordIdentity = { testId: '../../etc/passwd <script>', attemptId: 'Attempt 1/../x', app: '../../Home Screen', sessionId: 'Attempt 1/../x:../../Home Screen', observationId: 'o1' }
      const paths = [identity, hostile].flatMap((each) => [
        artifactPath({ kind: 'screenshot', identity: each, purpose: 'evaluation', sequence: 3, format: 'png' }),
        artifactPath({ kind: 'thumbnail', identity: each, of: { kind: 'recording', sequence: 1 }, format: 'jpeg' }),
        artifactPath({ kind: 'recording', identity: each, sequence: 1, container: 'mp4' }),
        artifactPath({ kind: 'frames', identity: each, sequence: 1, index: 0, format: 'jpeg' }),
        artifactPath({ kind: 'diagnostics', identity: each }),
      ])
      for (const path of paths) {
        assert.equal(referenceProblem(path), undefined, path)
        assert.doesNotMatch(path, /password|login|signs|script|passwd|\.\./)
      }
      const hostileShot = artifactPath({ kind: 'screenshot', identity: hostile, purpose: 'failure', sequence: 1, format: 'png' })
      assert.match(hostileShot, /^artifacts\/attempt-1-[a-z0-9]{13}\/home-scre-[a-z0-9]{13}\/screenshot-failure-1\.png$/)
    })

    test('two apps that differ only in case get different folders', () => {
      const upper: RecordIdentity = { testId: 't', attemptId: 'a1', app: 'Web', sessionId: 'a1:Web' }
      const lower: RecordIdentity = { testId: 't', attemptId: 'a1', app: 'web', sessionId: 'a1:web' }
      assert.notEqual(artifactPath({ kind: 'recording', identity: upper, sequence: 1, container: 'mp4' }).toLowerCase(), artifactPath({ kind: 'recording', identity: lower, sequence: 1, container: 'mp4' }).toLowerCase())
    })

    test('an identity whose session is another, or a number, purpose or format outside the list, is refused', () => {
      const other: RecordIdentity = { ...identity, sessionId: 'k3v9q0x2mb:phone' }
      assert.throws(() => artifactPath({ kind: 'diagnostics', identity: other }), /names session "k3v9q0x2mb:phone", which is not "k3v9q0x2mb:web"/)
      assert.throws(() => artifactPath({ kind: 'recording', identity, sequence: 0, container: 'mp4' }), RangeError)
      assert.throws(() => artifactPath({ kind: 'recording', identity, sequence: 1.5, container: 'mp4' }), RangeError)
      assert.throws(() => artifactPath({ kind: 'frames', identity, sequence: 1, index: -1, format: 'png' }), RangeError)
      // A caller past the types, as a JavaScript caller or a parsed record is, still never gets a path out of these.
      const loosely = (spec: object): unknown => Reflect.apply(artifactPath, undefined, [spec])
      assert.throws(() => loosely({ kind: 'screenshot', identity, purpose: '../escape', sequence: 1, format: 'png' }), RangeError)
      assert.throws(() => loosely({ kind: 'screenshot', identity, purpose: 'failure', sequence: 1, format: 'png/../../x' }), RangeError)
      assert.throws(() => loosely({ kind: 'recording', identity, sequence: 1, container: 'mp4/../../x' }), RangeError)
      assert.throws(() => loosely({ kind: 'thumbnail', identity, of: { kind: 'screenshot', purpose: '../escape', sequence: 1 }, format: 'png' }), RangeError)
    })

    test('sequences count from 1 for each session and family', () => {
      const sequences = new ArtifactSequences()
      const phone: RecordIdentity = { testId: 't', attemptId: 'k3v9q0x2mb', app: 'phone', sessionId: 'k3v9q0x2mb:phone' }
      assert.deepEqual([sequences.next(identity, 'evaluation'), sequences.next(identity, 'evaluation'), sequences.next(identity, 'recording'), sequences.next(phone, 'evaluation')], [1, 2, 1, 1])
      assert.throws(() => sequences.next({ ...identity, sessionId: 'x' }, 'recording'), RangeError)
    })
  })

  describe('portable references', () => {
    test('a reference is relative, POSIX, and made of plain parts', () => {
      for (const reference of ['artifacts/a/b.png', 'diagnostics/k3v9q0x2mb.web-0123456789abc.jsonl', 'artifacts/examples-task-retest-ts-sa-0abc-k3v9q0x2mb-failure.png', 'a', 'A_b-c.d']) {
        assert.equal(referenceProblem(reference), undefined, reference)
      }
      const refused: [string, RegExp][] = [
        ['', /empty/],
        ['/etc/passwd', /absolute/],
        ['../secret', /starts with "\."/],
        ['artifacts/../../secret', /starts with "\."/],
        ['artifacts/./a.png', /starts with "\."/],
        ['artifacts/.hidden', /starts with "\."/],
        ['artifacts//a.png', /empty part/],
        ['artifacts/a.png/', /empty part/],
        ['artifacts\\..\\a.png', /backslash/],
        ['C:/Windows/win.ini', /character other than/],
        ['javascript:alert(1)', /character other than/],
        ['artifacts/a b.png', /character other than/],
        ['artifacts/%2e%2e/a.png', /character other than/],
        ['artifacts/a\u0000.png', /character other than/],
        ['artifacts/caf\u00e9.png', /character other than/],
        [`artifacts/${'a'.repeat(256)}`, /longer than 255/],
        [`${'a/'.repeat(600)}b`, /longer than 1024/],
      ]
      for (const [reference, problem] of refused) assert.match(referenceProblem(reference) ?? '', problem, JSON.stringify(reference))
    })

    test('a path inside the run folder becomes its reference, and one outside, through .. or a linked folder, is refused', () => {
      const run = folder('portable')
      const outside = folder('portable-outside')
      mkdirSync(join(run, 'artifacts'))
      symlinkSync(outside, join(run, 'artifacts', 'away'))
      assert.deepEqual(portableReference(run, join(run, 'artifacts', 'k3', 'recording-1.mp4')), { ok: true, reference: 'artifacts/k3/recording-1.mp4' })
      const outsidePath = portableReference(run, join(run, '..', 'elsewhere.mp4'))
      assert.equal(outsidePath.ok, false)
      assert.equal(outsidePath.ok ? '' : outsidePath.reason, 'outside_run_folder')
      const linked = portableReference(run, join(run, 'artifacts', 'away', 'recording-1.mp4'))
      assert.equal(linked.ok ? '' : linked.reason, 'outside_run_folder')
      const root = portableReference(run, run)
      assert.equal(root.ok ? '' : root.reason, 'outside_run_folder')
      const odd = portableReference(run, join(run, 'artifacts', 'a b.mp4'))
      assert.equal(odd.ok ? '' : odd.reason, 'invalid_reference')
    })

    test('a run folder named through a link gives the same references', () => {
      const real = folder('portable-real')
      const links = folder('portable-links')
      symlinkSync(real, join(links, 'run'))
      assert.deepEqual(portableReference(join(links, 'run'), join(real, 'artifacts', 'x.png')), { ok: true, reference: 'artifacts/x.png' })
    })

    test('resolving a reference refuses one that is not portable and joins one that is', () => {
      const run = folder('resolve')
      assert.deepEqual(resolveReference(run, 'artifacts/a.png'), { ok: true, path: join(run, 'artifacts', 'a.png') })
      const refused = resolveReference(run, '../../etc/passwd')
      assert.equal(refused.ok ? '' : refused.reason, 'invalid_reference')
    })

    test('folders for an artifact are created one at a time and never through a link or a file', () => {
      const run = folder('create')
      const outside = folder('create-outside')
      const reference = recordingOutput(identity, 1)
      const made = createArtifactFolder(run, reference)
      assert.equal(made.ok, true)
      assert.ok(existsSync(join(run, ...reference.split('/').slice(0, -1))))
      const again = createArtifactFolder(run, reference)
      assert.equal(again.ok, true)

      mkdirSync(join(run, 'artifacts', 'other'))
      symlinkSync(outside, join(run, 'artifacts', 'other', 'k1'))
      const throughLink = createArtifactFolder(run, 'artifacts/other/k1/web/recording-1')
      assert.equal(throughLink.ok ? '' : throughLink.reason, 'outside_run_folder')
      assert.equal(existsSync(join(outside, 'web')), false, 'nothing was created outside')

      writeFileSync(join(run, 'artifacts', 'file'), 'x')
      const throughFile = createArtifactFolder(run, 'artifacts/file/web/recording-1')
      assert.equal(throughFile.ok ? '' : throughFile.reason, 'not_regular_file')
      const invalid = createArtifactFolder(run, '../x/recording-1')
      assert.equal(invalid.ok ? '' : invalid.reason, 'invalid_reference')
    })
  })

  describe('safe reads', () => {
    const limits = { maxBytes: megabyte }

    test('a regular file inside the run folder is read whole', () => {
      const run = folder('read')
      put(run, 'artifacts/k3/web/screenshot-failure-1.png', 'pixels')
      const read = readArtifactFile(run, 'artifacts/k3/web/screenshot-failure-1.png', limits)
      assert.equal(read.ok, true)
      assert.equal(read.ok ? read.bytes.toString() : '', 'pixels')
    })

    test('a reference with .., an absolute path or a backslash is refused before the disk is looked at', () => {
      const run = folder('read-lexical')
      put(join(run, '..'), `${basename(run)}-sibling.txt`, 'sibling')
      temporary.push(`${run}-sibling.txt`)
      for (const reference of ['../secret.txt', `../${basename(run)}-sibling.txt`, '/etc/passwd', 'artifacts\\..\\x', '']) {
        const read = readArtifactFile(run, reference, limits)
        assert.equal(read.ok ? '' : read.reason, 'invalid_reference', reference)
      }
    })

    test('nothing at the reference, or a part that is a file, is missing', () => {
      const run = folder('read-missing')
      put(run, 'artifacts/file', 'x')
      assert.equal(nameOf(readArtifactFile(run, 'artifacts/none.png', limits)), 'missing')
      assert.equal(nameOf(readArtifactFile(run, 'artifacts/file/inner.png', limits)), 'missing')
      assert.equal(nameOf(readArtifactFile(join(run, 'no-such-run'), 'artifacts/file', limits)), 'missing')
    })

    test('a symbolic link is never followed: out of the run folder it is outside_run_folder, inside it symbolic_link', () => {
      const run = folder('read-symlink')
      const outside = folder('read-symlink-outside')
      writeFileSync(join(outside, 'id_rsa'), 'private key')
      mkdirSync(join(outside, 'web'))
      writeFileSync(join(outside, 'web', 'shot.png'), 'outside pixels')
      put(run, 'artifacts/real.png', 'inside')
      symlinkSync(join(outside, 'id_rsa'), join(run, 'artifacts', 'key.png'))
      symlinkSync('real.png', join(run, 'artifacts', 'alias.png'))
      symlinkSync(outside, join(run, 'artifacts', 'k3'))
      symlinkSync('../../../../../../../../../../../../etc/hosts', join(run, 'artifacts', 'hosts.png'))
      const key = readArtifactFile(run, 'artifacts/key.png', limits)
      assert.equal(nameOf(key), 'outside_run_folder')
      assert.doesNotMatch(key.ok ? '' : key.message, /id_rsa|read-symlink-outside/, 'the link target is not quoted')
      assert.equal(nameOf(readArtifactFile(run, 'artifacts/alias.png', limits)), 'symbolic_link')
      assert.equal(nameOf(readArtifactFile(run, 'artifacts/k3/web/shot.png', limits)), 'outside_run_folder')
      assert.equal(nameOf(readArtifactFile(run, 'artifacts/hosts.png', limits)), 'outside_run_folder')
    })

    test('a file with a second name is refused as a hard link, wherever the other name is', () => {
      const run = folder('read-hardlink')
      const outside = folder('read-hardlink-outside')
      writeFileSync(join(outside, 'secret.txt'), 'outside secret')
      mkdirSync(join(run, 'artifacts'))
      linkSync(join(outside, 'secret.txt'), join(run, 'artifacts', 'secret.png'))
      const read = readArtifactFile(run, 'artifacts/secret.png', limits)
      assert.equal(nameOf(read), 'hard_link')
      assert.match(read.ok ? '' : read.message, /has 2 names/)
      put(run, 'artifacts/one.png', 'x')
      linkSync(join(run, 'artifacts', 'one.png'), join(run, 'artifacts', 'two.png'))
      assert.equal(nameOf(readArtifactFile(run, 'artifacts/one.png', limits)), 'hard_link')
    })

    test('a pipe is refused by name', { skip: unixOnly('a Windows file system has no FIFOs') }, () => {
      const run = folder('read-pipe')
      mkdirSync(join(run, 'artifacts'), { recursive: true })
      execFileSync('mkfifo', [join(run, 'artifacts', 'pipe.png')])
      const pipe = readArtifactFile(run, 'artifacts/pipe.png', limits)
      assert.equal(nameOf(pipe), 'not_regular_file')
      assert.match(pipe.ok ? '' : pipe.message, /a pipe/)
    })

    test('a folder and a file over the stated size are refused by name', () => {
      const run = folder('read-kinds')
      mkdirSync(join(run, 'artifacts', 'k3'), { recursive: true })
      put(run, 'artifacts/big.png', 'x'.repeat(2048))
      assert.equal(nameOf(readArtifactFile(run, 'artifacts/k3', limits)), 'not_regular_file')
      const big = readArtifactFile(run, 'artifacts/big.png', { maxBytes: 2047 })
      assert.equal(nameOf(big), 'too_large')
      assert.match(big.ok ? '' : big.message, /2048 bytes, over the limit of 2047/)
      assert.equal(nameOf(readArtifactFile(run, 'artifacts/big.png', { maxBytes: 2048 })), 'ok')
      assert.throws(() => readArtifactFile(run, 'artifacts/big.png', { maxBytes: -1 }), RangeError)
      assert.throws(() => readArtifactFile(run, 'artifacts/big.png', { maxBytes: Number.POSITIVE_INFINITY }), RangeError)
    })

    test('a run folder reached through a link is read, since its real path is the root', () => {
      const real = folder('read-root-real')
      const links = folder('read-root-links')
      put(real, 'artifacts/a.png', 'inside')
      symlinkSync(real, join(links, 'latest'))
      assert.equal(nameOf(readArtifactFile(join(links, 'latest'), 'artifacts/a.png', limits)), 'ok')
    })
  })

  describe('a swap between the check and the open', () => {
    const limits = { maxBytes: megabyte }

    test('a folder swapped for a link to a folder outside is refused, and nothing outside is read', () => {
      const run = folder('swap-folder')
      const outside = folder('swap-folder-outside')
      put(run, 'artifacts/k3/web/shot.png', 'inside')
      put(outside, 'k3/web/shot.png', 'outside secret')
      const checked = checkArtifact(run, 'artifacts/k3/web/shot.png', limits)
      assert.ok(checked.ok)
      renameSync(join(run, 'artifacts', 'k3'), join(run, 'artifacts', 'k3-moved'))
      symlinkSync(join(outside, 'k3'), join(run, 'artifacts', 'k3'))
      const opened = checked.artifact.open()
      assert.equal(nameOf(opened), 'changed')
      assert.match(opened.ok ? '' : opened.message, /Another file took the place/)
    })

    test('a folder swapped for a link to a folder holding the same file under a second name is refused as a hard link', () => {
      const run = folder('swap-same-file')
      const outside = folder('swap-same-file-outside')
      put(run, 'artifacts/k3/shot.png', 'inside')
      const checked = checkArtifact(run, 'artifacts/k3/shot.png', limits)
      assert.ok(checked.ok)
      linkSync(join(run, 'artifacts', 'k3', 'shot.png'), join(outside, 'shot.png'))
      renameSync(join(run, 'artifacts', 'k3'), join(run, 'artifacts', 'k3-moved'))
      symlinkSync(outside, join(run, 'artifacts', 'k3'))
      assert.equal(nameOf(checked.artifact.open()), 'hard_link')
    })

    test('a folder replaced by another folder that holds the same file is refused', () => {
      const run = folder('swap-replaced')
      put(run, 'artifacts/k3/shot.png', 'inside')
      const checked = checkArtifact(run, 'artifacts/k3/shot.png', limits)
      assert.ok(checked.ok)
      renameSync(join(run, 'artifacts'), join(run, 'artifacts-moved'))
      put(run, 'artifacts/k3/other.png', 'x')
      renameSync(join(run, 'artifacts-moved', 'k3', 'shot.png'), join(run, 'artifacts', 'k3', 'shot.png'))
      const opened = checked.artifact.open()
      assert.equal(nameOf(opened), 'changed')
      assert.match(opened.ok ? '' : opened.message, /"artifacts" was replaced/)
    })

    test('the file swapped for a pipe is refused', { skip: unixOnly('a Windows file system has no FIFOs') }, () => {
      const run = folder('swap-pipe')
      put(run, 'artifacts/c.png', 'inside c')
      const c = checkArtifact(run, 'artifacts/c.png', limits)
      assert.ok(c.ok)
      rmSync(join(run, 'artifacts', 'c.png'))
      execFileSync('mkfifo', [join(run, 'artifacts', 'c.png')])
      const piped = c.artifact.open()
      assert.equal(nameOf(piped), 'changed', "opening a pipe in the file's place does not wait for a writer")
    })

    test('the file swapped for a link or for another file is refused', () => {
      const run = folder('swap-file')
      const outside = folder('swap-file-outside')
      writeFileSync(join(outside, 'secret.txt'), 'outside secret')
      put(run, 'artifacts/a.png', 'inside a')
      put(run, 'artifacts/b.png', 'inside b')
      const a = checkArtifact(run, 'artifacts/a.png', limits)
      const b = checkArtifact(run, 'artifacts/b.png', limits)
      assert.ok(a.ok && b.ok)
      rmSync(join(run, 'artifacts', 'a.png'))
      symlinkSync(join(outside, 'secret.txt'), join(run, 'artifacts', 'a.png'))
      const linked = a.artifact.open()
      assert.equal(nameOf(linked), 'changed')
      assert.match(linked.ok ? '' : linked.message, /became a symbolic link/)
      put(run, 'artifacts/replacement.png', 'replacement')
      renameSync(join(run, 'artifacts', 'replacement.png'), join(run, 'artifacts', 'b.png'))
      assert.equal(nameOf(b.artifact.open()), 'changed')
    })

    test('the run folder itself swapped for a link is refused', () => {
      const parent = folder('swap-root')
      const outside = folder('swap-root-outside')
      const run = join(parent, 'run')
      put(run, 'artifacts/a.png', 'inside')
      put(outside, 'artifacts/a.png', 'outside secret')
      const checked = checkArtifact(run, 'artifacts/a.png', limits)
      assert.ok(checked.ok)
      renameSync(run, join(parent, 'run-moved'))
      symlinkSync(outside, run)
      assert.equal(nameOf(checked.artifact.open()), 'changed')
    })

    test('a file that grows or shrinks after it was opened is refused when read', () => {
      const run = folder('swap-size')
      put(run, 'artifacts/grows.png', 'abc')
      put(run, 'artifacts/shrinks.png', 'abcdef')
      const grows = checkArtifact(run, 'artifacts/grows.png', limits)
      const shrinks = checkArtifact(run, 'artifacts/shrinks.png', limits)
      assert.ok(grows.ok && shrinks.ok)
      const openedGrows = grows.artifact.open()
      const openedShrinks = shrinks.artifact.open()
      assert.ok(openedGrows.ok && openedShrinks.ok)
      appendFileSync(join(run, 'artifacts', 'grows.png'), 'def')
      truncateSync(join(run, 'artifacts', 'shrinks.png'), 2)
      try {
        const grew = openedGrows.file.read()
        const shrank = openedShrinks.file.read()
        assert.equal(nameOf(grew), 'changed')
        assert.match(grew.ok ? '' : grew.message, /grew/)
        assert.equal(nameOf(shrank), 'changed')
        assert.match(shrank.ok ? '' : shrank.message, /shorter/)
      } finally {
        openedGrows.file.close()
        openedShrinks.file.close()
      }
    })

    test('a file that grew past the limit between the check and the open is refused as too large', () => {
      const run = folder('swap-limit')
      put(run, 'artifacts/a.png', 'abc')
      const checked = checkArtifact(run, 'artifacts/a.png', { maxBytes: 4 })
      assert.ok(checked.ok)
      appendFileSync(join(run, 'artifacts', 'a.png'), 'def')
      assert.equal(nameOf(checked.artifact.open()), 'too_large')
    })
  })

  const scope = { schemaVersion: 1, runId: 'run-1', time: '2026-10-05T00:00:00.000Z', origin: 'parent', testId: 'tests/a.retest.ts > saves', attemptId: 'k3v9q0x2mb' } as const

  function events(): RetestEvent[] {
    const lines = [
      { ...scope, sequence: 1, elapsedMs: 10, type: 'evidence.captured', session: 'web', sessionId: 'k3v9q0x2mb:web', kind: 'screenshot', path: 'artifacts/k3v9q0x2mb/web/screenshot-failure-1.png', reason: 'failure' },
      {
        ...scope,
        sequence: 2,
        elapsedMs: 11,
        type: 'diagnostics.finished',
        session: 'web',
        sessionId: 'k3v9q0x2mb:web',
        diagnostics: { app: 'web', sessionId: 'k3v9q0x2mb:web', path: 'diagnostics/k3v9q0x2mb.web.jsonl', console: { state: 'disabled' }, network: { state: 'disabled' } },
      },
      {
        ...scope,
        sequence: 3,
        elapsedMs: 12,
        type: 'evaluation.finished',
        evaluation: {
          checkId: 'saved',
          source: 'test',
          mode: 'required',
          verdict: 'pass',
          criteria: [{ id: 'saved', requirement: 'The task shows as saved.', verdict: 'pass', citations: ['e1'] }],
          criteriaSha256: 'c'.repeat(64),
          evidence: [
            { id: 'e1', kind: 'screenshot', app: 'web', sessionId: 'k3v9q0x2mb:web', attemptId: 'k3v9q0x2mb', capturedAt: '2026-10-05T00:00:00.000Z', path: 'artifacts/k3v9q0x2mb/web/screenshot-evaluation-1.png', sha256: 'd'.repeat(64), bytes: 10 },
            { id: 'e2', kind: 'text', attemptId: 'k3v9q0x2mb', capturedAt: '2026-10-05T00:00:00.000Z', sha256: 'e'.repeat(64), bytes: 5 },
          ],
          durationMs: 5,
        },
      },
    ]
    const reading = readEvents(lines.map((line) => `${JSON.stringify(line)}\n`).join(''))
    assert.ok(reading.ok, reading.ok ? '' : reading.problem)
    return reading.events
  }

  function result(): RunResult {
    return {
      schemaVersion: 1,
      runId: 'run-1',
      retestVersion: '0.0.0',
      startedAt: '2026-10-05T00:00:00.000Z',
      finishedAt: '2026-10-05T00:00:01.000Z',
      complete: true,
      status: 'failed',
      exitCode: 1,
      durationMs: 1000,
      browser: null,
      counts: { passed: 0, failed: 1, error: 0, notRun: 0, inconclusive: 0 },
      files: [
        {
          file: 'tests/a.retest.ts',
          collection: 'ok',
          tests: [
            {
              testId: 'tests/a.retest.ts > saves',
              name: 'saves',
              file: 'tests/a.retest.ts',
              location: { file: 'tests/a.retest.ts', line: 3, column: 1 },
              attemptId: 'k3v9q0x2mb',
              status: 'failed',
              durationMs: 900,
              assertionCount: 1,
              evidence: [{ kind: 'screenshot', path: 'artifacts/k3v9q0x2mb/web/screenshot-failure-1.png', app: 'web', sessionId: 'k3v9q0x2mb:web' }],
              diagnostics: [{ app: 'web', sessionId: 'k3v9q0x2mb:web', path: 'diagnostics/k3v9q0x2mb.web.jsonl', console: { state: 'disabled' }, network: { state: 'disabled' } }],
            },
          ],
        },
      ],
    }
  }

  describe('what a run folder holds against what its records name', () => {
    test('events and result.json name their screenshots, diagnostics and AI check evidence', () => {
      const fromEvents = eventArtifactReferences(events())
      assert.deepEqual(fromEvents, [
        { path: 'artifacts/k3v9q0x2mb/web/screenshot-failure-1.png', kind: 'screenshot', namedBy: 'evidence.captured', testId: 'tests/a.retest.ts > saves', attemptId: 'k3v9q0x2mb', app: 'web', sessionId: 'k3v9q0x2mb:web' },
        { path: 'diagnostics/k3v9q0x2mb.web.jsonl', kind: 'diagnostics', namedBy: 'diagnostics.finished', testId: 'tests/a.retest.ts > saves', attemptId: 'k3v9q0x2mb', app: 'web', sessionId: 'k3v9q0x2mb:web' },
        { path: 'artifacts/k3v9q0x2mb/web/screenshot-evaluation-1.png', kind: 'screenshot', namedBy: 'evaluation.finished', evidenceOf: 'evaluation', testId: 'tests/a.retest.ts > saves', attemptId: 'k3v9q0x2mb', app: 'web', sessionId: 'k3v9q0x2mb:web' },
      ])
      assert.deepEqual(resultArtifactReferences(result()).map((reference) => [reference.path, reference.kind, reference.namedBy]), [
        ['artifacts/k3v9q0x2mb/web/screenshot-failure-1.png', 'screenshot', 'result.json'],
        ['diagnostics/k3v9q0x2mb.web.jsonl', 'diagnostics', 'result.json'],
      ])
    })

    test('the listing names the present, the missing with why, the unreferenced and what it did not follow', () => {
      const run = folder('inventory')
      const outside = folder('inventory-outside')
      writeFileSync(join(outside, 'secret.txt'), 'outside')
      for (const own of ['events.jsonl', 'result.json', 'result.json.partial', 'report.html', 'junit.xml', 'logs/a.log', 'states/s.json']) put(run, own, 'run file')
      put(run, 'artifacts/k3v9q0x2mb/web/screenshot-failure-1.png', 'png')
      put(run, 'diagnostics/k3v9q0x2mb.web.jsonl', '{}\n')
      put(run, 'artifacts/k3v9q0x2mb/web/recording-1.mp4.partial', 'partial video')
      put(run, 'artifacts/k3v9q0x2mb/web/stray.png', 'stray')
      symlinkSync(join(outside, 'secret.txt'), join(run, 'artifacts', 'k3v9q0x2mb', 'web', 'link.png'))
      symlinkSync(join(outside, 'secret.txt'), join(run, 'artifacts', 'k3v9q0x2mb', 'web', 'named-link.png'))
      linkSync(join(outside, 'secret.txt'), join(run, 'artifacts', 'hard.png'))
      const references: ArtifactReference[] = [
        ...eventArtifactReferences(events()),
        ...resultArtifactReferences(result()),
        { path: 'artifacts/k3v9q0x2mb/web/named-link.png', kind: 'screenshot', namedBy: 'evidence.captured' },
        { path: '../escape.png', kind: 'screenshot', namedBy: 'evidence.captured' },
      ]
      const inventory = inventoryArtifacts(run, references)
      assert.deepEqual(inventory.present, [
        { reference: 'artifacts/k3v9q0x2mb/web/screenshot-failure-1.png', size: 3, namedBy: ['evidence.captured', 'result.json'] },
        { reference: 'diagnostics/k3v9q0x2mb.web.jsonl', size: 3, namedBy: ['diagnostics.finished', 'result.json'] },
      ])
      assert.deepEqual(inventory.missing.map((entry) => [entry.reference, entry.reason, entry.namedBy]), [
        ['artifacts/k3v9q0x2mb/web/screenshot-evaluation-1.png', 'missing', ['evaluation.finished']],
        ['artifacts/k3v9q0x2mb/web/named-link.png', 'outside_run_folder', ['evidence.captured']],
        ['../escape.png', 'invalid_reference', ['evidence.captured']],
      ])
      assert.deepEqual(inventory.unreferenced, [
        { reference: 'artifacts/k3v9q0x2mb/web/recording-1.mp4.partial', size: 13, partial: true },
        { reference: 'artifacts/k3v9q0x2mb/web/stray.png', size: 5, partial: false },
      ])
      assert.deepEqual(inventory.refused.map((entry) => [entry.reference, entry.reason]), [
        ['artifacts/hard.png', 'hard_link'],
        ['artifacts/k3v9q0x2mb/web/link.png', 'outside_run_folder'],
      ])
      assert.equal(inventory.truncated, false)
    })

    test('the listing refuses a pipe as not a regular file, in its place among the others', { skip: unixOnly('a Windows file system has no FIFOs') }, () => {
      const run = folder('inventory-pipe')
      const outside = folder('inventory-pipe-outside')
      writeFileSync(join(outside, 'secret.txt'), 'outside')
      mkdirSync(join(run, 'artifacts'))
      linkSync(join(outside, 'secret.txt'), join(run, 'artifacts', 'hard.png'))
      execFileSync('mkfifo', [join(run, 'artifacts', 'pipe')])
      assert.deepEqual(inventoryArtifacts(run, []).refused.map((entry) => [entry.reference, entry.reason]), [
        ['artifacts/hard.png', 'hard_link'],
        ['artifacts/pipe', 'not_regular_file'],
      ])
    })

    test("a link under one of the run's own names is listed as a link, not skipped as the run's own", () => {
      const run = folder('inventory-own-link')
      const outside = folder('inventory-own-link-outside')
      writeFileSync(join(outside, 'events.jsonl'), 'outside')
      symlinkSync(outside, join(run, 'states'))
      symlinkSync(join(outside, 'events.jsonl'), join(run, 'events.jsonl'))
      const inventory = inventoryArtifacts(run, [])
      assert.deepEqual(inventory.refused.map((entry) => [entry.reference, entry.reason]), [
        ['events.jsonl', 'outside_run_folder'],
        ['states', 'outside_run_folder'],
      ])
    })

    test('the listing stops at its entry limit and says so', () => {
      const run = folder('inventory-limit')
      for (let index = 0; index < 5; index++) put(run, `artifacts/${index}.png`, 'x')
      const inventory = inventoryArtifacts(run, [], { maxEntries: 3 })
      assert.equal(inventory.truncated, true)
      assert.ok(inventory.unreferenced.length < 5)
    })

    test('a run folder that cannot be read throws', () => {
      assert.throws(() => inventoryArtifacts(join(folder('inventory-none'), 'none'), []), /could not be read/)
    })
  })

  test('a read never returns the bytes of a file outside the run folder in any of these cases', () => {
    const run = folder('never-outside')
    const outside = folder('never-outside-target')
    writeFileSync(join(outside, 'secret.txt'), 'outside secret')
    mkdirSync(join(run, 'artifacts'))
    symlinkSync(join(outside, 'secret.txt'), join(run, 'artifacts', 'a.png'))
    linkSync(join(outside, 'secret.txt'), join(run, 'artifacts', 'b.png'))
    symlinkSync(outside, join(run, 'artifacts', 'c'))
    for (const reference of ['artifacts/a.png', 'artifacts/b.png', 'artifacts/c/secret.txt', `../${outside.split('/').at(-1) ?? ''}/secret.txt`, join(outside, 'secret.txt')]) {
      const read = readArtifactFile(run, reference, { maxBytes: megabyte })
      assert.equal(read.ok, false, reference)
    }
    assert.equal(readFileSync(join(outside, 'secret.txt'), 'utf8'), 'outside secret')
  })

  describe('recording artifact references', () => {
    const recording: RecordingRecord = { recordingId: 'r1', sequence: 1, testId: 'tests/a.retest.ts > saves', attemptId: 'k3v9q0x2mb', app: 'web', sessionId: 'k3v9q0x2mb:web', status: 'partial', gaps: [{ code: 'recording_lost', message: 'recording stopped' }], path: 'artifacts/k3v9q0x2mb/web/recording-1.mp4', partialPath: 'artifacts/k3v9q0x2mb/web/recording-1.mp4.partial' }
    const stamped = (bodies: EventBody[]): RetestEvent[] => bodies.map((body, sequence) => ({ schemaVersion: 1, runId: 'run-1', origin: 'parent', time: '2026-10-05T00:00:00Z', elapsedMs: sequence, sequence, ...body }))
    const ended: EventBody = { type: 'recording.finished', testId: recording.testId, attemptId: recording.attemptId, sessionId: recording.sessionId, recording }
    const removal: EventBody = { type: 'artifact.removed', path: recording.path ?? assert.fail(), kind: 'recording', reason: 'passed_attempt_recording', moment: 'attempt_finished', bytes: 12 }

    test('events and results name video and partial files with the recording identity', () => {
      const named = eventArtifactReferences(stamped([ended]))
      const expected = [recording.path, recording.partialPath].map((path) => ({ path, kind: 'recording', namedBy: 'recording.finished', testId: recording.testId, attemptId: recording.attemptId, app: recording.app, sessionId: recording.sessionId }))
      assert.deepEqual(named, expected)
      const run = result()
      const tested = run.files[0]?.tests[0] ?? assert.fail()
      tested.recordings = [recording]
      assert.deepEqual(resultArtifactReferences(run).filter((reference) => reference.kind === 'recording'), expected.map((reference) => ({ ...reference, namedBy: 'result.json' })))
    })

    test('successful retention removes the video reference but a failed unlink restores it', () => {
      assert.deepEqual(eventArtifactReferences(stamped([ended, removal])).map((reference) => reference.path), [recording.partialPath])
      const { bytes: _bytes, ...failed } = removal
      assert.deepEqual(eventArtifactReferences(stamped([ended, removal, { ...failed, type: 'artifact.removal_failed', message: 'unlink refused' }])).map((reference) => reference.path), [recording.path, recording.partialPath])
      const run = result()
      const tested = run.files[0]?.tests[0] ?? assert.fail()
      tested.recordings = [{ ...recording, removed: 'passed_attempt_recording' }]
      assert.deepEqual(resultArtifactReferences(run).filter((reference) => reference.kind === 'recording').map((reference) => reference.path), [recording.partialPath])
    })
  })

  test('frame and diagnostics evaluation references preserve their kinds and nested frame paths in events and results', () => {
    const root = projectFolder()
    const runEvents = [...extendedEvidenceRun(root, 'frames'), ...extendedEvidenceRun(root, 'diagnostics')]
    for (const references of [eventArtifactReferences(runEvents), resultArtifactReferences(resultOf(extendedEvidenceRun(root, 'frames'))), resultArtifactReferences(resultOf(extendedEvidenceRun(root, 'diagnostics')))]) {
      const evaluated = references.filter((reference) => reference.evidenceOf === 'evaluation')
      assert.ok(evaluated.length > 0)
      for (const reference of evaluated) assert.equal(reference.kind, reference.path === evaluationDiagnosticsPath ? 'diagnostics' : 'frames')
    }
    const paths = eventArtifactReferences(runEvents).map((reference) => reference.path)
    for (const path of [evaluationFramePath, missingEvaluationFramePath, evaluationDiagnosticsPath]) assert.ok(paths.includes(path), path)
  })
})

describe('artifact retention', () => {
  const temporary: string[] = []
  after(() => {
    for (const dir of temporary) rmSync(dir, { recursive: true, force: true })
  })

  function folder(name: string): string {
    const made = mkdtempSync(join(tmpdir(), `retest-retention-${name}-`))
    temporary.push(made)
    return made
  }

  function put(root: string, reference: string, text: string): void {
    const path = join(root, ...reference.split('/'))
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, text)
  }

  const passed = 'a1'
  const failed = 'a2'
  const recordingOf = (attemptId: string, name: string): string => `artifacts/${attemptId}/web/${name}`

  // A run with one passed and one failed attempt, each with a recording, a thumbnail of it and a failure screenshot;
  // a recording of the passed attempt an AI check judged; diagnostics; a lost recording's partial; and the run's files.
  function runFolder(): { run: string; references: ArtifactReference[] } {
    const run = folder('run')
    const references: ArtifactReference[] = []
    for (const attemptId of [passed, failed]) {
      const owner = { testId: `tests/a.retest.ts > ${attemptId}`, attemptId, app: 'web', sessionId: `${attemptId}:web` }
      put(run, recordingOf(attemptId, 'recording-1.mp4'), `video ${attemptId}`)
      put(run, recordingOf(attemptId, 'thumbnail-recording-1.jpg'), `thumb ${attemptId}`)
      put(run, recordingOf(attemptId, 'screenshot-failure-1.png'), `shot ${attemptId}`)
      put(run, `diagnostics/${attemptId}.web.jsonl`, '{}\n')
      references.push(
        { path: recordingOf(attemptId, 'recording-1.mp4'), kind: 'recording', namedBy: 'recording.finished', ...owner },
        { path: recordingOf(attemptId, 'thumbnail-recording-1.jpg'), kind: 'thumbnail', namedBy: 'recording.finished', of: recordingOf(attemptId, 'recording-1.mp4'), ...owner },
        { path: recordingOf(attemptId, 'screenshot-failure-1.png'), kind: 'screenshot', namedBy: 'evidence.captured', ...owner },
        { path: `diagnostics/${attemptId}.web.jsonl`, kind: 'diagnostics', namedBy: 'diagnostics.finished', ...owner },
      )
    }
    put(run, recordingOf(passed, 'recording-2.mp4'), 'judged video')
    references.push(
      { path: recordingOf(passed, 'recording-2.mp4'), kind: 'recording', namedBy: 'recording.finished', attemptId: passed, sessionId: `${passed}:web` },
      { path: recordingOf(passed, 'recording-2.mp4'), kind: 'recording', namedBy: 'evaluation.finished', evidenceOf: 'evaluation', attemptId: passed },
    )
    put(run, recordingOf(passed, 'recording-3.mp4.partial'), 'lost video')
    put(run, recordingOf(failed, 'recording-2.mp4.partial'), 'lost but kept as partial evidence')
    references.push({ path: recordingOf(failed, 'recording-2.mp4.partial'), kind: 'recording', namedBy: 'recording.lost', attemptId: failed })
    put(run, 'diagnostics/stray.jsonl.partial', 'not a recording')
    for (const own of ['events.jsonl', 'result.json', 'result.json.partial', 'logs/a.log']) put(run, own, 'run file')
    return { run, references }
  }

  function recorder(): RetentionRecorder & { records: (ArtifactRemovalRequestedRecord | ArtifactRemovedRecord | ArtifactRemovalFailedRecord)[] } {
    const records: (ArtifactRemovalRequestedRecord | ArtifactRemovedRecord | ArtifactRemovalFailedRecord)[] = []
    return { records, removing: (record) => { records.push(record); return true }, removed: (record) => { records.push(record) }, failed: (record) => { records.push(record) } }
  }

  describe('planning what to keep', () => {
    test('when only failures are kept, a passed attempt loses its recording and the thumbnail made from it, and nothing else', () => {
      const { run, references } = runFolder()
      const inventory = inventoryArtifacts(run, references)
      const plan = planRetention({ moment: { kind: 'attempt_finished', attemptId: passed, status: 'passed' }, rules: { recordings: 'failures' }, references, inventory })
      assert.deepEqual(plan.removals, [
        { reference: recordingOf(passed, 'recording-1.mp4'), kind: 'recording', reason: 'passed_attempt_recording', owner: { testId: 'tests/a.retest.ts > a1', attemptId: passed, app: 'web', sessionId: 'a1:web' } },
        { reference: recordingOf(passed, 'thumbnail-recording-1.jpg'), kind: 'thumbnail', reason: 'thumbnail_of_removed', owner: { testId: 'tests/a.retest.ts > a1', attemptId: passed, app: 'web', sessionId: 'a1:web' } },
      ])
      assert.deepEqual(plan.kept, [{ reference: recordingOf(passed, 'recording-2.mp4'), why: "an AI check's evidence names it (evaluation.finished)" }])
    })

    test('an attempt that did not pass, or rules that keep every recording, remove nothing', () => {
      const { run, references } = runFolder()
      const inventory = inventoryArtifacts(run, references)
      for (const status of ['failed', 'error', 'inconclusive', 'not_run', 'skipped'] as const) {
        assert.deepEqual(planRetention({ moment: { kind: 'attempt_finished', attemptId: failed, status }, rules: { recordings: 'failures' }, references, inventory }).removals, [], status)
      }
      assert.deepEqual(planRetention({ moment: { kind: 'attempt_finished', attemptId: passed, status: 'passed' }, rules: { recordings: 'all' }, references, inventory }).removals, [])
    })

    test('a recording another attempt or another kind of record names is kept, and so is one that is not there', () => {
      const run = folder('shared')
      put(run, 'artifacts/a1/web/recording-1.mp4', 'video')
      put(run, 'artifacts/a1/web/recording-2.mp4', 'video')
      const references: ArtifactReference[] = [
        { path: 'artifacts/a1/web/recording-1.mp4', kind: 'recording', namedBy: 'recording.finished', attemptId: passed },
        { path: 'artifacts/a1/web/recording-1.mp4', kind: 'recording', namedBy: 'recording.finished', attemptId: failed },
        { path: 'artifacts/a1/web/recording-2.mp4', kind: 'recording', namedBy: 'recording.finished', attemptId: passed },
        { path: 'artifacts/a1/web/recording-2.mp4', kind: 'screenshot', namedBy: 'evidence.captured', attemptId: passed },
        { path: 'artifacts/a1/web/recording-9.mp4', kind: 'recording', namedBy: 'recording.finished', attemptId: passed },
        { path: 'diagnostics/odd.mp4', kind: 'recording', namedBy: 'recording.finished', attemptId: passed },
      ]
      const plan = planRetention({ moment: { kind: 'attempt_finished', attemptId: passed, status: 'passed' }, rules: { recordings: 'failures' }, references, inventory: inventoryArtifacts(run, references) })
      assert.deepEqual(plan.removals, [])
      assert.deepEqual(plan.kept.map((kept) => [kept.reference, kept.why]), [
        ['artifacts/a1/web/recording-1.mp4', 'recording.finished names it as a recording of attempt a2'],
        ['artifacts/a1/web/recording-2.mp4', 'evidence.captured names it as a screenshot'],
        ['artifacts/a1/web/recording-9.mp4', 'it is not present'],
        ['diagnostics/odd.mp4', 'it is not inside artifacts/'],
      ])
    })

    test('when the run finishes, the partials no record names go, and every other file stays', () => {
      const { run, references } = runFolder()
      const plan = planRetention({ moment: { kind: 'run_finished' }, rules: { recordings: 'failures' }, references, inventory: inventoryArtifacts(run, references) })
      assert.deepEqual(plan.removals, [{ reference: recordingOf(passed, 'recording-3.mp4.partial'), kind: 'partial', reason: 'lost_recording_partial', owner: {} }])
    })

    test('nothing a record names is planned for removal at either moment while the rules keep every recording', () => {
      const { run, references } = runFolder()
      const inventory = inventoryArtifacts(run, references)
      const named = new Set(references.map((reference) => reference.path))
      const plans: RetentionPlan[] = [
        planRetention({ moment: { kind: 'run_finished' }, rules: { recordings: 'all' }, references, inventory }),
        planRetention({ moment: { kind: 'attempt_finished', attemptId: passed, status: 'passed' }, rules: { recordings: 'all' }, references, inventory }),
        planRetention({ moment: { kind: 'attempt_finished', attemptId: failed, status: 'failed' }, rules: { recordings: 'failures' }, references, inventory }),
      ]
      for (const plan of plans) for (const removal of plan.removals) assert.equal(named.has(removal.reference), false, removal.reference)
    })
  })

  describe('applying a plan', () => {
    test('each removal is recorded before its file goes, and only the planned files go', () => {
      const { run, references } = runFolder()
      const inventory = inventoryArtifacts(run, references)
      const plan = planRetention({ moment: { kind: 'attempt_finished', attemptId: passed, status: 'passed' }, rules: { recordings: 'failures' }, references, inventory })
      const seenAtRecord: boolean[] = []
      const records: ArtifactRemovedRecord[] = []
      const requests: ArtifactRemovalRequestedRecord[] = []
      const seenAtCompletion: boolean[] = []
      const outcome = applyRetention(run, plan, {
        removing: (record) => {
          seenAtRecord.push(existsSync(join(run, record.path)))
          requests.push(record)
          return true
        },
        removed: (record) => {
          seenAtCompletion.push(existsSync(join(run, record.path)))
          records.push(record)
        },
        failed: () => assert.fail('no removal failed'),
      })
      assert.deepEqual(seenAtRecord, [true, true], 'each file was still there when its request was recorded')
      assert.deepEqual(seenAtCompletion, [false, false], 'each completion is recorded only after the file goes')
      assert.deepEqual(requests, records.map((record) => ({ ...record, type: 'artifact.removal_requested' })))
      assert.deepEqual(outcome.refused, [])
      assert.deepEqual(outcome.removed, records)
      assert.deepEqual(records, [
        { type: 'artifact.removed', path: recordingOf(passed, 'recording-1.mp4'), kind: 'recording', reason: 'passed_attempt_recording', moment: 'attempt_finished', bytes: 'video a1'.length, testId: 'tests/a.retest.ts > a1', attemptId: passed, session: 'web', sessionId: 'a1:web' },
        { type: 'artifact.removed', path: recordingOf(passed, 'thumbnail-recording-1.jpg'), kind: 'thumbnail', reason: 'thumbnail_of_removed', moment: 'attempt_finished', bytes: 'thumb a1'.length, testId: 'tests/a.retest.ts > a1', attemptId: passed, session: 'web', sessionId: 'a1:web' },
      ])
      assert.equal(existsSync(join(run, recordingOf(passed, 'recording-1.mp4'))), false)
      assert.equal(existsSync(join(run, recordingOf(passed, 'thumbnail-recording-1.jpg'))), false)
      for (const kept of [recordingOf(passed, 'recording-2.mp4'), recordingOf(passed, 'screenshot-failure-1.png'), recordingOf(failed, 'recording-1.mp4'), recordingOf(failed, 'thumbnail-recording-1.jpg'), 'diagnostics/a1.web.jsonl']) {
        assert.ok(existsSync(join(run, kept)), kept)
      }
    })

    test('at the end of the run the unnamed partial goes and the named one stays', () => {
      const { run, references } = runFolder()
      const plan = planRetention({ moment: { kind: 'run_finished' }, rules: { recordings: 'all' }, references, inventory: inventoryArtifacts(run, references) })
      const log = recorder()
      const outcome = applyRetention(run, plan, log)
      assert.deepEqual(outcome.removed.map((record) => [record.path, record.kind, record.reason, record.moment]), [[recordingOf(passed, 'recording-3.mp4.partial'), 'partial', 'lost_recording_partial', 'run_finished']])
      assert.ok(existsSync(join(run, recordingOf(failed, 'recording-2.mp4.partial'))))
      assert.ok(existsSync(join(run, 'diagnostics/stray.jsonl.partial')))
      assert.ok(existsSync(join(run, 'result.json.partial')))
    })

    test('a plan that names a file outside artifacts/, or a recording as a partial, is refused and the file stays', () => {
      const run = folder('outside-artifacts')
      put(run, 'diagnostics/a.jsonl', '{}')
      put(run, 'artifacts/a1/web/recording-1.mp4', 'video')
      put(run, 'result.json', '{}')
      const plan: RetentionPlan = {
        moment: { kind: 'run_finished' },
        removals: [
          { reference: 'diagnostics/a.jsonl', kind: 'diagnostics', reason: 'lost_recording_partial', owner: {} },
          { reference: 'result.json', kind: 'report', reason: 'lost_recording_partial', owner: {} },
          { reference: 'artifacts/a1/web/recording-1.mp4', kind: 'partial', reason: 'lost_recording_partial', owner: {} },
          { reference: 'artifacts/../result.json', kind: 'recording', reason: 'passed_attempt_recording', owner: {} },
        ],
        kept: [],
      }
      const log = recorder()
      const outcome = applyRetention(run, plan, log)
      assert.deepEqual(outcome.removed, [])
      assert.deepEqual(log.records, [])
      assert.deepEqual(outcome.refused.map((entry) => entry.reason), ['not_removable', 'not_removable', 'not_removable', 'not_removable'])
      for (const kept of ['diagnostics/a.jsonl', 'result.json', 'artifacts/a1/web/recording-1.mp4']) assert.ok(existsSync(join(run, kept)), kept)
    })

    test('a planned file that became a link to a file outside is refused, recorded nowhere, and the outside file stays', () => {
      const { run, references } = runFolder()
      const outside = folder('outside')
      writeFileSync(join(outside, 'precious.mp4'), 'precious')
      const plan = planRetention({ moment: { kind: 'attempt_finished', attemptId: passed, status: 'passed' }, rules: { recordings: 'failures' }, references, inventory: inventoryArtifacts(run, references) })
      rmSync(join(run, recordingOf(passed, 'recording-1.mp4')))
      symlinkSync(join(outside, 'precious.mp4'), join(run, recordingOf(passed, 'recording-1.mp4')))
      const log = recorder()
      const outcome = applyRetention(run, plan, log)
      assert.deepEqual(outcome.refused.map((entry) => [entry.reference, entry.reason]), [[recordingOf(passed, 'recording-1.mp4'), 'outside_run_folder']])
      assert.equal(readFileSync(join(outside, 'precious.mp4'), 'utf8'), 'precious')
      assert.deepEqual(log.records.map((record) => [record.type, record.path]), [['artifact.removal_requested', recordingOf(passed, 'thumbnail-recording-1.jpg')], ['artifact.removed', recordingOf(passed, 'thumbnail-recording-1.jpg')]])
    })

    test('a folder swapped for a link after the removal was recorded is caught before the unlink: the outside file stays and the failure is recorded', () => {
      const { run, references } = runFolder()
      const outside = folder('swap')
      mkdirSync(join(outside, 'web'))
      writeFileSync(join(outside, 'web', 'recording-1.mp4'), 'precious')
      writeFileSync(join(outside, 'web', 'thumbnail-recording-1.jpg'), 'precious thumbnail')
      const plan = planRetention({ moment: { kind: 'attempt_finished', attemptId: passed, status: 'passed' }, rules: { recordings: 'failures' }, references, inventory: inventoryArtifacts(run, references) })
      const records: (ArtifactRemovalRequestedRecord | ArtifactRemovedRecord | ArtifactRemovalFailedRecord)[] = []
      let swapped = false
      const outcome = applyRetention(run, plan, {
        removing: (record) => {
          records.push(record)
          if (swapped) return true
          swapped = true
          renameSync(join(run, 'artifacts', passed), join(run, 'artifacts', `${passed}-moved`))
          symlinkSync(outside, join(run, 'artifacts', passed))
          return true
        },
        removed: () => assert.fail('a swapped file must not be removed'),
        failed: (record) => records.push(record),
      })
      assert.equal(readFileSync(join(outside, 'web', 'recording-1.mp4'), 'utf8'), 'precious')
      assert.equal(readFileSync(join(outside, 'web', 'thumbnail-recording-1.jpg'), 'utf8'), 'precious thumbnail')
      assert.deepEqual(outcome.removed, [])
      assert.deepEqual(outcome.refused.map((entry) => [entry.reference, entry.reason]), [
        [recordingOf(passed, 'recording-1.mp4'), 'changed'],
        [recordingOf(passed, 'thumbnail-recording-1.jpg'), 'outside_run_folder'],
      ])
      assert.deepEqual(records.map((record) => [record.type, record.path]), [
        ['artifact.removal_requested', recordingOf(passed, 'recording-1.mp4')],
        ['artifact.removal_failed', recordingOf(passed, 'recording-1.mp4')],
      ])
      const failure = records[1]
      assert.ok(failure?.type === 'artifact.removal_failed')
      assert.match(failure.message, /was replaced/)
      assert.ok(existsSync(join(run, 'artifacts', `${passed}-moved`, 'web', 'recording-1.mp4')), "the run's own file was not removed either")
    })

    test('a removal whose record cannot be written keeps its file', () => {
      const { run, references } = runFolder()
      const plan = planRetention({ moment: { kind: 'run_finished' }, rules: { recordings: 'all' }, references, inventory: inventoryArtifacts(run, references) })
      const outcome = applyRetention(run, plan, {
        removing: () => {
          throw new Error('the event log is closed')
        },
        removed: () => assert.fail('nothing was removed'),
        failed: () => assert.fail('nothing was removed, so nothing failed'),
      })
      assert.deepEqual(outcome.refused.map((entry) => entry.reason), ['unrecorded'])
      assert.match(outcome.refused[0]?.message ?? '', /the event log is closed/)
      assert.ok(existsSync(join(run, recordingOf(passed, 'recording-3.mp4.partial'))))
    })
  })

  test('a directory swapped after final verification is refused before unlinking through its verified handle', () => {
    const { run, references } = runFolder()
    const outside = folder('after-verify')
    writeFileSync(join(outside, 'recording-1.mp4'), 'precious outside file')
    const reference = recordingOf(passed, 'recording-1.mp4')
    const plan = planRetention({ moment: { kind: 'attempt_finished', attemptId: passed, status: 'passed' }, rules: { recordings: 'failures' }, references, inventory: inventoryArtifacts(run, references) })
    const original = CheckedArtifact.prototype.verify
    let swapped = false
    const hook = mock.method(CheckedArtifact.prototype, 'verify', function (this: CheckedArtifact) {
      const problem = original.call(this)
      if (this.reference === reference && problem === undefined && !swapped) {
        swapped = true
        renameSync(join(run, 'artifacts', passed, 'web'), join(run, 'artifacts', passed, 'web-moved'))
        symlinkSync(outside, join(run, 'artifacts', passed, 'web'))
      }
      return problem
    })
    try {
      const outcome = applyRetention(run, { ...plan, removals: plan.removals.filter((removal) => removal.reference === reference) }, recorder())
      assert.ok(swapped, 'the swap happened after verification accepted the intended file')
      assert.ok(existsSync(join(outside, 'recording-1.mp4')), 'the outside file survives')
      assert.equal(readFileSync(join(outside, 'recording-1.mp4'), 'utf8'), 'precious outside file')
      assert.ok(existsSync(join(run, 'artifacts', passed, 'web-moved', 'recording-1.mp4')), 'the intended file remains present')
      assert.deepEqual(outcome.removed, [])
      assert.equal(outcome.refused[0]?.reason, 'changed')
      assert.match(outcome.refused[0]?.message ?? '', /replaced|changed/)
    } finally { hook.mock.restore() }
  })

  test('a thumbnail shared with a retained recording is kept with its other owner reason', () => {
    const { run, references } = runFolder()
    const thumbnail = recordingOf(passed, 'thumbnail-recording-1.jpg')
    references.push({ path: thumbnail, kind: 'thumbnail', namedBy: 'recording.finished', of: recordingOf(failed, 'recording-1.mp4'), attemptId: failed, sessionId: `${failed}:web` })
    const plan = planRetention({ moment: { kind: 'attempt_finished', attemptId: passed, status: 'passed' }, rules: { recordings: 'failures' }, references, inventory: inventoryArtifacts(run, references) })
    assert.ok(plan.removals.some((removal) => removal.reference === recordingOf(passed, 'recording-1.mp4')))
    assert.ok(!plan.removals.some((removal) => removal.reference === recordingOf(failed, 'recording-1.mp4')))
    assert.ok(!plan.removals.some((removal) => removal.reference === thumbnail), 'the failed recording still owns the thumbnail')
    assert.match(plan.kept.find((kept) => kept.reference === thumbnail)?.why ?? '', /recording.finished.*attempt a2|retained recording/)
  })

  test('a swap inside the unlink call cannot redirect deletion outside the opened parent directory', () => {
    const { run, references } = runFolder()
    const outside = folder('unlink-boundary')
    writeFileSync(join(outside, 'recording-1.mp4'), 'precious outside file')
    const reference = recordingOf(passed, 'recording-1.mp4')
    const plan = planRetention({ moment: { kind: 'attempt_finished', attemptId: passed, status: 'passed' }, rules: { recordings: 'failures' }, references, inventory: inventoryArtifacts(run, references) })
    const original = fs.unlinkSync
    let swapped = false
    // Windows refuses to rename a folder that is a process's working directory, which the removal makes the parent, so
    // there the swap itself is refused, as a folder in use, and the removal goes on in the folder that stayed.
    let swapRefused: string | undefined
    const hook = mock.method(fs, 'unlinkSync', (path: PathLike) => {
      if (typeof path === 'string' && path.endsWith('recording-1.mp4') && !swapped) {
        swapped = true
        try {
          renameSync(join(run, 'artifacts', passed, 'web'), join(run, 'artifacts', passed, 'web-moved'))
        } catch (error) {
          if (process.platform !== 'win32') throw error
          swapRefused = error instanceof Error && 'code' in error ? String(error.code) : String(error)
        }
        if (swapRefused === undefined) symlinkSync(outside, join(run, 'artifacts', passed, 'web'))
      }
      original(path)
    })
    syncBuiltinESMExports()
    try {
      const outcome = applyRetention(run, { ...plan, removals: plan.removals.filter((removal) => removal.reference === reference) }, recorder())
      assert.ok(swapped)
      assert.equal(swapRefused, process.platform === 'win32' ? 'EBUSY' : undefined, 'only Windows refuses to rename the folder removal is anchored in, as a folder in use')
      assert.ok(existsSync(join(outside, 'recording-1.mp4')), 'unlink must stay anchored to the verified parent even inside the call boundary')
      assert.equal(readFileSync(join(outside, 'recording-1.mp4'), 'utf8'), 'precious outside file')
      assert.equal(outcome.removed.length, 1, 'the original entry was removed through its opened parent')
      assert.ok(!existsSync(join(run, 'artifacts', passed, 'web-moved', 'recording-1.mp4')))
      if (swapRefused !== undefined) assert.ok(!existsSync(join(run, 'artifacts', passed, 'web', 'recording-1.mp4')), 'the entry was removed from the folder that stayed')
    } finally { hook.mock.restore(); syncBuiltinESMExports() }
  })

  describe('retention records in EventLog', () => {
    function setup(): { store: RunStore; log: EventLog; failures: Failure[]; plan: RetentionPlan; events: RetestEvent[] } {
      const root = projectFolder()
      const store = RunStore.create(join(root, 'run'))
      mkdirSync(join(store.directory, 'artifacts'))
      for (const [path, bytes] of Object.entries({ ...configFiles(), [recordingPath]: mp4() })) {
        mkdirSync(join(store.directory, path, '..'), { recursive: true })
        writeFileSync(join(store.directory, path), bytes)
      }
      const failures: Failure[] = []
      const log = new EventLog({ runId: 'run-1', store, reporters: [], elapsedMs: () => 0, onFailure: (failure) => failures.push(failure) })
      const events = recordedRun(root)
      for (const event of events) {
        const { schemaVersion: _schema, runId: _run, sequence: _sequence, time: _time, elapsedMs: _elapsed, origin, ...body } = event
        log.emit(body, origin)
      }
      const testId = events.find((event) => event.type === 'test.started')?.testId
      assert.ok(testId)
      const plan: RetentionPlan = { moment: { kind: 'attempt_finished', attemptId: 'k3v9q0x2mb', status: 'passed' }, kept: [], removals: [{ reference: recordingPath, kind: 'recording', reason: 'passed_attempt_recording', owner: { testId, attemptId: 'k3v9q0x2mb', app: 'web', sessionId: 'k3v9q0x2mb:web' } }] }
      return { store, log, failures, plan, events }
    }

    test('the real EventLog append failure keeps a retention file', async () => {
      const { store, log, failures, plan } = setup()
      const hook = mock.method(store, 'appendEvent', () => { throw new Error('synthetic append failure') })
      try {
        const eventRecorder = { removing: (record: Parameters<EventLog['emit']>[0]) => log.emitPersisted(record), removed: (record: Parameters<EventLog['emit']>[0]) => { log.emit(record) }, failed: (record: Parameters<EventLog['emit']>[0]) => { log.emit(record) } }
        const outcome = applyRetention(store.directory, plan, eventRecorder)
        assert.ok(existsSync(join(store.directory, recordingPath)), 'a swallowed append error must not authorize deletion')
        assert.deepEqual(outcome.removed, [])
        assert.equal(outcome.refused[0]?.reason, 'unrecorded')
        assert.equal(failures[0]?.class, 'reporting_failed')
      } finally { hook.mock.restore(); await log.flush(); store.close() }
    })

    test('a recorder that dies after persisting the request leaves present evidence with removal not confirmed', async () => {
      const { store, log, plan } = setup()
      try {
        const eventRecorder = { removing: (record: Parameters<EventLog['emit']>[0]): never => { log.emit(record); throw new Error('recorder died after request') }, removed: () => assert.fail('completion must not occur'), failed: () => assert.fail('the recorder did not authorize unlink') }
        const outcome = applyRetention(store.directory, plan, eventRecorder)
        assert.ok(existsSync(join(store.directory, recordingPath)))
        assert.deepEqual(outcome.removed, [])
        const read = readEvents(readFileSync(join(store.directory, 'events.jsonl'), 'utf8'))
        assert.ok(read.ok, read.ok ? '' : read.problem)
        assert.ok(eventArtifactReferences(read.events).some((reference) => reference.path === recordingPath), 'a request alone must keep the recording reference')
        const result = rebuildResult(read.events)
        const recording = result.files.flatMap((file) => file.tests).flatMap((each) => each.recordings ?? []).find((each) => each.path === recordingPath)
        assert.ok(recording)
        assert.equal(recording.removed, undefined)
        assert.equal(recording.removalPending, true)
        const inputRecording = read.events.find((event) => event.type === 'recording.finished')
        assert.ok(inputRecording?.type === 'recording.finished')
        assert.equal(inputRecording.recording.removalPending, undefined, 'reconstruction must not modify the input event')
        const html = await buildReport({ directory: store.directory, shown: 'run', source: 'events.jsonl', result, events: read.events, warnings: [] })
        assert.ok(html.includes('Present, removal not confirmed'))
        assert.ok(!html.includes('was removed after the test passed'))
      } finally { await log.flush(); store.close() }
    })

    test('successful retention persists request while present and completion only after unlink', async () => {
      const { store, log, plan } = setup()
      const states: boolean[] = []
      try {
        const eventRecorder = { removing: (record: Parameters<EventLog['emit']>[0]) => { states.push(existsSync(join(store.directory, recordingPath))); return log.emitPersisted(record) }, removed: (record: Parameters<EventLog['emit']>[0]) => { states.push(existsSync(join(store.directory, recordingPath))); log.emit(record) }, failed: () => assert.fail('removal must succeed') }
        const outcome = applyRetention(store.directory, plan, eventRecorder)
        assert.equal(outcome.removed.length, 1)
        assert.deepEqual(states, [true, false])
        const read = readEvents(readFileSync(join(store.directory, 'events.jsonl'), 'utf8'))
        assert.ok(read.ok, read.ok ? '' : read.problem)
        assert.deepEqual(read.events.filter((event) => event.type.startsWith('artifact.')).map((event) => event.type), ['artifact.removal_requested', 'artifact.removed'])
      } finally { await log.flush(); store.close() }
    })
  })
})

describe('RunStore and saved states', () => {
  function scratch(): string {
    return tempFolder('store-')
  }

  // A file nobody may read is one a pass cannot read; Windows has no such mode, and root reads it anyway.
  const unreadable = unixOnly('a mode that refuses reading exists only on Unix') || (process.getuid?.() === 0 ? 'root reads a file whatever its mode' : false)

  /**
   * Every whole-file read and write of a file in `folder` from now on, by its path in the folder, through the module
   * bindings the store reads with. `take` hands over what was seen since the last time, sorted, and starts again.
   */
  function fileAccess(t: TestContext, folder: string): { take(): { reads: string[]; writes: string[] } } {
    const reads = t.mock.method(fs, 'readFileSync')
    const writes = t.mock.method(fs, 'writeFileSync')
    syncBuiltinESMExports()
    t.after(() => {
      reads.mock.restore()
      writes.mock.restore()
      syncBuiltinESMExports()
    })
    const within = (calls: readonly { arguments: readonly unknown[] }[]): string[] => calls
      .map((call) => call.arguments[0])
      // The path in the folder with forward slashes, as the assertions name it on every system.
      .flatMap((path) => (typeof path === 'string' && path.startsWith(`${folder}${sep}`) ? [path.slice(folder.length + 1).split(sep).join('/')] : []))
      .sort()
    return {
      take: () => {
        const seen = { reads: within(reads.mock.calls), writes: within(writes.mock.calls) }
        reads.mock.resetCalls()
        writes.mock.resetCalls()
        return seen
      },
    }
  }

  /** One console record of a diagnostics artifact, as its line is written. */
  function consoleLine(id: string, text: string): string {
    const record = { type: 'console', testId: 'a.retest.ts > saves', attemptId: 'k3v9q0x2mb', app: 'web', sessionId: 'k3v9q0x2mb:web', id, consoleType: 'log', level: 'info', origin: 'page', text: { text, truncated: false, length: text.length }, time: '2026-10-03T00:00:00.000Z' }
    return `${JSON.stringify(record)}\n`
  }

  const event: RetestEvent = {
    schemaVersion: 1,
    runId: 'run-1',
    sequence: 0,
    time: '2026-09-30T09:15:00.000Z',
    elapsedMs: 0,
    origin: 'parent',
    type: 'browser.started',
    product: 'Chrome',
    version: '140',
    userAgent: 'Chrome/140',
    pid: 4242,
    executablePath: '/opt/chromium/chrome',
  }

  const result: RunResult = {
    schemaVersion: 1,
    runId: 'run-1',
    retestVersion: '0.0.0',
    startedAt: '2026-09-30T09:15:00.000Z',
    finishedAt: '2026-09-30T09:15:01.000Z',
    complete: true,
    status: 'passed',
    exitCode: 0,
    durationMs: 1000,
    browser: null,
    counts: { passed: 0, failed: 0, error: 0, notRun: 0, inconclusive: 0 },
    files: [],
  }

  describe('RunStore', () => {
    test('creates the folder, its logs folder and events.jsonl', () => {
      const folder = join(scratch(), 'nested', 'run')
      const store = RunStore.create(folder)
      store.close()
      assert.deepEqual(readdirSync(folder).sort(), ['events.jsonl', 'logs'])
      assert.equal(store.directory, folder)
    })

    test('takes an existing empty folder', () => {
      const folder = scratch()
      RunStore.create(folder).close()
      assert.ok(existsSync(join(folder, 'events.jsonl')))
    })

    test('refuses a folder that already holds files, and touches nothing in it', () => {
      const folder = scratch()
      writeFileSync(join(folder, 'result.json'), 'an earlier run')
      assert.throws(() => RunStore.create(folder), (error: unknown) => {
        assert.ok(error instanceof RunFolderError)
        assert.equal(error.failure.class, 'usage')
        assert.match(error.message, /already holds files/)
        return true
      })
      assert.deepEqual(readdirSync(folder), ['result.json'])
      assert.equal(readFileSync(join(folder, 'result.json'), 'utf8'), 'an earlier run')
    })

    test('two runs cannot share a folder', () => {
      const folder = scratch()
      const first = RunStore.create(folder)
      assert.throws(() => RunStore.create(folder), RunFolderError)
      first.close()
    })

    test('a path that is a file is refused', () => {
      const file = join(scratch(), 'taken')
      writeFileSync(file, '')
      assert.throws(() => RunStore.create(file), /a file is already there/)
    })

    test('writes one event per line', () => {
      const folder = scratch()
      const store = RunStore.create(folder)
      store.appendEvent(event)
      store.appendEvent({ ...event, sequence: 1 })
      store.close()
      const lines = readFileSync(join(folder, 'events.jsonl'), 'utf8').split('\n')
      assert.equal(lines.length, 3)
      assert.equal(lines[2], '')
      assert.deepEqual(JSON.parse(lines[1] ?? ''), { ...event, sequence: 1 })
    })

    test('appends logs, and never replaces an artifact', () => {
      const folder = scratch()
      const store = RunStore.create(folder)
      store.appendLog('logs/a.log', 'one\n')
      store.appendLog('logs/a.log', 'two\n')
      store.writeArtifact('artifacts/shot.png', new Uint8Array([1, 2]))
      assert.throws(() => store.writeArtifact('artifacts/shot.png', new Uint8Array([3])), { code: 'EEXIST' })
      store.close()
      assert.equal(readFileSync(join(folder, 'logs/a.log'), 'utf8'), 'one\ntwo\n')
      assert.deepEqual([...readFileSync(join(folder, 'artifacts/shot.png'))], [1, 2])
    })

    // Found by the milestone 2 verification: a server's log kept a one-time code printed before a fill read it.
    test('reads every log again with what was learned late, and leaves the rest of the folder alone', () => {
      const folder = scratch()
      const store = RunStore.create(folder)
      store.appendLog('logs/tests-a.log', 'the code is 7f3a91\n')
      writeFileSync(join(folder, 'logs', 'app-web.log'), 'RETEST_CODE=7f3a91\nlistening\n')
      writeFileSync(join(folder, 'logs', 'browser.log'), 'nothing here\n')
      store.writeArtifact('artifacts/shot.png', new Uint8Array([0x37, 0x66]))
      store.appendEvent(event)
      store.redactLogs((text) => text.replaceAll('7f3a91', '{{code}}'))
      store.appendLog('logs/tests-a.log', 'more\n')
      store.close()
      assert.equal(readFileSync(join(folder, 'logs', 'tests-a.log'), 'utf8'), 'the code is {{code}}\nmore\n')
      assert.equal(readFileSync(join(folder, 'logs', 'app-web.log'), 'utf8'), 'RETEST_CODE={{code}}\nlistening\n')
      assert.equal(readFileSync(join(folder, 'logs', 'browser.log'), 'utf8'), 'nothing here\n')
      assert.deepEqual([...readFileSync(join(folder, 'artifacts/shot.png'))], [0x37, 0x66])
      assert.equal(readFileSync(join(folder, 'events.jsonl'), 'utf8'), `${JSON.stringify(event)}\n`)
    })

    test('a value learned at the very end leaves no line written at the very start, in an artifact or a log', () => {
      const folder = scratch()
      const store = RunStore.create(folder)
      const redactor = new Redactor()
      redactor.learn('password', 'hunter2-known-first')
      store.writeArtifact('diagnostics/first.jsonl', Buffer.from(consoleLine('c1', 'code 739104 sent') + consoleLine('c2', 'nothing')))
      store.appendLog('logs/tests-a.log', 'the code is 739104\n')
      for (let index = 2; index <= 50; index++) store.writeArtifact(`diagnostics/later-${index}.jsonl`, Buffer.from(consoleLine('c1', `page ${index}`)))
      redactor.learn('code', '739104')
      store.redactLogs((text) => redactor.redact(text))
      store.redactDiagnostics((text) => redactor.redact(text))
      store.close()
      assert.equal(readFileSync(join(folder, 'diagnostics', 'first.jsonl'), 'utf8'), consoleLine('c1', 'code 739104 sent').replace('739104', '{{code}}') + consoleLine('c2', 'nothing'))
      assert.equal(readFileSync(join(folder, 'logs', 'tests-a.log'), 'utf8'), 'the code is {{code}}\n')
      assert.equal(readFileSync(join(folder, 'diagnostics', 'later-50.jsonl'), 'utf8'), consoleLine('c1', 'page 50'))
    })

    test('an artifact written after the last value was learned is not read again', { skip: unreadable }, () => {
      const folder = scratch()
      const store = RunStore.create(folder)
      const redactor = new Redactor()
      redactor.learn('password', 'hunter2-known-before')
      store.writeArtifact('diagnostics/after.jsonl', Buffer.from(consoleLine('c1', 'nothing to hide')))
      // A read of it now fails, so a pass that reads it fails too.
      chmodSync(join(folder, 'diagnostics', 'after.jsonl'), 0o000)
      try {
        store.redactDiagnostics((text) => redactor.redact(text))
      } finally {
        chmodSync(join(folder, 'diagnostics', 'after.jsonl'), 0o600)
        store.close()
      }
      assert.equal(readFileSync(join(folder, 'diagnostics', 'after.jsonl'), 'utf8'), consoleLine('c1', 'nothing to hide'))
    })

    test('a file another writer put among the artifacts is read again whatever was learned when', () => {
      const folder = scratch()
      const store = RunStore.create(folder)
      const redactor = new Redactor()
      redactor.learn('password', 'hunter2-known-before')
      mkdirSync(join(folder, 'diagnostics'))
      writeFileSync(join(folder, 'diagnostics', 'other.jsonl'), consoleLine('c1', 'hunter2-known-before was typed'))
      store.redactDiagnostics((text) => redactor.redact(text))
      store.close()
      assert.equal(readFileSync(join(folder, 'diagnostics', 'other.jsonl'), 'utf8'), consoleLine('c1', 'hunter2-known-before was typed').replace('hunter2-known-before', '{{password}}'))
    })

    test('an artifact read again is read once more only after another value is learned', { skip: unreadable }, () => {
      const folder = scratch()
      const store = RunStore.create(folder)
      const redactor = new Redactor()
      store.writeArtifact('diagnostics/early.jsonl', Buffer.from(consoleLine('c1', 'code 518230 and 920417')))
      redactor.learn('code', '518230')
      store.redactDiagnostics((text) => redactor.redact(text))
      const path = join(folder, 'diagnostics', 'early.jsonl')
      chmodSync(path, 0o000)
      try {
        store.redactDiagnostics((text) => redactor.redact(text))
      } finally {
        chmodSync(path, 0o600)
      }
      redactor.learn('second', '920417')
      store.redactDiagnostics((text) => redactor.redact(text))
      store.close()
      assert.equal(readFileSync(path, 'utf8'), consoleLine('c1', 'code 518230 and 920417').replace('518230', '{{code}}').replace('920417', '{{second}}'))
    })

    // A run passes over its logs and artifacts as its release ends, and again as it lets go of everything once more.
    test('two passes in a row read and write each file once, and a later pass reads what changed between them', (t) => {
      const folder = scratch()
      const store = RunStore.create(folder)
      const redactor = new Redactor()
      redactor.learn('password', 'hunter2-known-first')
      store.writeArtifact('diagnostics/first.jsonl', Buffer.from(consoleLine('c1', 'code 518230 and token-920417')))
      store.appendLog('logs/tests-a.log', 'the code is 518230\n')
      writeFileSync(join(folder, 'logs', 'browser.log'), 'the browser saw 518230 and token-920417\n')
      redactor.learn('code', '518230')
      store.writeArtifact('diagnostics/second.jsonl', Buffer.from(consoleLine('c1', 'nothing')))
      const touched = fileAccess(t, folder)
      const pass = (): void => {
        store.redactLogs((text) => redactor.redact(text))
        store.redactDiagnostics((text) => redactor.redact(text))
      }
      const every = ['diagnostics/first.jsonl', 'logs/browser.log', 'logs/tests-a.log']
      pass()
      assert.deepEqual(touched.take(), { reads: every, writes: every })
      pass()
      assert.deepEqual(touched.take(), { reads: [], writes: [] }, 'nothing changed and nothing was learned since the first pass')
      const added = openSync(join(folder, 'logs', 'browser.log'), 'a')
      writeSync(added, 'and again 518230\n')
      closeSync(added)
      pass()
      assert.deepEqual(touched.take(), { reads: ['logs/browser.log'], writes: ['logs/browser.log'] }, 'the line another writer added is read, and only its log')
      store.appendLog('logs/tests-a.log', 'more\n')
      store.writeArtifact('diagnostics/third.jsonl', Buffer.from(consoleLine('c1', 'later')))
      touched.take()
      pass()
      assert.deepEqual(touched.take(), { reads: ['logs/tests-a.log'], writes: [] }, 'a log this store added to is read again, and an artifact written since is not')
      redactor.learn('token', 'token-920417')
      pass()
      assert.deepEqual(touched.take(), { reads: [...every, 'diagnostics/second.jsonl', 'diagnostics/third.jsonl'].sort(), writes: ['diagnostics/first.jsonl', 'logs/browser.log'] }, 'a value learned since has every file read again')
      store.close()
      assert.equal(readFileSync(join(folder, 'diagnostics', 'first.jsonl'), 'utf8'), consoleLine('c1', 'code 518230 and token-920417').replace('518230', '{{code}}').replace('token-920417', '{{token}}'))
      assert.equal(readFileSync(join(folder, 'logs', 'browser.log'), 'utf8'), 'the browser saw {{code}} and {{token}}\nand again {{code}}\n')
      assert.equal(readFileSync(join(folder, 'logs', 'tests-a.log'), 'utf8'), 'the code is {{code}}\nmore\n')
    })

    test('writes result.json once, whole, through a temporary file', () => {
      const folder = scratch()
      const store = RunStore.create(folder)
      assert.equal(existsSync(join(folder, 'result.json')), false)
      store.writeResult(result)
      assert.throws(() => store.writeResult(result), /once/)
      store.close()
      assert.deepEqual(JSON.parse(readFileSync(join(folder, 'result.json'), 'utf8')), result)
      assert.deepEqual(readdirSync(folder).sort(), ['events.jsonl', 'logs', 'result.json'])
    })

    test('a stale temporary result is never written over', () => {
      const folder = scratch()
      const store = RunStore.create(folder)
      mkdirSync(join(folder, 'result.json.partial'))
      assert.throws(() => store.writeResult(result))
      store.close()
      assert.equal(existsSync(join(folder, 'result.json')), false)
    })

    test('a process killed while writing leaves whole lines, all but a last one it cut off, which inspect leaves out', async () => {
      const folder = join(scratch(), 'run')
      const script = fileURLToPath(new URL('../support/append-events.ts', import.meta.url))
      const child = spawn(process.execPath, ['--conditions=retest-source', script, folder], { stdio: ['ignore', 'pipe', 'inherit'] })
      const pid = child.pid
      assert.ok(pid !== undefined)
      await new Promise<void>((resolve) => child.stdout.once('data', () => resolve()))
      await new Promise((resolve) => setTimeout(resolve, 150))
      child.kill('SIGKILL')
      await new Promise((resolve) => child.once('close', resolve))
      assert.equal(isRunning(pid), false)
      const text = readFileSync(join(folder, 'events.jsonl'), 'utf8')
      const lines = text.split('\n')
      const tail = lines.pop() ?? ''
      // Linux ends a write to a file early, at a page boundary, when SIGKILL arrives during it, so there the last line
      // can be cut off. macOS finishes the write first.
      if (process.platform === 'darwin') assert.equal(tail, '', 'the file ends with a whole line')
      assert.ok(lines.length > 10, `${lines.length} lines were written`)
      for (const [index, line] of lines.entries()) {
        const parsed = parse(retestEventSchema, JSON.parse(line))
        assert.ok(parsed.ok, `line ${index + 1} is a whole event`)
        assert.equal(parsed.value.sequence, index)
      }
      const reading = readEvents(text)
      assert.ok(reading.ok)
      assert.equal(reading.events.length, lines.length, 'inspect reads every whole line')
      assert.equal(reading.tornLine, tail === '' ? undefined : lines.length + 1, 'inspect names a line cut off')
    })
  })

  // R1: a secret from a function is read only at its first fill, so an event written before then can hold the value the
  // page showed. The end of the run rewrites the events, and the JSON evidence an AI check was given, with what it knows.
  describe('events and JSON evidence written before a value was learned', () => {
    const failed = (sequence: number, message: string): RetestEvent => {
      const { schemaVersion, runId, time, elapsedMs, origin } = event
      return { schemaVersion, runId, sequence, time, elapsedMs, origin, type: 'app.failed', app: 'web', ready: 'http://127.0.0.1:4173', failure: { class: 'setup_failed', message } }
    }

    test('are rewritten with the value learned since, and later events go on into the new file', () => {
      const folder = scratch()
      const store = RunStore.create(folder)
      const redactor = new Redactor()
      redactor.learn('known', 'known-first-value')
      const redact = (each: RetestEvent): RetestEvent => redactor.redactFields(retestEventSchema, each)
      // The quote and the backslash are written escaped in JSON, which a rewrite of the text would not find.
      const late = 'late"K3y\\9w2Qx'
      store.appendEvent(redact(failed(0, `the page showed ${late}`)))
      store.appendEvent(redact(failed(1, 'nothing secret')))
      // A record's text cut at 200 characters inside the value keeps the start of it until the value is learned.
      const cut = `${'Lamp '.repeat(39)}cut ${late.slice(0, 6)}…`
      store.writeJsonArtifact('artifacts/check-diagnostics.json', JSON.stringify({ app: 'web', console: { records: [{ text: `printed ${late}` }, { text: cut }] } }))
      redactor.learn('apiKey', late)
      store.redactEvents(redact, (text) => redactor.redact(text))
      store.redactJsonArtifacts((text) => redactor.redactCut(text))
      store.appendEvent(redact(failed(2, `after ${late}`)))
      store.close()
      const written = readFileSync(join(folder, 'events.jsonl'), 'utf8')
      assert.ok(!written.includes(JSON.stringify(late).slice(1, -1)) && !written.includes(late), written)
      const read = readEvents(written)
      if (!read.ok) assert.fail(read.problem)
      assert.deepEqual(read.events.map((each) => (each.type === 'app.failed' ? each.failure.message : '')), ['the page showed {{apiKey}}', 'nothing secret', 'after {{apiKey}}'])
      assert.equal(written.split('\n').filter((line) => line !== '').length, 3, 'every event is a whole line, the one added after the pass included')
      assert.ok(!existsSync(join(folder, 'events.jsonl.partial')), 'the new file was moved into place')
      assert.deepEqual(JSON.parse(readFileSync(join(folder, 'artifacts/check-diagnostics.json'), 'utf8')), { app: 'web', console: { records: [{ text: 'printed {{apiKey}}' }, { text: `${'Lamp '.repeat(39)}cut {{apiKey}}…` }] } })
    })

    test('are not read again when nothing was learned since they were written', (t) => {
      const folder = scratch()
      const store = RunStore.create(folder)
      const redactor = new Redactor()
      redactor.learn('known', 'known-first-value')
      store.appendEvent(failed(0, 'known-first-value'))
      store.writeJsonArtifact('artifacts/check-diagnostics.json', '{"text":"plain"}')
      const touched = fileAccess(t, folder)
      store.redactEvents((each) => redactor.redactFields(retestEventSchema, each), (text) => redactor.redact(text))
      store.redactJsonArtifacts((text) => redactor.redact(text))
      assert.deepEqual(touched.take(), { reads: [], writes: [] })
      store.close()
    })
  })

  // The rewrite of the events at the end of a run reads and writes a piece at a time, starts from nothing a failed pass
  // left, never writes to a descriptor it closed, and tries a move over a file a moment ago held again.
  describe('the rewrite of the events', () => {
    const failedWith = (sequence: number, message: string): RetestEvent => {
      const { schemaVersion, runId, time, elapsedMs, origin } = event
      return { schemaVersion, runId, sequence, time, elapsedMs, origin, type: 'app.failed', app: 'web', ready: 'http://127.0.0.1:4173', failure: { class: 'setup_failed', message } }
    }
    const late = 'late-K3y9w2Qx7vRt5mZp'
    const prepared = (): { folder: string; store: RunStore; redactor: Redactor; redact: (each: RetestEvent) => RetestEvent } => {
      const folder = scratch()
      const store = RunStore.create(folder)
      const redactor = new Redactor()
      redactor.learn('known', 'known-first-value')
      return { folder, store, redactor, redact: (each) => redactor.redactFields(retestEventSchema, each) }
    }
    const messages = (folder: string): string[] => {
      const read = readEvents(readFileSync(join(folder, 'events.jsonl'), 'utf8'))
      if (!read.ok) assert.fail(read.problem)
      return read.events.map((each) => (each.type === 'app.failed' ? each.failure.message : ''))
    }

    test('reads a line longer than a piece, with letters of two bytes across the pieces, and starts from nothing a failed pass left', () => {
      const { folder, store, redactor, redact } = prepared()
      const long = `${'é'.repeat(700_000)} ${late}`
      store.appendEvent(redact(failedWith(0, long)))
      store.appendEvent(redact(failedWith(1, `short ${late}`)))
      writeFileSync(join(folder, 'events.jsonl.partial'), 'left by a pass that failed')
      redactor.learn('apiKey', late)
      store.redactEvents(redact, (text) => redactor.redact(text))
      store.close()
      assert.deepEqual(messages(folder), [`${'é'.repeat(700_000)} {{apiKey}}`, 'short {{apiKey}}'])
      assert.ok(!existsSync(join(folder, 'events.jsonl.partial')))
    })

    test('a move over the file that fails with EBUSY is tried again', (t) => {
      const { folder, store, redactor, redact } = prepared()
      store.appendEvent(redact(failedWith(0, `the page showed ${late}`)))
      redactor.learn('apiKey', late)
      const original = fs.renameSync
      let refused = 0
      const busy = Object.assign(new Error('the file is held'), { code: 'EBUSY' })
      t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
        if (refused < 2) {
          refused += 1
          throw busy
        }
        original(from, to)
      })
      syncBuiltinESMExports()
      t.after(() => syncBuiltinESMExports())
      store.redactEvents(redact, (text) => redactor.redact(text))
      t.mock.restoreAll()
      syncBuiltinESMExports()
      store.close()
      assert.equal(refused, 2)
      assert.deepEqual(messages(folder), ['the page showed {{apiKey}}'])
    })

    test('a file that cannot be opened again stops every later event from being written, and says so', (t) => {
      const { folder, store, redactor, redact } = prepared()
      store.appendEvent(redact(failedWith(0, `the page showed ${late}`)))
      redactor.learn('apiKey', late)
      const original = fs.openSync
      t.mock.method(fs, 'openSync', (path: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode | null) => {
        if (String(path).endsWith('events.jsonl') && flags === 'a') throw Object.assign(new Error('no room'), { code: 'EMFILE' })
        return original(path, flags, mode)
      })
      syncBuiltinESMExports()
      t.after(() => syncBuiltinESMExports())
      assert.throws(() => store.redactEvents(redact, (text) => redactor.redact(text)), { code: 'EMFILE' })
      t.mock.restoreAll()
      syncBuiltinESMExports()
      assert.throws(() => store.appendEvent(redact(failedWith(1, 'later'))), /could not open events\.jsonl again/)
      store.close()
      assert.deepEqual(messages(folder), ['the page showed {{apiKey}}'], 'the rewritten file is in place, and nothing went elsewhere')
    })
  })

  describe('saved states', () => {
    const state: StorageState = {
      cookies: [{ name: 'session', value: 'abc', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' }],
      origins: [{ origin: 'http://127.0.0.1:4173', localStorage: [{ name: 'token', value: 'xyz' }] }],
    }

    // A file's access list read back from icacls, in SDDL: its flags, and each entry's kind, flags, rights and SID.
    function accessList(path: string): { protectedList: boolean; entries: string[][]; sddl: string } {
      const saved = join(tempFolder('acl-'), 'acl.txt')
      execFileSync(join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'icacls.exe'), [path, '/save', saved])
      const sddl = readFileSync(saved, 'utf16le').split(/\r?\n/)[1] ?? ''
      return { protectedList: /^D:PA?I?\(/.test(sddl), entries: [...sddl.matchAll(/\(([^)]*)\)/g)].map((match) => (match[1] ?? '').split(';')), sddl }
    }

    test('are written where only this user can read them', { skip: unixOnly('Windows keeps a file to its user by its access list, which the next case reads') }, async () => {
      const store = RunStore.create(join(tempFolder('store-'), 'run'))
      const path = stateFile('signed-in', 'stable')
      await store.writeState(path, state)
      assert.equal(statSync(store.pathOf(path)).mode & 0o777, 0o600)
      assert.equal(statSync(store.pathOf(statesFolder)).mode & 0o777, 0o700)
      store.removeStates()
      store.close()
    })

    // On Windows a new folder takes its parent's access list, and a folder under C:\ gives every local user read; this
    // one's parent is made to give it. The states folder is read back from icacls in SDDL before its file: it is
    // protected, holds nothing it inherited, and names the user, with full control passed on to what it holds, and, as a
    // fresh folder's own entries may, the system and the administrators, as root reads on Unix. The state inherits only
    // those.
    test('on Windows are kept to this user: the folder inherits nothing, and its state no one but the user, the system and administrators', { skip: windowsOnly('the access list of a file is read on Windows') }, async () => {
      const parent = tempFolder('store-')
      execFileSync(join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'icacls.exe'), [parent, '/grant', '*S-1-5-32-545:(OI)(CI)R'])
      const store = RunStore.create(join(parent, 'run'))
      const path = stateFile('signed-in', 'stable')
      await store.writeState(path, state)
      const user = await currentUserSid()
      const isUser = (sid: string): boolean => sid === user || (sid === 'LA' && user.endsWith('-500'))
      const allowed = (sid: string): boolean => isUser(sid) || sid === 'SY' || sid === 'BA'
      const folder = accessList(store.pathOf(statesFolder))
      assert.ok(folder.protectedList, `the folder's list is protected from inheritance: ${folder.sddl}`)
      assert.ok(folder.entries.every(([kind, flags = '']) => kind === 'A' && !flags.includes('ID')), folder.sddl)
      assert.ok(folder.entries.every(([, , , , , sid = '']) => allowed(sid)), folder.sddl)
      assert.ok(folder.entries.some(([, flags = '', rights, , , sid = '']) => isUser(sid) && rights === 'FA' && flags.includes('OI') && flags.includes('CI')), folder.sddl)
      const file = accessList(store.pathOf(path))
      assert.ok(file.entries.every(([kind, , , , , sid = '']) => kind === 'A' && allowed(sid)), file.sddl)
      assert.ok(file.entries.some(([, , rights, , , sid = '']) => isUser(sid) && rights === 'FA'), file.sddl)
      assert.deepEqual(store.readState(path), state)
      store.removeStates()
      store.close()
    })

    test('are read back whole, never written over, and removed with their folder', async () => {
      const folder = join(tempFolder('store-'), 'run')
      const store = RunStore.create(folder)
      const path = stateFile('signed-in', 'stable')
      await store.writeState(path, state)
      assert.deepEqual(store.readState(path), state)
      await assert.rejects(store.writeState(path, state), /EEXIST/)
      store.removeStates()
      assert.equal(existsSync(store.pathOf(statesFolder)), false)
      await store.writeState(path, state)
      assert.deepEqual(store.readState(path), state, 'a state saved after the folder was removed makes it again')
      store.removeStates()
      store.close()
    })

    // A link put where a state is to be written is never followed: the state is made exclusively and written through the
    // descriptor that made it, so the file the link names stays as it was.
    test('never write through a link put in their place', async () => {
      const folder = join(tempFolder('store-'), 'run')
      const store = RunStore.create(folder)
      await store.writeState(stateFile('first', 'stable'), state)
      const outside = join(folder, 'outside.json')
      writeFileSync(outside, '', { mode: 0o644 })
      const path = stateFile('signed-in', 'stable')
      symlinkSync(outside, store.pathOf(path))
      await assert.rejects(store.writeState(path, state), /EEXIST/)
      assert.equal(readFileSync(outside, 'utf8'), '', 'the file the link names holds no state')
      store.removeStates()
      store.close()
    })

    test('a states folder that was there before the run saved one is refused', async () => {
      const folder = join(tempFolder('store-'), 'run')
      const store = RunStore.create(folder)
      mkdirSync(store.pathOf(statesFolder))
      await assert.rejects(store.writeState(stateFile('signed-in', 'stable'), state), /EEXIST/)
      store.removeStates()
      store.close()
    })

    // The folder could not be kept private and could not be removed either: the first failure is kept, with what was
    // left. The stand-in for the access-list step fails it and holds the folder so it cannot go.
    test('a folder that cannot be kept private keeps that failure and names the folder it left', async () => {
      const folder = join(tempFolder('store-'), 'run')
      const script = fileURLToPath(new URL('../support/save-state-failing.ts', import.meta.url))
      const hooks = new URL('../support/private-file-fails-hooks.ts', import.meta.url).href
      const child = spawn(process.execPath, ['--conditions=retest-source', `--import=${hooks}`, script, folder], { stdio: ['ignore', 'pipe', 'inherit'] })
      let stdout = ''
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        stdout += chunk
      })
      const [code] = await new Promise<[number | null]>((resolve) => child.once('close', (exit) => resolve([exit])))
      assert.equal(code, 0, stdout)
      const reported: unknown = JSON.parse(stdout)
      assert.ok(typeof reported === 'object' && reported !== null && 'message' in reported && 'detail' in reported, stdout)
      assert.equal(reported.message, 'its folder could not be kept to this user alone.')
      assert.match(String(reported.detail), /^icacls\.exe ended with exit code 5: Access is denied\.; .*states is still there: /)
    })

    test('a file that is not a saved state is refused', async () => {
      const store = RunStore.create(join(tempFolder('store-'), 'run'))
      const path = stateFile('signed-in', 'stable')
      await store.writeState(path, state)
      writeFileSync(store.pathOf(path), '{"cookies":[]}')
      assert.throws(() => store.readState(path), /is not a saved state: /)
      store.removeStates()
      store.close()
    })

    test('are removed when the process exits before the run could remove them', async () => {
      const folder = join(tempFolder('store-'), 'run')
      const script = fileURLToPath(new URL('../support/exit-with-state.ts', import.meta.url))
      const child = spawn(process.execPath, ['--conditions=retest-source', script, folder], { stdio: ['ignore', 'pipe', 'inherit'] })
      const [code] = await new Promise<[number | null]>((resolve) => child.once('close', (exit) => resolve([exit])))
      assert.equal(code, 0)
      assert.equal(existsSync(join(folder, 'events.jsonl')), true, 'the run folder was made')
      assert.equal(existsSync(join(folder, statesFolder)), false)
    })

    test('removing states when none were saved does nothing', () => {
      const store = RunStore.create(join(tempFolder('store-'), 'run'))
      store.removeStates()
      store.close()
    })
  })
})

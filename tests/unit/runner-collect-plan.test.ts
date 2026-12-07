import type { TestContext } from 'node:test'
import type { LoadedConfig } from '../../src/config/loaded.ts'
import type { HostEvaluationRecord } from '../../src/protocol/evaluation.ts'
import type { DiagnosticsSettings, Ending, JudgeSettings } from '../../src/protocol/execution.ts'
import type { Failure } from '../../src/protocol/failures.ts'
import type { HostCheck, HostCheckResult } from '../../src/protocol/host-check.ts'
import type { Reporter } from '../../src/reporters/reporter.ts'
import type { CollectedFile } from '../../src/runner/contract.ts'
import type { Redact, SettingsInput } from '../../src/runner/fingerprint.ts'
import type { PlannedTest } from '../../src/runner/plan.ts'
import type { RunRecord } from '../support/run-harness.ts'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { availableParallelism } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { configFileName, loadConfig } from '../../src/config/load.ts'
import { validateConfig } from '../../src/config/validate.ts'
import { BrowserError } from '../../src/driver/browser-error.ts'
import { attemptEnding, canonicalJson } from '../../src/protocol/execution.ts'
import { childLogFile, resultFile, testId } from '../../src/protocol/run-folder.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import {
  appBuildsProblem,
  bundleRecord,
  configurationRecord,
  contentSha256,
  evaluationCheckContent,
  executionRecord,
  executionSettings,
  hashModules,
  judgeFor,
  pageCheckContent,
  Requirements,
  runJudges,
  secretDeclarations,
} from '../../src/runner/fingerprint.ts'
import { FileLoad } from '../../src/runner/load-tests.ts'
import { runConfig } from '../../src/runner/run-config.ts'
import { collectFiles } from '../../src/runner/run.ts'
import { TestFileProcess } from '../../src/runner/test-file-process.ts'
import { defaultBrowsers } from '../../src/runner/workers.ts'
import { sha256Hex } from '../../src/shared/sha256.ts'
import { unixOnly } from '../support/platform-skip.ts'
import { runProject, tempProject } from '../support/project.ts'
import { eventsOfType, isGoneWithin, isRunning, printedPids, rootDir, runSupportFiles, supportFile, testNamed } from '../support/run-harness.ts'
import { tempFolder } from '../support/temp-folder.ts'

// ---------------------------------------------------------------------------
// Default browser spread per worker count
// ---------------------------------------------------------------------------

describe('defaultBrowsers', () => {
  test('each worker has a browser of its own unless the run says otherwise', () => {
    assert.deepEqual([1, 2, 3, 4, 7, 8].map((workers) => defaultBrowsers(workers)), [1, 2, 3, 4, 7, 8])
  })

  test('a run always has a browser to start, whatever it is told about workers', () => {
    assert.equal(defaultBrowsers(0), 1)
  })
})

// ---------------------------------------------------------------------------
// File collection: single file, runs, parallel workers, config & selection
// ---------------------------------------------------------------------------

async function collectOne(name: string, collection = 5000): Promise<CollectedFile> {
  const { files } = await collectFiles({ files: [supportFile(name)], rootDir, timeouts: { collection } })
  const [file] = files
  assert.ok(file)
  return file
}

describe('collectFiles', () => {
  test('lists each test with its id and source location, without a browser', async () => {
    const file = await collectOne('passing.retest.ts')
    assert.equal(file.collection, 'ok')
    assert.deepEqual(file.tests[0], {
      testId: 'tests/support/files/passing.retest.ts > saves a task',
      name: 'saves a task',
      location: { file: 'tests/support/files/passing.retest.ts', line: 3, column: 1 },
    })
    assert.deepEqual(
      file.tests.map((entry) => entry.name),
      ['saves a task', 'returns values from nested steps', 'reads each run of whitespace as one space'],
    )
  })

  test('a file that fails to import fails collection with the error', async () => {
    const file = await collectOne('import-error.retest.ts')
    assert.equal(file.collection, 'failed')
    assert.equal(file.failure?.class, 'collection_failed')
    assert.match(file.failure?.message ?? '', /^Could not load tests\/support\/files\/import-error\.retest\.ts\. Error: Cannot find module .*no-such-helper\.ts/)
    assert.deepEqual(file.tests, [])
  })

  test('an endless loop at the top of a file ends at the collection budget', async () => {
    const started = performance.now()
    const file = await collectOne('top-level-loop.retest.ts', 700)
    const took = performance.now() - started
    assert.equal(file.failure?.class, 'collection_failed')
    assert.equal(file.failure?.message, 'Loading tests/support/files/top-level-loop.retest.ts took longer than 700 ms, so Retest stopped its process.')
    assert.ok(took < 700 + 1500, `took ${Math.round(took)} ms`)
  })

  test('two tests with one name fail collection, naming both lines', async () => {
    const file = await collectOne('duplicate-names.retest.ts')
    assert.deepEqual(file.failure, {
      class: 'collection_failed',
      message: 'Two tests are named "same name", on lines 3 and 7. Give each test its own name.',
      location: { file: 'tests/support/files/duplicate-names.retest.ts', line: 7, column: 1 },
    })
    assert.deepEqual(file.tests, [])
  })

  test('an unknown test option is a usage failure', async () => {
    const file = await collectOne('unknown-option.retest.js')
    assert.equal(file.failure?.class, 'usage')
    assert.equal(file.failure?.message, 'Unknown test option "retries". Test options are apps, tags, state, locks, timeout and raw.')
    assert.equal(file.failure?.location?.line, 3)
  })

  test('a timeout that is not a whole number of milliseconds is a usage failure', async () => {
    const file = await collectOne('bad-timeout.retest.js')
    assert.equal(file.failure?.class, 'usage')
    assert.match(file.failure?.message ?? '', /whole number of milliseconds from 1 to 2147483647, received 2\.5\.$/)
  })

  test('a file with no tests fails collection', async () => {
    const file = await collectOne('zero-tests.retest.ts')
    assert.deepEqual(file.failure, {
      class: 'collection_failed',
      message: 'tests/support/files/zero-tests.retest.ts has no tests. Call test() at the top level of the file.',
    })
  })

  test('a second copy of Retest in the process fails collection and says why', async () => {
    const file = await collectOne('second-copy.retest.js')
    assert.equal(file.failure?.class, 'collection_failed')
    assert.match(file.failure?.message ?? '', /Retest is loaded twice in this process, from .*src\/api\/registry\.ts and .*registry\.ts\?second-copy\./)
  })

  test('an error thrown after the tests were collected fails the file, which keeps its tests', async () => {
    const file = await collectOne('after-collection-error.retest.ts')
    const name = supportFile('after-collection-error.retest.ts')
    assert.deepEqual(file, {
      file: name,
      collection: 'ok',
      failure: {
        class: 'test_error',
        message: `${name} threw an error while no test was running: Error: thrown after the tests were collected`,
        location: { file: name, line: 6, column: 11 },
      },
      tests: [{ testId: `${name} > is listed`, name: 'is listed', location: { file: name, line: 10, column: 1 } }],
    })
  })

  test('a file whose process ends badly after collection fails, naming how it ended', async () => {
    const file = await collectOne('after-collection-exit.retest.ts')
    const name = supportFile('after-collection-exit.retest.ts')
    assert.equal(file.collection, 'ok')
    assert.deepEqual(file.failure, { class: 'test_error', message: `The process for ${name} ended with exit code 4 while no test was running.` })
    assert.equal(file.tests.length, 1)
  })

  test('a file whose process ends badly after it said it had finished keeps its tests and fails nothing', async () => {
    const file = await collectOne('dies-after-finishing.retest.ts')
    assert.deepEqual([file.collection, file.failure, file.tests.length], ['ok', undefined, 1])
  })

  test('a file whose process ends on the request to close, before it could say it had finished, fails, naming how it ended', async () => {
    const file = await collectOne('dies-on-close.retest.ts')
    const name = supportFile('dies-on-close.retest.ts').replaceAll('.', '\\.')
    assert.equal(file.collection, 'ok')
    assert.match(file.failure?.message ?? '', new RegExp(`^The process for ${name} ended with (signal SIGKILL|exit code \\d+) while no test was running\\.$`))
  })

  test('work a file queued before it was asked to close still runs, however soon the request comes', async () => {
    const names = Array.from({ length: 10 }, (_, index) => (index % 2 === 0 ? 'after-collection-error.retest.ts' : 'after-collection-exit.retest.ts'))
    const files = await Promise.all(names.map((name) => collectOne(name)))
    for (const [index, file] of files.entries()) {
      assert.equal(file.collection, 'ok')
      assert.equal(file.failure?.class, 'test_error', `${names[index]} lost the work it queued: ${JSON.stringify(file.failure)}`)
    }
  })

  test('a missing file fails collection without starting a process', async () => {
    const file = await collectOne('not-there.retest.ts')
    assert.deepEqual(file.failure, { class: 'collection_failed', message: 'There is no file at tests/support/files/not-there.retest.ts.' })
  })

  test('each file is collected on its own, in the order given', async () => {
    const { files } = await collectFiles({
      files: [supportFile('zero-tests.retest.ts'), supportFile('passing.retest.ts')],
      rootDir,
      timeouts: { collection: 5000 },
    })
    assert.deepEqual(
      files.map((file) => [file.file, file.collection]),
      [
        ['tests/support/files/zero-tests.retest.ts', 'failed'],
        ['tests/support/files/passing.retest.ts', 'ok'],
      ],
    )
  })
})

describe('collection in a run', () => {
  test('every file failing collection exits 2 without launching the browser', async () => {
    const record = await runSupportFiles(['import-error.retest.ts', 'zero-tests.retest.ts'])
    assert.equal(record.result.exitCode, 2)
    assert.equal(record.result.status, 'error')
    assert.equal(record.result.complete, false)
    assert.equal(record.browsers.length, 0)
    assert.equal(record.result.browser, null)
    assert.equal(eventsOfType(record.events, 'collection.failed').length, 2)
    assert.deepEqual(record.written, record.result)
  })

  test('a failed collection beside passing tests still cannot exit 0', async () => {
    const record = await runSupportFiles(['duplicate-names.retest.ts', 'passing.retest.ts'])
    assert.equal(record.result.exitCode, 2)
    assert.deepEqual(record.result.counts, { passed: 3, failed: 0, error: 0, notRun: 0, inconclusive: 0 })
  })

  test('a failed collection beside a failed test exits 1', async () => {
    const record = await runSupportFiles(['duplicate-names.retest.ts', 'failing.retest.ts'])
    assert.equal(record.result.exitCode, 1)
    assert.equal(record.result.complete, false)
  })

  test('the collection budget ends a file that never loads, and the run goes on', async () => {
    const record = await runSupportFiles(['top-level-loop.retest.ts', 'passing.retest.ts'], { timeouts: { collection: 700 } })
    const [looping, passing] = record.result.files
    assert.equal(looping?.collection, 'failed')
    assert.match(looping?.failure?.message ?? '', /took longer than 700 ms, so Retest stopped its process\. Its output is in logs\/.+\.log\.$/)
    assert.equal(passing?.collection, 'ok')
    assert.equal(record.result.exitCode, 2)
  })
})

function meetingProject(): string {
  const meets = (own: string, other: string): string => `import { mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { expect, test } from '@rehearsal-labs/retest'

const marks = join(import.meta.dirname, '..', 'marks')
mkdirSync(marks, { recursive: true })
writeFileSync(join(marks, '${own}-' + process.pid), '')
while (!readdirSync(marks).some((name) => name.startsWith('${other}-'))) await delay(10)

test('meets ${other}', () => {
  expect(1).toBe(1)
})
`
  return tempProject({
    'retest.config.ts': `import { chromium, defineConfig } from '@rehearsal-labs/retest'
export default defineConfig({ apps: { web: chromium({ baseUrl: 'http://127.0.0.1:4173', executablePath: '/fake/chromium' }) } })
`,
    'tests/one.retest.ts': meets('one', 'two'),
    'tests/two.retest.ts': meets('two', 'one'),
  })
}

const meetingFiles = ['tests/one.retest.ts', 'tests/two.retest.ts']

describe('collection on workers', () => {
  test('a run on two workers loads two files at once to collect them, and keeps them in the order given', async () => {
    const record = await runProject(meetingProject(), { files: meetingFiles, workers: 2, strict: false })
    assert.deepEqual(record.result.files.map((file) => [file.file, file.collection]), [
      ['tests/one.retest.ts', 'ok'],
      ['tests/two.retest.ts', 'ok'],
    ])
    assert.deepEqual(eventsOfType(record.events, 'collection.completed').map((event) => event.file), meetingFiles)
    assert.equal(record.result.exitCode, 0, JSON.stringify(record.result.counts))
  })

  test('a run on one worker still loads files at once to collect them, one for each core', { skip: availableParallelism() < 2 ? 'one core' : false }, async () => {
    const record = await runProject(meetingProject(), { files: meetingFiles, workers: 1, strict: false })
    assert.deepEqual(record.result.files.map((file) => [file.file, file.collection]), [
      ['tests/one.retest.ts', 'ok'],
      ['tests/two.retest.ts', 'ok'],
    ])
    assert.deepEqual(eventsOfType(record.events, 'collection.completed').map((event) => event.file), meetingFiles)
    assert.equal(record.result.exitCode, 0, JSON.stringify(record.result.counts))
    assert.equal(eventsOfType(record.events, 'run.started')[0]?.options.workers, 1, 'the tests still run on the one worker asked for')
  })

  test('collectFiles loads files at once on a machine of two cores or more', { skip: availableParallelism() < 2 ? 'one core' : false }, async () => {
    const { files } = await collectFiles({ files: meetingFiles, rootDir: meetingProject(), timeouts: { collection: 5000 } })
    assert.deepEqual(files.map((file) => [file.file, file.collection]), [
      ['tests/one.retest.ts', 'ok'],
      ['tests/two.retest.ts', 'ok'],
    ])
  })

  test('stopping a run while two files load ends both loads at once, and each file fails as the run was stopped', async () => {
    const loops = `import { mkdirSync, writeFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'

const marks = join(import.meta.dirname, '..', 'marks')
mkdirSync(marks, { recursive: true })
writeSync(1, 'pid ' + process.pid + '\\n')
writeFileSync(join(marks, String(process.pid)), '')
for (;;) {
  // Never ends: only stopping the run ends this load.
}
`
    const root = tempProject({
      'retest.config.ts': `import { chromium, defineConfig } from '@rehearsal-labs/retest'
export default defineConfig({ apps: { web: chromium({ baseUrl: 'http://127.0.0.1:4173', executablePath: '/fake/chromium' }) } })
`,
      'tests/first.retest.ts': loops,
      'tests/second.retest.ts': loops,
    })
    const controller = new AbortController()
    const marks = join(root, 'marks')
    let stoppedAt = 0
    const watch = setInterval(() => {
      if (!existsSync(marks) || readdirSync(marks).length < 2) return
      clearInterval(watch)
      stoppedAt = performance.now()
      controller.abort()
    }, 10)
    const record = await runProject(root, { files: ['tests/first.retest.ts', 'tests/second.retest.ts'], workers: 2, signal: controller.signal, timeouts: { collection: 30_000 } })
    clearInterval(watch)
    assert.ok(stoppedAt > 0, 'both files were loading when the run was stopped')
    const took = performance.now() - stoppedAt
    assert.ok(took < 10_000, `the run ended ${Math.round(took)} ms after it was stopped, well before the collection budget`)
    assert.deepEqual(record.result.files.map((file) => [file.file, file.collection, file.failure]), [
      ['tests/first.retest.ts', 'failed', { class: 'interrupted', message: 'The run was interrupted.' }],
      ['tests/second.retest.ts', 'failed', { class: 'interrupted', message: 'The run was interrupted.' }],
    ])
    const pids = printedPids(record.output)
    assert.deepEqual(new Set(pids), new Set(readdirSync(marks).map(Number)), 'the output names both loading processes')
    for (const pid of pids) assert.ok(await isGoneWithin(pid, 2000), `process ${pid} is gone`)
  })

  test('what failed loads printed is written in the order the files were given, whichever failed first', async () => {
    const root = tempProject({
      'retest.config.ts': `import { chromium, defineConfig } from '@rehearsal-labs/retest'
export default defineConfig({ apps: { web: chromium({ baseUrl: 'http://127.0.0.1:4173', executablePath: '/fake/chromium' }) } })
`,
      'tests/slow.retest.ts': `import { setTimeout as delay } from 'node:timers/promises'
console.log('the slow file loads')
await delay(500)
throw new Error('the slow file fails')
`,
      'tests/quick.retest.ts': `console.log('the quick file loads')
throw new Error('the quick file fails')
`,
    })
    const record = await runProject(root, { files: ['tests/slow.retest.ts', 'tests/quick.retest.ts'], workers: 2 })
    assert.deepEqual(record.result.files.map((file) => [file.file, file.collection]), [
      ['tests/slow.retest.ts', 'failed'],
      ['tests/quick.retest.ts', 'failed'],
    ])
    const files = record.output.map((chunk) => chunk.file).filter((file, index, all) => file !== all[index - 1])
    assert.deepEqual(files, ['tests/slow.retest.ts', 'tests/quick.retest.ts'])
    const printed = (file: string): string => record.output.filter((chunk) => chunk.file === file && chunk.stream === 'stdout').map((chunk) => chunk.text).join('')
    assert.equal(printed('tests/slow.retest.ts'), 'the slow file loads\n')
    assert.equal(printed('tests/quick.retest.ts'), 'the quick file loads\n')
  })
})

describe('collectFiles with a config', async () => {
  const config = `import { app, chromium, defineConfig } from '@rehearsal-labs/retest'
export default defineConfig({
  apps: { web: app({ baseUrl: 'http://127.0.0.1:4173', targets: { stable: chromium({ executablePath: '/fake/stable' }), beta: chromium({ executablePath: '/fake/beta' }) } }) },
  tags: ['smoke'],
})
`
  const root = tempProject({
    'retest.config.ts': config,
    'tests/archive.retest.ts': `import { test } from '@rehearsal-labs/retest'
test('archives', { state: 'signed-in', tags: ['smoke'] }, async () => {})
test('lists', async () => {})
`,
    'tests/sign-in.retest.ts': `import { test } from '@rehearsal-labs/retest'
test.setup('signed-in', async () => {})
`,
    'tests/broken.retest.ts': `import { test } from '@rehearsal-labs/retest'
test('tagged', { tags: ['smok'] }, async () => {})
`,
  })
  const loaded = await loadConfig(join(root, configFileName))
  assert.ok(loaded.ok)
  const files = ['tests/archive.retest.ts', 'tests/sign-in.retest.ts', 'tests/broken.retest.ts']

  test('lists each test with its apps and variants, and fails a file as a run would', async () => {
    const collected = await collectFiles({ files, rootDir: root, timeouts: { collection: 5000 }, config: loaded.config })
    const [archive, signIn, broken] = collected.files
    assert.deepEqual(archive?.tests.map((entry) => [entry.name, entry.apps, entry.variants?.length]), [['archives', ['web'], 2], ['lists', ['web'], 2]])
    assert.equal(signIn?.tests[0]?.setup, true)
    assert.deepEqual(broken?.failure, {
      class: 'collection_failed',
      message: '"tagged": The tag "smok" is not in the config\'s tags: smoke.',
      location: { file: 'tests/broken.retest.ts', line: 2, column: 1 },
    })
  })

  test('takes a setup the files given lack from the project, listing only that setup and whom it serves', async () => {
    const collected = await collectFiles({ files: ['tests/archive.retest.ts'], rootDir: root, timeouts: { collection: 5000 }, config: loaded.config })
    assert.deepEqual(collected.files.map((file) => [file.file, file.collection, file.tests.map((entry) => [entry.name, entry.setupFor])]), [
      ['tests/archive.retest.ts', 'ok', [['archives', undefined], ['lists', undefined]]],
      ['tests/sign-in.retest.ts', 'ok', [['signed-in', ['tests/archive.retest.ts']]]],
    ])
  })

  test('with a selection, lists only the tests and variants a run would start, setups they need included', async () => {
    const selection = { tags: { kind: 'tag' as const, tag: 'smoke' }, targets: { web: 'beta' } }
    const collected = await collectFiles({ files, rootDir: root, timeouts: { collection: 5000 }, config: loaded.config, selection })
    assert.deepEqual(collected.files.map((file) => file.tests.map((entry) => [entry.name, entry.variants])), [
      [['archives', [{ web: 'beta' }]]],
      [['signed-in', [{ web: 'beta' }]]],
      [],
    ])
  })
})

// ---------------------------------------------------------------------------
// Pre-loading files ahead of their turn on workers
// ---------------------------------------------------------------------------

describe('loading test files ahead of their turn', () => {
  type Signals = { environment: Record<string, string>; loads: number[]; siblings: number[]; order: () => string[] }

  async function signals(t: TestContext, extra: Record<string, string> = {}): Promise<Signals> {
    const folder = tempFolder('files-ahead-')
    const mark = join(folder, 'mark')
    const orderLog = join(folder, 'order.log')
    writeFileSync(orderLog, '')
    const loads: number[] = []
    const siblings: number[] = []
    const waitingForLoads: { times: number; answer: () => void }[] = []
    const waitingForMark: (() => void)[] = []
    const server = createServer((request, response) => {
      const url = new URL(request.url ?? '/', 'http://signals')
      const times = Number(url.searchParams.get('times'))
      switch (url.pathname) {
        case '/load':
          loads.push(Number(url.searchParams.get('pid')))
          response.end(String(loads.length))
          for (const waiting of waitingForLoads.filter((each) => loads.length >= each.times)) waiting.answer()
          return
        case '/loaded':
          if (loads.length >= times) return void response.end('loaded')
          return void waitingForLoads.push({ times, answer: () => response.end('loaded') })
        case '/mark':
          writeFileSync(mark, '')
          for (const answer of waitingForMark.splice(0)) answer()
          return void response.end('marked')
        case '/marked':
          if (existsSync(mark)) return void response.end('marked')
          return void waitingForMark.push(() => response.end('marked'))
        case '/siblings':
          siblings.push(...(url.searchParams.get('pids') ?? '').split(',').filter((pid) => pid !== '').map(Number))
          return void response.end('listed')
      }
      response.statusCode = 404
      response.end()
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => {
      server.closeAllConnections()
      server.close()
    })
    const address = server.address()
    assert.ok(address !== null && typeof address === 'object')
    const inherited = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined))
    const environment = { ...inherited, SIGNALS_URL: `http://127.0.0.1:${address.port}`, SIGNALS_MARK: mark, SIGNALS_ORDER: orderLog, ...extra }
    return { environment, loads, siblings, order: () => readFileSync(orderLog, 'utf8').split('\n').filter((line) => line !== '') }
  }

  function startedOf(record: RunRecord, name: string): number {
    return record.events.findIndex((event) => event.type === 'test.started' && event.testId.startsWith(`${supportFile(name)} >`))
  }

  describe('a load begun ahead of its turn', () => {
    test('is given its budget from when it is waited for, not from when it began', async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] })
      const child = TestFileProcess.spawn()
      const load = FileLoad.begin(child, { file: supportFile('passing.retest.ts'), rootDir })
      t.mock.timers.tick(60_000)
      const { loaded } = await load.within(5000)
      assert.equal(loaded.ok, true, JSON.stringify(loaded))
      assert.equal(child.killed, false)
      await child.kill()
    })

    test('fails, as one that ended while loading, when its process ended before the file was sent', async () => {
      const child = TestFileProcess.spawn()
      await child.kill()
      const file = supportFile('passing.retest.ts')
      const { loaded } = await FileLoad.begin(child, { file, rootDir, logFile: 'logs/passing.log' }).within(5000)
      assert.deepEqual(loaded, { ok: false, failure: { class: 'collection_failed', message: `The process for ${file} ended while loading it (signal SIGKILL). Its output is in logs/passing.log.` } })
    })
  })

  describe('files on two workers', () => {
    test('the next file loads while every worker runs a file, before a worker takes it', async (t) => {
      const signalled = await signals(t)
      const record = await runSupportFiles(['waits-for-ahead.retest.ts', 'waits-for-ahead-too.retest.ts', 'ahead-signals.retest.ts'], { workers: 2, testEnvironment: signalled.environment, strict: false })
      assert.deepEqual(record.result.counts, { passed: 5, failed: 0, error: 0, notRun: 0, inconclusive: 0 }, JSON.stringify(record.result.files.map((file) => file.tests.map((each) => each.failure?.message))))
      assert.equal(signalled.loads.length, 2, 'collected once and loaded once to run')
      const waited = record.events.findIndex((event) => event.type === 'test.finished' && event.testId.endsWith('waits for the next file to load'))
      assert.ok(startedOf(record, 'ahead-signals.retest.ts') > waited)
      const log = readFileSync(join(record.folder, childLogFile(supportFile('ahead-signals.retest.ts'))), 'utf8')
      assert.equal(log, `loading ahead-signals in ${signalled.loads[1]}\n`)
      assert.deepEqual(record.output.filter((chunk) => chunk.file === supportFile('ahead-signals.retest.ts')).map((chunk) => chunk.text).join(''), log)
      assert.equal(record.result.exitCode, 0)
    })

    test('a file that fails to load ahead fails as it would have loading in its turn, with the same failure and log', async (t) => {
      const ahead = await signals(t, { SIGNALS_FAIL_LATER: '1' })
      const aheadRecord = await runSupportFiles(['waits-for-ahead.retest.ts', 'waits-for-ahead-too.retest.ts', 'ahead-signals.retest.ts'], { workers: 2, testEnvironment: ahead.environment })
      const inTurn = await signals(t, { SIGNALS_FAIL_LATER: '1' })
      const inTurnRecord = await runSupportFiles(['ahead-signals.retest.ts'], { workers: 1, testEnvironment: inTurn.environment })
      const failed = testNamed(aheadRecord.result, 'was loaded to run')
      const expected = testNamed(inTurnRecord.result, 'was loaded to run')
      assert.equal(failed.status, 'not_run')
      assert.match(failed.failure?.message ?? '', /This file fails each time it loads after the first\./)
      assert.deepEqual(failed.failure, expected.failure)
      const file = (record: RunRecord): unknown => record.result.files.find((each) => each.file === supportFile('ahead-signals.retest.ts'))?.failure
      assert.deepEqual(file(aheadRecord), file(inTurnRecord))
      assert.deepEqual(eventsOfType(aheadRecord.events, 'file.failed'), [])
      assert.equal(testNamed(aheadRecord.result, 'waits for the next file to load').status, 'passed')
      const log = (record: RunRecord, s: Signals): string => readFileSync(join(record.folder, childLogFile(supportFile('ahead-signals.retest.ts'))), 'utf8').replace(String(s.loads[1]), '<pid>')
      assert.equal(log(aheadRecord, ahead), log(inTurnRecord, inTurn))
    })

    test('a file whose process throws after its last test still fails, though its worker went on, and says so before the run ends', async () => {
      const name = 'late-error.retest.ts'
      const record = await runSupportFiles([name, 'passing.retest.ts', 'passing-too.retest.ts'], { workers: 2, fake: { disposeDelayMs: 200 } })
      const failure = record.result.files.find((each) => each.file === supportFile(name))?.failure
      assert.match(failure?.message ?? '', /threw an error while no test was running: Error: thrown after the last test ended/)
      assert.deepEqual(eventsOfType(record.events, 'file.failed').map((event) => [event.file, event.failure]), [[supportFile(name), failure]])
      assert.ok(record.events.findIndex((event) => event.type === 'file.failed') < record.events.findIndex((event) => event.type === 'run.finished'))
      assert.deepEqual(record.result.counts, { passed: 6, failed: 0, error: 0, notRun: 0, inconclusive: 0 })
      assert.deepEqual([record.result.exitCode, record.result.complete], [2, false])
      assert.deepEqual(record.written, record.result)
    })

    test('a worker goes on to its next file while its last file closes, and that file is judged once it has closed', async (t) => {
      const signalled = await signals(t)
      const record = await runSupportFiles(['closes-after-mark.retest.ts', 'waits-for-mark.retest.ts', 'marks.retest.ts'], {
        strict: false,
        workers: 2,
        testEnvironment: signalled.environment,
        fake: { disposeDelayMs: 200 },
      })
      assert.deepEqual(record.result.files.map((file) => [file.file, file.failure]), [
        [supportFile('closes-after-mark.retest.ts'), undefined],
        [supportFile('waits-for-mark.retest.ts'), undefined],
        [supportFile('marks.retest.ts'), undefined],
      ])
      assert.deepEqual(eventsOfType(record.events, 'file.failed'), [])
      assert.deepEqual(record.result.counts, { passed: 3, failed: 0, error: 0, notRun: 0, inconclusive: 0 })
      assert.equal(record.result.exitCode, 0)
    })

    test('a stopped run closes the processes it started ahead, and keeps nothing of them', async (t) => {
      const signalled = await signals(t)
      const broken: Reporter = {
        name: 'terminal',
        onEvent: (event) => {
          if (event.type === 'test.finished' && event.testId.endsWith('waits for the next file to load')) throw new Error('The terminal went away.')
        },
        onRunEnd: () => undefined,
      }
      const names = ['waits-for-ahead.retest.ts', 'waits-for-ahead-too.retest.ts', 'ahead-signals.retest.ts', 'passing-too.retest.ts']
      const record = await runSupportFiles(names, { workers: 2, testEnvironment: signalled.environment, reporters: [broken], strict: false })
      assert.equal(signalled.loads.length, 2, 'the third file had loaded ahead when the run stopped')
      const lost = { class: 'reporting_failed', message: 'The terminal reporter failed on test.finished: The terminal went away.' }
      assert.deepEqual(record.result.failure, lost)
      for (const name of ['ahead-signals.retest.ts', 'passing-too.retest.ts']) {
        const file = record.result.files.find((each) => each.file === supportFile(name))
        assert.deepEqual(file?.tests.map((each) => [each.status, each.failure]), file?.tests.map(() => ['not_run', lost]))
        assert.equal(file?.failure, undefined)
        assert.equal(existsSync(join(record.folder, childLogFile(supportFile(name)))), false, `${name} has no log`)
        assert.deepEqual(record.output.filter((chunk) => chunk.file === supportFile(name)), [])
      }
      assert.deepEqual(eventsOfType(record.events, 'file.failed'), [])
      const [, aheadPid] = signalled.loads
      assert.ok(aheadPid !== undefined && !isRunning(aheadPid), 'the process loaded ahead is gone')
    })
  })

  describe('files on one worker', () => {
    test("the next file's process starts while the file before it runs, and is sent its file only once that file's process has exited", { skip: unixOnly('pgrep lists child processes on macOS and Linux') }, async (t) => {
      const signalled = await signals(t)
      const record = await runSupportFiles(['lists-siblings.retest.ts', 'ahead-signals.retest.ts'], { workers: 1, testEnvironment: signalled.environment })
      assert.deepEqual(record.result.counts, { passed: 3, failed: 0, error: 0, notRun: 0, inconclusive: 0 })
      const [, runPid] = signalled.loads
      assert.ok(runPid !== undefined && signalled.siblings.includes(runPid), `the process that ran the second file, ${runPid}, was there during the first file's test: ${signalled.siblings.join(', ')}`)
      const order = signalled.order()
      assert.equal(order.length, 3, order.join('\n'))
      assert.match(order[1] ?? '', /^exited \d+$/)
      assert.equal(order[2], `loaded ${runPid}`)
    })
  })
})

// ---------------------------------------------------------------------------
// Host checks: execution, polling, validation, redaction, failure ordering
// ---------------------------------------------------------------------------

const hostCheckFile = supportFile('host-checks.retest.ts')
const savesTestId = testId(hostCheckFile, 'saves a task')
const failsItselfTestId = testId(hostCheckFile, 'fails itself')
const hostCheckOrigin = 'http://127.0.0.1:4173'
const onlySaves = { grep: 'saves a task' }

describe('host checks that pass', async () => {
  const checks: HostCheck[] = [
    { kind: 'address', origin: hostCheckOrigin, path: '/done' },
    { kind: 'text', text: 'SAVE', ignoreCase: true, name: 'shows the button' },
    { kind: 'text', text: 'Error', absent: true },
    { kind: 'address', origin: `${hostCheckOrigin}/`, path: /^\/do/ },
  ]
  const record = await runSupportFiles(['host-checks.retest.ts'], { hostChecks: { [savesTestId]: checks }, selection: onlySaves })
  const result = testNamed(record.result, 'saves a task')

  test('pass the test, as parent events and in the result, in the order given', () => {
    assert.deepEqual([record.result.exitCode, result.status, result.failure], [0, 'passed', undefined])
    const passed = eventsOfType(record.events, 'host_check.passed')
    assert.deepEqual(
      passed.map((event) => [event.origin, event.session, event.check, event.actual]),
      [
        ['parent', 'page', { kind: 'address', origin: hostCheckOrigin, path: '/done' }, { url: `${hostCheckOrigin}/done` }],
        ['parent', 'page', { kind: 'text', name: 'shows the button', text: 'SAVE', ignoreCase: true }, { url: `${hostCheckOrigin}/done`, found: true }],
        ['parent', 'page', { kind: 'text', text: 'Error', absent: true }, { url: `${hostCheckOrigin}/done`, found: false }],
        ['parent', 'page', { kind: 'address', origin: hostCheckOrigin, path: { pattern: '^\\/do', flags: '' } }, { url: `${hostCheckOrigin}/done` }],
      ],
    )
    assert.ok(passed.every((event) => event.attempts === 1 && event.timeoutMs === 300 && event.testId === savesTestId))
    assert.deepEqual(result.hostChecks?.map((entry) => [entry.status, entry.app]), [['passed', 'page'], ['passed', 'page'], ['passed', 'page'], ['passed', 'page']])
    assert.equal(eventsOfType(record.events, 'host_check.failed').length, 0)
  })

  test('run after the body and before the test finishes, and take no screenshot', () => {
    const types = record.events.map((event) => event.type)
    const firstCheck = types.indexOf('host_check.passed')
    assert.ok(firstCheck > types.lastIndexOf('assertion.passed'))
    assert.ok(firstCheck < types.indexOf('test.finished'))
    assert.deepEqual(result.evidence, [])
  })

  test('the page is only read, and each text check sends its own text', () => {
    const page = record.browsers[0]?.pages[0]
    assert.deepEqual(page?.reads, [[], [{ text: 'SAVE', ignoreCase: true }], [{ text: 'Error', ignoreCase: false }], []])
    assert.equal(page?.clicks, 1)
  })

  test('run.started records what the run was asked to check', () => {
    const recorded = eventsOfType(record.events, 'run.started')[0]?.options.hostChecks
    assert.deepEqual(recorded, {
      [savesTestId]: [
        { kind: 'address', origin: hostCheckOrigin, path: '/done' },
        { kind: 'text', name: 'shows the button', text: 'SAVE', ignoreCase: true },
        { kind: 'text', text: 'Error', absent: true },
        { kind: 'address', origin: hostCheckOrigin, path: { pattern: '^\\/do', flags: '' } },
      ],
    })
  })
})

describe('a host check that fails', async () => {
  const checks: HostCheck[] = [
    { kind: 'address', origin: hostCheckOrigin, path: '/elsewhere' },
    { kind: 'text', text: 'Release checklist' },
    { kind: 'text', text: 'Release', absent: true, timeoutMs: 60, name: 'no task yet' },
  ]
  const record = await runSupportFiles(['host-checks.retest.ts'], { hostChecks: { [savesTestId]: checks }, selection: onlySaves })
  const result = testNamed(record.result, 'saves a task')

  test('fails the test with host_check_failed and exit 1: the first failed check, the others in also, every check run', () => {
    assert.deepEqual([record.result.exitCode, result.status, result.failure?.class], [1, 'failed', 'host_check_failed'])
    assert.match(result.failure?.message ?? '', /^The address check on page failed: the page is on http:\/\/127\.0\.0\.1:4173\/done, expected http:\/\/127\.0\.0\.1:4173\/elsewhere\. Looked \d+ times in 300 ms\.$/)
    assert.match(String(result.failure?.details?.['also']), /^host_check_failed: The host check "no task yet" on page failed: the page shows "Release", which it should not\. Looked \d+ times in 60 ms\.$/)
    assert.deepEqual(result.hostChecks?.map((entry) => [entry.status, entry.failure?.class]), [['failed', 'host_check_failed'], ['passed', undefined], ['failed', 'host_check_failed']])
  })

  test('each failed check looked again until its own time ran out, and says what it saw last', () => {
    const failed = eventsOfType(record.events, 'host_check.failed')
    assert.deepEqual(failed.map((event) => [event.timeoutMs, event.actual]), [[300, { url: `${hostCheckOrigin}/done` }], [60, { url: `${hostCheckOrigin}/done`, found: true }]])
    assert.ok(failed.every((event) => event.attempts > 1 && event.durationMs >= event.timeoutMs - 5), 'looked more than once, for its whole time')
    assert.deepEqual(failed[0]?.failure.details?.['received'], { text: `${hostCheckOrigin}/done`, truncated: false, length: `${hostCheckOrigin}/done`.length })
  })

  test('takes a screenshot of the page the check saw', () => {
    const [shot] = result.evidence
    assert.ok(shot !== undefined && existsSync(join(record.folder, shot.path)))
    const types = record.events.map((event) => event.type)
    assert.ok(types.indexOf('evidence.captured') > types.lastIndexOf('host_check.failed'))
  })
})

describe('checks keyed by file', async () => {
  const hostChecks = {
    [savesTestId]: [{ kind: 'address', origin: hostCheckOrigin, path: '/done' }],
    [hostCheckFile]: [{ kind: 'text', text: 'Save' }],
  } satisfies Record<string, HostCheck[]>
  const record = await runSupportFiles(['host-checks.retest.ts'], { hostChecks })

  test("apply to every test of the file, and come before the test's own", () => {
    const own = testNamed(record.result, 'saves a task')
    assert.deepEqual(own.hostChecks?.map((entry) => [entry.check.kind, entry.status]), [['text', 'passed'], ['address', 'passed']])
    assert.deepEqual(eventsOfType(record.events, 'host_check.passed').map((event) => event.check.kind), ['text', 'address'])
  })

  test('a test whose body failed lists its checks as not run, and runs none of them', () => {
    const failed = testNamed(record.result, 'fails itself')
    assert.deepEqual([failed.status, failed.failure?.class], ['failed', 'check_failed'])
    assert.deepEqual(failed.hostChecks, [{ check: { kind: 'text', text: 'Save' }, app: 'page', status: 'not_run' }])
    assert.ok(eventsOfType(record.events, 'host_check.passed').every((event) => event.testId === savesTestId))
    assert.equal(record.browsers[0]?.pages[1]?.reads.length, 0)
    assert.equal(record.result.exitCode, 1)
  })
})

describe('checks the run refuses before any browser starts', () => {
  test('a key that names no test the run will run, and no file one comes from', async () => {
    const record = await runSupportFiles(['host-checks.retest.ts'], {
      hostChecks: { [failsItselfTestId]: [{ kind: 'text', text: 'Save' }], 'tests/support/files/host-check.retest.ts': [] },
      selection: onlySaves,
    })
    assert.deepEqual([record.result.exitCode, record.result.failure?.class], [2, 'usage'])
    assert.equal(
      record.result.failure?.message,
      [
        'The host checks have 2 problems:',
        `  hostChecks[${JSON.stringify(failsItselfTestId)}]: names no test this run will run, and no file one comes from. Keys are test ids, such as ${JSON.stringify(savesTestId)}, or files as the run lists them.`,
        '  hostChecks["tests/support/files/host-check.retest.ts"]: names no test this run will run, and no file one comes from.',
      ].join('\n'),
    )
    assert.equal(record.browsers.length, 0)
    assert.deepEqual(record.result.files[0]?.tests.map((result) => [result.name, result.status]), [['saves a task', 'not_run']])
  })

  test('a check whose app the test does not use', async () => {
    const record = await runSupportFiles(['host-checks.retest.ts'], { hostChecks: { [hostCheckFile]: [{ kind: 'text', text: 'Save', app: 'admin' }] } })
    assert.deepEqual([record.result.exitCode, record.result.failure?.class], [2, 'usage'])
    assert.equal(record.result.failure?.message, `hostChecks[${JSON.stringify(hostCheckFile)}][0].app: "admin" is not an app of ${JSON.stringify(savesTestId)}, which uses page.`)
    assert.equal(record.browsers.length, 0)
    const listed = record.result.files[0]?.tests.map((result) => [result.status, result.hostChecks])
    const notRun = [{ check: { kind: 'text', text: 'Save' }, app: 'admin', status: 'not_run' }]
    assert.deepEqual(listed, [['not_run', notRun], ['not_run', notRun]])
  })

  test('a check of the wrong shape, each named by its key, before any file loads, and run.started records none', async () => {
    const record = await runSupportFiles(['host-checks.retest.ts'], {
      hostChecks: {
        [savesTestId]: [
          { kind: 'address', origin: 'ftp://127.0.0.1' },
          { kind: 'address', origin: hostCheckOrigin, path: /done/g },
          { kind: 'text', text: '  ' },
          { kind: 'text', text: 'Save', timeoutMs: 0 },
        ],
      },
    })
    assert.deepEqual([record.result.exitCode, record.result.failure?.class], [2, 'usage'])
    const lines = (record.result.failure?.message ?? '').split('\n')
    assert.equal(lines[0], 'The host checks have 4 problems:')
    assert.deepEqual(lines.slice(1).map((line) => line.trim().split(':')[0]), [0, 1, 2, 3].map((index) => `hostChecks[${JSON.stringify(savesTestId)}][${index}].${['origin', 'path', 'text', 'timeoutMs'][index]}`))
    assert.equal(record.browsers.length, 0)
    assert.equal(record.result.files[0]?.collection, 'failed')
    assert.equal(eventsOfType(record.events, 'run.started')[0]?.options.hostChecks, undefined)
  })
})

describe('a key for a file that could not be collected', () => {
  test("is left to that file's own failure, and the other files' tests run with their checks", async () => {
    const broken = supportFile('import-error.retest.ts')
    const record = await runSupportFiles(['host-checks.retest.ts', 'import-error.retest.ts'], {
      hostChecks: { [broken]: [{ kind: 'text', text: 'Save' }], [testId(broken, 'never collected')]: [], [savesTestId]: [{ kind: 'text', text: 'Save' }] },
      selection: onlySaves,
    })
    assert.equal(record.result.failure, undefined, 'no usage failure names the keys')
    assert.deepEqual(record.result.files.map((entry) => entry.collection), ['ok', 'failed'])
    assert.deepEqual(testNamed(record.result, 'saves a task').hostChecks?.map((entry) => entry.status), ['passed'])
    assert.equal(record.result.exitCode, 2)
  })
})

describe('looking again', () => {
  test('a text the page shows only after the body ended is found by a later look', async () => {
    const record = await runSupportFiles(['host-checks.retest.ts'], {
      hostChecks: { [savesTestId]: [{ kind: 'text', text: 'Release checklist', timeoutMs: 2000 }] },
      selection: onlySaves,
      fake: { saveDelayMs: 150 },
    })
    const [passed] = eventsOfType(record.events, 'host_check.passed')
    assert.equal(record.result.exitCode, 0)
    assert.ok((passed?.attempts ?? 0) > 1, `looked ${passed?.attempts} times`)
  })

  test('a look taken while the frame opens another document judges nothing, and the check waits for that document', async () => {
    const record = await runSupportFiles(['host-checks.retest.ts'], {
      hostChecks: { [savesTestId]: [{ kind: 'address', origin: hostCheckOrigin, path: '/done', timeoutMs: 2000 }] },
      selection: onlySaves,
      fake: {
        onRead: (page, earlier) => {
          if (earlier > 0) return
          page.navigating = true
          setTimeout(() => {
            page.navigating = false
          }, 150)
        },
      },
    })
    assert.equal(record.result.exitCode, 0)
    const [passed] = eventsOfType(record.events, 'host_check.passed')
    assert.equal(passed?.attempts, 2, 'the look taken while the document was on its way, and one once it had arrived')
  })

  test('a page that moves while a check looks has that navigation written, with no step, before the test finishes', async () => {
    const record = await runSupportFiles(['host-checks.retest.ts'], {
      hostChecks: { [savesTestId]: [{ kind: 'address', origin: hostCheckOrigin, path: '/later', timeoutMs: 2000 }] },
      selection: onlySaves,
      fake: {
        titles: { '/later': 'Later' },
        onRead: (page, earlier) => {
          page.navigating = earlier === 0
          if (earlier === 1) page.navigate('/later')
        },
      },
    })
    assert.equal(record.result.exitCode, 0)
    const last = eventsOfType(record.events, 'navigation').at(-1)
    assert.deepEqual([last?.url, last?.title, last?.cause, last?.stepId], [`${hostCheckOrigin}/later`, 'Later', 'page', undefined])
    const types = record.events.map((event) => event.type)
    assert.ok(types.lastIndexOf('navigation') < types.indexOf('test.finished'))
    assert.deepEqual(eventsOfType(record.events, 'host_check.passed')[0]?.actual, { url: `${hostCheckOrigin}/later`, title: 'Later' })
  })

  test('a check whose page is still opening another document when its time runs out says so', async () => {
    const record = await runSupportFiles(['host-checks.retest.ts'], {
      hostChecks: { [savesTestId]: [{ kind: 'address', origin: hostCheckOrigin, path: '/done', timeoutMs: 80 }] },
      selection: onlySaves,
      fake: { onRead: (page) => void (page.navigating = true) },
    })
    const result = testNamed(record.result, 'saves a task')
    assert.equal(result.failure?.class, 'host_check_failed')
    assert.match(result.failure?.message ?? '', /The page was still opening another document\. Looked \d+ times in 80 ms\.$/)
  })
})

describe('a page the checks could not read', () => {
  test('a browser lost during a check makes the test error with session_lost, and the checks after it do not run', async () => {
    const record = await runSupportFiles(['host-checks.retest.ts'], {
      hostChecks: { [savesTestId]: [{ kind: 'text', text: 'Release checklist' }, { kind: 'address', origin: hostCheckOrigin }] },
      selection: onlySaves,
      fake: { onRead: (page) => page.browser.disconnect('The browser process exited.') },
    })
    const result = testNamed(record.result, 'saves a task')
    assert.deepEqual([result.status, result.failure?.class], ['error', 'session_lost'])
    assert.match(result.failure?.message ?? '', /The browser of page was lost during a host check/)
    assert.deepEqual(result.hostChecks?.map((entry) => entry.status), ['failed', 'not_run'])
    assert.deepEqual(eventsOfType(record.events, 'host_check.failed').map((event) => [event.failure.class, event.attempts]), [['session_lost', 1]])
    assert.equal(record.result.exitCode, 2)
  })

  test("a read the browser cannot make stops the check with the browser's own failure", async () => {
    const record = await runSupportFiles(['host-checks.retest.ts'], {
      hostChecks: { [savesTestId]: [{ kind: 'text', text: 'Release checklist' }] },
      selection: onlySaves,
      fake: {
        onRead: () => {
          throw new BrowserError({ class: 'unsupported', message: 'Retest cannot read this page.' })
        },
      },
    })
    const result = testNamed(record.result, 'saves a task')
    assert.deepEqual([result.status, result.failure], ['error', { class: 'unsupported', message: 'Retest cannot read this page.' }])
  })
})

describe('a run interrupted during the checks', () => {
  test('stops them: the test ends interrupted, and the checks it had not finished are not run', async () => {
    const controller = new AbortController()
    const record = await runSupportFiles(['host-checks.retest.ts'], {
      hostChecks: { [savesTestId]: [{ kind: 'text', text: 'Save' }, { kind: 'address', origin: hostCheckOrigin, path: '/never', timeoutMs: 5000 }, { kind: 'text', text: 'Save' }] },
      selection: onlySaves,
      signal: controller.signal,
      fake: { onRead: (_page, earlier) => void (earlier === 2 && controller.abort('SIGINT')) },
    })
    const result = testNamed(record.result, 'saves a task')
    assert.deepEqual([record.result.exitCode, result.failure?.class], [130, 'interrupted'])
    assert.deepEqual(result.hostChecks?.map((entry) => entry.status), ['passed', 'not_run', 'not_run'])
    assert.equal(eventsOfType(record.events, 'host_check.failed').length, 0)
    assert.ok(record.result.durationMs < 4000, 'the check did not wait out its time')
  })
})

describe('host checks in a run from a config', () => {
  const config = `import { chromium, defineConfig } from '@rehearsal-labs/retest'
export default defineConfig({
  apps: {
    web: chromium({ baseUrl: 'http://127.0.0.1:4173', executablePath: '/fake/chromium' }),
    admin: chromium({ baseUrl: 'http://127.0.0.1:4174', executablePath: '/fake/chromium' }),
  },
  defaultApp: 'web',
})
`
  const setup = `import { expect, test } from '@rehearsal-labs/retest'
test.setup('signed-in', async ({ page }) => {
  await page.goto('/login')
  await page.getByTestId('sign-in').click()
  expect(true).toBe(true)
})
`
  const both = `import { expect, test } from '@rehearsal-labs/retest'
test('opens both', { apps: ['web', 'admin'], state: { web: 'signed-in' } }, async ({ web, admin }) => {
  await web.goto('/tasks')
  await admin.goto('/users')
  expect(true).toBe(true)
})
`
  const files = { 'retest.config.ts': config, 'tests/sign-in.retest.ts': setup, 'tests/both.retest.ts': both }
  const run = (setupPath: string) =>
    runProject(tempProject(files), {
      files: ['tests/both.retest.ts', 'tests/sign-in.retest.ts'],
      hostChecks: {
        'tests/sign-in.retest.ts': [{ kind: 'address', origin: hostCheckOrigin, path: setupPath, timeoutMs: 60 }],
        'tests/both.retest.ts > opens both': [
          { kind: 'address', origin: hostCheckOrigin, path: '/tasks' },
          { kind: 'address', app: 'admin', origin: 'http://127.0.0.1:4174', path: '/users' },
        ],
      },
    })

  test("a file key covers the file's setup, and two checks read two apps of one test", async () => {
    const record = await run('/login')
    assert.equal(record.result.exitCode, 0)
    assert.deepEqual(
      eventsOfType(record.events, 'host_check.passed').map((event) => [event.testId, event.session, event.actual.url, event.variantKey]),
      [
        ['tests/sign-in.retest.ts > signed-in', 'web', `${hostCheckOrigin}/login`, 'web=chromium'],
        ['tests/both.retest.ts > opens both', 'web', `${hostCheckOrigin}/tasks`, 'admin=chromium,web=chromium'],
        ['tests/both.retest.ts > opens both', 'admin', 'http://127.0.0.1:4174/users', 'admin=chromium,web=chromium'],
      ],
    )
    assert.equal(eventsOfType(record.events, 'state.saved').length, 1)
  })

  test('a setup whose check failed saves no state, and the test that needs it does not run', async () => {
    const record = await run('/elsewhere')
    const [signIn, opens] = [record.result.files[1]?.tests[0], record.result.files[0]?.tests[0]]
    assert.deepEqual([signIn?.status, signIn?.failure?.class], ['failed', 'host_check_failed'])
    assert.equal(eventsOfType(record.events, 'state.saved').length, 0)
    assert.deepEqual([opens?.status, opens?.hostChecks?.map((entry) => [entry.app, entry.status])], [
      'not_run',
      [
        ['web', 'not_run'],
        ['admin', 'not_run'],
      ],
    ])
    assert.equal(record.result.exitCode, 1)
  })
})

describe('a host check whose text holds a secret', async () => {
  const password = 'hunter2-7391'
  const quoted = 'ab"cd'
  const long = 'SYNTHETIC-PASSWORD'
  const config = `import { chromium, defineConfig, env } from '@rehearsal-labs/retest'
export default defineConfig({
  apps: { web: chromium({ baseUrl: 'http://127.0.0.1:4173', executablePath: '/fake/chromium' }) },
  secrets: {
    password: env('RETEST_UNIT_HOST_CHECK_SECRET'),
    quoted: env('RETEST_UNIT_QUOTED_SECRET'),
    long: env('RETEST_UNIT_LONG_SECRET'),
  },
})
`
  const tests = `import { expect, test } from '@rehearsal-labs/retest'
test('signs in', async ({ page }) => {
  await page.goto('/done')
  expect(true).toBe(true)
})
`
  const record = await runProject(tempProject({ 'retest.config.ts': config, 'tests/sign-in.retest.ts': tests }), {
    files: ['tests/sign-in.retest.ts'],
    env: { RETEST_UNIT_HOST_CHECK_SECRET: password, RETEST_UNIT_QUOTED_SECRET: quoted, RETEST_UNIT_LONG_SECRET: long },
    hostChecks: {
      'tests/sign-in.retest.ts': [
        { kind: 'text', text: `Welcome ${password}` },
        { kind: 'text', text: password, absent: true },
        { kind: 'text', text: quoted, timeoutMs: 30 },
        { kind: 'text', text: `${'x'.repeat(195)}${long}`, timeoutMs: 30 },
        { kind: 'text', text: 'Missing', name: `greets ${quoted}`, timeoutMs: 30 },
        { kind: 'address', origin: 'http://127.0.0.1:4173', path: `/${'p'.repeat(4070)}${long}`, timeoutMs: 30 },
      ],
    },
  })

  test('is looked for as written, and recorded with the name in run.started, its events and the result', () => {
    const asked = record.browsers[0]?.pages[0]?.reads.flat().map((query) => query.text)
    assert.deepEqual([...new Set(asked)].slice(0, 2), [`Welcome ${password}`, password])
    const recorded = [{ kind: 'text', text: 'Welcome {{password}}' }, { kind: 'text', text: '{{password}}', absent: true }]
    assert.deepEqual(eventsOfType(record.events, 'run.started')[0]?.options.hostChecks?.['tests/sign-in.retest.ts']?.slice(0, 2), recorded)
    const checked = record.events.flatMap((event) => (event.type === 'host_check.passed' || event.type === 'host_check.failed' ? [event.check] : []))
    assert.deepEqual(checked.slice(0, 2), recorded)
    assert.deepEqual(record.written?.files[0]?.tests[0]?.hostChecks?.slice(0, 2).map((entry) => [entry.check, entry.status]), [
      [recorded[0], 'failed'],
      [recorded[1], 'passed'],
    ])
    assert.equal(record.result.exitCode, 1)
  })

  test('hides a value before it quotes, escapes or cuts it, and leaves no value in events or result.json', () => {
    const failures = eventsOfType(record.events, 'host_check.failed').map((event) => event.failure)
    assert.equal(failures.length, 5)
    const written = JSON.stringify([failures, record.written?.files[0]?.tests[0]?.failure])
    assert.ok(!written.includes('ab\\\\\\"cd'), 'no escaped value')
    assert.ok(!written.includes('ab\\"cd'), 'no value')
    assert.ok(!written.includes('SYNT'), 'no start of a value')
    assert.equal(failures[1]?.message.startsWith('The text check on web failed: the page does not show "{{quoted}}".'), true, failures[1]?.message)
    assert.equal(failures[3]?.message.startsWith('The host check "greets {{quoted}}" on web failed'), true, failures[3]?.message)
    assert.deepEqual(record.lines.filter((line) => line.includes(password)), [])
    assert.ok(!record.lines.some((line) => line.includes('SYNT') || line.includes('ab\\"cd') || line.includes('ab\\\\\\"cd')), 'no line of the events holds any part of either value')
    const writtenResult = readFileSync(join(record.folder, resultFile), 'utf8')
    assert.ok(!writtenResult.includes(password))
    assert.ok(!writtenResult.includes('SYNT'))
  })
})

describe('a failure on our side after a failed check', () => {
  test('leaves the test failed by the check that read the app, keeps the loss in also, and the checks after it do not run', async () => {
    const record = await runSupportFiles(['host-checks.retest.ts'], {
      hostChecks: { [savesTestId]: [{ kind: 'address', origin: hostCheckOrigin, path: '/wrong', timeoutMs: 60 }, { kind: 'text', text: 'Release checklist' }, { kind: 'address', origin: hostCheckOrigin }] },
      selection: onlySaves,
      fake: { onRead: (page) => void ((page.reads.at(-1)?.length ?? 0) > 0 && page.browser.disconnect('The browser process exited.')) },
    })
    const result = testNamed(record.result, 'saves a task')
    assert.deepEqual([result.status, result.failure?.class], ['failed', 'host_check_failed'])
    assert.match(result.failure?.message ?? '', /^The address check on page failed: the page is on http:\/\/127\.0\.0\.1:4173\/done, expected http:\/\/127\.0\.0\.1:4173\/wrong\./)
    assert.match(String(result.failure?.details?.['also']), /^session_lost: The browser of page was lost during a host check/)
    assert.deepEqual(result.hostChecks?.map((entry) => [entry.status, entry.failure?.class]), [['failed', 'host_check_failed'], ['failed', 'session_lost'], ['not_run', undefined]])
    assert.deepEqual([result.ending?.kind, record.result.exitCode], ['required_check_failed', 1])
  })
})

describe('a page that answers no read while a check looks', () => {
  test('is a failure on our side, not a slow app: the test is an error, and the checks after it do not run', async () => {
    const record = await runSupportFiles(['host-checks.retest.ts'], {
      hostChecks: { [savesTestId]: [{ kind: 'text', text: 'Save', timeoutMs: 50 }, { kind: 'address', origin: hostCheckOrigin }] },
      selection: onlySaves,
      fake: { onRead: () => new Promise<void>(() => {}) },
    })
    const result = testNamed(record.result, 'saves a task')
    assert.deepEqual([result.status, result.failure?.class], ['error', 'session_lost'])
    assert.match(result.failure?.message ?? '', /^The page of page did not answer a host check within \d+ ms, so Retest could not read it\.$/)
    assert.deepEqual(result.hostChecks?.map((entry) => entry.status), ['failed', 'not_run'])
    assert.equal(record.result.exitCode, 2)
  })
})

describe('a document with no body', () => {
  test('is not read as empty text: a text check fails, absent or not, and says the page had no body', async () => {
    const record = await runSupportFiles(['host-checks.retest.ts'], {
      hostChecks: { [savesTestId]: [{ kind: 'text', text: 'Error', absent: true, timeoutMs: 60 }, { kind: 'text', text: 'Save', timeoutMs: 60 }, { kind: 'address', origin: hostCheckOrigin, path: '/done' }] },
      selection: onlySaves,
      fake: { onRead: (page) => void (page.hasBody = false) },
    })
    const result = testNamed(record.result, 'saves a task')
    assert.deepEqual(result.hostChecks?.map((entry) => entry.status), ['failed', 'failed', 'passed'])
    const failed = eventsOfType(record.events, 'host_check.failed')
    assert.deepEqual(failed.map((event) => event.actual), [{ url: `${hostCheckOrigin}/done`, body: false }, { url: `${hostCheckOrigin}/done`, body: false }])
    for (const event of failed) assert.match(event.failure.message, /failed: the page has no body, so Retest could not read its text\. Looked \d+ times in 60 ms\.$/)
    assert.deepEqual([result.status, result.failure?.class, record.result.exitCode], ['failed', 'host_check_failed', 1])
  })
})

// ---------------------------------------------------------------------------
// Execution fingerprinting, requirements freezing, and attempt endings
// ---------------------------------------------------------------------------

describe('execution fingerprinting, requirements and endings', () => {
  const keep: Redact = (text) => text
  const shaOf = (text: string): string => sha256Hex(text)
  const helper = { path: 'tests/helpers/records.ts', sha256: shaOf('export const title = "Quarterly report"') }
  const testFile = { path: 'tests/records.retest.ts', sha256: shaOf('test(...)') }
  const noDiagnostics: DiagnosticsSettings = { capture: true, limits: { consoleEntries: 1000 } }

  const root = tempFolder('fingerprint-')
  mkdirSync(join(root, 'judges'), { recursive: true })
  writeFileSync(join(root, 'judges/visual.ts'), 'export default () => ({ identity: { version: "1" } })\n')
  writeFileSync(join(root, 'judges/words.ts'), 'export default () => ({ identity: { version: "w1" } })\n')

  function loaded(config: unknown): LoadedConfig {
    const validated = validateConfig(config, join(root, 'retest.config.ts'))
    assert.ok(validated.ok, validated.ok ? '' : validated.failure.message)
    return validated.config
  }

  const judgesConfig = {
    visual: { adapter: './judges/visual.ts', credentials: { apiKey: { env: 'JUDGE_KEY' } }, options: { model: 'model-a', temperature: 0 }, accepts: ['text', 'images'] },
    words: { adapter: './judges/words.ts', options: { model: 'words-a' }, accepts: ['text'] },
  }

  const baseConfig = {
    apps: {
      owner: { browser: 'chromium', baseUrl: 'http://127.0.0.1:4173', executablePath: '/opt/chrome/one' },
      member: { browser: 'chromium', baseUrl: 'http://127.0.0.1:4173', viewport: { width: 1024, height: 700 } },
    },
    secrets: { password: { env: 'TASK_PASSWORD' }, code: () => '481516' },
    evaluation: { judges: judgesConfig, defaultJudge: 'visual' },
    locks: ['records'],
  }

  function planned(overrides: Partial<PlannedTest> = {}): PlannedTest {
    return {
      file: 'tests/records.retest.ts',
      testId: 'tests/records.retest.ts > shares a record',
      registered: { name: 'shares a record', location: { file: 'tests/records.retest.ts', line: 3, column: 1 }, locks: ['records'] },
      describePath: [],
      apps: ['owner', 'member'],
      states: new Map(),
      variants: [],
      ...overrides,
    }
  }

  function settingsFor(config: unknown, overrides: Partial<SettingsInput> = {}, judgeNames: readonly string[] = [], redact: Redact = keep): SettingsInput {
    const read = loaded(config)
    const configured = runConfig({ kind: 'config', config: read, secrets: new Map() })
    assert.ok(configured.ok)
    const judges = runJudges(read.evaluation, root, redact)
    const targets = Object.fromEntries([...configured.config.apps].map(([name, app]) => [name, [...app.targets.keys()][0] ?? '']))
    return {
      config: configured.config,
      evaluation: read.evaluation,
      judges: judgeNames.flatMap((name) => judgeFor(judges, name) ?? []),
      headless: true,
      test: planned(),
      targets,
      timeouts: { ...defaultTimeouts },
      environment: undefined,
      diagnostics: noDiagnostics,
      playwright: false,
      ...overrides,
    }
  }

  function fingerprint(config: unknown, overrides: Partial<SettingsInput> = {}, judgeNames: readonly string[] = [], redact: Redact = keep): string {
    return configurationRecord(executionSettings(settingsFor(config, overrides, judgeNames, redact)), redact).sha256
  }

  function judgeOf(config: unknown, name: string): JudgeSettings {
    const judge = runJudges(loaded(config).evaluation, root, keep).byName.get(name)
    assert.ok(judge !== undefined)
    return judge
  }

  describe('the bundle fingerprint', () => {
    test('is the same for the same modules in any order, and changes when a helper changes', () => {
      const first = bundleRecord([testFile, helper])
      const again = bundleRecord([helper, testFile])
      assert.ok(first !== undefined)
      assert.deepEqual(first, again)
      assert.deepEqual(first.modules.map((module) => module.path), ['tests/helpers/records.ts', 'tests/records.retest.ts'])
      assert.equal(first.sha256, sha256Hex(canonicalJson(first.modules)))
      const changed = bundleRecord([testFile, { ...helper, sha256: shaOf('export const title = "Quarterly reports"') }])
      assert.notEqual(changed?.sha256, first.sha256, 'a changed helper changes the bundle')
      assert.equal(bundleRecord([helper, helper]), undefined)
      assert.equal(bundleRecord([{ path: 'tests/a.ts', sha256: 'not a hash' }]), undefined)
    })

    test('the parent hashes each module from disk itself, and will not read a path the process names that is not a module', () => {
      const project = tempFolder('modules-')
      mkdirSync(join(project, 'tests/helpers'), { recursive: true })
      writeFileSync(join(project, 'tests/a.retest.ts'), 'test file\n')
      writeFileSync(join(project, 'tests/helpers/titles.ts'), 'helper\n')
      writeFileSync(join(project, 'notes.txt'), 'not a module\n')
      const known = new Map<string, string>()
      const modules = hashModules(project, ['tests/a.retest.ts', 'tests/helpers/titles.ts'], known)
      assert.deepEqual(modules, [
        { path: 'tests/a.retest.ts', sha256: shaOf('test file\n') },
        { path: 'tests/helpers/titles.ts', sha256: shaOf('helper\n') },
      ])
      writeFileSync(join(project, 'tests/helpers/titles.ts'), 'changed after it loaded\n')
      assert.deepEqual(hashModules(project, ['tests/helpers/titles.ts'], known)?.[0]?.sha256, shaOf('helper\n'), 'a module is hashed once per process, as it loaded once')
      for (const refused of [['notes.txt'], ['/etc/hosts.json'], ['tests\\a.ts'], ['tests/missing.ts'], undefined, []]) {
        assert.equal(hashModules(project, refused, new Map()), undefined, JSON.stringify(refused))
      }
    })
  })

  describe('the configuration fingerprint', () => {
    test('changes with a budget, a target, the screen, a lock, the environment or the diagnostics policy, and never with a base URL or an executable path', () => {
      const base = fingerprint(baseConfig)
      assert.equal(fingerprint(baseConfig), base, 'the same config gives the same fingerprint')
      assert.notEqual(fingerprint(baseConfig, { timeouts: { ...defaultTimeouts, assertion: 6000 } }), base, 'a timeout')
      assert.notEqual(fingerprint({ ...baseConfig, apps: { ...baseConfig.apps, owner: { browser: 'chrome', baseUrl: 'http://127.0.0.1:4173' } } }), base, 'a target')
      assert.notEqual(fingerprint({ ...baseConfig, apps: { ...baseConfig.apps, member: { browser: 'chromium', viewport: { width: 1280, height: 700 } } } }), base, 'the viewport')
      assert.notEqual(fingerprint(baseConfig, { headless: false }), base, 'a headed run')
      assert.notEqual(fingerprint(baseConfig, { test: planned({ registered: { ...planned().registered, locks: [] } }) }), base, 'the locks the test holds')
      assert.notEqual(fingerprint(baseConfig, { playwright: true }), base, 'Playwright mode')
      assert.notEqual(fingerprint(baseConfig, { environment: { MODE: 'a' } }), fingerprint(baseConfig, { environment: { OTHER: 'a' } }), 'a name of the environment the host gave')
      assert.equal(fingerprint(baseConfig, { environment: { MODE: 'a' } }), fingerprint(baseConfig, { environment: { MODE: 'b' } }), 'never a value of it, which is recorded nowhere')
      assert.notEqual(fingerprint(baseConfig, { environment: { MODE: 'a' } }), base, 'an environment the host gave at all')
      const strict: DiagnosticsSettings = { ...noDiagnostics, policy: { strict: { runtimeErrors: true } } }
      assert.notEqual(fingerprint(baseConfig, { diagnostics: strict }), base, 'a strict diagnostics policy')
      const elsewhere = { ...baseConfig, apps: { owner: { ...baseConfig.apps.owner, baseUrl: 'http://127.0.0.1:5999', executablePath: '/opt/chrome/two' }, member: { ...baseConfig.apps.member, baseUrl: 'http://127.0.0.1:5999' } } }
      assert.equal(fingerprint(elsewhere), base, 'where the app and the browser are does not change how the test runs')
    })

    test("an Electron app's arguments are part of it, and where its binary, its app and its data folder are is not", () => {
      const desktop = { browser: 'electron', executablePath: '/opt/Electron.app/Contents/MacOS/Electron', appPath: 'desktop', args: ['--tasks=3'] }
      const withDesktop = (target: Record<string, unknown>) => ({ apps: { desktop: target }, locks: ['records'] })
      const alone = { test: planned({ apps: ['desktop'] }) }
      const base = fingerprint(withDesktop(desktop), alone)
      const settings = executionSettings(settingsFor(withDesktop(desktop), alone))
      assert.deepEqual(settings.apps, { desktop: { target: 'electron', kind: 'web', browser: 'electron', args: { count: 1, sha256: sha256Hex(canonicalJson(['--tasks=3'])) } } })
      const token = { ...desktop, args: ['--token=tok-5f2e9a1c'] }
      assert.equal(JSON.stringify(configurationRecord(executionSettings(settingsFor(withDesktop(token), alone)), keep)).includes('tok-5f2e9a1c'), false)
      assert.notEqual(fingerprint(withDesktop({ ...desktop, args: ['--tasks=3', '--theme=dark'] }), alone), base, 'an added argument')
      assert.notEqual(fingerprint(withDesktop({ ...desktop, args: ['--tasks=4'] }), alone), base, 'a changed argument')
      assert.notEqual(fingerprint(withDesktop({ ...desktop, args: [] }), alone), base, 'no arguments')
      const moved = { ...desktop, executablePath: '/elsewhere/Electron', appPath: '../desktop', userDataDir: '.data/desktop' }
      assert.equal(fingerprint(withDesktop(moved), alone), base, 'where the binary, the app and its data are does not change how the test runs')
    })

    test('holds only the judges the test’s own host AI checks name, so another judge or a secret it never types changes nothing', () => {
      const otherJudge = { ...baseConfig, evaluation: { ...baseConfig.evaluation, judges: { ...judgesConfig, words: { ...judgesConfig.words, options: { model: 'words-b' } } } } }
      assert.equal(fingerprint(otherJudge), fingerprint(baseConfig), 'a test with no host AI check is not held to any judge')
      assert.equal(fingerprint(otherJudge, {}, ['visual']), fingerprint(baseConfig, {}, ['visual']), 'nor to a judge it does not use')
      assert.notEqual(fingerprint(otherJudge, {}, ['words']), fingerprint(baseConfig, {}, ['words']), 'the judge its check uses changes it')
      const visualOptions = { ...baseConfig, evaluation: { ...baseConfig.evaluation, judges: { ...judgesConfig, visual: { ...judgesConfig.visual, options: { model: 'model-b', temperature: 0 } } } } }
      assert.notEqual(fingerprint(visualOptions, {}, ['visual']), fingerprint(baseConfig, {}, ['visual']), 'an evaluator option of its judge')
      const otherSecret = { ...baseConfig, secrets: { password: { env: 'OTHER_PASSWORD' }, code: () => '481516' } }
      assert.equal(fingerprint(otherSecret), fingerprint(baseConfig), 'secrets are recorded by reference beside the fingerprint, not in it')
      const settings = executionSettings(settingsFor(baseConfig, {}, ['visual']))
      assert.deepEqual(settings.evaluation?.judges.map((judge) => judge.name), ['visual'])
      assert.equal(settings.evaluation?.promptVersion, 'retest-judge-1')
      assert.deepEqual(secretDeclarations(loaded(baseConfig).secrets), [
        { name: 'password', source: 'env', variable: 'TASK_PASSWORD', origins: [] },
        { name: 'code', source: 'function', origins: [] },
      ])
    })

    test("a judge's code is part of it: a file adapter's content, a package's version, and a factory's code named unavailable", () => {
      const before = judgeOf(baseConfig, 'visual')
      assert.equal(before.moduleSha256, shaOf('export default () => ({ identity: { version: "1" } })\n'))
      const fingerprintBefore = fingerprint(baseConfig, {}, ['visual'])
      writeFileSync(join(root, 'judges/visual.ts'), 'export default () => ({ identity: { version: "2" } })\n')
      try {
        assert.notEqual(judgeOf(baseConfig, 'visual').moduleSha256, before.moduleSha256)
        assert.notEqual(fingerprint(baseConfig, {}, ['visual']), fingerprintBefore, 'an edited adapter changes the configuration')
      } finally {
        writeFileSync(join(root, 'judges/visual.ts'), 'export default () => ({ identity: { version: "1" } })\n')
      }
      const factory = judgeOf({ ...baseConfig, evaluation: { judges: { made: { adapter: () => ({}), accepts: ['text'] } } } }, 'made')
      assert.deepEqual([factory.adapter, factory.codeUnavailable, factory.moduleSha256], ['factory', true, undefined])
      mkdirSync(join(root, 'node_modules/@acme/judge'), { recursive: true })
      writeFileSync(join(root, 'node_modules/@acme/judge/package.json'), '{ "name": "@acme/judge", "version": "3.4.5" }\n')
      const packaged = judgeOf({ ...baseConfig, evaluation: { judges: { remote: { adapter: '@acme/judge/adapter', accepts: ['text'] } } } }, 'remote')
      assert.deepEqual([packaged.module, packaged.packageVersion], ['@acme/judge/adapter', '3.4.5'])
      const missing = judgeOf({ ...baseConfig, evaluation: { judges: { gone: { adapter: '@acme/not-installed', accepts: ['text'] } } } }, 'gone')
      assert.equal(missing.codeUnavailable, true)
      const record = executionRecord({
        configuration: configurationRecord(executionSettings({ ...settingsFor(baseConfig), judges: [factory] }), keep),
        modules: undefined,
        secretReferences: [],
        runtime: { retest: '0.0.0', node: 'v24.12.0', platform: 'darwin-arm64' },
        sessions: [],
        owner: undefined,
        appBuilds: undefined,
        apps: ['owner'],
        requirement: undefined,
        startingState: [],
      })
      assert.deepEqual(record.unavailable, ['bundle', 'app-build:owner', 'judge-code:made'])
    })

    test('every string is redacted before it is hashed: a rotated secret in a judge option or the environment changes nothing', () => {
      const withKey = (key: string): unknown => ({ ...baseConfig, evaluation: { ...baseConfig.evaluation, judges: { ...judgesConfig, visual: { ...judgesConfig.visual, options: { baseURL: `https://gateway.example/${key}` } } } } })
      const redactFirst: Redact = (text) => text.replaceAll('rotated-key-1111', '{{gateway}}')
      const redactSecond: Redact = (text) => text.replaceAll('rotated-key-2222', '{{gateway}}')
      const first = fingerprint(withKey('rotated-key-1111'), { environment: { TOKEN: 'rotated-key-1111' } }, ['visual'], redactFirst)
      const second = fingerprint(withKey('rotated-key-2222'), { environment: { TOKEN: 'rotated-key-2222' } }, ['visual'], redactSecond)
      assert.equal(first, second)
      const record = configurationRecord(executionSettings(settingsFor(withKey('rotated-key-1111'), { environment: { TOKEN: 'rotated-key-1111' } }, ['visual'], redactFirst)), redactFirst)
      assert.equal(canonicalJson(record).includes('rotated-key-1111'), false)
      assert.deepEqual(record.settings.environment, ['TOKEN'])
    })

    test('the environment is recorded by name alone, so a value the host never declared a secret is written nowhere and hashed nowhere', () => {
      const identity: Redact = (text) => text
      const settings = (value: string) => executionSettings(settingsFor(baseConfig, { environment: { TOKEN: value, PATH: '/usr/bin' } }, [], identity))
      const first = configurationRecord(settings('undeclared-token-7f2a'), identity)
      assert.deepEqual(first.settings.environment, ['PATH', 'TOKEN'])
      assert.equal(canonicalJson(first).includes('undeclared-token-7f2a'), false)
      assert.equal(first.sha256, configurationRecord(settings('another-value'), identity).sha256, 'a changed value changes nothing; a changed name would')
      assert.notEqual(first.sha256, configurationRecord(executionSettings(settingsFor(baseConfig, { environment: { TOKEN: 'x' } }, [], identity)), identity).sha256)
    })
  })

  describe('the execution record', () => {
    test('names the identities it could not record, and keeps secrets by reference beside the fingerprint', () => {
      const configuration = configurationRecord(executionSettings(settingsFor(baseConfig)), keep)
      const input = {
        configuration,
        secretReferences: secretDeclarations(loaded(baseConfig).secrets),
        runtime: { retest: '0.0.0', node: 'v24.12.0', platform: 'darwin-arm64' },
        sessions: [],
        owner: undefined,
        apps: ['owner', 'member'],
        requirement: undefined,
        startingState: [],
      }
      const bare = executionRecord({ ...input, modules: undefined, appBuilds: undefined })
      assert.deepEqual(bare.unavailable, ['bundle', 'app-build:owner', 'app-build:member'])
      assert.equal(bare.secretReferences?.length, 2)
      const full = executionRecord({ ...input, modules: [testFile], appBuilds: { owner: 'a1b2c3', member: 'a1b2c3', admin: 'other' } })
      assert.equal(full.unavailable, undefined)
      assert.deepEqual(full.appBuilds, { owner: 'a1b2c3', member: 'a1b2c3' }, 'only the builds of its own apps')
      assert.equal(appBuildsProblem({ owner: 'a1b2c3' }, ['owner', 'member']), undefined)
      assert.match(appBuildsProblem({ wner: 'a1b2c3', member: '' }, ['owner', 'member'])?.message ?? '', /appBuilds\.wner: names no app of this run\. The apps are owner, member\.\n.*appBuilds\.member: expected the build as text on one line/)
    })
  })

  describe('the requirement', () => {
    const saved: HostCheck = { kind: 'text', id: 'record-shown', app: 'member', text: 'Quarterly report' }
    const owner: HostCheck = { kind: 'address', id: 'owner-page', app: 'owner', origin: 'http://127.0.0.1:4173', path: /^\/shared/ }
    const judged: HostEvaluationRecord = { id: 'record-reads-well', criteria: [{ id: 'title', requirement: 'The record shows its title.' }], evidence: [{ kind: 'screenshot', app: 'member' }] }
    const none = (): boolean => false
    const judges = runJudges(loaded(baseConfig).evaluation, root, keep)

    test('without one, nothing is fingerprinted and checks need no id', () => {
      const requirements = new Requirements(undefined, keep)
      assert.equal(requirements.contentProblem({ 'tests/a.retest.ts': [{ kind: 'text', text: 'Saved' }] }, undefined, judges, none), undefined)
      assert.equal(requirements.recorded(), undefined)
      assert.equal(requirements.forTest([], [], judges), undefined)
    })

    test("binds each id to its content, an AI check's judge and its code included", () => {
      const requirements = new Requirements({ version: 'records-v1' }, keep)
      assert.equal(requirements.contentProblem({ 'tests/a.retest.ts': [saved, owner] }, { 'tests/a.retest.ts > shares': [judged] }, judges, none), undefined)
      const recorded = requirements.recorded()
      assert.deepEqual(recorded?.checks.map((check) => [check.id, check.kind]), [
        ['owner-page', 'page'],
        ['record-reads-well', 'evaluation'],
        ['record-shown', 'page'],
      ])
      assert.equal(recorded?.checks.find((check) => check.id === 'record-shown')?.sha256, contentSha256('page', pageCheckContent(saved)))
      assert.equal(recorded?.checks.find((check) => check.id === 'record-reads-well')?.sha256, contentSha256('evaluation', evaluationCheckContent(judged, judgeFor(judges, undefined))))
      const forTest = requirements.forTest([{ check: saved, app: 'member' }], [judged], judges)
      assert.deepEqual(forTest?.checks.map((check) => check.id), ['record-reads-well', 'record-shown'])
      assert.equal(requirements.forTest([{ check: { ...saved, name: 'the record is shown' }, app: 'member' }], [judged], judges)?.sha256, forTest?.sha256, "a check's name is a label")
      assert.notEqual(requirements.forTest([{ check: { ...saved, text: 'Quarterly reports' }, app: 'member' }], [judged], judges)?.sha256, forTest?.sha256)
      const otherOptions = runJudges(loaded({ ...baseConfig, evaluation: { ...baseConfig.evaluation, judges: { ...judgesConfig, visual: { ...judgesConfig.visual, options: { model: 'model-b' } } } } }).evaluation, root, keep)
      assert.notEqual(requirements.forTest([], [judged], otherOptions)?.sha256, requirements.forTest([], [judged], judges)?.sha256, "a change to the judge's policy changes the check")
    })

    test('a frozen requirement refuses, by name, a check that changed, one it does not hold and one that is missing', () => {
      const frozen = new Requirements({ version: 'records-v1' }, keep)
      assert.equal(frozen.contentProblem({ 'tests/a.retest.ts': [saved, owner] }, undefined, judges, none), undefined)
      const checks = Object.fromEntries((frozen.recorded()?.checks ?? []).map((check) => [check.id, check.sha256]))
      assert.equal(new Requirements({ version: 'records-v1', checks }, keep).contentProblem({ 'tests/a.retest.ts': [saved, owner] }, undefined, judges, none), undefined)
      const changed = new Requirements({ version: 'records-v1', checks }, keep).contentProblem({ 'tests/a.retest.ts': [{ ...saved, text: 'Quarterly' }, owner] }, undefined, judges, none)
      assert.match(changed?.message ?? '', /^hostChecks\["tests\/a\.retest\.ts"\]\[0\]: "record-shown" changed since the requirement "records-v1" froze it: its content hashes to [0-9a-f]{64}, the requirement holds [0-9a-f]{64}\. A changed check needs a new version\.$/)
      const missing = new Requirements({ version: 'records-v1', checks }, keep).contentProblem({ 'tests/a.retest.ts': [saved] }, undefined, judges, none)
      assert.match(missing?.message ?? '', /requirement\.checks\.owner-page: the requirement "records-v1" holds "owner-page", which this run does not have\./)
      const extra = new Requirements({ version: 'records-v1', checks }, keep).contentProblem({ 'tests/a.retest.ts': [saved, owner] }, { 'tests/a.retest.ts': [judged] }, judges, none)
      assert.match(extra?.message ?? '', /"record-reads-well" is not in the requirement "records-v1"\. A new check needs a new version\./)
    })

    test('refuses a check with no id, one id for two checks, a test check’s id and a check that holds a secret, and redacts the version', () => {
      const requirements = new Requirements({ version: 'v2' }, keep)
      const problem = requirements.contentProblem(
        { 'tests/a.retest.ts': [{ kind: 'text', text: 'Saved' }, saved], 'tests/b.retest.ts': [{ ...saved, text: 'Other' }, { kind: 'text', id: 'evaluation-1', text: 'hunter2 secret' }] },
        undefined,
        judges,
        (text) => text.includes('hunter2'),
      )
      const message = problem?.message ?? ''
      assert.match(message, /hostChecks\["tests\/a\.retest\.ts"\]\[0\]\.id: a run with a requirement names every host check with an id\./)
      assert.match(message, /hostChecks\["tests\/b\.retest\.ts"\]\[0\]\.id: "record-shown" also names a different check/)
      assert.match(message, /ids such as "evaluation-1" name a test's own AI checks/)
      assert.match(message, /hostChecks\["tests\/b\.retest\.ts"\]\[1\]: holds the value of a secret/)
      const secretVersion = new Requirements({ version: 'release-hunter2-7391' }, (text) => text.replaceAll('hunter2-7391', '{{password}}'))
      assert.equal(secretVersion.version, 'release-{{password}}')
      assert.equal(secretVersion.contentProblem({ 'a.retest.ts': [saved] }, undefined, judges, none), undefined)
      assert.equal(secretVersion.recorded()?.version, 'release-{{password}}')
      assert.equal(canonicalJson(secretVersion.forTest([{ check: saved, app: 'member' }], [], judges)).includes('hunter2'), false)
    })
  })

  describe('the ending of an attempt', () => {
    const failed = (failure: Failure, seen: readonly Failure[] = [failure]): Ending => attemptEnding({ status: 'failed', failure, seen })

    test('tells an assertion from a required check, a setup, an action, a crash, a stop and an unknown outcome the parent saw', () => {
      assert.deepEqual(attemptEnding({ status: 'passed' }), { kind: 'passed' })
      assert.deepEqual(failed({ class: 'check_failed', message: 'x' }), { kind: 'assertion_failed' })
      assert.deepEqual(failed({ class: 'not_found', message: 'x' }), { kind: 'action_failed' })
      assert.deepEqual(failed({ class: 'timeout', message: 'The test ran longer than its 3000 ms budget.' }), { kind: 'timed_out' })
      assert.deepEqual(failed({ class: 'timeout', message: 'The click took longer than 500 ms.' }), { kind: 'action_failed' })
      assert.deepEqual(failed({ class: 'setup_failed', message: 'x' }), { kind: 'setup_failed' })
      assert.deepEqual(failed({ class: 'session_lost', message: 'x' }), { kind: 'crashed' })
      assert.deepEqual(failed({ class: 'outcome_unknown', message: 'x' }), { kind: 'outcome_unknown' })
      assert.deepEqual(attemptEnding({ status: 'failed', failure: { class: 'test_error', message: 'x' }, crashed: true }), { kind: 'crashed' })
      const stop: Failure = { class: 'interrupted', message: 'The run was interrupted.' }
      assert.deepEqual(attemptEnding({ status: 'error', failure: stop, interruption: stop }), { kind: 'cancelled' })
      assert.deepEqual(attemptEnding({ status: 'error', cleanupFailures: [{ class: 'cleanup_failed', message: 'x' }] }), { kind: 'cleanup_failed' })
    })

    test('a class the test process only reports never names a check, a crash or an unknown outcome', () => {
      const unseen = (failure: Failure): Ending => attemptEnding({ status: 'failed', failure, seen: [], hostChecks: [{ check: { kind: 'text', id: 'record-shown', text: 'x' }, app: 'web', status: 'not_run' }] })
      assert.deepEqual(unseen({ class: 'host_check_failed', message: 'The host check "record-shown" failed.' }), { kind: 'test_error', notRun: ['record-shown'] }, 'a forged host check failure, while every host check was not run')
      assert.deepEqual(unseen({ class: 'session_lost', message: 'The browser was lost.' }).kind, 'test_error')
      assert.deepEqual(unseen({ class: 'outcome_unknown', message: 'Nobody knows.' }).kind, 'test_error')
      assert.deepEqual(unseen({ class: 'interrupted', message: 'The run was interrupted.' }).kind, 'test_error')
      assert.deepEqual(unseen({ class: 'check_failed', message: 'expect(received).toBe(expected)' }).kind, 'assertion_failed', 'a value assertion is the test’s own')
      const poll: Failure = { class: 'timeout', message: 'The function given to expect.poll() was still running when its 1000 ms ran out.' }
      assert.deepEqual(unseen(poll).kind, 'assertion_failed', 'an expect.poll that ran out of time is an assertion, not an action')
      assert.deepEqual(attemptEnding({ status: 'not_run', failure: { class: 'interrupted', message: 'Not run: the setup "a" did not pass.' }, interruption: { class: 'interrupted', message: 'The run was interrupted.' } }).kind, 'not_run', "a setup's copied class is not the run's stop")
    })

    test('names the required check that failed, a check the parent could not complete, and every required check that never ran', () => {
      const shown: HostCheckResult = { check: { kind: 'text', id: 'record-shown', text: 'Quarterly report' }, app: 'member', status: 'failed', failure: { class: 'host_check_failed', message: 'The host check "record-shown" on member failed.' } }
      assert.deepEqual(attemptEnding({ status: 'failed', failure: shown.failure, hostChecks: [shown] }), { kind: 'required_check_failed', checkId: 'record-shown' })
      const slow: Failure = { class: 'session_lost', message: 'The page of member did not answer a host check within 300 ms, so Retest could not read it.' }
      const unread: HostCheckResult = { ...shown, failure: slow }
      assert.deepEqual(attemptEnding({ status: 'error', failure: slow, hostChecks: [unread], browserLost: false }), { kind: 'check_error', checkId: 'record-shown' }, 'a slow page is not a crash')
      assert.deepEqual(attemptEnding({ status: 'error', failure: slow, hostChecks: [unread], browserLost: true }).kind, 'crashed', 'a browser that was gone is')
      const early = attemptEnding({
        status: 'failed',
        failure: { class: 'not_found', message: 'Nothing matched.' },
        seen: [{ class: 'not_found', message: 'Nothing matched.' }],
        hostChecks: [{ ...shown, status: 'not_run' }],
        evaluations: [{ checkId: 'record-reads-well', source: 'host', mode: 'required', verdict: 'not_run', criteria: [], criteriaSha256: 'x', evidence: [], durationMs: 0 }],
      })
      assert.deepEqual(early, { kind: 'action_failed', notRun: ['record-shown', 'record-reads-well'] })
      const judgedFailure: Failure = { class: 'evaluation_failed', message: 'The AI check record-reads-well failed.' }
      const judged = attemptEnding({ status: 'failed', failure: judgedFailure, evaluations: [{ checkId: 'record-reads-well', source: 'host', mode: 'required', verdict: 'fail', criteria: [], criteriaSha256: 'x', evidence: [], durationMs: 1, failure: judgedFailure }] })
      assert.deepEqual(judged, { kind: 'required_check_failed', checkId: 'record-reads-well' })
    })
  })
})

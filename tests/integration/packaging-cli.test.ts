import type { TestContext } from 'node:test'
import type { RetestEvent } from '../../src/protocol/events.ts'
import type { FinishedRun, ProgramRun } from './cli-harness.ts'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join, sep } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { testTsconfigFile, testTsconfigSource } from '../../src/cli/init/templates.ts'
import { transformTypeScript } from '../../src/loader/transform.ts'
import { failureSchema, sourceLocationSchema } from '../../src/protocol/failures.ts'
import { eventsFile } from '../../src/protocol/run-folder.ts'
import { s } from '../../src/protocol/schema.ts'
import { commandPath, shellQuote } from '../../src/reporters/commands.ts'
import { passingRun, resultOf as fixtureResultOf } from '../unit/reporters-fixtures.ts'
import { browserPath, openApp } from './browser-harness.ts'
import {
  answersAt,
  appServersOn,
  assertKilledStdoutIsEventPrefix,
  assertReleased,
  assertStdoutIsEvents,
  assertSucceeded,
  budgets,
  childLog,
  compilers,
  eventsOf,
  exampleFile,
  finishRun,
  freePort,
  installedRetest,
  installPacked,
  killedExit,
  linkNodeTypes,
  onlyEvent,
  onlyTest,
  packRetest,
  parseLine,
  readFinishedRun,
  repositoryRoot,
  resultOf,
  RetestProcess,
  runCli,
  runProgram,
  runProject,
  runRetest,
  scenario,
  scratchFolder,
  sourceCommand,
  startAppServerFixture,
  testNamed,
  typecheck,
  waitFor,
} from './cli-harness.ts'

// CLI command contracts, harness guarantees, packed npm package smoke checks, consumer project loading, and `retest init`
// package-manager installation. The packed tarball and its offline install are built once and shared across the package
// smoke and consumer-loading suites.

describe('cli commands', () => {
  const listSchema = s.object({
    schemaVersion: s.literal(1),
    files: s.array(
      s.object({
        file: s.string(),
        collection: s.enum(['ok', 'failed']),
        failure: s.optional(failureSchema),
        tests: s.array(s.object({ testId: s.string(), name: s.string(), location: sourceLocationSchema })),
      }),
    ),
  })

  function unquoted(word: string): string {
    if (word.length >= 2 && word.startsWith('"') && word.endsWith('"')) return word.slice(1, -1)
    if (word.length < 2 || !word.startsWith("'") || !word.endsWith("'")) return word
    return word.slice(1, -1).replaceAll(process.platform === 'win32' ? "''" : "'\\''", "'")
  }

  function packageVersion(): string {
    const manifest: unknown = JSON.parse(readFileSync(join(repositoryRoot, 'package.json'), 'utf8'))
    assert.ok(typeof manifest === 'object' && manifest !== null && 'version' in manifest && typeof manifest.version === 'string')
    return manifest.version
  }

  async function retestCommand(t: TestContext, args: readonly string[]) {
    const retest = await RetestProcess.start(t, { args })
    const exit = await retest.exited
    await assertReleased(retest, [])
    return { exit, stdout: retest.stdout, stderr: retest.stderr }
  }

  test('help lists the three commands, and --version prints the package version', async (t) => {
    const [help, version] = await Promise.all([retestCommand(t, ['--help']), retestCommand(t, ['--version'])])
    assert.equal(help.exit.code, 0)
    for (const name of ['list', 'run', 'inspect']) assert.match(help.stdout, new RegExp(`^  ${name} `, 'm'))
    assert.deepEqual([version.exit.code, version.stdout], [0, `${packageVersion()}\n`])
  })

  test('an unknown option exits 2 before anything runs, and points to the help', async (t) => {
    const run = await retestCommand(t, ['run', exampleFile, '--retries', '2', '--browser', browserPath()])
    assert.equal(run.exit.code, 2)
    assert.match(run.stderr, /Unknown option --retries\./)
    assert.match(run.stderr, /See retest help run\./)
  })

  test('a run never writes over an earlier one: a folder that holds files is refused before anything runs', async (t) => {
    const output = await scratchFolder(t)
    await writeFile(join(output, 'notes.txt'), 'kept\n')
    const run = await retestCommand(t, ['run', exampleFile, '--browser', browserPath(), '--output', output])

    assert.equal(run.exit.code, 2)
    assert.match(run.stderr, /already holds files\. Retest never writes over a run/)
    assert.deepEqual(readdirSync(output), ['notes.txt'])
  })

  test('list --json reports each collected test with its source location, without a browser', async (t) => {
    const listed = await retestCommand(t, ['list', exampleFile, '--json'])
    assert.equal(listed.exit.code, 0, listed.stderr)
    const { files } = parseLine(listSchema, listed.stdout, 'the list')
    assert.deepEqual(files, [
      {
        file: exampleFile,
        collection: 'ok',
        tests: [{ testId: `${exampleFile} > saves a task`, name: 'saves a task', location: { file: exampleFile, line: 3, column: 1 } }],
      },
    ])
  })

  test('list reports a file that throws once its tests were collected, keeps its tests and exits 2', async (t) => {
    const file = 'tests/support/files/after-collection-error.retest.ts'
    const listed = await retestCommand(t, ['list', file, '--json'])
    assert.equal(listed.exit.code, 2)
    const [collected, ...others] = parseLine(listSchema, listed.stdout, 'the list').files
    assert.equal(others.length, 0)
    assert.deepEqual([collected?.collection, collected?.failure?.class, collected?.tests.map((entry) => entry.name)], ['ok', 'test_error', ['is listed']])
    assert.match(listed.stderr, /^error: tests\/support\/files\/after-collection-error\.retest\.ts failed outside its tests \(.*:6:11\): .*thrown after the tests were collected\n$/)
  })

  test('a failed run prints one card, with a screenshot and an inspect command that reads it back', async (t) => {
    const app = await openApp(t, { mode: 'broken' })
    const run = await runRetest(t, { files: [exampleFile], baseUrl: app.url, reporter: 'human', timeouts: budgets() })

    assert.equal(run.exit.code, 1)
    for (const line of [/- Expected +"Release checklist"/, /\+ Received +"Release checklis"/, /Compared +whole text/, /› 7 │/]) {
      assert.match(run.stdout, line)
    }
    const screenshot = /Screenshot +(\S+\.png)/.exec(run.stdout)?.[1]
    assert.ok(screenshot !== undefined && existsSync(screenshot), 'the card names a screenshot that exists')
    const inspect = /Inspect +npx retest inspect (\S+) --test "([^"]+)"/.exec(run.stdout)
    assert.ok(inspect?.[1] !== undefined && inspect[2] !== undefined, 'the card names an inspect command')

    const shown = await retestCommand(t, ['inspect', unquoted(inspect[1]), '--test', inspect[2]])
    assert.equal(shown.exit.code, 0)
    assert.match(shown.stdout, /\+ Received +"Release checklis"/)
  })

  test('a coding agent gets the short report, ending in a next: line', async (t) => {
    const app = await openApp(t, { mode: 'broken' })
    const output = join(await scratchFolder(t), 'run')
    const args = ['run', exampleFile, '--browser', browserPath(), '--base-url', app.url, '--timeouts', budgets(), '--output', output]
    const retest = await RetestProcess.start(t, { args, env: { CLAUDECODE: '1' } })
    const run = await finishRun({ retest, output })

    assert.equal(run.exit.code, 1)
    const lines = run.stdout.trimEnd().split('\n')
    assert.match(lines[0] ?? '', /^retest: 1 failed \(1\) in .+, exit 1$/)
    assert.ok(lines.includes(`fail ${exampleFile}:7 saves a task`), run.stdout)
    assert.equal(lines.at(-1), `next: npx retest inspect ${shellQuote(commandPath(output))} --test "${exampleFile} > saves a task" --json`)
  })

  test('test.step reports nested steps, and each action carries the step it ran in', async (t) => {
    const app = await openApp(t)
    const run = await runRetest(t, { files: [scenario('steps')], baseUrl: app.url })

    assert.equal(run.exit.code, 0)
    const steps = new Map(eventsOf(run.events, 'step.started').map((step) => [step.name, step]))
    assert.deepEqual([...steps.keys()], ['open the form', 'save a title', 'press save'])
    assert.equal(steps.get('press save')?.parentStepId, steps.get('save a title')?.stepId)
    assert.deepEqual(eventsOf(run.events, 'step.finished').map((step) => step.status), ['passed', 'passed', 'passed'])
    const actions = eventsOf(run.events, 'action.completed').map((action) => [action.command, action.stepId])
    assert.deepEqual(actions, [
      ['goto', steps.get('open the form')?.stepId],
      ['fill', steps.get('save a title')?.stepId],
      ['click', steps.get('press save')?.stepId],
    ])
    assert.equal(eventsOf(run.events, 'assertion.passed')[0]?.stepId, undefined)
  })
})

describe('cli harness', () => {
  const events: RetestEvent[] = [0, 1, 2].map((sequence) => ({
    schemaVersion: 1,
    runId: 'killed-prefix',
    sequence,
    time: '2026-10-10T00:00:00.000Z',
    elapsedMs: sequence,
    origin: 'parent',
    type: 'app.reused',
    app: `web-${sequence}`,
    ready: 'http://127.0.0.1:4310/',
  }))

  function lines(items: readonly RetestEvent[]): string {
    return items.map((event) => `${JSON.stringify(event)}\n`).join('')
  }

  function killedRun(stdout: string): FinishedRun {
    return { exit: killedExit, stdout, stderr: '', durationMs: 0, output: '/unused', events, result: undefined, killedOutright: true }
  }

  test('a killed JSONL reporter may deliver none, a prefix, or all of its saved events', () => {
    for (const length of [0, 1, 2, 3]) assertKilledStdoutIsEventPrefix(killedRun(lines(events.slice(0, length))))
  })

  test('a killed reporter validates a complete final JSON event even without its newline', () => {
    assertKilledStdoutIsEventPrefix(killedRun(lines(events.slice(0, 2)).slice(0, -1)))
  })

  test('a killed reporter may stop only midway through its final JSON line', () => {
    const tail = JSON.stringify(events[1]).slice(0, 40)
    assertKilledStdoutIsEventPrefix(killedRun(`${lines(events.slice(0, 1))}${tail}`))
  })

  test('a divergent complete event cannot be treated as interrupted delivery', () => {
    const first = events[0]
    const event = events[1]
    assert.ok(first && event?.type === 'app.reused')
    assert.throws(() => assertKilledStdoutIsEventPrefix(killedRun(lines([first, { ...event, app: 'diverged' }]))), /uninterrupted prefix/)
  })

  test('missing or repeated interior complete events cannot be treated as an interrupted suffix', () => {
    const first = events[0]
    const second = events[1]
    const third = events[2]
    assert.ok(first && second && third)
    assert.throws(() => assertKilledStdoutIsEventPrefix(killedRun(lines([first, third]))), /numbered in order from 0/)
    assert.throws(() => assertKilledStdoutIsEventPrefix(killedRun(lines([first, first, second]))), /does not follow/)
  })

  test('stdout cannot contain an event absent from the durable log', () => {
    const last = events.at(-1)
    assert.ok(last)
    assert.throws(() => assertKilledStdoutIsEventPrefix(killedRun(lines([...events, { ...last, sequence: 3 }]))), /uninterrupted prefix/)
  })

  test('a malformed interior or newline-terminated final line remains an error after SIGKILL', () => {
    const first = lines(events.slice(0, 1))
    assert.throws(() => assertKilledStdoutIsEventPrefix(killedRun(`${first}{"cut\n${lines(events.slice(1, 2))}`)), /line 2 is not valid JSON/)
    assert.throws(() => assertKilledStdoutIsEventPrefix(killedRun(`${first}{"cut\n`)), /line 2 is not valid JSON/)
  })

  test('a complete invalid-schema or foreign-run final JSON event is refused without its newline too', () => {
    const event = events[1]
    assert.ok(event)
    const first = lines(events.slice(0, 1))
    assert.throws(() => assertKilledStdoutIsEventPrefix(killedRun(`${first}${JSON.stringify({ ...event, schemaVersion: 2 })}`)), /not a version 1 event/)
    assert.throws(() => assertKilledStdoutIsEventPrefix(killedRun(`${first}${JSON.stringify({ ...event, runId: 'foreign-run' })}`)), /belongs to run foreign-run/)
  })

  test('prefix delivery is allowed only for a confirmed SIGKILL with no settled result', () => {
    const run = killedRun(lines(events.slice(0, 1)))
    for (const exit of [{ code: 0, signal: null }, { code: null, signal: 'SIGTERM' }, { code: 1, signal: 'SIGKILL' }] as const) {
      assert.throws(() => assertKilledStdoutIsEventPrefix({ ...run, exit }), /fatally killed/)
    }
    assert.throws(() => assertKilledStdoutIsEventPrefix({ ...run, result: fixtureResultOf(passingRun('/work')) }), /no settled result/)
    assert.throws(() => assertKilledStdoutIsEventPrefix({ ...run, exit: { code: 1, signal: null }, killedOutright: false }), /fatally killed/)
  })

  const stopHere = process.platform === 'win32' ? 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)' : "process.kill(process.pid, 'SIGKILL')"

  function savedLines(output: string): number {
    const file = join(output, eventsFile)
    return existsSync(file) ? readFileSync(file, 'utf8').split('\n').length - 1 : 0
  }

  async function killedWhere(retest: RetestProcess, stopped: () => boolean): Promise<void> {
    if (process.platform !== 'win32') return
    await waitFor('the command to stop where it is killed', stopped)
    retest.killOutright()
  }

  test('settled stdout still requires every durable event and the final newline', () => {
    const saved = passingRun('/work')
    const result = fixtureResultOf(saved)
    const run = { ...killedRun(lines(saved)), events: saved, exit: { code: result.exitCode, signal: null }, result }
    assertStdoutIsEvents(run)
    assert.throws(() => assertStdoutIsEvents({ ...run, stdout: lines(saved.slice(0, -1)) }), /exactly the events/)
    assert.throws(() => assertStdoutIsEvents({ ...run, stdout: lines(saved).slice(0, -1) }), /whole line/)
  })

  test('a real SIGKILL between the event append and reporter delivery leaves a valid durable suffix', { timeout: 5000 }, async (t) => {
    const output = await scratchFolder(t, 'retest-killed-event-log-')
    const source = `
      import { EventLog } from ${JSON.stringify(new URL('../../src/runner/event-log.ts', import.meta.url).href)}
      import { RunStore } from ${JSON.stringify(new URL('../../src/store/run-store.ts', import.meta.url).href)}
      import { createJsonlReporter } from ${JSON.stringify(new URL('../../src/reporters/jsonl.ts', import.meta.url).href)}
      const store = RunStore.create(${JSON.stringify(output)})
      const log = new EventLog({ runId: 'actual-kill', store, reporters: [createJsonlReporter({ stdout: process.stdout })], elapsedMs: () => 0, onFailure: problem => { throw new Error(problem.message) } })
      log.emit({ type: 'app.reused', app: 'delivered', ready: 'http://127.0.0.1:4310/' })
      await log.flush()
      log.emit({ type: 'app.reused', app: 'saved-before-kill', ready: 'http://127.0.0.1:4310/' })
      ${stopHere}
    `
    const retest = await RetestProcess.start(t, { args: [], command: [process.execPath, '--conditions=retest-source', '--input-type=module', '-e', source] })
    await killedWhere(retest, () => savedLines(output) === 2)
    const run = await readFinishedRun({ retest, output })
    assert.equal(run.events.length, 2)
    assert.equal(run.stdout.split('\n').length, 2, 'one event was actually delivered')
    assertKilledStdoutIsEventPrefix(run)
    assert.throws(() => assertStdoutIsEvents(run), /exactly the events/)
  })

  for (const signal of ['SIGKILL', undefined] as const) {
    test(`the harness ${signal === 'SIGKILL' ? 'reads' : 'refuses'} a torn saved final line after ${signal ?? 'an ordinary exit'}`, { timeout: 5000 }, async (t) => {
      const output = await scratchFolder(t, 'retest-killed-log-tail-')
      const text = `${lines(events.slice(0, 2))}${JSON.stringify(events[2]).slice(0, 40)}`
      const stdout = `${lines(events.slice(0, 1))}${JSON.stringify(events[1]).slice(0, 40)}`
      const source = `
        import { writeFileSync } from 'node:fs'
        writeFileSync(${JSON.stringify(join(output, eventsFile))}, ${JSON.stringify(text)})
        process.stdout.write(${JSON.stringify(stdout)})
        ${signal === undefined ? '' : stopHere}
      `
      const retest = await RetestProcess.start(t, { args: [], command: [process.execPath, '--input-type=module', '-e', source] })
      if (signal !== undefined) await killedWhere(retest, () => existsSync(join(output, eventsFile)) && readFileSync(join(output, eventsFile), 'utf8') === text)
      const reading = readFinishedRun({ retest, output })
      if (signal === undefined) {
        await assert.rejects(reading, /events end with a whole line/)
        return
      }
      const run = await reading
      assert.deepEqual(run.events, events.slice(0, 2))
      assertKilledStdoutIsEventPrefix(run)
    })
  }

  test('appServersOn finds an app server while it runs, so a check that it was stopped can fail', { timeout: 30_000 }, async (t) => {
    const port = await freePort()
    const { url } = await startAppServerFixture(t, port)
    assert.equal(await answersAt(url), true)
    assert.notDeepEqual(await appServersOn(port), [], 'the running server is found by its port')
  })
})

describe('packed package and consumer loading', () => {
  const packageName = '@rehearsal-labs/retest'
  const consumerFixtures = join(repositoryRoot, 'fixtures/consumers')
  const consumerNames = ['everyday', 'plain', 'unsupported'] as const
  const collectionTimeouts = 'collection=15000'
  const tar = process.platform === 'win32' ? join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar'

  const consumerConfig = {
    compilerOptions: {
      target: 'es2024',
      lib: ['es2024'],
      module: 'nodenext',
      strict: true,
      noEmit: true,
      skipLibCheck: false,
      types: ['node'],
    },
    include: ['tests'],
  }

  const misuse = `import { expect, test } from '${packageName}'

test('checks a locator like a value', async ({ page }) => {
  expect(page.getByTestId('saved-task')).toBe('Release checklist')
})
`

  let root = ''
  let consumer = ''
  let published: string[] = []
  const projects: Record<(typeof consumerNames)[number], string> = { everyday: '', plain: '', unsupported: '' }

  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'retest-packaging-'))
    consumer = join(root, 'consumer')
    await mkdir(join(consumer, 'tests'), { recursive: true })
    const packed = await packRetest(root)
    const listing = await runProgram(tar, ['-tzf', packed.tarball], root)
    assertSucceeded(listing, 'tar -tzf')
    published = listing.stdout.split(/\r?\n/).filter((line) => line !== '').map((line) => line.replace(/^package\//, ''))

    await writeFile(join(consumer, 'package.json'), `${JSON.stringify({ name: 'retest-consumer', private: true, type: 'module' })}\n`)
    await installPacked(consumer, packed)
    await linkNodeTypes(consumer)
    await writeFile(join(consumer, 'tsconfig.json'), `${JSON.stringify(consumerConfig, null, 2)}\n`)
    await copyFile(join(repositoryRoot, exampleFile), join(consumer, 'tests/task.retest.ts'))
    const misuseFolder = join(consumer, 'misuse')
    await mkdir(misuseFolder, { recursive: true })
    await writeFile(join(misuseFolder, 'value-matcher.ts'), misuse)
    await writeFile(join(misuseFolder, 'tsconfig.json'), `${JSON.stringify({ extends: '../tsconfig.json', include: ['.'] })}\n`)

    for (const name of consumerNames) {
      const project = join(root, name)
      await cp(join(consumerFixtures, name), project, { recursive: true })
      await symlink(join(consumer, 'node_modules'), join(project, 'node_modules'), 'dir')
      projects[name] = project
    }
  })

  after(async () => {
    if (root !== '') await rm(root, { recursive: true, force: true })
  })

  const retest = (): [string, ...string[]] => installedRetest(consumer)

  const typeScript7Variant = async (name = 'everyday-typescript-7'): Promise<string> => {
    const project = join(root, name)
    await cp(join(consumerFixtures, 'everyday'), project, { recursive: true })
    await cp(join(consumerFixtures, 'everyday/typescript-7/tsconfig.base.json'), join(project, 'tsconfig.base.json'))
    await symlink(join(consumer, 'node_modules'), join(project, 'node_modules'), 'dir')
    return project
  }

  function compiler(name: string): string {
    const path = compilers[name]
    assert.ok(path !== undefined, `the harness knows ${name}`)
    return path
  }

  async function transformedLine(project: string, file: string, text: string): Promise<number> {
    const source = await readFile(join(project, file), 'utf8')
    return transformTypeScript(source, `file:///${file}`, file).split('\n').findIndex((line) => line.includes(text)) + 1
  }

  async function locate(project: string, file: string, text: string): Promise<{ file: string; line: number; column: number }> {
    const lines = (await readFile(join(project, file), 'utf8')).split('\n')
    const index = lines.findIndex((line) => line.includes(text))
    assert.ok(index !== -1, `${file} holds ${text}`)
    return { file, line: index + 1, column: (lines[index] ?? '').indexOf(text) + 1 }
  }

  function tsconfigProblem(project: string): RegExp {
    return new RegExp(`${escapeRegex(join(realpathSync(project), 'tsconfig.json'))} is not valid JSON: `)
  }

  function escapeRegex(text: string): string {
    return text.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }

  describe('package smoke', () => {
    test('the tarball holds built JavaScript, declarations, the media crate and notices, and no TypeScript source', () => {
      assert.ok(!consumer.startsWith(repositoryRoot), 'the consumer lives outside the repository')
      const outside = published.filter((path) => !path.startsWith('dist/'))
      assert.deepEqual(outside.sort(), [
        'LICENSE',
        'NOTICE',
        'README.md',
        'docs/ci.md',
        'docs/coding-agents.md',
        'docs/fix.md',
        'docs/from-playwright.md',
        'docs/phones-and-desktop.md',
        'docs/reference/README.md',
        'docs/reference/artifacts-and-events.md',
        'docs/reference/cli.md',
        'docs/reference/config.md',
        'docs/reference/host-api.md',
        'docs/reference/matchers.md',
        'docs/reference/support-matrix.md',
        'docs/reference/test-api.md',
        'docs/rules.md',
        'docs/run.md',
        'docs/start.md',
        'docs/write.md',
        'media/Cargo.lock',
        'media/Cargo.toml',
        'media/build.rs',
        'media/src/allocations.rs',
        'media/src/encoder.rs',
        'media/src/frame.rs',
        'media/src/jobs.rs',
        'media/src/ledger.rs',
        'media/src/live.rs',
        'media/src/main.rs',
        'media/src/place.rs',
        'media/src/process_ownership.rs',
        'media/src/protocol.rs',
        'media/src/queue.rs',
        'media/src/recording.rs',
        'media/src/replies.rs',
        'media/src/server.rs',
        'media/src/store.rs',
        'media/src/timeline.rs',
        'package.json',
        'skill/SKILL.md',
        'skill/references/fix.md',
        'skill/references/playwright.md',
        'skill/references/refused.md',
        'skill/references/rules.md',
        'skill/references/shape.md',
        'skill/references/write.md',
        'src/cli/install/media-notices.txt',
        'supervisor/Cargo.lock',
        'supervisor/Cargo.toml',
        'supervisor/NOTICES',
        'supervisor/build.rs',
        'supervisor/src/command.rs',
        'supervisor/src/jobs.rs',
        'supervisor/src/main.rs',
        'supervisor/src/reply.rs',
      ])
      assert.deepEqual(
        published.filter((path) => path.endsWith('.ts') && !path.endsWith('.d.ts')),
        [],
        'no TypeScript source is published',
      )
      for (const path of ['dist/index.js', 'dist/index.d.ts', 'dist/cli/main.js', 'dist/runner/child.js']) {
        assert.ok(published.includes(path), `${path} is published`)
      }
      assert.deepEqual(published.filter((path) => /^dist\/browser\/|\/(cdp|firefox|webkit)\//.test(path)), [], "no code of Retest's own browser drivers is published")
      assert.deepEqual(published.filter((path) => /windows/i.test(path) && path.startsWith('media/')), [], 'the media crate ships no Windows part')
      assert.deepEqual(published.filter((path) => !path.startsWith('dist/') && !/\.(rs|toml|lock|txt|json|md)$|^(LICENSE|NOTICE|supervisor\/NOTICES)$/.test(path)), [], 'no binary is published')
      for (const path of published.filter((file) => file.endsWith('.js'))) {
        const source = join(repositoryRoot, 'src', path.slice('dist/'.length).replace(/\.js$/, '.ts'))
        assert.ok(existsSync(source), `${path} is built from a source file that still exists`)
      }
    })

    test('installing it adds no other package', async () => {
      assert.deepEqual(readdirSync(join(consumer, 'node_modules/@rehearsal-labs')), ['retest'])
      const installed = readdirSync(join(consumer, 'node_modules')).filter((name) => !name.startsWith('.') && name !== '@types')
      assert.deepEqual(installed, ['@rehearsal-labs', 'playwright', 'playwright-core'])
      const manifest: unknown = JSON.parse(await readFile(join(consumer, 'node_modules', packageName, 'package.json'), 'utf8'))
      assert.ok(typeof manifest === 'object' && manifest !== null)
      assert.deepEqual(Reflect.get(manifest, 'dependencies'), { playwright: '1.65.1' }, 'the package declares playwright alone, pinned')
      assert.equal(Object.hasOwn(manifest, 'optionalDependencies'), false, 'the package declares no optionalDependencies')
      const peers: unknown = Reflect.get(manifest, 'peerDependencies')
      const meta: unknown = Reflect.get(manifest, 'peerDependenciesMeta')
      assert.ok(typeof peers === 'object' && peers !== null && typeof meta === 'object' && meta !== null)
      assert.deepEqual(Object.keys(peers).sort(), ['@ai-sdk/anthropic', '@ai-sdk/azure', '@ai-sdk/openai', 'agent-device', 'ai'])
      for (const name of Object.keys(peers)) assert.deepEqual(Reflect.get(meta, name), { optional: true }, `${name} is an optional peer`)
    })

    test('the installed retest prints the skill it ships, and init copies that skill into a project', async () => {
      const [bin, ...before] = retest()
      const project = join(root, 'fresh-project')
      await mkdir(project, { recursive: true })
      const [overview, fix, initialized] = await Promise.all([
        runProgram(bin, [...before, 'guide'], consumer),
        runProgram(bin, [...before, 'guide', 'fix'], consumer),
        runProgram(bin, [...before, 'init', '--yes', '--no-install'], project),
      ])
      assertSucceeded(overview, 'retest guide')
      assert.match(overview.stdout, /^# Retest\n/)
      assertSucceeded(fix, 'retest guide fix')
      assert.equal(fix.stdout, await readFile(join(repositoryRoot, 'skill/references/fix.md'), 'utf8'))
      assertSucceeded(initialized, 'retest init')
      const shipped = await readFile(join(repositoryRoot, 'skill/SKILL.md'), 'utf8')
      for (const folder of ['.agents/skills/retest', '.claude/skills/retest']) {
        assert.equal(await readFile(join(project, folder, 'SKILL.md'), 'utf8'), shipped, folder)
      }
    })

    test('the installed retest prints the shipped documentation pages from retest guide', async () => {
      const [bin, ...before] = retest()
      const [index, start] = await Promise.all([
        runProgram(bin, [...before, 'guide', 'docs'], consumer),
        runProgram(bin, [...before, 'guide', 'docs/start'], consumer),
      ])
      assertSucceeded(index, 'retest guide docs')
      assert.match(index.stdout, /^- docs\/start: Get started$/m)
      assertSucceeded(start, 'retest guide docs/start')
      assert.equal(start.stdout, await readFile(join(repositoryRoot, 'docs/start.md'), 'utf8'))
    })

    test(`a test importing ${packageName} by name typechecks with TypeScript 6 and 7 against the installed declarations`, async () => {
      await Promise.all(
        Object.entries(compilers).map(async ([name, path]) => {
          const [checked, failed] = await Promise.all([
            typecheck(path, consumer),
            typecheck(path, consumer, 'misuse/tsconfig.json'),
          ])
          assertSucceeded(checked, `${name} on the example`)
          assert.notEqual(failed.code, 0, `${name} accepted a value matcher on a locator`)
          assert.match(failed.stdout, /toBe is for values\. Use toHaveText or toBeVisible on a locator\./)
        }),
      )
    })

    test('the installed retest runs the example against the working app and exits 0', async (t) => {
      const app = await openApp(t)
      const run = await runRetest(t, {
        files: ['tests/task.retest.ts'],
        baseUrl: app.url,
        cwd: consumer,
        command: retest(),
      })
      assert.equal(run.exit.code, 0, run.stderr)
      assert.equal(onlyTest(run).status, 'passed')
      assert.equal(resultOf(run).files[0]?.file, 'tests/task.retest.ts')
      assert.equal(app.submissions(), 1)
    })

    test('the installed retest fails the example against the broken app and exits 1', async (t) => {
      const app = await openApp(t, { mode: 'broken' })
      const run = await runRetest(t, {
        files: ['tests/task.retest.ts'],
        baseUrl: app.url,
        cwd: consumer,
        command: retest(),
      })
      assert.equal(run.exit.code, 1, run.stderr)
      const failed = onlyTest(run)
      assert.deepEqual([failed.status, failed.failure?.class], ['failed', 'check_failed'])
      assert.equal(failed.evidence.length, 1)
    })
  })

  describe('consumer loading', () => {
    test('a project with path aliases, extends, enums, parameter properties, a namespace and extensionless imports passes', async (t) => {
      assert.ok(!projects.everyday.startsWith(repositoryRoot), 'the project lives outside the repository')
      const app = await openApp(t)
      const [run, checked] = await Promise.all([
        runProject(t, projects.everyday, { files: ['tests/tasks.retest.ts'], timeouts: collectionTimeouts, command: retest(), env: { TASK_APP_URL: app.url } }),
        typecheck(compiler('TypeScript 6'), projects.everyday),
      ])
      assert.equal(run.exit.code, 0, `${run.stdout}\n${run.stderr}`)
      assert.equal(testNamed(run, 'saves a task through a page object').status, 'passed')
      assert.equal(app.submissions(), 1)
      const { timeouts: runBudgets } = onlyEvent(run.events, 'run.started').options
      assert.deepEqual([runBudgets.action, runBudgets.assertion, runBudgets.test], [5000, 3000, 30_000])
      assertSucceeded(checked, 'TypeScript 6 on fixtures/consumers/everyday')
    })

    test('a failed check and a thrown error name the TypeScript line, column and stack of the file they happened in', async (t) => {
      const app = await openApp(t)
      const run = await runProject(t, projects.everyday, { files: ['tests/locations.retest.ts'], timeouts: collectionTimeouts, command: retest(), env: { TASK_APP_URL: app.url } })
      assert.equal(run.exit.code, 1, `${run.stdout}\n${run.stderr}`)
      const check = testNamed(run, 'a failed check names its TypeScript line')
      assert.deepEqual([check.status, check.failure?.class], ['failed', 'check_failed'])
      assert.deepEqual(check.failure?.location, await locate(projects.everyday, 'support/task-page.ts', 'toHaveText(title)'))
      const thrown = testNamed(run, 'a thrown error names its TypeScript line')
      assert.deepEqual([thrown.status, thrown.failure?.class, thrown.failure?.message], ['failed', 'test_error', 'Error: failed on purpose: broken'])
      const throwSite = await locate(projects.everyday, 'support/failures.ts', 'new Error(')
      assert.deepEqual(thrown.failure?.location, throwSite)
      const stack = childLog(run, 'tests/locations.retest.ts')
      const separator = sep.replace('\\', '\\\\')
      assert.match(stack, new RegExp(`at Thrower\\.fail \\(\\S*${separator}support${separator}failures\\.ts:${throwSite.line}:${throwSite.column}\\)`), stack)
      assert.notEqual(await transformedLine(projects.everyday, 'support/task-page.ts', 'toHaveText(title)'), check.failure?.location?.line)
      assert.notEqual(await transformedLine(projects.everyday, 'support/failures.ts', 'new Error('), throwSite.line)
    })

    test('the project with paths and no baseUrl passes in Chrome and type-checks with TypeScript 6 and 7', async (t) => {
      const project = await typeScript7Variant()
      const app = await openApp(t)
      const [run, ts6, ts7] = await Promise.all([
        runProject(t, project, { files: ['tests/tasks.retest.ts'], timeouts: collectionTimeouts, command: retest(), env: { TASK_APP_URL: app.url } }),
        typecheck(compiler('TypeScript 6'), project),
        typecheck(compiler('TypeScript 7'), project),
      ])
      assert.equal(run.exit.code, 0, `${run.stdout}\n${run.stderr}`)
      assert.equal(testNamed(run, 'saves a task through a page object').status, 'passed')
      assertSucceeded(ts6, 'TypeScript 6 on the paths-only variant')
      assertSucceeded(ts7, 'TypeScript 7 on the paths-only variant')
    })

    test("init's tests tsconfig passes the project's constructs on TypeScript 6 and 7, Retest reads it, and it refuses a JSX file", async (t) => {
      const project = await typeScript7Variant('init-tsconfig')
      await writeFile(join(project, testTsconfigFile), testTsconfigSource('../tsconfig.json'))
      const [ts6, ts7, listed] = await Promise.all([
        typecheck(compiler('TypeScript 6'), project, testTsconfigFile),
        typecheck(compiler('TypeScript 7'), project, testTsconfigFile),
        runCli(t, ['list', 'tests/tasks.retest.ts', '--json'], { cwd: project, command: retest() }),
      ])
      assertSucceeded(ts6, `TypeScript 6 on ${testTsconfigFile}`)
      assertSucceeded(ts7, `TypeScript 7 on ${testTsconfigFile}`)
      assert.equal(listed.exit.code, 0, `the loader resolves the aliases through ${testTsconfigFile}: ${listed.stderr}`)
      await writeFile(join(project, 'tests/view.tsx'), 'export const view = <p>Release checklist</p>\n')
      const [refused6, refused7] = await Promise.all([
        typecheck(compiler('TypeScript 6'), project, testTsconfigFile),
        typecheck(compiler('TypeScript 7'), project, testTsconfigFile),
      ])
      for (const [name, refused] of [['TypeScript 6', refused6], ['TypeScript 7', refused7]] as const) {
        assert.notEqual(refused.code, 0, `${name} accepted a JSX file`)
        assert.match(refused.stdout, /tests\/view\.tsx\(1,21\): error TS17004: Cannot use JSX unless the '--jsx' flag is provided\./)
      }
    })

    test('a plain project with no tsconfig, erasable TypeScript and a JavaScript helper passes', async (t) => {
      const app = await openApp(t)
      const run = await runProject(t, projects.plain, { timeouts: collectionTimeouts, command: retest(), env: { TASK_APP_URL: app.url } })
      assert.equal(run.exit.code, 0, `${run.stdout}\n${run.stderr}`)
      assert.equal(testNamed(run, 'saves a task').status, 'passed')
      assert.equal(app.submissions(), 1)
    })

    test('each unsupported module format and syntax fails to load, naming the construct and the file', async (t) => {
      const app = await openApp(t)
      const run = await runProject(t, projects.unsupported, { timeouts: collectionTimeouts, command: retest(), env: { TASK_APP_URL: app.url } })
      assert.equal(run.exit.code, 2, `${run.stdout}\n${run.stderr}`)
      const failures = new Map(resultOf(run).files.map((file) => [file.file, [file.collection, file.failure?.class, file.failure?.message ?? '']] as const))
      const expected: Record<string, RegExp> = {
        'commonjs/suite.retest.ts': /commonjs\/suite\.retest\.ts uses require\(\), so Node loads it as CommonJS\. Retest loads test files, the config and TypeScript as ES modules/,
        'tests/commonjs-helper.retest.ts': /support\/legacy\.cts uses the \.cts extension, so Node loads it as CommonJS\./,
        'tests/decorator.retest.ts': /SyntaxError: Invalid or unexpected token\. support\/decorated\.ts:6 has a decorator, which may be the cause: Node cannot run decorators, and Retest does not transform them\./,
        'tests/jsx-extensionless.retest.ts': /\.\.\/support\/view names support\/view\.tsx, a \.tsx file\. Retest does not load JSX\./,
        'tests/jsx-helper.retest.ts': /^Could not load tests\/jsx-helper\.retest\.ts\. Error: \.\.\/support\/view\.tsx names support\/view\.tsx, a \.tsx file\. Retest does not load JSX\.$/,
        'tests/markup-in-typescript.retest.ts': /SyntaxError: Node's TypeScript transformer cannot read support\/markup\.ts:2: Expression expected\./,
        'tests/type-import.retest.ts': /does not provide an export named 'Title'\. support\/types\.ts declares Title only as a type: import it with import type\./,
      }
      assert.deepEqual([...failures.keys()].sort(), Object.keys(expected).sort())
      for (const [file, pattern] of Object.entries(expected)) {
        const [collection, failureClass, message] = failures.get(file) ?? []
        assert.deepEqual([collection, failureClass], ['failed', 'collection_failed'], file)
        assert.match(message ?? '', pattern, file)
      }
      assert.equal(app.submissions(), 0)
    })

    test('a tsconfig.json that cannot be read stops the config, and a run without one, naming the file', async (t) => {
      const project = join(root, 'broken-tsconfig')
      await cp(join(consumerFixtures, 'plain'), project, { recursive: true })
      await symlink(join(consumer, 'node_modules'), join(project, 'node_modules'), 'dir')
      await writeFile(join(project, 'tsconfig.json'), '{\n  "compilerOptions": {\n    "paths": { "@support/*": ["support/*"] \n}\n')
      const app = await openApp(t)
      const withConfig = await runRetest(t, { files: [], browser: false, cwd: project, timeouts: collectionTimeouts, command: retest(), env: { TASK_APP_URL: app.url } })
      assert.equal(withConfig.exit.code, 2, withConfig.stderr)
      assert.match(withConfig.stderr, tsconfigProblem(project))

      await rm(join(project, 'retest.config.ts'))
      const withoutConfig = await runRetest(t, { files: ['tests/tasks.retest.ts'], baseUrl: app.url, browser: browserPath(), cwd: project, timeouts: collectionTimeouts, command: retest() })
      assert.equal(withoutConfig.exit.code, 2, withoutConfig.stderr)
      const [file] = resultOf(withoutConfig).files
      assert.deepEqual([file?.collection, file?.failure?.class], ['failed', 'usage'])
      assert.match(file?.failure?.message ?? '', tsconfigProblem(project))
      assert.equal(app.submissions(), 0)
    })
  })
})

describe('init installs what the project needs', () => {
  const managers = ['npm', 'pnpm', 'yarn', 'bun']
  const recordVariable = 'RETEST_FAKE_INSTALL_RECORD'

  type Setup = { project: string; record: string; env: NodeJS.ProcessEnv }

  async function setUp(t: TestContext, exitCode: number, userAgent?: string): Promise<Setup> {
    const folder = await scratchFolder(t, 'retest-init-install-')
    const bin = join(folder, 'bin')
    const project = join(folder, 'project')
    const record = join(folder, 'record.txt')
    mkdirSync(bin)
    mkdirSync(project)
    for (const name of managers) writeStandIn(bin, name, exitCode)
    const inherited = Object.entries(process.env).filter(([name]) => name !== 'npm_config_user_agent')
    const env: NodeJS.ProcessEnv = { ...Object.fromEntries(inherited), NO_COLOR: '1', [recordVariable]: record, ...(userAgent === undefined ? {} : { npm_config_user_agent: userAgent }) }
    const pathKey = Object.keys(env).find((name) => name.toUpperCase() === 'PATH') ?? 'PATH'
    env[pathKey] = `${bin}${delimiter}${env[pathKey] ?? ''}`
    return { project, record, env }
  }

  function writeStandIn(bin: string, name: string, exitCode: number): void {
    if (process.platform === 'win32') {
      const lines = ['@echo off', `>>"%${recordVariable}%" echo ${name} %*`, `>>install-calls.txt echo ${name} %*`, `echo stand-in ${name} output`, `exit /b ${exitCode}`]
      writeFileSync(join(bin, `${name}.cmd`), `${lines.join('\r\n')}\r\n`)
      return
    }
    const lines = ['#!/bin/sh', `printf '%s %s\\n' ${name} "$*" >> "$${recordVariable}"`, `printf '%s %s\\n' ${name} "$*" >> install-calls.txt`, `echo stand-in ${name} output`, `exit ${exitCode}`]
    writeFileSync(join(bin, name), `${lines.join('\n')}\n`)
    chmodSync(join(bin, name), 0o755)
  }

  function init(setup: Setup, args: readonly string[]): Promise<ProgramRun> {
    const [node = process.execPath, ...before] = sourceCommand
    return runProgram(node, [...before, 'init', ...args], setup.project, setup.env)
  }

  function linesOf(path: string): string[] {
    return existsSync(path) ? readFileSync(path, 'utf8').split(/\r?\n/).filter((line) => line !== '') : []
  }

  function devDependencies(project: string): unknown {
    const data: unknown = JSON.parse(readFileSync(join(project, 'package.json'), 'utf8'))
    return typeof data === 'object' && data !== null && 'devDependencies' in data ? data.devDependencies : undefined
  }

  test('in an empty folder, it adds the three packages and runs npm install once, in that folder, between its own lines', async (t) => {
    const setup = await setUp(t, 0)
    assert.ok(!setup.project.startsWith(repositoryRoot), 'the project lives outside the repository')
    const run = await init(setup, ['--yes'])
    assert.equal(run.code, 0, `${run.stdout}\n${run.stderr}`)
    assert.deepEqual(devDependencies(setup.project), { '@rehearsal-labs/retest': 'latest', '@types/node': '^24.12.0', typescript: '^7.0.2' })
    assert.deepEqual(linesOf(setup.record), ['npm install'])
    assert.deepEqual(linesOf(join(setup.project, 'install-calls.txt')), ['npm install'], 'it ran in the project folder')
    const running = run.stdout.indexOf('  Running npm install\n')
    const output = run.stdout.indexOf('stand-in npm output')
    const installed = run.stdout.indexOf('  The packages are installed.')
    assert.ok(running >= 0 && output > running && installed > output, run.stdout)
    assert.ok(run.stdout.indexOf('  created  package.json   devDependencies: @rehearsal-labs/retest@latest, typescript@^7.0.2, @types/node@^24.12.0') < running, run.stdout)
  })

  test('a failed install exits 2 with the command to run by hand, and the files stay', async (t) => {
    const setup = await setUp(t, 1)
    const run = await init(setup, ['--yes'])
    assert.equal(run.code, 2, run.stdout)
    assert.ok(run.stderr.includes('npm install failed with exit code 1. The files are written; run npm install yourself to install the packages.'), run.stderr)
    assert.deepEqual(linesOf(setup.record), ['npm install'])
    for (const path of ['retest.config.ts', 'tests/example.retest.ts', 'tests/tsconfig.json', '.gitignore']) assert.ok(existsSync(join(setup.project, path)), path)
    assert.deepEqual(devDependencies(setup.project), { '@rehearsal-labs/retest': 'latest', '@types/node': '^24.12.0', typescript: '^7.0.2' })
    assert.match(run.stdout, /\n {4}npm install +install the packages in package\.json\n/)
  })

  test('--no-install calls no package manager', async (t) => {
    const setup = await setUp(t, 0)
    const run = await init(setup, ['--yes', '--no-install'])
    assert.equal(run.code, 0, run.stderr)
    assert.deepEqual(linesOf(setup.record), [])
    assert.ok(!run.stdout.includes('Running'), run.stdout)
    assert.deepEqual(devDependencies(setup.project), { '@rehearsal-labs/retest': 'latest', '@types/node': '^24.12.0', typescript: '^7.0.2' })
  })

  test('the package manager that started init installs, when nothing in the project names one', async (t) => {
    const setup = await setUp(t, 0, 'pnpm/10.4.0 npm/? node/v24.12.0')
    const run = await init(setup, ['--yes'])
    assert.equal(run.code, 0, run.stderr)
    assert.deepEqual(linesOf(setup.record), ['pnpm install'])
    assert.match(run.stdout, /\n {4}pnpm exec retest doctor /)
  })
})

import type { Failure } from '../../src/protocol/failures.ts'
import type { RunResult } from '../../src/protocol/result.ts'
import type { CollectResult, RunOptions, TagExpression } from '../../src/runner/contract.ts'
import type { FakeOptions } from './cli-fixtures.ts'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { describe, test } from 'node:test'
import { parseTagExpression, TagExpressionError } from '../../src/cli/tag-expression.ts'
import { everyTestFile, readFileArguments } from '../../src/cli/test-files.ts'
import { app, chromium, env } from '../../src/config/define.ts'
import { retestEventSchema } from '../../src/protocol/events.ts'
import { lastRunFile } from '../../src/protocol/last-run.ts'
import { parse } from '../../src/protocol/schema.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { findTestFiles, playwrightFileSuffixes, playwrightSpecSuffixes } from '../../src/shared/test-files.ts'
import { tempFolder } from '../support/temp-folder.ts'
import { collecting, fakeCli, loadedConfig, playing } from './cli-fixtures.ts'
import {
  browserPath,
  failingRun,
  file,
  passingRun,
  plain,
  projectFolder,
  resultOf,
  savesTask,
  showsCount,
  temporaryFolder,
} from './reporters-fixtures.ts'

// A path inside a pattern: a Windows path's backslashes and a file's dots are literal.
function escapePattern(text: string): string {
  return text.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

describe('run without a config', () => {
  const root = projectFolder()
  writeFileSync(join(root, 'examples', 'notes.ts'), '')
  writeFileSync(join(root, 'examples', 'other.retest.ts'), '')
  mkdirSync(join(root, 'examples', 'nested.retest.ts'))
  mkdirSync(join(root, 'taken'))
  writeFileSync(join(root, 'taken', 'events.jsonl'), '')
  mkdirSync(join(root, 'empty'))

  const browser = ['--browser', browserPath]

  async function run(args: string[], options: Partial<FakeOptions> = {}) {
    const fake = fakeCli({ cwd: root, runFiles: playing(failingRun(root)), ...options })
    const code = await fake.cli(['run', ...args])
    return { ...fake, code, stdout: fake.stdout.text, stderr: fake.stderr.text }
  }

  async function rejected(args: string[]): Promise<string> {
    const { code, stdout, stderr, runs } = await run(args)
    assert.equal(code, 2, stderr)
    assert.equal(stdout, '')
    assert.equal(runs.length, 0, 'a rejected command line started a run')
    return stderr
  }

  function resultWith(exitCode: RunResult['exitCode']): RunResult {
    return { ...resultOf(passingRun(root)), exitCode }
  }

  describe('run options', () => {
    test('passes the files, folders, browser, base URL and budgets to the runner', async () => {
      const { runs, code } = await run([
        `./${file}`,
        'examples/other.retest.ts',
        ...browser,
        '--base-url',
        'http://127.0.0.1:4173',
        '--output',
        'out/first',
        '--timeouts',
        'action=500,test=3000',
      ])
      assert.equal(code, 1)
      const options = runs[0]?.options
      assert.ok(options !== undefined)
      assert.deepEqual(options.files, [file, 'examples/other.retest.ts'])
      assert.equal(options.rootDir, root)
      assert.deepEqual(options.apps, { kind: 'browser', browserPath: resolve(root, browserPath), baseUrl: 'http://127.0.0.1:4173' })
      assert.equal(options.outputDir, join(root, 'out/first'))
      assert.deepEqual(options.timeouts, { ...defaultTimeouts, action: 500, test: 3000 })
      assert.equal(options.headless, true)
      assert.equal(options.signal.aborted, false)
    })

    test('takes chromium, firefox and webkit as an engine, and anything else, ./chromium among it, as a path (C-128)', async () => {
      for (const engine of ['chromium', 'firefox', 'webkit'] as const) {
        const { runs } = await run([file, '--browser', engine])
        assert.deepEqual(runs[0]?.options.apps, { kind: 'browser', browserName: engine })
      }
      const { runs } = await run([file, '--browser', './chromium'])
      assert.deepEqual(runs[0]?.options.apps, { kind: 'browser', browserPath: join(root, 'chromium') })
    })

    test('resolves a relative browser path, leaves out an absent base URL and shows the browser when headed', async () => {
      const { runs } = await run([file, '--browser', 'bin/chrome', '--headed'])
      const options = runs[0]?.options
      assert.deepEqual(options?.apps, { kind: 'browser', browserPath: join(root, 'bin/chrome') })
      assert.equal(options?.headless, false)
      assert.deepEqual(options?.timeouts, defaultTimeouts)
    })

    test('writes to a new timestamped folder under .retest/runs by default', async () => {
      const { runs } = await run([file, ...browser])
      const outputDir = runs[0]?.options.outputDir ?? ''
      assert.equal(dirname(outputDir), join(root, '.retest', 'runs'))
      assert.match(basename(outputDir), /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d\.\d{3}Z$/)
    })

    test('takes an empty existing folder', async () => {
      assert.equal((await run([file, ...browser, '--output', 'empty'])).runs.length, 1)
    })

    test('expands a folder argument to every test file in it and below it, skipping dot folders and node_modules', async () => {
      const tree = tempFolder('folder-arg-')
      for (const path of [
        'tests/b.retest.ts',
        'tests/sub/a.retest.ts',
        'tests/notes.ts',
        'tests/.hidden/skip.retest.ts',
        'tests/node_modules/pkg/skip.retest.ts',
      ]) {
        mkdirSync(dirname(join(tree, path)), { recursive: true })
        writeFileSync(join(tree, path), '')
      }
      const { runs, code } = await run(['tests', ...browser], { cwd: tree })
      assert.equal(code, 1)
      assert.deepEqual(runs[0]?.options.files, ['tests/b.retest.ts', 'tests/sub/a.retest.ts'])
    })
  })

  describe('run usage errors', () => {
    test('needs at least one file', async () => {
      assert.match(await rejected([...browser]), /Name at least one test file, such as examples\/task\.retest\.ts\./)
    })

    test('names a missing file and suggests a close one', async () => {
      assert.match(
        await rejected(['examples/tsak.retest.ts', ...browser]),
        new RegExp(`examples/tsak\\.retest\\.ts does not exist\\. Did you mean ${escapePattern(join('examples', 'task.retest.ts'))}\\?`),
      )
      assert.match(await rejected(['nowhere/a.retest.ts', ...browser]), /nowhere\/a\.retest\.ts does not exist\.\n/)
    })

    test('a folder with no test file is a usage error, and a folder cannot take a line', async () => {
      const emptyError = await rejected(['empty', ...browser])
      assert.match(emptyError, /No test files found in empty\. Test files end in \.retest\.ts\./)
      assert.match(emptyError, /See retest help run/)
      assert.match(await rejected(['examples/nested.retest.ts', ...browser]), /No test files found in examples\/nested\.retest\.ts\. Test files end in \.retest\.ts\./)
      assert.match(await rejected(['examples/nested.retest.ts:7', ...browser]), /examples\/nested\.retest\.ts is a folder, so it cannot take a line\./)
    })

    test('a file a named folder holds runs once and whole, and a file the person names twice is refused', async () => {
      const whole = (await run(['examples', ...browser])).runs[0]?.options
      assert.equal(whole?.files.filter((each) => each === file).length, 1)
      for (const args of [['examples', file], [file, 'examples'], ['examples', `${file}:7`], ['examples', 'examples/']]) {
        const options = (await run([...args, ...browser])).runs[0]?.options
        assert.deepEqual([options?.files.toSorted(), options?.selection], [whole?.files, undefined], args.join(' '))
      }
      assert.match(await rejected([file, file, ...browser]), /examples\/task\.retest\.ts is named twice\./)
      assert.match(await rejected([file, `${file}:7`, ...browser]), /examples\/task\.retest\.ts is named on its own and with a line\. Name it one way\./)
    })

    test('takes only files that end in .retest.ts', async () => {
      assert.match(
        await rejected(['examples/notes.ts', ...browser]),
        /examples\/notes\.ts is not a test file\. Test files end in \.retest\.ts\./,
      )
      assert.match(await rejected(['missing.test.ts', ...browser]), /missing\.test\.ts does not exist\./)
      assert.match(await rejected(['missing', ...browser]), /missing does not exist\./)
    })

    test('rejects a file named twice, however it is spelt', async () => {
      assert.match(await rejected([file, `./${file}`, ...browser]), /\.\/examples\/task\.retest\.ts is named twice\./)
    })

    test('needs a config, or a browser without one', async () => {
      assert.match(
        await rejected([file]),
        /No retest\.config\.ts here\. Run npx retest init to write one, or pass --browser chromium, firefox, webkit or a path to run without a config\./,
      )
      assert.match(await rejected([file, '--browser']), /--browser needs a value/)
    })

    test('needs a full http or https base URL', async () => {
      for (const url of ['localhost:3000', '/app', 'ftp://example.com', 'not a url']) {
        assert.match(
          await rejected([file, ...browser, '--base-url', url]),
          /--base-url must be a full http or https address/,
        )
      }
    })

    test('reports timeout mistakes with the timeout parser message', async () => {
      assert.match(
        await rejected([file, ...browser, '--timeouts', 'acton=5']),
        /--timeouts: Unknown timeout "acton"\. Use one of collection, setup/,
      )
      assert.match(
        await rejected([file, ...browser, '--timeouts', 'action=fast']),
        /--timeouts: The action timeout must be a whole number/,
      )
      assert.match(
        await rejected([file, ...browser, '--timeouts', 'action=5,action=6']),
        /--timeouts: The action timeout is given twice\./,
      )
      assert.match(
        await rejected([file, ...browser, '--timeouts', 'action']),
        /--timeouts: Write each timeout as name=milliseconds/,
      )
    })

    test('rejects an unknown reporter with a suggestion', async () => {
      assert.match(
        await rejected([file, ...browser, '--reporter', 'json']),
        /--reporter must be human, jsonl, agent, html or junit, received "json"\. Did you mean jsonl\?/,
      )
    })

    test('rejects repeated and unknown options', async () => {
      assert.match(await rejected([file, ...browser, '--browser', '/other']), /--browser is given twice\./)
      assert.match(await rejected([file, ...browser, '--headless']), /Unknown option --headless\./)
      assert.match(await rejected([file, ...browser, '--base_url', 'http://x']), /Did you mean --base-url\?/)
    })

    test('never writes over another run', async () => {
      assert.match(
        await rejected([file, ...browser, '--output', 'taken']),
        /taken already holds files\. Retest never writes over a run/,
      )
      assert.match(
        await rejected([file, ...browser, '--output', 'examples/notes.ts']),
        /examples\/notes\.ts is a file\. Choose a new folder/,
      )
    })

    test('rejects contradicting report choices', async () => {
      assert.match(await rejected([file, ...browser, '--agent', '--no-agent']), /Use --agent or --no-agent, not both\./)
      assert.match(
        await rejected([file, ...browser, '--agent', '--reporter', 'human']),
        /--agent prints the agent report, so it cannot go with --reporter human\./,
      )
      assert.match(
        await rejected([file, ...browser, '--no-agent', '--reporter', 'agent']),
        /--no-agent turns the agent report off/,
      )
    })

    test('usage errors point to the run help and validate --workers', async () => {
      assert.match(await rejected([file, ...browser, '--jsn']), /\nSee retest help run\.\n$/)
      assert.match(await rejected([file, ...browser, '--workers', '0']), /--workers takes a whole number from 1, not 0\./)
      assert.match(await rejected([file, ...browser, '--workers', 'two']), /--workers takes a whole number from 1, not two\./)
      assert.match(await rejected([file, ...browser, '--workers', '1.5']), /not 1\.5\./)
      assert.match(await rejected([file, ...browser, '--workers', '01']), /--workers takes a whole number from 1, not 01\./)
    })
  })

  describe('run exit codes', () => {
    test('returns the exit code the run result carries', async () => {
      for (const exitCode of [0, 1, 2, 130, 143] as const) {
        const { code } = await run([file, ...browser], { runFiles: async () => resultWith(exitCode) })
        assert.equal(code, exitCode)
      }
    })

    test('returns 130 once interrupted, whatever the result says', async () => {
      const controller = new AbortController()
      const runFiles = async () => {
        controller.abort()
        return resultWith(0)
      }
      assert.equal((await run([file, ...browser], { runFiles, signal: controller.signal })).code, 130)
    })

    test('returns 143 once stopped by SIGTERM, whatever the result says', async () => {
      const controller = new AbortController()
      const runFiles = async () => {
        controller.abort('SIGTERM')
        return resultWith(0)
      }
      assert.equal((await run([file, ...browser], { runFiles, signal: controller.signal })).code, 143)
    })

    test('a setup error from the runner prints its message and exits 2', async () => {
      const setup = Object.assign(new Error('/bin/chrome does not exist.'), {
        failure: { class: 'setup_failed', message: '/bin/chrome does not exist.' },
      })
      const { code, stdout, stderr } = await run([file, ...browser], { runFiles: async () => Promise.reject(setup) })
      assert.equal(code, 2)
      assert.equal(stdout, '')
      assert.equal(stderr, 'error: /bin/chrome does not exist.\n')
    })

    test('an unexpected error exits 2 with its stack', async () => {
      const { code, stderr } = await run([file, ...browser], { runFiles: async () => Promise.reject(new Error('boom')) })
      assert.equal(code, 2)
      assert.match(stderr, /^error: Error: boom\n {4}at /)
    })

    test('an error after an interrupt exits 130, and after SIGTERM exits 143', async () => {
      const sigint = new AbortController()
      const res = await run([file, ...browser], {
        runFiles: async () => {
          sigint.abort()
          throw new Error('stopped')
        },
        signal: sigint.signal,
      })
      assert.equal(res.code, 130)
      assert.equal(res.stderr, 'Interrupted.\n')
      const sigterm = new AbortController()
      const stopped = await run([file, ...browser], {
        runFiles: async () => {
          sigterm.abort('SIGTERM')
          throw new Error('stopped')
        },
        signal: sigterm.signal,
      })
      assert.equal(stopped.code, 143)
    })
  })

  describe('run failures', () => {
    const lostResult = { class: 'reporting_failed', message: 'Retest could not write result.json: no space left on device' } as const

    test('a run failure that came after the report, such as a result.json not written, goes to stderr', async () => {
      const events = passingRun(root)
      const runFiles: FakeOptions['runFiles'] = async (options, reporters) => {
        const shown = await playing(events)(options, reporters)
        return { ...shown, status: 'error', exitCode: 2, failure: lostResult }
      }
      for (const reporter of ['human', 'jsonl', 'agent']) {
        const { code, stderr } = await run([file, ...browser, '--reporter', reporter], { runFiles })
        assert.equal(code, 2)
        assert.equal(stderr, `error: ${lostResult.message}\n`, reporter)
      }
    })

    test('a run failure the report already showed is not repeated on stderr', async () => {
      const shown: RunResult = { ...resultWith(2), status: 'error', failure: lostResult }
      const { code, stdout, stderr } = await run([file, ...browser], { runFiles: playing(passingRun(root), shown) })
      assert.equal(code, 2)
      assert.equal(stderr, '')
      assert.match(stdout, /\n {2}Run failed\n {4}Reporting failed\n {4}Retest could not write result\.json: no space left on device\n/)
    })
  })

  describe('run reporters and colour', () => {
    test('prints the human report by default', async () => {
      const { stdout, runs } = await run([file, ...browser])
      assert.match(stdout, /✗ examples\/task\.retest\.ts › saves a task/)
      assert.match(stdout, /\n {2}Exit {4}1\n/)
      assert.equal(typeof runs[0]?.options.onOutput, 'function')
    })

    test('prints the agent report when a coding agent is detected', async () => {
      for (const variable of ['CLAUDECODE', 'CODEX_THREAD_ID', 'AGENT', 'AI_AGENT']) {
        const { stdout, runs } = await run([file, ...browser], { env: { [variable]: '1' } })
        assert.match(stdout, /^retest: 1 failed, 1 passed \(2\) in 6\.1s, exit 1\n/, variable)
        assert.match(stdout, /\nnext: npx retest inspect .* --json\n$/)
        assert.equal(runs[0]?.options.onOutput, undefined)
      }
    })

    test('--no-agent and an explicit reporter override detection; --agent forces the agent report', async () => {
      const agentEnv = { env: { CLAUDECODE: '1' } }
      assert.match((await run([file, ...browser, '--no-agent'], agentEnv)).stdout, /^\n {2}retest 0\.0\.0/)
      assert.match((await run([file, ...browser, '--reporter', 'human'], agentEnv)).stdout, /^\n {2}retest 0\.0\.0/)
      assert.match((await run([file, ...browser, '--reporter', 'jsonl'], agentEnv)).stdout, /^\{"schemaVersion":1/)
      assert.match((await run([file, ...browser, '--agent'])).stdout, /^retest: /)
      assert.match((await run([file, ...browser, '--agent', '--reporter', 'agent'])).stdout, /^retest: /)
      assert.match((await run([file, ...browser, '--reporter', 'agent'])).stdout, /^retest: /)
    })

    test('names the chosen reporter, so the run records which one printed', async () => {
      const cases: [string[], string][] = [
        [[], 'human'],
        [['--reporter', 'jsonl'], 'jsonl'],
        [['--agent'], 'agent'],
      ]
      for (const [args, name] of cases) {
        const { runs } = await run([file, ...browser, ...args])
        assert.equal(runs[0]?.reporters[0]?.name, name)
        assert.equal(runs[0]?.reporters.length, 1)
      }
    })

    test('jsonl prints only valid event lines on stdout and never echoes test output', async () => {
      const events = failingRun(root)
      const runFiles: FakeOptions['runFiles'] = async (options, reporters) => {
        options.onOutput?.({ file, stream: 'stdout', text: 'console.log from the test\n' })
        return playing(events)(options, reporters)
      }
      const { stdout, runs } = await run([file, ...browser, '--reporter', 'jsonl'], { runFiles })
      assert.equal(runs[0]?.options.onOutput, undefined)
      const lines = stdout.split('\n')
      assert.equal(lines.pop(), '')
      assert.equal(lines.length, events.length)
      for (const [index, line] of lines.entries()) {
        const parsed = parse(retestEventSchema, JSON.parse(line))
        assert.ok(parsed.ok, line)
        assert.deepEqual(parsed.value, events[index])
      }
    })

    test('the human report echoes test output, dimmed and prefixed with the file', async () => {
      const runFiles: FakeOptions['runFiles'] = async (options, reporters) => {
        options.onOutput?.({ file, stream: 'stdout', text: 'saved 1 task\n' })
        options.onOutput?.({ file, stream: 'stderr', text: 'a warning\n' })
        return playing(passingRun(root))(options, reporters)
      }
      const { stdout, stderr } = await run([file, ...browser], { runFiles, isTTY: true })
      assert.ok(stdout.includes('\u001b[2m  examples/task.retest.ts | saved 1 task\u001b[22m\n'))
      assert.ok(stderr.includes('\u001b[2m  examples/task.retest.ts | a warning\u001b[22m\n'))
    })

    test('colours only a terminal, never with NO_COLOR set, and never the agent report', async () => {
      const cases: [boolean, Record<string, string>, boolean][] = [
        [true, {}, true],
        [true, { NO_COLOR: '' }, true],
        [true, { NO_COLOR: '1' }, false],
        [false, {}, false],
      ]
      for (const [isTTY, envVars, coloured] of cases) {
        const { stdout } = await run([file, ...browser], { isTTY, env: envVars })
        assert.equal(stdout.includes('\u001b['), coloured, JSON.stringify({ isTTY, env: envVars }))
        assert.equal(plain(stdout).includes('Check failed'), true)
      }
      const { stdout } = await run([file, ...browser, '--agent'], { isTTY: true })
      assert.equal(stdout.includes('\u001b['), false)
    })
  })
})

describe('run with a config, selection and --last-failed', () => {
  const root = projectFolder()
  for (const path of ['tests/a.retest.ts', 'tests/nested/b.retest.ts', 'node_modules/pkg/c.retest.ts', '.hidden/d.retest.ts']) {
    mkdirSync(join(root, path, '..'), { recursive: true })
    writeFileSync(join(root, path), '')
  }
  writeFileSync(join(root, 'retest.config.ts'), '')
  writeFileSync(join(root, 'other.config.ts'), '')

  const config = loadedConfig(root, {
    apps: {
      web: app({ baseUrl: 'http://127.0.0.1:4173', targets: { chromium: chromium(), pixel: chromium({ emulate: 'Pixel 9' }) } }),
      admin: chromium({ baseUrl: 'http://127.0.0.1:5000' }),
    },
    defaultApp: 'web',
    tags: ['smoke', 'slow'],
    secrets: { password: env('TEST_PASSWORD'), code: () => '000000' },
    timeouts: { action: 2000 },
  })
  const secretEnv = { TEST_PASSWORD: 'hunter2' }

  async function run(args: string[], options: Partial<FakeOptions> = {}) {
    const fake = fakeCli({ cwd: root, config, env: secretEnv, runFiles: playing(passingRun(root)), ...options })
    const code = await fake.cli(['run', ...args])
    return { ...fake, code, stdout: fake.stdout.text, stderr: fake.stderr.text }
  }

  async function planned(args: string[], options: Partial<FakeOptions> = {}): Promise<RunOptions> {
    const { runs, stderr } = await run(args, options)
    const options_ = runs[0]?.options
    assert.ok(options_ !== undefined, stderr)
    return options_
  }

  async function rejected(args: string[], options: Partial<FakeOptions> = {}): Promise<string> {
    const { code, stdout, stderr, runs } = await run(args, options)
    assert.equal(code, 2, stderr)
    assert.equal(stdout, '')
    assert.equal(runs.length, 0, 'a rejected command line started a run')
    return stderr
  }

  test('runs every test file under the root, skipping node_modules and dot folders, with the config', async () => {
    const { runs, loads } = await run([])
    const options = runs[0]?.options
    assert.deepEqual(loads, [join(root, 'retest.config.ts')])
    assert.deepEqual(options?.files, [file, 'tests/a.retest.ts', 'tests/nested/b.retest.ts'])
    assert.equal(options?.selection, undefined)
    assert.equal(options?.apps.kind, 'config')
    if (options?.apps.kind !== 'config') return
    assert.equal(options.apps.config, config)
    assert.equal(options.apps.baseUrls, undefined)
    assert.deepEqual(options.apps.secrets.get('password'), { value: 'hunter2' })
    assert.equal(typeof Reflect.get(options.apps.secrets.get('code') ?? {}, 'read'), 'function')
  })

  test('says so when there is no test file to run', async () => {
    const empty = temporaryFolder()
    writeFileSync(join(empty, 'retest.config.ts'), '')
    const fake = fakeCli({ cwd: empty, config, env: secretEnv })
    assert.equal(await fake.cli(['run']), 2)
    assert.equal(fake.stderr.text, 'error: No test files found. Test files end in .retest.ts.\n')
  })

  test('lays the command line timeouts over the config over the defaults', async () => {
    assert.deepEqual((await planned(['--timeouts', 'test=3000'])).timeouts, { ...defaultTimeouts, action: 2000, test: 3000 })
    assert.deepEqual((await planned(['--timeouts', 'action=500'])).timeouts, { ...defaultTimeouts, action: 500 })
  })

  test('reads another config with --config', async () => {
    const { loads } = await run(['--config', 'other.config.ts'])
    assert.deepEqual(loads, [join(root, 'other.config.ts')])
    assert.match(await rejected(['--config', 'missing.config.ts']), /^error: No config at missing\.config\.ts\.\n$/)
  })

  test('a config that does not load stops the run with its message', async () => {
    const loadConfig: FakeOptions['loadConfig'] = async () => ({
      ok: false,
      failure: { class: 'usage', message: 'retest.config.ts: apps.web.targets.beta.channel: expected one of "stable", "beta"' },
    })
    assert.equal(
      await rejected([], { loadConfig }),
      'error: retest.config.ts: apps.web.targets.beta.channel: expected one of "stable", "beta"\n',
    )
  })

  test('--browser is milestone 1 mode, so it cannot go with a config', async () => {
    assert.match(
      await rejected([file, '--browser', '/bin/chrome']),
      /--browser runs without a config, but retest\.config\.ts is here\. Leave out --browser to use its targets\./,
    )
    assert.match(
      await rejected([file, '--browser', '/bin/chrome', '--config', 'other.config.ts']),
      /--browser runs without a config, so it cannot go with --config\./,
    )
  })

  test('a missing environment secret stops the run before it starts, naming the variable', async () => {
    const stderr = await rejected([], { env: {} })
    assert.match(stderr, /The secret "password" reads TEST_PASSWORD, which is not set\./)
    assert.match(await rejected([], { env: { TEST_PASSWORD: '' } }), /which is empty/)
    assert.doesNotMatch(stderr, /See retest help/)
  })

  test('base URLs: an address alone replaces the default app; app=url replaces the named one', async () => {
    const options = await planned(['--base-url', 'https://preview.example.com', '--base-url', 'admin=https://admin.example.com'])
    assert.equal(options.apps.kind, 'config')
    if (options.apps.kind !== 'config') return
    assert.deepEqual(options.apps.baseUrls, { web: 'https://preview.example.com', admin: 'https://admin.example.com' })
  })

  test('base URLs: rejects an unknown app, one named twice, invalid scheme, missing app name, or milestone 1 misuse', async () => {
    assert.match(
      await rejected(['--base-url', 'admn=https://a.example.com']),
      /--base-url names no app admn\. Did you mean admin\? The config's apps are web and admin\./,
    )
    assert.match(
      await rejected(['--base-url', 'https://a.example.com', '--base-url', 'web=https://b.example.com']),
      /--base-url names web twice\. Give one address for each app\./,
    )
    assert.match(await rejected(['--base-url', 'web=ftp://a.example.com']), /--base-url must be a full http or https address/)
    const twoApps = loadedConfig(root, { apps: { owner: chromium(), member: chromium() } })
    assert.match(
      await rejected(['--base-url', 'https://a.example.com'], { config: twoApps }),
      /--base-url needs an app name, since the config has several apps and no defaultApp, such as --base-url web=http:\/\/127\.0\.0\.1:4173\./,
    )
    const bare = projectFolder()
    const m1 = (args: string[]) => fakeCli({ cwd: bare, runFiles: playing(passingRun(bare)) }).cli(['run', file, '--browser', '/bin/chrome', ...args])
    assert.equal(await m1(['--base-url', 'web=http://127.0.0.1:4173']), 2)
    assert.equal(await m1(['--base-url', 'http://a.test', '--base-url', 'http://b.test']), 2)
  })

  test('selection: file:line and file:line#row keep files and parse locations', async () => {
    const options = await planned([`${file}:7`, 'tests/a.retest.ts:3:5', 'tests/a.retest.ts:9', 'tests/nested/b.retest.ts'])
    assert.deepEqual(options.files, [file, 'tests/a.retest.ts', 'tests/nested/b.retest.ts'])
    assert.deepEqual(options.selection, {
      locations: [
        { file, line: 7 },
        { file: 'tests/a.retest.ts', line: 3 },
        { file: 'tests/a.retest.ts', line: 9 },
      ],
    })
    const rows = await planned([`${file}:7#2`, `${file}:7:3#1`, `${file}:7`])
    assert.deepEqual(rows.files, [file])
    assert.deepEqual(rows.selection, {
      locations: [
        { file, line: 7, row: 2 },
        { file, line: 7, row: 1 },
        { file, line: 7 },
      ],
    })
  })

  test('selection: rejects invalid lines, rows, duplicates and missing files', async () => {
    assert.match(
      await rejected([`${file}:0`]),
      /examples\/task\.retest\.ts:0 names no line\. Write the line as a whole number from 1, such as examples\/task\.retest\.ts:7, and a row of a test\.for after it, such as examples\/task\.retest\.ts:7#2\./,
    )
    assert.match(await rejected([`${file}:top`]), /names no line/)
    for (const row of ['#0', '#', '#two', '#2#3', ':3#']) assert.match(await rejected([`${file}:7${row}`]), /names no line/, row)
    assert.match(await rejected([`${file}:7#2`, `./${file}:7#2`]), /\.\/examples\/task\.retest\.ts:7#2 is named twice\./)
    assert.match(await rejected([`${file}:7`, `./${file}:7`]), /\.\/examples\/task\.retest\.ts:7 is named twice\./)
    assert.match(await rejected([file, `${file}:7`]), /examples\/task\.retest\.ts is named on its own and with a line\. Name it one way\./)
    const missing = await rejected(['tests/b.retest.ts:3'])
    assert.ok(missing.includes(`tests/b.retest.ts does not exist. Did you mean ${join('tests', 'a.retest.ts')}?`), missing)
  })

  test('selection: --grep, --tag, --target and their combinations', async () => {
    assert.deepEqual((await planned(['--grep', 'saves a'])).selection, { grep: 'saves a' })
    assert.deepEqual((await planned(['--grep', '/^tasks > sav/i'])).selection, { grep: /^tasks > sav/i })
    assert.deepEqual((await planned(['--grep', '/'])).selection, { grep: '/' })
    assert.match(await rejected(['--grep', '/(/']), /--grep \/\(\/ is not a valid pattern: Invalid regular expression/)
    assert.match(await rejected(['--grep', '/save/g']), /--grep \/save\/g: leave out the g and y flags/)

    const tagged = await planned(['--tag', 'smoke and not slow'])
    assert.deepEqual(tagged.selection, {
      tags: { kind: 'and', left: { kind: 'tag', tag: 'smoke' }, right: { kind: 'not', operand: { kind: 'tag', tag: 'slow' } } },
    })
    assert.equal(
      await rejected(['--tag', 'smoke and slwo']),
      [
        'error: --tag: Unknown tag "slwo" at character 11. Did you mean slow? The config\'s tags are smoke and slow.',
        '  smoke and slwo',
        '            ^',
        'See retest help run.',
        '',
      ].join('\n'),
    )
    assert.match(await rejected(['--tag', 'smoke and']), /--tag: Expected a tag at character 10, but the expression ends there\.\n {2}smoke and\n {11}\^\n/)

    assert.deepEqual((await planned(['--target', 'web=pixel'])).selection, { targets: { web: 'pixel' } })
    assert.deepEqual((await planned(['--target', 'web=pixel', '--target', 'admin=chromium'])).selection, {
      targets: { web: 'pixel', admin: 'chromium' },
    })
    assert.match(
      await rejected(['--target', 'web=pixle']),
      /--target web=pixle: web has no target pixle\. Did you mean web=pixel\? Its targets are chromium and pixel\./,
    )
    assert.match(await rejected(['--target', 'wb=pixel']), /--target names no app wb\. Did you mean web\?/)
    assert.match(await rejected(['--target', 'pixel']), /--target takes app=name, such as web=beta, received "pixel"\. Did you mean web=pixel\?/)
    assert.match(await rejected(['--target', 'web=pixel', '--target', 'web=chromium']), /--target names web twice\. Name one target for each app\./)

    const bare = projectFolder()
    const fake = fakeCli({ cwd: bare, runFiles: playing(passingRun(bare)) })
    assert.equal(await fake.cli(['run', file, '--browser', '/bin/chrome', '--target', 'web=beta']), 2)
    assert.match(fake.stderr.text, /--target picks a target from the config\. With --browser there is one browser\./)

    const { selection } = await planned([`${file}:7`, '--grep', 'task', '--tag', 'smoke', '--target', 'web=chromium'])
    assert.deepEqual(selection, {
      grep: 'task',
      tags: { kind: 'tag', tag: 'smoke' },
      locations: [{ file, line: 7 }],
      targets: { web: 'chromium' },
    })
  })

  function lastRun(project: string, tests: unknown[]): void {
    mkdirSync(join(project, '.retest'), { recursive: true })
    writeFileSync(join(project, lastRunFile), JSON.stringify({ schemaVersion: 1, runId: 'run-1', finishedAt: '2026-09-30T09:15:00.000Z', tests }))
  }

  test('--last-failed keeps the tests the last run did not pass, and collects only their files', async () => {
    const project = projectFolder()
    writeFileSync(join(project, 'retest.config.ts'), '')
    mkdirSync(join(project, 'tests'))
    writeFileSync(join(project, 'tests/other.retest.ts'), '')
    const failed = [
      { testId: `${file} > saves a task`, variantKey: 'web=pixel', status: 'failed' },
      { testId: `${file} > shows the count`, status: 'not_run' },
    ]
    lastRun(project, failed)
    const fake = fakeCli({ cwd: project, config, env: secretEnv, runFiles: playing(passingRun(project)) })
    assert.equal(await fake.cli(['run', '--last-failed']), 0)
    assert.deepEqual(fake.runs[0]?.options.files, [file])
    assert.deepEqual(fake.runs[0]?.options.selection, { lastFailed: failed })
  })

  test('--last-failed says why when there is nothing to run again', async () => {
    const project = projectFolder()
    writeFileSync(join(project, 'retest.config.ts'), '')
    const call = async () => {
      const fake = fakeCli({ cwd: project, config, env: secretEnv })
      const code = await fake.cli(['run', '--last-failed'])
      return { code, stderr: fake.stderr.text, runs: fake.runs.length }
    }
    assert.deepEqual(await call(), {
      code: 2,
      stderr: 'error: --last-failed reads .retest/last-run.json, which is not there yet. Run the tests once first.\nSee retest help run.\n',
      runs: 0,
    })
    lastRun(project, [])
    assert.match((await call()).stderr, /The last run passed every test it ran, so --last-failed has nothing to run\./)
    lastRun(project, [{ testId: 'gone.retest.ts > old', status: 'failed' }])
    assert.match((await call()).stderr, /The tests the last run did not pass are in no test file here any more\./)
    writeFileSync(join(project, lastRunFile), '{"schemaVersion":1')
    assert.match((await call()).stderr, /\.retest\/last-run\.json is not valid JSON\. Run the tests again to write it anew\./)
    writeFileSync(join(project, lastRunFile), '{"schemaVersion":2}')
    assert.match((await call()).stderr, /is not a record Retest wrote/)
  })
})

describe('list', () => {
  const root = projectFolder()
  writeFileSync(join(root, 'examples', 'empty.retest.ts'), '')

  const twoTests: CollectResult = {
    files: [
      {
        file,
        collection: 'ok',
        tests: [
          { testId: savesTask, name: 'saves a task', location: { file, line: 3, column: 1 } },
          { testId: showsCount, name: 'shows the count', location: { file, line: 10, column: 1 } },
        ],
      },
    ],
  }

  async function list(args: string[], options: Partial<FakeOptions> = {}) {
    const fake = fakeCli({ cwd: root, collectFiles: collecting(twoTests), ...options })
    const code = await fake.cli(['list', ...args])
    return { code, stdout: fake.stdout.text, stderr: fake.stderr.text, collects: fake.collects }
  }

  test('prints each file, its tests and their source lines', async () => {
    const { code, stdout, stderr, collects } = await list([file])
    assert.equal(code, 0)
    assert.equal(stderr, '')
    assert.equal(
      stdout,
      [
        'examples/task.retest.ts',
        '  saves a task     examples/task.retest.ts:3:1',
        '  shows the count  examples/task.retest.ts:10:1',
        '',
        '2 tests in 1 file',
        '',
      ].join('\n'),
    )
    assert.deepEqual(collects, [{ files: [file], rootDir: root, timeouts: { collection: defaultTimeouts.collection } }])
  })

  test('--json prints exactly one JSON document', async () => {
    const { code, stdout } = await list([file, '--json'])
    assert.equal(code, 0)
    assert.deepEqual(JSON.parse(stdout), { schemaVersion: 1, ...twoTests })
  })

  test('a file that fails collection exits 2 with the reason on stderr', async () => {
    const failed: CollectResult = {
      files: [
        twoTests.files[0] ?? assert.fail(),
        {
          file: 'examples/broken.retest.ts',
          collection: 'failed',
          failure: {
            class: 'collection_failed',
            message: 'SyntaxError: Unexpected token',
            location: { file: 'examples/broken.retest.ts', line: 4, column: 7 },
          },
          tests: [],
        },
      ],
    }
    const { code, stdout, stderr } = await list([file], { collectFiles: collecting(failed) })
    assert.equal(code, 2)
    assert.match(stdout, /saves a task/)
    assert.equal(
      stderr,
      'error: examples/broken.retest.ts could not be collected (examples/broken.retest.ts:4:7): SyntaxError: Unexpected token\n',
    )
    const json = await list([file, '--json'], { collectFiles: collecting(failed) })
    assert.equal(json.code, 2)
    assert.equal(JSON.parse(json.stdout).files[1].collection, 'failed')
  })

  test('a file that fails after its tests were collected lists them, and exits 2 with the reason on stderr', async () => {
    const [collected] = twoTests.files
    const thrown: Failure = {
      class: 'test_error',
      message: `${file} threw an error while no test was running: Error: late`,
      location: { file, line: 12, column: 5 },
    }
    const lateError: CollectResult = { files: [{ ...(collected ?? assert.fail()), failure: thrown }] }
    const { code, stdout, stderr } = await list([file], { collectFiles: collecting(lateError) })
    assert.equal(code, 2)
    assert.match(stdout, /saves a task/)
    assert.equal(stderr, `error: ${file} failed outside its tests (${file}:12:5): ${thrown.message}\n`)
    const json = await list([file, '--json'], { collectFiles: collecting(lateError) })
    assert.equal(json.code, 2)
    assert.deepEqual(JSON.parse(json.stdout), { schemaVersion: 1, ...lateError })
  })

  test('no tests at all exits 2', async () => {
    const empty: CollectResult = { files: [{ file: 'examples/empty.retest.ts', collection: 'ok', tests: [] }] }
    const { code, stdout, stderr } = await list(['examples/empty.retest.ts'], { collectFiles: collecting(empty) })
    assert.equal(code, 2)
    assert.match(stdout, /examples\/empty\.retest\.ts\n {2}no tests\n\n0 tests in 1 file\n/)
    assert.equal(stderr, 'error: No tests found. Declare one with test(name, fn).\n')
  })

  test('checks the files before collecting anything', async () => {
    const { code, stdout, stderr, collects } = await list(['examples/missing.retest.ts'])
    assert.equal(code, 2)
    assert.equal(stdout, '')
    assert.match(stderr, /examples\/missing\.retest\.ts does not exist\./)
    assert.equal(collects.length, 0)
    assert.equal((await list([])).code, 2)
    assert.match((await list([file, '--browser', 'x'])).stderr, /Unknown option --browser\./)
  })

  test('exits 130 when interrupted during collection, and 143 on SIGTERM', async () => {
    const sigint = new AbortController()
    const interrupted = await list([file], {
      collectFiles: async () => {
        sigint.abort()
        return twoTests
      },
      signal: sigint.signal,
    })
    assert.equal(interrupted.code, 130)
    assert.equal(interrupted.stdout, '')
    const sigterm = new AbortController()
    const terminated = await list([file], {
      collectFiles: async () => {
        sigterm.abort('SIGTERM')
        return twoTests
      },
      signal: sigterm.signal,
    })
    assert.equal(terminated.code, 143)
  })
})

describe('list with a config', () => {
  const project = projectFolder()
  writeFileSync(join(project, 'retest.config.ts'), '')
  const config = loadedConfig(project, {
    apps: { web: app({ targets: { chromium: chromium(), pixel: chromium({ emulate: 'Pixel 9' }) } }), admin: chromium() },
    defaultApp: 'web',
    tags: ['smoke', 'slow'],
  })
  const location = (line: number) => ({ file, line, column: 1 })
  const withTargets: CollectResult = {
    files: [
      {
        file,
        collection: 'ok',
        tests: [
          { testId: `${file} > signs in`, name: 'signs in', location: location(3), setup: true, apps: ['web'], variants: [{ web: 'chromium' }, { web: 'pixel' }] },
          {
            testId: `${file} > tasks > saves a task`,
            name: 'saves a task',
            location: location(8),
            describePath: ['tasks'],
            tags: ['smoke', 'slow'],
            apps: ['web', 'admin'],
            variants: [
              { web: 'chromium', admin: 'chromium' },
              { web: 'pixel', admin: 'chromium' },
            ],
          },
        ],
      },
    ],
  }

  async function listed(args: string[], collected: CollectResult = withTargets) {
    const fake = fakeCli({ cwd: project, config, collectFiles: collecting(collected) })
    const code = await fake.cli(['list', ...args])
    return { code, stdout: fake.stdout.text, stderr: fake.stderr.text, collects: fake.collects }
  }

  test('shows each test with its tags, apps and targets, and counts the runs', async () => {
    const { code, stdout, stderr } = await listed([])
    assert.equal(code, 0, stderr)
    assert.equal(
      stdout,
      [
        'examples/task.retest.ts',
        '  signs in (setup)      examples/task.retest.ts:3:1',
        '    apps    web',
        '    targets web=chromium · web=pixel',
        '  tasks › saves a task  examples/task.retest.ts:8:1',
        '    tags    smoke, slow',
        '    apps    web, admin',
        '    targets admin=chromium,web=chromium · admin=chromium,web=pixel',
        '',
        '1 test and 1 setup in 1 file, 4 runs with their targets',
        '',
      ].join('\n'),
    )
  })

  test('shows each test.for row with its #row, which run takes after the line', async () => {
    const rows: CollectResult = {
      files: [
        {
          file,
          collection: 'ok',
          tests: [1, 2].map((row) => ({ testId: `${file} > opens ${row}`, name: `opens ${row}`, location: location(12), row })),
        },
      ],
    }
    const { stdout } = await listed([], rows)
    assert.match(stdout, /\n {2}opens 1 {2}examples\/task\.retest\.ts:12:1#1\n {2}opens 2 {2}examples\/task\.retest\.ts:12:1#2\n/)
  })

  test('names the files a setup taken from another file serves', async () => {
    const signIn = 'tests/sign-in.retest.ts'
    const borrowed: CollectResult = {
      files: [
        ...withTargets.files,
        {
          file: signIn,
          collection: 'ok',
          tests: [{ testId: `${signIn} > admin`, name: 'admin', location: { file: signIn, line: 2, column: 1 }, setup: true, setupFor: [file, 'tests/b.retest.ts'] }],
        },
      ],
    }
    const { stdout } = await listed([], borrowed)
    assert.match(stdout, /\n {2}admin \(setup for examples\/task\.retest\.ts and tests\/b\.retest\.ts\) {2}tests\/sign-in\.retest\.ts:2:1\n/)
  })

  test('collects every test file with the config and the selection', async () => {
    const { collects } = await listed(['--tag', 'smoke', '--target', 'web=pixel', `${file}:8`])
    assert.deepEqual(collects, [
      {
        files: [file],
        rootDir: project,
        timeouts: { collection: defaultTimeouts.collection },
        config,
        selection: { tags: { kind: 'tag', tag: 'smoke' }, locations: [{ file, line: 8 }], targets: { web: 'pixel' } },
      },
    ])
    assert.deepEqual((await listed([])).collects[0]?.files, [file])
  })

  test('a selection that keeps nothing says which flags were given, and checks flags before collecting', async () => {
    const empty: CollectResult = { files: [{ file, collection: 'ok', tests: [] }] }
    const { code, stderr } = await listed(['--grep', 'nothing', '--tag', 'slow', `${file}:99`], empty)
    assert.equal(code, 2)
    assert.equal(stderr, 'error: No tests match --grep "nothing", --tag "slow" and examples/task.retest.ts:99.\n')
    const typo = await listed(['--tag', 'smok'])
    assert.equal(typo.code, 2)
    assert.match(typo.stderr, /--tag: Unknown tag "smok" at character 1\. Did you mean smoke\?/)
    assert.equal(typo.collects.length, 0)
  })
})

describe('test files in a run of Playwright files', () => {
  function project(files: readonly string[]): string {
    const root = tempFolder('playwright-files-')
    for (const entry of files) {
      mkdirSync(dirname(join(root, entry)), { recursive: true })
      writeFileSync(join(root, entry), '')
    }
    return root
  }

  const root = project(['tests/a.spec.ts', 'tests/b.test.ts', 'tests/c.retest.ts', 'tests/deep/d.spec.mjs', 'node_modules/pkg/e.spec.ts', '.cache/f.spec.ts'])

  test('with none named, every .spec file is taken and .test files are left out, as a project keeps its unit tests in them', () => {
    assert.deepEqual(findTestFiles(root, playwrightSpecSuffixes), ['tests/a.spec.ts', 'tests/deep/d.spec.mjs'])
    assert.deepEqual(everyTestFile(root, playwrightSpecSuffixes), ['tests/a.spec.ts', 'tests/deep/d.spec.mjs'])
    assert.deepEqual(findTestFiles(root), ['tests/c.retest.ts'], "Retest's own ending stays the default")
  })

  test('a named file may end in .spec or .test, and may carry a line', () => {
    assert.deepEqual(readFileArguments(root, ['tests/a.spec.ts:7', 'tests/b.test.ts'], playwrightFileSuffixes), {
      files: ['tests/a.spec.ts', 'tests/b.test.ts'],
      locations: [{ file: 'tests/a.spec.ts', line: 7 }],
    })
    assert.deepEqual(readFileArguments(root, ['tests'], playwrightFileSuffixes, playwrightSpecSuffixes), {
      files: ['tests/a.spec.ts', 'tests/deep/d.spec.mjs'],
      locations: [],
    })
  })

  test('a file with another ending is refused, naming the endings of the run it is', () => {
    assert.throws(
      () => readFileArguments(root, ['tests/c.retest.ts'], playwrightFileSuffixes),
      /tests\/c\.retest\.ts is not a test file\. Test files end in \.spec\.ts, \.spec\.js, \.spec\.mts, \.spec\.mjs, \.test\.ts, \.test\.js, \.test\.mts or \.test\.mjs\./,
    )
    assert.throws(() => readFileArguments(root, ['tests/a.spec.ts']), /tests\/a\.spec\.ts is not a test file\. Test files end in \.retest\.ts\./)
  })

  test('finding none says which endings were looked for', () => {
    const empty = project(['notes.md'])
    assert.throws(() => everyTestFile(empty, playwrightSpecSuffixes), /No test files found\. Test files end in \.spec\.ts, \.spec\.js, \.spec\.mts or \.spec\.mjs\./)
    assert.throws(() => everyTestFile(empty), /No test files found\. Test files end in \.retest\.ts\./)
  })
})

describe('parseTagExpression', () => {
  const tag = (name: string): TagExpression => ({ kind: 'tag', tag: name })
  const not = (operand: TagExpression): TagExpression => ({ kind: 'not', operand })
  const and = (left: TagExpression, right: TagExpression): TagExpression => ({ kind: 'and', left, right })
  const or = (left: TagExpression, right: TagExpression): TagExpression => ({ kind: 'or', left, right })

  function mistake(text: string, knownTags?: readonly string[]): { message: string; index: number } {
    try {
      parseTagExpression(text, knownTags)
    } catch (error) {
      assert.ok(error instanceof TagExpressionError, String(error))
      return { message: error.message, index: error.index }
    }
    assert.fail(`expected ${JSON.stringify(text)} to be rejected`)
  }

  test('reads a tag, and the words and, or and not', () => {
    assert.deepEqual(parseTagExpression('smoke'), tag('smoke'))
    assert.deepEqual(parseTagExpression('smoke and not slow'), and(tag('smoke'), not(tag('slow'))))
    assert.deepEqual(parseTagExpression('smoke or slow'), or(tag('smoke'), tag('slow')))
    assert.deepEqual(parseTagExpression('not not smoke'), not(not(tag('smoke'))))
  })

  test('binds not, then and, then or, and joins from the left', () => {
    assert.deepEqual(parseTagExpression('a or b and c'), or(tag('a'), and(tag('b'), tag('c'))))
    assert.deepEqual(parseTagExpression('a and b or c'), or(and(tag('a'), tag('b')), tag('c')))
    assert.deepEqual(parseTagExpression('not a and b'), and(not(tag('a')), tag('b')))
    assert.deepEqual(parseTagExpression('a and b and c'), and(and(tag('a'), tag('b')), tag('c')))
    assert.deepEqual(parseTagExpression('a or b or c'), or(or(tag('a'), tag('b')), tag('c')))
  })

  test('parentheses group, with or without spaces around them', () => {
    assert.deepEqual(parseTagExpression('(a or b) and c'), and(or(tag('a'), tag('b')), tag('c')))
    assert.deepEqual(parseTagExpression('not(a or b)'), not(or(tag('a'), tag('b'))))
    assert.deepEqual(parseTagExpression('((a))'), tag('a'))
    assert.deepEqual(parseTagExpression('  a\tand\nb  '), and(tag('a'), tag('b')))
  })

  test('takes any tag a test may carry without a config, such as @smoke or p1', () => {
    assert.deepEqual(parseTagExpression('@smoke and p1'), and(tag('@smoke'), tag('p1')))
    assert.deepEqual(parseTagExpression('ui:login'), tag('ui:login'))
  })

  test('reports a missing tag at the exact character', () => {
    assert.deepEqual(mistake('smoke and'), { message: 'Expected a tag at character 10, but the expression ends there.', index: 9 })
    assert.deepEqual(mistake('and smoke'), { message: 'Expected a tag at character 1, but found "and".', index: 0 })
    assert.deepEqual(mistake('smoke or or slow'), { message: 'Expected a tag at character 10, but found "or".', index: 9 })
    assert.deepEqual(mistake('   '), { message: 'Expected a tag at character 4, but the expression ends there.', index: 3 })
    assert.deepEqual(mistake('()'), { message: 'Expected a tag at character 2, but found ")".', index: 1 })
  })

  test('reports two tags with nothing between them, and a stray parenthesis', () => {
    assert.deepEqual(mistake('smoke slow'), {
      message: 'Expected "and", "or" or the end at character 7, but found "slow".',
      index: 6,
    })
    assert.deepEqual(mistake('smoke (slow)').index, 6)
    assert.deepEqual(mistake('smoke)'), { message: 'The ")" at character 6 has no "(" to close.', index: 5 })
    assert.deepEqual(mistake('(smoke and (slow)'), { message: 'The "(" at character 1 is never closed.', index: 0 })
  })

  test('asks for words in place of symbols', () => {
    assert.deepEqual(mistake('smoke && slow'), { message: 'Unexpected "&" at character 7. Write and as a word.', index: 6 })
    assert.deepEqual(mistake('smoke || slow').message, 'Unexpected "|" at character 7. Write or as a word.')
    assert.deepEqual(mistake('!slow'), { message: 'Unexpected "!" at character 1. Write not as a word.', index: 0 })
  })

  test('with the config tags, an unknown tag is a mistake at its place, with a suggestion', () => {
    const tags = ['smoke', 'slow']
    assert.deepEqual(parseTagExpression('smoke and not slow', tags), and(tag('smoke'), not(tag('slow'))))
    assert.deepEqual(mistake('smoke and slwo', tags), {
      message: 'Unknown tag "slwo" at character 11. Did you mean slow? The config\'s tags are smoke and slow.',
      index: 10,
    })
    assert.equal(mistake('checkout', tags).message, 'Unknown tag "checkout" at character 1. The config\'s tags are smoke and slow.')
    assert.equal(mistake('smoke', []).message, 'Unknown tag "smoke" at character 1. The config lists no tags.')
  })

  test('keywords are lowercase words; any other spelling is a tag', () => {
    assert.deepEqual(parseTagExpression('AND'), tag('AND'))
    assert.equal(mistake('AND', ['smoke']).message, 'Unknown tag "AND" at character 1. The config\'s tags are smoke.')
  })
})

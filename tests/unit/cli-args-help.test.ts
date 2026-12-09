import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
import { PassThrough } from 'node:stream'
import { describe, test } from 'node:test'
import { agentVariables, isCodingAgent } from '../../src/cli/agent-detection.ts'
import { flag, list, parseArguments, value } from '../../src/cli/arguments.ts'
import { commands } from '../../src/cli/cli.ts'
import { UsageError } from '../../src/cli/errors.ts'
import { describeResult } from '../../src/cli/install/report.ts'
import { abortOnInterrupt } from '../../src/cli/interrupt.ts'
import { terminalPrompt } from '../../src/cli/prompt.ts'
import { suggest } from '../../src/cli/suggest.ts'
import { exitCodeAfterOutput, messageTerminal, reportTerminal, shouldUseColor, terminalMarks } from '../../src/cli/terminal.ts'
import { createHumanReporter } from '../../src/reporters/human.ts'
import { consoleMarks, createStyle, unicodeMarks } from '../../src/reporters/style.ts'
import { listWords } from '../../src/shared/list-words.ts'
import { windowsOnly } from '../support/platform-skip.ts'
import { fakeCli, playing } from './cli-fixtures.ts'
import { browserPath, capture, file, passingRun, projectFolder, resultOf } from './reporters-fixtures.ts'

describe('parseArguments', () => {
  const options = {
    browser: value({ placeholder: '<path>', description: 'Browser' }),
    'base-url': value({ placeholder: '<url>', description: 'Base URL' }),
    reporter: value({ placeholder: '<name>', description: 'Reporter', choices: ['human', 'jsonl', 'agent'] }),
    json: flag('JSON'),
    headed: flag('Headed'),
    target: list({ placeholder: '<app=name>', description: 'Target' }),
  }

  function usageMessage(args: string[]): string {
    try {
      parseArguments(options, args)
    } catch (error) {
      assert.ok(error instanceof UsageError, `expected a UsageError, received ${String(error)}`)
      return error.message
    }
    assert.fail(`expected ${JSON.stringify(args)} to be rejected`)
  }

  test('reads positionals, values in both spellings and flags', () => {
    const parsed = parseArguments(options, [
      'a.retest.ts',
      '--browser',
      '/bin/chrome',
      'b.retest.ts',
      '--base-url=http://x',
      '--json',
    ])
    assert.deepEqual(parsed.positionals, ['a.retest.ts', 'b.retest.ts'])
    assert.equal(parsed.value('browser'), '/bin/chrome')
    assert.equal(parsed.value('base-url'), 'http://x')
    assert.equal(parsed.flag('json'), true)
    assert.equal(parsed.flag('headed'), false)
    assert.equal(parsed.value('reporter'), undefined)
  })

  test('keeps everything after the first = as the value', () => {
    assert.equal(parseArguments(options, ['--base-url=http://x/?a=b&c=d']).value('base-url'), 'http://x/?a=b&c=d')
  })

  test('reads a lone dash as a positional', () => {
    assert.deepEqual(parseArguments(options, ['-']).positionals, ['-'])
  })

  test('names an unknown option and suggests a close one', () => {
    assert.equal(usageMessage(['--browsr', 'x']), 'Unknown option --browsr. Did you mean --browser?')
    assert.equal(usageMessage(['--baseurl=x']), 'Unknown option --baseurl. Did you mean --base-url?')
    assert.equal(usageMessage(['--BROWSER', 'x']), 'Unknown option --BROWSER. Did you mean --browser?')
    assert.equal(usageMessage(['-json']), 'Unknown option -json. Did you mean --json?')
    assert.equal(usageMessage(['--hlep']), 'Unknown option --hlep. Did you mean --help?')
    assert.equal(usageMessage(['--watch']), 'Unknown option --watch.')
    assert.equal(usageMessage(['-x']), 'Unknown option -x.')
    assert.equal(usageMessage(['--']), 'Unknown option --.')
  })

  test('never takes an option name from the object prototype', () => {
    for (const name of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
      assert.match(usageMessage([`--${name}`, 'x']), /^Unknown option/)
    }
  })

  test('rejects an option given twice', () => {
    assert.equal(usageMessage(['--reporter', 'human', '--reporter', 'jsonl']), '--reporter is given twice.')
    assert.equal(usageMessage(['--reporter=human', '--reporter', 'human']), '--reporter is given twice.')
    assert.equal(usageMessage(['--json', '--json']), '--json is given twice.')
  })

  test('rejects a value on a flag', () => {
    assert.equal(usageMessage(['--json=true']), '--json takes no value.')
    assert.equal(usageMessage(['--headed=']), '--headed takes no value.')
  })

  test('rejects an option missing its value', () => {
    assert.equal(usageMessage(['--browser']), '--browser needs a value: --browser <path>.')
    assert.equal(usageMessage(['--browser', '--json']), '--browser needs a value: --browser <path>.')
    assert.equal(usageMessage(['--browser=']), '--browser needs a value: --browser <path>.')
    assert.equal(usageMessage(['--browser', '-x']), '--browser needs a value: --browser <path>.')
  })

  test('takes a lone - as a value, standard input as a file', () => {
    assert.equal(parseArguments(options, ['--browser', '-']).value('browser'), '-')
  })

  test('a list option may be given again, and keeps every value in order', () => {
    const parsed = parseArguments(options, ['--target', 'web=beta', 'a.retest.ts', '--target=admin=chromium'])
    assert.deepEqual(parsed.list('target'), ['web=beta', 'admin=chromium'])
    assert.deepEqual(parsed.positionals, ['a.retest.ts'])
    assert.deepEqual(parseArguments(options, []).list('target'), [])
    assert.equal(usageMessage(['--target']), '--target needs a value: --target <app=name>.')
    assert.equal(usageMessage(['--target', 'web=beta', '--target', '--json']), '--target needs a value: --target <app=name>.')
  })

  test('accepts a value that starts with a dash when written with =', () => {
    assert.equal(parseArguments(options, ['--browser=-odd']).value('browser'), '-odd')
  })

  test('rejects a value outside the choices and suggests a close one', () => {
    assert.equal(
      usageMessage(['--reporter', 'json']),
      '--reporter must be human, jsonl or agent, received "json". Did you mean jsonl?',
    )
    assert.equal(usageMessage(['--reporter', 'dot']), '--reporter must be human, jsonl or agent, received "dot".')
  })
})

describe('suggest and listWords', () => {
  test('finds typos: a missing, extra, changed or swapped character', () => {
    assert.equal(suggest('rn', ['list', 'run', 'inspect']), 'run')
    assert.equal(suggest('runn', ['list', 'run', 'inspect']), 'run')
    assert.equal(suggest('lsit', ['list', 'run', 'inspect']), 'list')
    assert.equal(suggest('inspct', ['list', 'run', 'inspect']), 'inspect')
    assert.equal(suggest('INSPECT', ['list', 'run', 'inspect']), 'inspect')
  })

  test('stays quiet when nothing is close and prefers the closest candidate', () => {
    assert.equal(suggest('x', ['list', 'run', 'inspect']), undefined)
    assert.equal(suggest('deploy', ['list', 'run', 'inspect']), undefined)
    assert.equal(suggest('anything', []), undefined)
    assert.equal(suggest('jsonl', ['json', 'jsonl']), 'jsonl')
  })

  test('listWords joins with commas and a final or/and', () => {
    assert.equal(listWords([]), '')
    assert.equal(listWords(['run']), 'run')
    assert.equal(listWords(['list', 'run']), 'list or run')
    assert.equal(listWords(['list', 'run', 'inspect']), 'list, run or inspect')
    assert.equal(listWords(['smoke', 'slow'], 'and'), 'smoke and slow')
  })
})

describe('help, version and commands', () => {
  const cwd = tmpdir()

  async function call(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    const fake = fakeCli({ cwd })
    const code = await fake.cli(args)
    return { code, stdout: fake.stdout.text, stderr: fake.stderr.text }
  }

  // The long option names a help text lists in its Options section.
  function listedOptions(help: string): string[] {
    const section = help.slice(help.indexOf('\nOptions\n'))
    return [...section.matchAll(/^ {2}(?:-\w, )?--([\w-]+)/gm)].map((match) => match[1] ?? '')
  }

  test('--help, -h and help print the commands on stdout', async () => {
    for (const args of [['--help'], ['-h'], ['help']]) {
      const { code, stdout, stderr } = await call(args)
      assert.equal(code, 0)
      assert.equal(stderr, '')
      assert.match(stdout, /^retest 0\.0\.0\n/)
      for (const name of ['init [options]', 'doctor [options]', 'install [engine...]', 'licences [engine]', 'list [files...]', 'run [files...]', 'inspect <run-folder>', 'report <run-folder>', 'guide [topic]', 'session <open|look|try|close|list>', 'mcp [options]', 'help [command]']) {
        assert.ok(stdout.includes(`  ${name}`), `${name} is missing from:\n${stdout}`)
      }
      assert.deepEqual(listedOptions(stdout), ['help', 'version'])
    }
  })

  test('each command documents exactly the options it takes', async () => {
    for (const command of commands) {
      for (const args of [
        ['help', command.name],
        [command.name, '--help'],
        [command.name, '-h'],
        ['--help', command.name],
      ]) {
        const { code, stdout, stderr } = await call(args)
        assert.equal(code, 0, args.join(' '))
        assert.equal(stderr, '')
        assert.match(stdout, new RegExp(`^Usage\\n  retest ${command.name} `))
        assert.deepEqual(listedOptions(stdout), [...Object.keys(command.options), 'help'])
      }
    }
  })

  test('the run help documents the flags that exist and nothing unbuilt', async () => {
    const { stdout } = await call(['help', 'run'])
    for (const option of [
      '--config <path>',
      '--browser <name|path>',
      '--base-url <url>',
      '--grep <text>',
      '--tag <expression>',
      '--target <app=name>',
      '--last-failed',
      '--reporter <name>',
      '--output <dir>',
      '--timeouts <list>',
      '--workers <n>',
      '--browsers <n>',
      '--retries <n>',
      '--shard <i/n>',
      '--repeat-each <n>',
      '--headed',
      '--agent',
      '--no-agent',
      '--record <when>',
      '--watch',
    ]) {
      assert.ok(stdout.includes(option), option)
    }
    for (const unbuilt of ['--dry-run', 'github', '--project']) {
      assert.ok(!stdout.includes(unbuilt), unbuilt)
    }
    assert.match(stdout, /--reporter <name> {9}Terminal output: human, jsonl, agent, html or junit\./)
    assert.match(stdout, /Add :line to a file/)
    assert.match(
      stdout,
      /Defaults: collection=10000,setup=60000,action=10000,navigation=30000,assertion=5000,test=60000,cleanup=10000/,
    )
    assert.match(stdout, /Exit codes: 0 .*, 1 .*, 2 .*, 130 interrupted, 143 stopped by SIGTERM\./)
  })

  test('the init and doctor help list every question flag and the config', async () => {
    const init = (await call(['help', 'init'])).stdout
    for (const option of ['--app <name=url>', '--start <command>', '--browser <name>', '--ci <name>', '--install', '--no-install', '--yes']) {
      assert.ok(init.includes(option), option)
    }
    assert.match(init, /It adds retest, typescript and @types\/node to devDependencies when package\.json does not list them,\ncreating package\.json when there is none, and then runs the package manager's install, such as npm install\./)
    assert.deepEqual(listedOptions((await call(['help', 'doctor'])).stdout), ['config', 'remove-simulators', 'help'])
    assert.match((await call(['help', 'inspect'])).stdout, /--target <app=name> {7}With --test, the target it ran on/)
  })

  test('help for an unknown command fails and suggests one', async () => {
    const { code, stdout, stderr } = await call(['help', 'rnu'])
    assert.equal(code, 2)
    assert.equal(stdout, '')
    assert.match(stderr, /Unknown command rnu\. Did you mean run\?/)
    assert.equal((await call(['help', 'run', 'list'])).code, 2)
  })

  test('--version and -v print the version alone and take nothing after', async () => {
    for (const flagName of ['--version', '-v']) {
      assert.deepEqual(await call([flagName]), { code: 0, stdout: '0.0.0\n', stderr: '' })
    }
    const { code, stdout, stderr } = await call(['--version', 'run'])
    assert.equal(code, 2)
    assert.equal(stdout, '')
    assert.match(stderr, /--version takes nothing after it\./)
  })

  test('no command prints the help on stderr and exits 2', async () => {
    const { code, stdout, stderr } = await call([])
    assert.equal(code, 2)
    assert.equal(stdout, '')
    assert.match(stderr, /Usage\n {2}retest <command> \[options\]/)
  })

  test('an unknown command fails with a suggestion when one is close', async () => {
    const close = await call(['rn', 'a.retest.ts'])
    assert.equal(close.code, 2)
    assert.equal(close.stdout, '')
    assert.equal(close.stderr, 'error: Unknown command rn. Did you mean run?\nSee retest --help.\n')
    const far = await call(['deploy'])
    assert.equal(
      far.stderr,
      'error: Unknown command deploy. The commands are init, doctor, install, licences, list, run, verify, score, inspect, report, guide, session or mcp.\nSee retest --help.\n',
    )
  })

  test('an option before any command fails and says so', async () => {
    const typo = await call(['--hepl'])
    assert.equal(typo.code, 2)
    assert.match(typo.stderr, /Unknown option --hepl\. Did you mean --help\?/)
    const other = await call(['--browser', '/bin/chrome'])
    assert.match(other.stderr, /Unknown option --browser\. Name a command first: init, doctor, install, licences, list, run, verify, score, inspect, report, guide, session or mcp\./)
    assert.equal(other.stdout, '')
  })

  test('usage errors inside a command point to its help', async () => {
    const { code, stdout, stderr } = await call(['list', '--jsn'])
    assert.equal(code, 2)
    assert.equal(stdout, '')
    assert.equal(stderr, 'error: Unknown option --jsn. Did you mean --json?\nSee retest help list.\n')
  })
})

describe('isCodingAgent', () => {
  test('includes the variables the brief names', () => {
    for (const name of ['CLAUDECODE', 'CODEX_THREAD_ID', 'AGENT', 'AI_AGENT'])
      assert.ok(agentVariables.includes(name), name)
  })

  test('detects any agent variable that is set', () => {
    for (const name of agentVariables) {
      assert.equal(isCodingAgent({ [name]: '1' }), true, name)
      assert.equal(isCodingAgent({ [name]: 'thread-7f3a' }), true, name)
    }
  })

  test('ignores variables that are unset, empty or switched off', () => {
    assert.equal(isCodingAgent({}), false)
    assert.equal(isCodingAgent({ PATH: '/usr/bin', CI: 'true' }), false)
    for (const setting of ['', '0', 'false', 'FALSE', ' 0 '])
      assert.equal(isCodingAgent({ CLAUDECODE: setting }), false, setting)
  })

  test('refuses --update-snapshots and --update-screenshots from a coding agent, --agent or CI, and allows them locally', async () => {
    const root = projectFolder()
    for (const flagName of ['--update-snapshots', '--update-screenshots']) {
      for (const [label, extraArgs, env] of [
        ['coding agent env', [], { CLAUDECODE: '1' }],
        ['coding agent with --no-agent', ['--no-agent'], { CODEX_THREAD_ID: 't1' }],
        ['--agent flag', ['--agent'], {}],
        ['CI env', [], { CI: 'true' }],
      ] as const) {
        const fake = fakeCli({ cwd: root, env, runFiles: playing(passingRun(root)) })
        const code = await fake.cli(['run', file, '--browser', browserPath, flagName, ...extraArgs])
        assert.equal(code, 2, `${flagName} under ${label}`)
        assert.equal(fake.runs.length, 0, `${flagName} under ${label} must not start a run`)
        assert.match(fake.stderr.text, new RegExp(`${flagName} cannot run from (a coding agent|CI): baselines must not be overwritten`))
      }
      const human = fakeCli({ cwd: root, env: {}, runFiles: playing(passingRun(root)) })
      const code = await human.cli(['run', file, '--browser', browserPath, flagName])
      assert.equal(code, 0, `${flagName} locally: ${human.stderr.text}`)
      assert.equal(human.runs.length, 1)
    }
    const both = fakeCli({ cwd: root, env: { CLAUDECODE: '1' }, runFiles: playing(passingRun(root)) })
    assert.equal(await both.cli(['run', file, '--browser', browserPath, '--update-screenshots', '--update-snapshots']), 2)
    assert.match(both.stderr.text, /--update-screenshots and --update-snapshots cannot run from a coding agent/)
  })
})

describe('abortOnInterrupt', () => {
  test('the first interrupt aborts the run and says how to quit; the second exits with 130', () => {
    const source = new EventEmitter()
    const stderr = capture()
    const exits: number[] = []
    const signal = abortOnInterrupt({ source, stderr, exit: (code) => exits.push(code) })
    assert.equal(signal.aborted, false)
    source.emit('SIGINT')
    assert.deepEqual([signal.aborted, signal.reason], [true, 'SIGINT'])
    assert.deepEqual(exits, [])
    assert.equal(stderr.text, '\nStopping. Press Ctrl+C again to quit at once.\n')
    source.emit('SIGINT')
    assert.deepEqual(exits, [130])
  })

  test('SIGTERM stops the run the same way, with its name as the reason; a second signal exits with its own code', () => {
    const source = new EventEmitter()
    const stderr = capture()
    const exits: number[] = []
    const signal = abortOnInterrupt({ source, stderr, exit: (code) => exits.push(code) })
    source.emit('SIGTERM')
    assert.deepEqual([signal.aborted, signal.reason], [true, 'SIGTERM'])
    assert.equal(stderr.text, '\nStopping on SIGTERM. A second signal quits at once.\n')
    assert.deepEqual(exits, [])
    source.emit('SIGTERM')
    source.emit('SIGINT')
    assert.deepEqual(exits, [143, 130])
  })

  test('on Windows Ctrl+Break, which Node gives as SIGBREAK, stops the run as SIGTERM does', { skip: windowsOnly('Windows has Ctrl+Break where other systems have SIGTERM') }, () => {
    const source = new EventEmitter()
    const stderr = capture()
    const exits: number[] = []
    const signal = abortOnInterrupt({ source, stderr, exit: (code) => exits.push(code) })
    source.emit('SIGBREAK')
    assert.deepEqual([signal.aborted, signal.reason], [true, 'SIGTERM'])
    source.emit('SIGBREAK')
    assert.deepEqual(exits, [143])
  })
})

describe('terminalPrompt', () => {
  function terminal() {
    const input = new PassThrough()
    const output = new PassThrough()
    let shown = ''
    output.on('data', (chunk: Buffer) => {
      shown += chunk.toString()
    })
    let interrupts = 0
    const prompt = terminalPrompt(input, output, () => interrupts++)
    return { input, prompt, shown: () => shown, interrupts: () => interrupts }
  }

  test('shows the question and resolves to the line typed', async () => {
    const { input, prompt, shown } = terminal()
    const answer = prompt.ask('  Which browser? › ')
    input.write('edge\n')
    assert.equal(await answer, 'edge')
    assert.match(shown(), /Which browser\? › /)
  })

  test('asks again on the same input', async () => {
    const { input, prompt } = terminal()
    const first = prompt.ask('first › ')
    input.write('one\n')
    assert.equal(await first, 'one')
    const second = prompt.ask('second › ')
    input.write('two\n')
    assert.equal(await second, 'two')
  })

  test('resolves to undefined when the input ends first', async () => {
    const { input, prompt } = terminal()
    const answer = prompt.ask('question › ')
    input.end()
    assert.equal(await answer, undefined)
  })

  test('passes Ctrl+C on as an interrupt and gives no answer', async () => {
    const { input, prompt, interrupts } = terminal()
    const answer = prompt.ask('question › ')
    input.write('\u0003')
    assert.equal(await answer, undefined)
    assert.equal(interrupts(), 1)
  })

  test('says whether a person is typing', () => {
    assert.equal(terminal().prompt.isTTY, false)
  })
})

describe('terminal colour, marks and pipes', () => {
  // A process stream whose pipe the reader closed: it takes writes and then reports the error.
  class ClosedPipe extends EventEmitter {
    readonly written: string[] = []
    readonly isTTY = false

    write(text: string): boolean {
      this.written.push(text)
      return true
    }

    close(): void {
      this.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))
    }
  }

  test('shouldUseColor colours a terminal only, and not when NO_COLOR has a value', () => {
    assert.equal(shouldUseColor(capture(true), {}), true)
    assert.equal(shouldUseColor(capture(true), { NO_COLOR: '' }), true)
    assert.equal(shouldUseColor(capture(true), { NO_COLOR: '1' }), false)
    assert.equal(shouldUseColor(capture(true), { NO_COLOR: 'false' }), false)
    assert.equal(shouldUseColor(capture(false), {}), false)
  })

  test('a Windows console that names no terminal of its own gets marks its fonts have', () => {
    assert.deepEqual(terminalMarks(capture(true), {}, 'win32'), consoleMarks)
    assert.deepEqual(terminalMarks(capture(true), { TERM: '' }, 'win32'), consoleMarks)
    assert.deepEqual(consoleMarks, { passed: '√', failed: '×', step: '►', lineBreak: '¶' })
  })

  test('Windows Terminal, an editor terminal, a terminal that sets TERM, any output that is not a terminal, and macOS and Linux get the glyphs', () => {
    for (const env of [{ WT_SESSION: '0f3c' }, { TERM_PROGRAM: 'vscode' }, { TERM: 'xterm-256color' }]) assert.deepEqual(terminalMarks(capture(true), env, 'win32'), unicodeMarks)
    assert.deepEqual(terminalMarks(capture(false), {}, 'win32'), unicodeMarks)
    for (const platform of ['darwin', 'linux'] as const) assert.deepEqual(terminalMarks(capture(true), {}, platform), unicodeMarks)
    assert.deepEqual(unicodeMarks, { passed: '✓', failed: '✗', step: '▸', lineBreak: '⏎' })
  })

  test('the human report draws the marks it is given', () => {
    const stdout = capture(true)
    const reporter = createHumanReporter({ stdout, stderr: capture(true), color: false, marks: consoleMarks, runFolder: 'run' })
    const events = passingRun(projectFolder())
    for (const event of events) reporter.onEvent(event)
    reporter.onRunEnd(resultOf(events))
    assert.match(stdout.text, /\n {4}√ /)
    assert.doesNotMatch(stdout.text, /[✓✗]/)
  })

  test('the install reports draw the marks they are given', () => {
    const refused = { ok: false, message: 'Nothing is pinned here.', stopped: false } as const
    assert.equal(describeResult('mac2', refused, createStyle(false, consoleMarks)).startsWith('  × mac2'), true)
    assert.equal(describeResult('mac2', refused, createStyle(false)).startsWith('  ✗ mac2'), true)
  })

  test('exitCodeAfterOutput turns a pass into 2 when output failed and leaves every other code alone', () => {
    assert.equal(exitCodeAfterOutput(0, true), 2)
    assert.equal(exitCodeAfterOutput(0, false), 0)
    for (const code of [1, 2, 130, 143] as const) {
      assert.equal(exitCodeAfterOutput(code, true), code)
      assert.equal(exitCodeAfterOutput(code, false), code)
    }
  })

  test('a closed report stream is kept as its failure, and writing to it afterwards throws', () => {
    const pipe = new ClosedPipe()
    const stdout = reportTerminal(pipe)
    stdout.terminal.write('before\n')
    assert.equal(stdout.failure(), undefined)
    pipe.close()
    assert.equal(stdout.failure()?.message, 'write EPIPE')
    assert.throws(() => stdout.terminal.write('after\n'), /^Error: Cannot write the report to stdout: write EPIPE$/)
    assert.deepEqual(pipe.written, ['before\n'])
  })

  test('a closed message stream neither crashes nor counts against a report that was delivered', () => {
    const pipe = new ClosedPipe()
    const stderr = messageTerminal(pipe)
    const stdout = reportTerminal(new ClosedPipe())
    pipe.close()
    stderr.write('a line the test printed\n')
    assert.equal(stdout.failure(), undefined)
    assert.equal(exitCodeAfterOutput(0, stdout.failure() !== undefined), 0)
  })
})

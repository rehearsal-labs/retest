import type { CliDependencies } from '../../src/cli/command.ts'
import type { ConnectSession } from '../../src/cli/commands/session.ts'
import type { ClientAnswer } from '../../src/session/client.ts'
import type { SessionCall } from '../../src/session/wire.ts'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { runKept } from '../../src/cli/commands/run.ts'
import { CliError, UsageError } from '../../src/cli/errors.ts'
import { answerText } from '../../src/session/answer-text.ts'
import { refusal } from '../../src/session/wire.ts'
import { tempFolder } from '../support/temp-folder.ts'
import { capture } from './reporters-fixtures.ts'
import { keptRunAnswer, passedRunAnswer } from './session-run-fixtures.ts'

// `retest run <file>[:line] --keep`, the command line's door to the run call, over a fake session client: it reads its
// arguments, makes one call, prints the answer's text and exits with the run's own code. It checks what it was given
// before it calls anything, and holds no logic of its own.

type Door = { readonly calls: SessionCall[]; readonly connects: number[]; readonly connect: ConnectSession }

function door(answer: ClientAnswer): Door {
  const calls: SessionCall[] = []
  const connects: number[] = []
  return {
    calls,
    connects,
    connect: async () => {
      connects.push(connects.length + 1)
      return {
        call: async (call) => {
          calls.push(call)
          return answer
        },
      }
    },
  }
}

// A project with a config and one test file, which the door checks exists before it calls.
function shop(): string {
  const root = tempFolder('retest-run-keep-')
  writeFileSync(join(root, 'retest.config.ts'), 'export default {}\n')
  mkdirSync(join(root, 'tests'))
  writeFileSync(join(root, 'tests', 'checkout.retest.ts'), '\n')
  return root
}

function dependencies(cwd: string, stdout: ReturnType<typeof capture>): CliDependencies {
  const unexpected = (): never => {
    throw new Error('A run that keeps its screen reaches nothing but its session client.')
  }
  return {
    runFiles: unexpected,
    collectFiles: unexpected,
    loadConfig: unexpected,
    resolveExecutable: unexpected,
    launchBrowser: unexpected,
    probeReady: unexpected,
    startAppServer: unexpected,
    runInstall: unexpected,
    version: '0.0.0',
    stdout,
    stderr: capture(),
    prompt: { isTTY: false, ask: unexpected },
    env: {},
    cwd,
    signal: new AbortController().signal,
  }
}

const keptCall: SessionCall = { call: 'run', args: { file: 'tests/checkout.retest.ts', line: 3, keep: 'on-failure' } }

describe('retest run --keep', () => {
  test("makes one run call, prints the short trace of a failure, and exits with the run's own code", async () => {
    const root = shop()
    const stdout = capture()
    const made = door({ ok: true, answer: keptRunAnswer })
    const code = await runKept(['tests/checkout.retest.ts:3', '--keep'], dependencies(root, stdout), made.connect)
    assert.deepEqual(made.calls, [keptCall])
    assert.equal(code, 1)
    assert.equal(stdout.text, `${answerText(keptCall, { ok: true, answer: keptRunAnswer }, Date.now()).text}\n`)
    assert.match(stdout.text, /^FAIL pays for a cart {21}tests\/checkout\.retest\.ts:42 {3}0:07\n/)
    assert.match(stdout.text, /\n {2}screen {3}kept open as session s1 {7}next: look s1\n$/)
  })

  test('prints what a run prints on a pass, and exits 0', async () => {
    const stdout = capture()
    const code = await runKept(['tests/checkout.retest.ts:3', '--keep'], dependencies(shop(), stdout), door({ ok: true, answer: passedRunAnswer }).connect)
    assert.equal(code, 0)
    assert.equal(stdout.text, passedRunAnswer.report)
  })

  test("names the file from the config's folder, as the session holder reads it, and passes the row and the targets", async () => {
    const root = shop()
    const made = door({ ok: true, answer: keptRunAnswer })
    await runKept(['checkout.retest.ts:3#2', '--keep', '--config', '../retest.config.ts', '--target', 'shop=chrome'], dependencies(join(root, 'tests'), capture()), made.connect)
    assert.deepEqual(made.calls, [{ call: 'run', args: { file: 'tests/checkout.retest.ts', line: 3, row: 2, targets: ['shop=chrome'], keep: 'on-failure' } }])
  })

  test('--fail-on-warnings goes with it, to the holder, so a test that passed with a warning fails the run there too', async () => {
    const made = door({ ok: true, answer: keptRunAnswer })
    await runKept(['tests/checkout.retest.ts:3', '--keep', '--fail-on-warnings'], dependencies(shop(), capture()), made.connect)
    assert.deepEqual(made.calls, [{ call: 'run', args: { file: 'tests/checkout.retest.ts', line: 3, failOnWarnings: true, keep: 'on-failure' } }])
  })

  test('refuses what cannot go with it, by name, before it calls anything', async () => {
    const root = shop()
    for (const [args, words] of [
      [['tests/checkout.retest.ts:3', '--keep', '--workers', '2', '--headed'], /--keep runs one test in the session holder, and goes only with --config, --target and --fail-on-warnings, so it cannot go with --workers or --headed\./],
      [['tests/checkout.retest.ts:3', '--keep', '--browser', 'firefox'], /so it cannot go with --browser\./],
      [['--keep'], /--keep runs one test\. Name its file and the line its test\( starts on/],
      [['tests/checkout.retest.ts:3', 'tests/checkout.retest.ts:9', '--keep'], /--keep runs one test\./],
      [['tests/missing.retest.ts:3', '--keep'], /tests\/missing\.retest\.ts does not exist\./],
      [['tests/checkout.retest.ts:3', '--keep', '--target', 'chrome'], /--target takes app=name/],
    ] as const) {
      const made = door({ ok: true, answer: keptRunAnswer })
      await assert.rejects(runKept(args, dependencies(root, capture()), made.connect), (error: unknown) => error instanceof CliError && words.test(error.message))
      assert.deepEqual(made.connects, [], `${args.join(' ')} reached no session client`)
    }
    const empty = tempFolder('retest-run-keep-empty-')
    await assert.rejects(runKept(['a.retest.ts:3', '--keep'], dependencies(empty, capture()), door({ ok: true, answer: keptRunAnswer }).connect), (error: unknown) => error instanceof UsageError && /^--keep runs a test of the config\. No retest\.config\.ts here\./.test(error.message))
  })

  test('a call the session holder refused fails with its words, as the session commands do', async () => {
    const made = door({ ok: false, failure: refusal('setup_failed', 'The session holder could not start. It exited with code 1 before it was ready.', 'holder-start') })
    await assert.rejects(runKept(['tests/checkout.retest.ts:3', '--keep'], dependencies(shop(), capture()), made.connect), (error: unknown) => error instanceof CliError && error.message === 'Refused: holder-start\nThe session holder could not start. It exited with code 1 before it was ready.')
  })
})

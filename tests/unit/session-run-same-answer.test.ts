import type { CliDependencies } from '../../src/cli/command.ts'
import type { ClientAnswer } from '../../src/session/client.ts'
import type { SessionCall } from '../../src/session/wire.ts'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { runKept } from '../../src/cli/commands/run.ts'
import { CliError } from '../../src/cli/errors.ts'
import { refusal } from '../../src/session/wire.ts'
import { tempFolder } from '../support/temp-folder.ts'
import { callTool, initialized } from './mcp-fakes.ts'
import { capture } from './reporters-fixtures.ts'
import { keptRunAnswer, passedRunAnswer } from './session-run-fixtures.ts'

// The rule for the door: the command line and the MCP server give the same result for the same call. Each case sends
// one run through `retest run <file>:<line> --keep` and through the server's `run` tool with the same file, line and
// keep, both over a fake client that answers the same: the two make the same call, print the same text, and agree on
// whether the call failed. A red test is a run that answered, not a failed call; its exit code is the run's own.

type Case = { readonly name: string; readonly answer: ClientAnswer; readonly exitCode?: number }

const call: SessionCall = { call: 'run', args: { file: 'tests/checkout.retest.ts', line: 8, keep: 'on-failure' } }

const cases: readonly Case[] = [
  { name: 'a red test whose screen was kept', answer: { ok: true, answer: keptRunAnswer }, exitCode: 1 },
  { name: 'a green test', answer: { ok: true, answer: passedRunAnswer }, exitCode: 0 },
  {
    name: 'a red test after the holder before was ended',
    answer: { ok: true, answer: keptRunAnswer, lastHolder: { kind: 'ended', endedAt: '2026-11-29T10:00:00.000Z', why: 'stopped', sessions: [{ id: 's1', app: 'shop', ending: 'stopped' }, { id: 's0', app: 'shop', ending: 'ended' }] } },
    exitCode: 1,
  },
  { name: 'a red test whose screen was not kept', answer: { ok: true, answer: { ...keptRunAnswer, screen: { kind: 'not-kept', reason: 'The browser of shop was gone when the test ended, so no page was kept.' }, session: null } }, exitCode: 1 },
  { name: 'a holder that could not start', answer: { ok: false, failure: refusal('setup_failed', 'The session holder could not start. It exited with code 1 before it was ready.', 'holder-start') } },
  { name: 'an answer of a shape nobody reads', answer: { ok: true, answer: { trace: 'FAIL pays for a cart', session: 's1' } } },
]

async function commandText(each: Case): Promise<{ text: string; failed: boolean; code: number | undefined; calls: SessionCall[] }> {
  const cwd = tempFolder('retest-run-same-')
  writeFileSync(join(cwd, 'retest.config.ts'), 'export default {}\n')
  mkdirSync(join(cwd, 'tests'))
  writeFileSync(join(cwd, 'tests', 'checkout.retest.ts'), '\n')
  const stdout = capture()
  const calls: SessionCall[] = []
  const connect = async (): Promise<{ call(made: SessionCall): Promise<ClientAnswer> }> => ({
    call: async (made) => {
      calls.push(made)
      return each.answer
    },
  })
  try {
    const code = await runKept(['tests/checkout.retest.ts:8', '--keep'], dependencies(cwd, stdout), connect)
    assert.ok(stdout.text.endsWith('\n'), 'the command ends its text with a newline')
    return { text: stdout.text.slice(0, -1), failed: false, code, calls }
  } catch (error) {
    if (!(error instanceof CliError)) throw error
    return { text: error.message, failed: true, code: undefined, calls }
  }
}

function dependencies(cwd: string, stdout: ReturnType<typeof capture>): CliDependencies {
  const unexpected = (): never => {
    throw new Error('A run that keeps its screen reaches nothing but its client.')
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

describe('the same run through both doors', () => {
  for (const each of cases) {
    test(`${each.name}: retest run --keep and retest mcp give the same text`, async () => {
      const fromCommand = await commandText(each)
      const served = await initialized({ answers: () => each.answer })
      const fromServer = await callTool(served, 1, 'run', { file: 'tests/checkout.retest.ts', line: 8, keep: 'on-failure' })
      assert.deepEqual(fromCommand.calls, [call], 'the command made the call')
      assert.deepEqual(served.calls, [call], 'the tool made the same call')
      assert.equal(fromServer.text, fromCommand.text)
      assert.equal(fromServer.isError, fromCommand.failed, 'both say whether the call failed')
      assert.equal(fromCommand.code, each.exitCode, "the command exits with the run's own code")
    })
  }

  test('the trace names the sessions the holder before closed, after the trace, and none it had closed earlier', async () => {
    const both = cases[2]
    assert.ok(both !== undefined)
    const { text } = await commandText(both)
    assert.match(text, /\n {2}screen {3}kept open as session s1 +retest session look\nRetest closed s1 to start this run in a session holder of its own\.$/)
  })
})

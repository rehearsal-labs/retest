import type { CliDependencies } from '../../src/cli/command.ts'
import type { ClientAnswer } from '../../src/session/client.ts'
import type { SessionCall } from '../../src/session/wire.ts'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { sessionCommandWith } from '../../src/cli/commands/session.ts'
import { CliError } from '../../src/cli/errors.ts'
import { refusal } from '../../src/session/wire.ts'
import { tempFolder } from '../support/temp-folder.ts'
import { callTool, initialized, openAnswer } from './mcp-fakes.ts'
import { keptLook, ownDriverLook, passedTry, refusedTry } from './session-look-fixtures.ts'
import { capture } from './reporters-fixtures.ts'

// SURFACE's rule for the door: the command line and the MCP server give the same result for the same call. Each case
// sends one call through `retest session` and through the server's tool of the same name, both over a fake client that
// answers the same, and the two texts must be the same string. `run` goes through `retest run --keep`, whose same text
// tests/unit/session-run-same-answer.test.ts checks.

type Case = { readonly name: string; readonly command: readonly string[]; readonly tool: string; readonly args: Readonly<Record<string, unknown>>; readonly call: SessionCall; readonly answer: ClientAnswer }

// Minutes, so the "ago" both paths print from the clock is the same when they read it a moment apart.
const threeMinutesAgo = (): string => new Date(Date.now() - 180_000).toISOString()

function cases(): Case[] {
  const closed = { session: { id: 's1', ending: 'ended' as const }, holderEnding: true }
  return [
    { name: 'an open that may type secrets', command: ['open', '--app', 'web'], tool: 'open', args: { app: 'web' }, call: { call: 'open', args: { app: 'web' } }, answer: { ok: true, answer: openAnswer } },
    {
      name: 'an open that withholds secrets',
      command: ['open'],
      tool: 'open',
      args: {},
      call: { call: 'open', args: {} },
      answer: { ok: true, answer: { ...openAnswer, session: { ...openAnswer.session, secrets: [], baseUrl: null }, withheld: ['password', 'card'] } },
    },
    {
      name: 'an open after the holder before died',
      command: ['open', '--target', 'chromium'],
      tool: 'open',
      args: { target: 'chromium' },
      call: { call: 'open', args: { target: 'chromium' } },
      answer: { ok: true, answer: openAnswer, lastHolder: { kind: 'died', pid: 4141, startedAt: '2026-11-29T09:00:00.000Z' } },
    },
    { name: 'a close that ends the holder', command: ['close', 's1'], tool: 'close', args: { session: 's1' }, call: { call: 'close', args: { session: 's1' } }, answer: { ok: true, answer: closed } },
    { name: 'a close that did not close cleanly', command: ['close'], tool: 'close', args: {}, call: { call: 'close', args: {} }, answer: { ok: true, answer: { session: { id: 's2', ending: 'lost' }, problem: 'The browser had gone.', holderEnding: false } } },
    {
      name: 'a refusal by name',
      command: ['close', 's7'],
      tool: 'close',
      args: { session: 's7' },
      call: { call: 'close', args: { session: 's7' } },
      answer: { ok: false, failure: refusal('usage', 'There is no session s7. Open now: s1.', 'unknown-session', { session: 's7' }) },
    },
    {
      name: 'a refusal after the holder before ended',
      command: ['close', 's3'],
      tool: 'close',
      args: { session: 's3' },
      call: { call: 'close', args: { session: 's3' } },
      answer: {
        ok: false,
        failure: refusal('timeout', 'Session s3 has ended: nothing called it for its whole idle time.', 'session-ended', { session: 's3', ended: 'caller_silent' }),
        lastHolder: { kind: 'ended', endedAt: threeMinutesAgo(), why: 'last-session-ended', sessions: [{ id: 's3', app: 'web', ending: 'caller_silent' }] },
      },
    },
    { name: 'a look at a kept screen', command: ['look', 's1', '--in', 'form "Payment"'], tool: 'look', args: { session: 's1', in: 'form "Payment"' }, call: { call: 'look', args: { session: 's1', in: 'form "Payment"' } }, answer: { ok: true, answer: keptLook } },
    { name: "a look on one of Retest's own drivers", command: ['look'], tool: 'look', args: {}, call: { call: 'look', args: {} }, answer: { ok: true, answer: ownDriverLook } },
    {
      name: 'a try that passed',
      command: ['try', "await expect(page.getByRole('alert')).toHaveText('Card declined')"],
      tool: 'try',
      args: { line: "await expect(page.getByRole('alert')).toHaveText('Card declined')" },
      call: { call: 'try', args: { line: "await expect(page.getByRole('alert')).toHaveText('Card declined')" } },
      answer: { ok: true, answer: passedTry },
    },
    {
      name: 'a try a rule refused',
      command: ['try', 's1', "await page.getByRole('button', { name: 'Pay now' }).click()"],
      tool: 'try',
      args: { session: 's1', line: "await page.getByRole('button', { name: 'Pay now' }).click()" },
      call: { call: 'try', args: { session: 's1', line: "await page.getByRole('button', { name: 'Pay now' }).click()" } },
      answer: { ok: true, answer: refusedTry },
    },
    { name: 'a holder that could not start', command: ['open'], tool: 'open', args: {}, call: { call: 'open', args: {} }, answer: { ok: false, failure: refusal('setup_failed', 'The session holder could not start. It exited with code 1 before it was ready.', 'holder-start') } },
    { name: 'an answer of a shape nobody reads', command: ['open'], tool: 'open', args: {}, call: { call: 'open', args: {} }, answer: { ok: true, answer: { session: 's1' } } },
  ]
}

// What `retest session` prints for the call: its standard output without the last newline, or its error's message.
async function commandText(each: Case): Promise<{ text: string; failed: boolean; call: SessionCall | undefined }> {
  const cwd = tempFolder('retest-mcp-same-')
  writeFileSync(join(cwd, 'retest.config.ts'), 'export default {}\n')
  const stdout = capture()
  let made: SessionCall | undefined
  const command = sessionCommandWith(async () => ({
    call: async (call) => {
      made = call
      return each.answer
    },
  }))
  try {
    await command.run(each.command, dependencies(cwd, stdout))
  } catch (error) {
    if (!(error instanceof CliError)) throw error
    return { text: error.message, failed: true, call: made }
  }
  assert.ok(stdout.text.endsWith('\n'), 'the command ends its text with a newline')
  return { text: stdout.text.slice(0, -1), failed: false, call: made }
}

function dependencies(cwd: string, stdout: ReturnType<typeof capture>): CliDependencies {
  const unexpected = (): never => {
    throw new Error('A session command reaches nothing but its client.')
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

describe('the same answer through both doors', () => {
  for (const each of cases()) {
    test(`${each.name}: retest session and retest mcp give the same text`, async () => {
      const fromCommand = await commandText(each)
      const served = await initialized({ answers: () => each.answer })
      const fromServer = await callTool(served, 1, each.tool, each.args)
      assert.deepEqual(fromCommand.call, each.call, 'the command made the call')
      assert.deepEqual(served.calls, [each.call], 'the tool made the same call')
      assert.equal(fromServer.text, fromCommand.text)
      assert.equal(fromServer.isError, fromCommand.failed, 'both say whether the call failed')
    })
  }
})

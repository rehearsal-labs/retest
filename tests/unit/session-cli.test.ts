import type { CliDependencies } from '../../src/cli/command.ts'
import type { ConnectSession } from '../../src/cli/commands/session.ts'
import type { ClientAnswer, SessionClientOptions } from '../../src/session/client.ts'
import type { OpenAnswer, SessionCall } from '../../src/session/wire.ts'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { sessionCommandWith } from '../../src/cli/commands/session.ts'
import { CliError, UsageError } from '../../src/cli/errors.ts'
import { capture } from './reporters-fixtures.ts'
import { tempFolder } from '../support/temp-folder.ts'

// `retest session` over a fake client: it reads its arguments into one call, names the config, and prints the answer.
// The holder and the client are tested on their own; this is the door alone.

const openAnswer: OpenAnswer = {
  session: {
    id: 's1',
    app: 'web',
    target: 'chromium',
    engine: 'chromium',
    address: null,
    baseUrl: 'http://127.0.0.1:4173',
    openedAt: '2026-11-29T10:00:00.000Z',
    lastCallAt: '2026-11-29T10:00:00.000Z',
    secrets: ['password'],
    browser: { product: 'HeadlessChrome', version: '140.0.7339.0', processIds: [4242] },
  },
  withheld: [],
  holder: { pid: 4141, startedAt: '2026-11-29T10:00:00.000Z', retest: '0.6.0', project: '/work/shop', config: '/work/shop/retest.config.ts', sessions: 1 },
}

type Ran = { code: number; stdout: string; calls: SessionCall[]; clients: SessionClientOptions[]; cwd: string }

async function run(args: readonly string[], answer: ClientAnswer, cwd = projectFolder()): Promise<Ran> {
  const calls: SessionCall[] = []
  const clients: SessionClientOptions[] = []
  const connect: ConnectSession = async (options) => {
    clients.push(options)
    return {
      call: async (call) => {
        calls.push(call)
        return answer
      },
    }
  }
  const stdout = capture()
  const code = await sessionCommandWith(connect).run(args, dependencies(cwd, stdout))
  return { code, stdout: stdout.text, calls, clients, cwd }
}

function projectFolder(): string {
  const root = tempFolder('retest-session-cli-')
  writeFileSync(join(root, 'retest.config.ts'), 'export default {}\n')
  return root
}

function dependencies(cwd: string, stdout: ReturnType<typeof capture>): CliDependencies {
  const unexpected = (): never => {
    throw new Error('A session command reaches nothing but its client.')
  }
  return {
    runFiles: unexpected,
    collectFiles: unexpected,
    loadConfig: unexpected,
    launchBrowser: unexpected,
    probeReady: unexpected,
    startAppServer: unexpected,
    runInstall: unexpected,
    version: '0.0.0',
    stdout,
    stderr: capture(),
    prompt: { isTTY: false, ask: unexpected },
    env: { TEST_PASSWORD: 'stays-in-this-environment' },
    cwd,
    signal: new AbortController().signal,
  }
}

describe('retest session', () => {
  test('open is one open call that names the config and the app, and prints the session and how to close it', async () => {
    const ran = await run(['open', '--app', 'web'], { ok: true, answer: openAnswer })
    assert.equal(ran.code, 0)
    assert.deepEqual(ran.calls, [{ call: 'open', args: { app: 'web' } }])
    assert.equal(ran.clients[0]?.config, join(ran.cwd, 'retest.config.ts'), 'the call names the config of this folder')
    assert.deepEqual(ran.clients[0]?.env, { TEST_PASSWORD: 'stays-in-this-environment' }, 'the client gets the environment, to start a holder with')
    assert.equal(
      ran.stdout,
      [
        'Session s1 is open: the app web, target chromium, in HeadlessChrome 140.0.7339.0.',
        'Relative addresses go to http://127.0.0.1:4173.',
        'It may type the secrets password.',
        'Look at it with look s1. Close it with close s1.',
        '',
      ].join('\n'),
    )
  })

  test('a session another command started the holder for says which secrets it does not type', async () => {
    const answer = { ...openAnswer, session: { ...openAnswer.session, secrets: [] }, withheld: ['password'] }
    const ran = await run(['open'], { ok: true, answer })
    assert.match(ran.stdout, /It types no secret: this command did not start the session holder\. To type password, close every session, then open again\./)
  })

  test('--json prints the answer as one JSON document', async () => {
    const answer: ClientAnswer = { ok: true, answer: { sessions: [], holder: null }, lastHolder: { kind: 'died', pid: 4141, startedAt: '2026-11-29T10:00:00.000Z' } }
    const ran = await run(['list', '--json'], answer)
    assert.equal(ran.code, 0)
    assert.deepEqual(JSON.parse(ran.stdout), answer)
  })

  test('list prints that no session is open, and what became of the holder before', async () => {
    const ran = await run(['list'], { ok: true, answer: { sessions: [], holder: null }, lastHolder: { kind: 'died', pid: 4141, startedAt: '2026-11-29T10:00:00.000Z' } })
    assert.equal(ran.stdout, 'The session holder for this project died (process 4141), and its sessions ended with it.\nNo session is open.\n')
  })

  test('close takes the id it is given, and a refusal is an error that names what went wrong, by its name', async () => {
    const failure = { class: 'usage' as const, message: 'There is no session s7. Open now: s1.', details: { refused: 'unknown-session' } }
    await assert.rejects(run(['close', 's7'], { ok: false, failure }), (error: unknown) => error instanceof CliError && error.message === 'Refused: unknown-session\nThere is no session s7. Open now: s1.')
    const closed = await run(['close', 's1'], { ok: true, answer: { session: { id: 's1', ending: 'ended' }, holderEnding: true } })
    assert.deepEqual(closed.calls, [{ call: 'close', args: { session: 's1' } }])
    assert.equal(closed.stdout, 'Session s1 is closed.\nNo session is open now, so the session holder ends.\n')
  })

  test('a command line that is not a session call is a usage error, and nothing is called', async () => {
    const answer: ClientAnswer = { ok: true, answer: null }
    for (const [args, words] of [
      [[], /Name what to do: session open, session look, session try, session close or session list\./],
      [['peek'], /Unknown session command peek\. Use open, look, try, close or list\./],
      [['opne'], /Did you mean open\?/],
      [['close', '--app', 'web'], /--app and --target go with session open only\./],
      [['close', '--in', 'main'], /--in goes with session look only\./],
      [['close', 's1', 's2'], /closes one session, and received 2 ids\./],
      [['open', 's1'], /session open takes no id\./],
      [['look', 's1', 's2'], /session look looks at one session, and received 2 ids\./],
      [['try'], /session try takes the line of test code to run, in single quotes, .* or from a file with --from <file>\./],
      [['try', 's1', 'await', 'page.goBack()'], /session try takes an id and one line, and received 3 words\. Put the line in single quotes\./],
      [['try', 's1', 'await page.goBack()', '--from', 'line.txt'], /session try --from reads the line from line\.txt, so it takes at most an id, and received 2 words\./],
      [['look', '--from', 'line.txt'], /--from goes with session try only\./],
      [['try', '--app', 'web', 'await page.goBack()'], /--app and --target go with session open only\./],
    ] as const) {
      await assert.rejects(run(args, answer), (error: unknown) => error instanceof UsageError && words.test(error.message))
    }
  })

  test('a folder with no config says how to write one', async () => {
    const empty = tempFolder('retest-session-cli-')
    await assert.rejects(run(['list'], { ok: true, answer: null }, empty), (error: unknown) => error instanceof UsageError && /A session opens an app of the config\. No retest\.config\.ts here\. Run npx retest init to write one\./.test(error.message))
  })
})

import type { TestContext } from 'node:test'
import type { CliDependencies } from '../../src/cli/command.ts'
import type { ConnectSession } from '../../src/cli/commands/session.ts'
import type { CallOptions, ClientAnswer, SessionClientOptions, StartHolder } from '../../src/session/client.ts'
import type { HolderEnding, SessionHolder } from '../../src/session/holder.ts'
import type { HolderPlace } from '../../src/session/place.ts'
import type { CallAnswer, LookAnswer, OpenAnswer, RunAnswer, RunArgs, SessionCall, SessionRequest, TryAnswer } from '../../src/session/wire.ts'
import type { RunHolder, RunHolderOptions, RunProject } from './session-run-fixtures.ts'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { describe, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { runKept } from '../../src/cli/commands/run.ts'
import { sessionCommandWith } from '../../src/cli/commands/session.ts'
import { CliError, UsageError } from '../../src/cli/errors.ts'
import { configFileName } from '../../src/config/load.ts'
import { parse } from '../../src/protocol/schema.ts'
import { answerText, shellLines } from '../../src/session/answer-text.ts'
import { SessionClient } from '../../src/session/client.ts'
import { fileCounter } from '../../src/session/holder-files.ts'
import { holderSessionLimit } from '../../src/session/holder.ts'
import { noTreeReason, readPart } from '../../src/session/look.ts'
import { configOf, holderPlace } from '../../src/session/place.ts'
import { traceOfFolder } from '../../src/session/run-call.ts'
import { serveHolder } from '../../src/session/server.ts'
import { closeAnswerSchema, endAnswerSchema, listAnswerSchema, lookAnswerSchema, refusal, refusedAs, runAnswerSchema, traceAnswerSchema, tryAnswerSchema, wireName, wireVersion } from '../../src/session/wire.ts'
import { retestVersion } from '../../src/version.ts'
import { tempFolder } from '../support/temp-folder.ts'
import { callTool, initialized } from './mcp-fakes.ts'
import { capture } from './reporters-fixtures.ts'
import { keptLook, keptLookText, noTreeLook, noTreeLookText, passedTry, passedTryText, refusedTry, refusedTryText } from './session-look-fixtures.ts'
import { keptRunAnswer, lineOf, passedRunAnswer, runFile, runHolder, runProject } from './session-run-fixtures.ts'

function sessionDependencies(cwd: string, stdout: ReturnType<typeof capture>, env: Readonly<Record<string, string>> = {}): CliDependencies {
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
    env,
    cwd,
    signal: new AbortController().signal,
  }
}

describe('retest session', () => {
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

  function projectFolder(): string {
    const root = tempFolder('retest-session-cli-')
    writeFileSync(join(root, 'retest.config.ts'), 'export default {}\n')
    return root
  }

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
    const code = await sessionCommandWith(connect).run(args, sessionDependencies(cwd, stdout, { TEST_PASSWORD: 'stays-in-this-environment' }))
    return { code, stdout: stdout.text, calls, clients, cwd }
  }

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

describe('session look and try', () => {
  const now = Date.parse('2026-11-29T10:05:00.000Z')

  describe('the words of a look and a try', () => {
    test('a look at a kept screen names its run, its page, the tree as Playwright writes it, and what came since', () => {
      const shown = answerText({ call: 'look', args: {} }, { ok: true, answer: keptLook }, now)
      assert.deepEqual(shown, { ok: true, text: keptLookText.join('\n') })
    })

    test('a look on a page whose driver reads no tree says so, and gives the records', () => {
      const shown = answerText({ call: 'look', args: { session: 's2' } }, { ok: true, answer: noTreeLook }, now)
      assert.deepEqual(shown, { ok: true, text: noTreeLookText.join('\n') })
    })

    test('a look fits one screen: sixty lines of tree, what was left out counted, each line shorter than 80 columns', () => {
      const lines = Array.from({ length: 60 }, (_, index) => ({ role: 'link', name: `A very long name of a link, the ${index}th of a page that lists far too many of them`, depth: index % 3, states: [] }))
      const look: LookAnswer = { ...keptLook, tree: { state: 'read', lines, left: 140 }, since: 'look' }
      const text = answerText({ call: 'look', args: {} }, { ok: true, answer: look }, now).text.split('\n')
      assert.ok(text.length <= 66, `${text.length} lines`)
      for (const line of text) assert.ok([...line].length < 80, `shorter than 80 columns: ${line}`)
      assert.ok(text.includes("           and 140 more. Look inside one part with in, such as in 'navigation'."), text.join('\n'))
    })

    test('a try that passed on an opened session gives the line back to keep, and its last line says only run decides', () => {
      assert.deepEqual(answerText({ call: 'try', args: { line: passedTry.keep ?? '' } }, { ok: true, answer: passedTry }, now), { ok: true, text: passedTryText.join('\n') })
    })

    test("a try the page's driver could not take gives the one error for the capability as it stands, with no class before it", () => {
      const answer: TryAnswer = {
        session: 's1',
        status: 'failed',
        steps: [{ label: 'swipe testId "list" up', outcome: 'failed', durationMs: 4 }],
        failure: { class: 'unsupported', message: 'Not supported: swipe\nThe Playwright driver on Firefox cannot swipe.\nUse scroll(), or run this test on a phone target.', details: { capability: 'swipe', driver: 'playwright', drives: 'firefox', inputSent: false } },
        durationMs: 120,
      }
      const words = answerText({ call: 'try', args: { line: 'x' } }, { ok: true, answer }, now)
      assert.equal(words.exitCode, 1)
      assert.deepEqual(words.text.split('\n'), [
        'The line failed in 0.1s.',
        `  ${'swipe testId "list" up'.padEnd(36)}  failed after 0.0s`,
        'Not supported: swipe',
        'The Playwright driver on Firefox cannot swipe.',
        'Use scroll(), or run this test on a phone target.',
        'A line that failed is never one to keep.',
        'A try is not a pass. Only run decides whether the test passes.',
      ])
    })

    test('a try a rule refused names the rule, gives nothing to keep, and exits 1, as a failed test does', () => {
      assert.deepEqual(answerText({ call: 'try', args: { line: "await page.getByRole('button', { name: 'Pay now' }).click()" } }, { ok: true, answer: refusedTry }, now), { ok: true, text: refusedTryText.join('\n'), exitCode: 1 })
    })
  })

  describe('a part of the page, as a look names it', () => {
    test('a role and its name, a role alone, and the kinds the short trace writes a locator with', () => {
      assert.deepEqual(readPart('region "Cookies"'), { ok: true, recipe: { by: 'role', role: 'region', name: 'Cookies' } })
      assert.deepEqual(readPart('  navigation '), { ok: true, recipe: { by: 'role', role: 'navigation' } })
      assert.deepEqual(readPart('testId "notice"'), { ok: true, recipe: { by: 'testId', value: 'notice' } })
      assert.deepEqual(readPart('label "Name on card"'), { ok: true, recipe: { by: 'label', text: 'Name on card' } })
      assert.deepEqual(readPart('css "form.payment"'), { ok: true, recipe: { by: 'css', selector: 'form.payment' } })
      assert.deepEqual(readPart('button "Say \\"yes\\""'), { ok: true, recipe: { by: 'role', role: 'button', name: 'Say "yes"' } })
    })

    test('anything else is refused by name, and says how a part is written', () => {
      for (const text of ['', 'page.getByRole("region")', 'nowhere "x"', 'testId', "region 'Cookies'"]) {
        const read = readPart(text)
        assert.equal(read.ok, false, text)
        if (read.ok) continue
        assert.equal(refusedAs(read.failure), 'bad-part')
        assert.match(read.failure.message, /^A look's part is named as a line of the look names it, such as region "Cookies", or as testId "notice"; /)
      }
    })
  })

  type Ran = { code: number; stdout: string; calls: SessionCall[]; signals: (AbortSignal | undefined)[] }

  async function command(args: readonly string[], answer: ClientAnswer, given: { readonly files?: Readonly<Record<string, string>>; readonly input?: string } = {}): Promise<Ran> {
    const cwd = tempFolder('retest-session-look-')
    writeFileSync(join(cwd, 'retest.config.ts'), 'export default {}\n')
    for (const [name, text] of Object.entries(given.files ?? {})) writeFileSync(join(cwd, name), text)
    const calls: SessionCall[] = []
    const signals: (AbortSignal | undefined)[] = []
    const connect: ConnectSession = async () => ({
      call: async (call: SessionCall, options?: CallOptions) => {
        calls.push(call)
        signals.push(options?.signal)
        return answer
      },
    })
    const stdout = capture()
    const code = await sessionCommandWith(connect, () => Readable.from([given.input ?? ''])).run(args, sessionDependencies(cwd, stdout))
    return { code, stdout: stdout.text, calls, signals }
  }

  describe('retest session look and try', () => {
    test('look is one look call with its id and the part --in names, and prints the look', async () => {
      const ran = await command(['look', 's1', '--in', 'region "Cookies"'], { ok: true, answer: keptLook })
      assert.deepEqual(ran.calls, [{ call: 'look', args: { session: 's1', in: 'region "Cookies"' } }])
      assert.deepEqual([ran.code, ran.stdout], [0, `${keptLookText.join('\n')}\n`])
      assert.deepEqual((await command(['look'], { ok: true, answer: keptLook })).calls, [{ call: 'look', args: {} }])
    })

    test('try takes the line, or an id and the line, and a line that failed exits 1 with its words on standard output', async () => {
      const line = "await expect(page.getByRole('alert')).toHaveText('Card declined')"
      const passed = await command(['try', line], { ok: true, answer: passedTry })
      assert.deepEqual(passed.calls, [{ call: 'try', args: { line } }])
      assert.deepEqual([passed.code, passed.stdout], [0, `${passedTryText.join('\n')}\n`])
      const failed = await command(['try', 's1', "await page.getByRole('button', { name: 'Pay now' }).click()"], { ok: true, answer: refusedTry })
      assert.deepEqual(failed.calls, [{ call: 'try', args: { session: 's1', line: "await page.getByRole('button', { name: 'Pay now' }).click()" } }])
      assert.deepEqual([failed.code, failed.stdout], [1, `${refusedTryText.join('\n')}\n`])
    })

    test('try takes its line from a file, or from standard input with --from -, one line break at its end left out', async () => {
      const line = 'await expect(page.getByTestId("cart-total")).toHaveText("$47.50")'
      const fromFile = await command(['try', 's1', '--from', 'line.txt'], { ok: true, answer: passedTry }, { files: { 'line.txt': `${line}\n` } })
      assert.deepEqual(fromFile.calls, [{ call: 'try', args: { session: 's1', line } }])
      assert.deepEqual([fromFile.code, fromFile.stdout], [0, `${passedTryText.join('\n')}\n`])
      const fromInput = await command(['try', '--from', '-'], { ok: true, answer: passedTry }, { input: `${line}\r\n` })
      assert.deepEqual(fromInput.calls, [{ call: 'try', args: { line } }])
      await assert.rejects(command(['try', '--from', '-'], { ok: true, answer: passedTry }, { input: '\n' }), (error: unknown) => error instanceof UsageError && error.message === 'Standard input holds no line of test code.')
      await assert.rejects(command(['try', '--from', 'none.txt'], { ok: true, answer: passedTry }), (error: unknown) => error instanceof CliError && /^Retest could not read the line from none\.txt: /.test(error.message))
    })

    test('a failed line typed as an argument that a shell may have changed says so, and how to pass it; one from a file never does', async () => {
      const shell = 'A shell may have changed this line before Retest got it. Inside double quotes, a shell replaces $ and the name or number after it, runs what is between backticks, and drops a backslash before $, a backtick, " or \\. Put the line in single quotes, or pass it with --from <file>, or with --from - on standard input.'
      const emptied = "await page.getByLabel('Token').fill('')"
      const failed = await command(['try', 's1', emptied], { ok: true, answer: refusedTry })
      const said = shellLines({ call: 'try', args: { session: 's1', line: emptied } }, { ok: true, answer: refusedTry })
      assert.equal(said.join(' '), shell)
      assert.deepEqual([failed.code, failed.stdout], [1, `${[...refusedTryText, ...said].join('\n')}\n`])
      const unparsed: TryAnswer = { ...refusedTry, steps: [], failure: { class: 'test_error', message: "Node's TypeScript transformer cannot read line.retest.ts:3: Expression expected." } }
      assert.match((await command(['try', 's1', 'await expect(page).toHaveTitle(`)'], { ok: true, answer: unparsed })).stdout, /A shell may have changed this line before Retest got it\./)
      assert.doesNotMatch((await command(['try', 's1', '--from', 'line.txt'], { ok: true, answer: refusedTry }, { files: { 'line.txt': emptied } })).stdout, /A shell may have changed/)
      assert.doesNotMatch((await command(['try', 's1', "await page.getByRole('button', { name: 'Pay now' }).click()"], { ok: true, answer: refusedTry })).stdout, /A shell may have changed/, 'a failure of the page says nothing of the shell')
      assert.deepEqual(shellLines({ call: 'try', args: { line: emptied } }, { ok: true, answer: passedTry }), [], 'a line that passed says nothing of the shell')
    })

    test('--json exits as the text does, and a try says in it that it is not a pass', async () => {
      const failed = await command(['try', 's1', "await page.getByRole('button', { name: 'Pay now' }).click()", '--json'], { ok: true, answer: refusedTry })
      assert.equal(failed.code, 1)
      const printed: unknown = JSON.parse(failed.stdout)
      assert.deepEqual(printed, { ok: true, answer: refusedTry, verdict: 'none: a try is not a pass, and only run decides whether the test passes' })
      assert.equal((await command(['look', '--json'], { ok: true, answer: keptLook })).code, 0)
      assert.equal((await command(['look', '--json'], { ok: false, failure: { class: 'usage', message: 'No session is open.' } })).code, 2)
    })
  })

  const secretConfig = `import { chromium, defineConfig, env } from 'retest'
export default defineConfig({
  apps: { web: chromium({ baseUrl: 'http://127.0.0.1:4173' }) },
  secrets: { password: env('TEST_PASSWORD') },
  timeouts: { action: 500, navigation: 1000, assertion: 300, test: 8000, cleanup: 1000 },
})
`

  const password = 'correct-horse-battery'

  type Kept = { readonly holder: ReturnType<typeof runHolder>['holder']; readonly project: RunProject }

  function ask(made: Kept, call: SessionCall, signal?: AbortSignal): Promise<CallAnswer> {
    const sent: SessionRequest = { wire: wireName, version: wireVersion, id: 'c-1', retest: retestVersion, config: made.project.configFile, starter: 'start-mark', ...call }
    return made.holder.answer(sent, signal)
  }

  async function kept(t: TestContext, options: RunHolderOptions = {}): Promise<Kept> {
    const project = runProject({ [configFileName]: secretConfig })
    const { holder } = runHolder(project, { env: { TEST_PASSWORD: password }, ...options })
    t.after(() => holder.stop('stopped'))
    const made = { holder, project }
    const ran = await ask(made, { call: 'run', args: { file: runFile, line: lineOf("test('saves a draft'"), keep: 'on-failure' } })
    assert.ok(ran.ok, ran.ok ? '' : ran.failure.message)
    return made
  }

  async function tried(made: Kept, line: string, signal?: AbortSignal): Promise<TryAnswer> {
    const answer = await ask(made, { call: 'try', args: { session: 's1', line } }, signal)
    assert.ok(answer.ok, answer.ok ? '' : answer.failure.message)
    const read = parse(tryAnswerSchema, answer.answer)
    assert.ok(read.ok, read.ok ? '' : JSON.stringify(read.issues))
    return read.value
  }

  async function looked(made: Kept): Promise<LookAnswer> {
    const answer = await ask(made, { call: 'look', args: {} })
    assert.ok(answer.ok, answer.ok ? '' : answer.failure.message)
    const read = parse(lookAnswerSchema, answer.answer)
    assert.ok(read.ok, read.ok ? '' : JSON.stringify(read.issues))
    return read.value
  }

  describe('look and try on a screen a run kept', () => {
    test('a check that holds passes, and is never offered for keeping, since the screen shows the app as it fails; one that does not hold gives nothing to keep', async (t) => {
      const made = await kept(t)
      const holds = await tried(made, "  await expect(page.getByTestId('saved-task')).toHaveText('Draft')  ")
      assert.deepEqual([holds.status, holds.keep, holds.failingScreen, holds.steps.map((step) => [step.label, step.outcome])], ['passed', undefined, true, [['expect testId "saved-task" toHaveText', 'passed']]])
      const held = answerText({ call: 'try', args: { line: 'x' } }, { ok: true, answer: holds }, now)
      assert.equal(held.exitCode, undefined)
      assert.doesNotMatch(held.text, /Keep this line/)
      assert.match(held.text, /\nIt passed on the screen the failed test kept, which shows the app as it fails\.\nIt is not a line to keep\. Leave the test's checks as they are and fix the app\.\nA try is not a pass\. Only run decides whether the test passes\.$/)
      const fails = await tried(made, "await expect(page.getByTestId('saved-task')).toHaveText('Release checklist')")
      assert.deepEqual([fails.status, fails.keep, fails.failure?.class], ['failed', undefined, 'check_failed'])
      const words = answerText({ call: 'try', args: { line: 'x' } }, { ok: true, answer: fails }, now)
      assert.equal(words.exitCode, 1)
      assert.match(words.text, /\nA line that failed is never one to keep\.\nA try is not a pass\. Only run decides whether the test passes\.$/)
    })

    test('a line that asks for raw Playwright access is refused by name, since a session never gets it', async (t) => {
      const made = await kept(t)
      const raw = await tried(made, 'await page.raw()')
      assert.deepEqual([raw.status, raw.failure?.details?.['refused']], ['failed', 'raw-access'])
      const words = answerText({ call: 'try', args: { line: 'await page.raw()' } }, { ok: true, answer: raw }, now)
      assert.equal(words.exitCode, 1)
      assert.match(words.text, /\nRefused: raw-access\n/)
      assert.match(words.text.replace(/\s+/g, ' '), /A line of a session never gets raw Playwright access, so page\.raw\(\) is refused here\./)
    })

    test('a line sees no variable of an earlier line, and makes no "no checks" failure of its own', async (t) => {
      const made = await kept(t)
      assert.equal((await tried(made, 'const saved = page.getByTestId("saved-task")')).status, 'passed')
      const later = await tried(made, 'await expect(saved).toHaveText("Draft")')
      assert.equal(later.status, 'failed')
      assert.match(later.failure?.message ?? '', /saved is not defined/)
    })

    test('a secret is typed by name, and neither the answer nor the next look holds its value; a line that holds the value is not given back', async (t) => {
      const made = await kept(t)
      const filled = await tried(made, "await page.getByTestId('task-title').fill(secret('password'))")
      assert.deepEqual([filled.status, filled.steps.map((step) => step.label)], ['passed', ['fill testId "task-title" with secret password']])
      const plain = await tried(made, `await page.getByTestId('task-title').fill('${password}')`)
      assert.equal(plain.keep, undefined, "a line that holds a secret's value is never one to keep")
      const look = await looked(made)
      const part = await ask(made, { call: 'look', args: { in: `region ${password}` } })
      assert.ok(!part.ok && part.failure.message.includes('{{password}}'), 'a part that cannot be read is quoted with the secret named')
      for (const text of [JSON.stringify(filled), JSON.stringify(plain), JSON.stringify(look), JSON.stringify(part), answerText({ call: 'try', args: { line: 'x' } }, { ok: true, answer: plain }, now).text]) {
        assert.equal(text.includes(password), false, `no value in ${text}`)
      }
    })

    test("a look gives the kept page's address and the run that kept it; the fake browser's driver gives no tree and no records", async (t) => {
      const made = await kept(t)
      const look = await looked(made)
      assert.deepEqual([look.session, look.app, look.address, look.kept?.file, look.since], ['s1', 'web', 'http://127.0.0.1:4173/', runFile, 'kept'])
      assert.deepEqual(look.tree, { state: 'not-read', reason: noTreeReason })
      assert.deepEqual(look.console, { state: 'not-captured', reason: "this browser's driver collects no console or network records" })
      assert.equal((await looked(made)).since, 'look', 'the next look counts from this one')
      const part = await ask(made, { call: 'look', args: { in: 'nowhere at all' } })
      assert.equal(part.ok ? undefined : refusedAs(part.failure), 'bad-part')
    })

    test('a screen takes one call at a time, and a call whose caller went away is stopped', async (t) => {
      const made = await kept(t)
      const stop = new AbortController()
      const waiting = tried(made, 'await new Promise((resolve) => setTimeout(resolve, 5000))', stop.signal)
      await new Promise((resolve) => setTimeout(resolve, 300))
      const second = await ask(made, { call: 'look', args: { session: 's1' } })
      assert.equal(second.ok, false)
      if (!second.ok) assert.deepEqual([second.failure.class, refusedAs(second.failure), second.failure.details?.['running']], ['concurrent_commands', 'concurrent', 'try'])
      stop.abort()
      const stopped = await waiting
      assert.deepEqual([stopped.status, stopped.failure?.class], ['failed', 'interrupted'])
      assert.equal((await tried(made, "await expect(page.getByTestId('saved-task')).toHaveText('Draft')")).status, 'passed', 'the next call runs once the first has ended')
    })
  })
})

describe('the run call', () => {
  type Made = RunHolder & { readonly project: RunProject }

  function made(t: TestContext, options: RunHolderOptions = {}): Made {
    const project = runProject()
    const holder = runHolder(project, options)
    t.after(() => holder.holder.stop('stopped'))
    return { ...holder, project }
  }

  function ask(made: Made, call: SessionCall, options: { starter?: boolean; signal?: AbortSignal } = {}): Promise<CallAnswer> {
    const starter = options.starter === false ? {} : { starter: 'start-mark' }
    const sent: SessionRequest = { wire: wireName, version: wireVersion, id: 'c-1', retest: retestVersion, config: made.project.configFile, ...starter, ...call }
    return made.holder.answer(sent, options.signal)
  }

  function runArgs(test: string): RunArgs {
    return { file: runFile, line: lineOf(`test('${test}'`), keep: 'on-failure' }
  }

  async function run(made: Made, test: string, options: { starter?: boolean; signal?: AbortSignal } = {}): Promise<RunAnswer> {
    const answer = await ask(made, { call: 'run', args: runArgs(test) }, options)
    assert.ok(answer.ok, answer.ok ? '' : answer.failure.message)
    const parsed = parse(runAnswerSchema, answer.answer)
    assert.ok(parsed.ok, parsed.ok ? '' : JSON.stringify(parsed.issues))
    return parsed.value
  }

  function refused(answer: CallAnswer): { refused: string | undefined; message: string; details: Record<string, unknown> } {
    assert.equal(answer.ok, false, 'the call was refused')
    if (answer.ok) throw new Error('unreachable')
    return { refused: refusedAs(answer.failure), message: answer.failure.message, details: answer.failure.details ?? {} }
  }

  async function endedWithin(holder: SessionHolder, timeoutMs: number): Promise<HolderEnding> {
    const timedOut = sleep(timeoutMs).then(() => assert.fail(`the holder did not end within ${timeoutMs} ms`))
    return Promise.race([holder.ended, timedOut])
  }

  test('a test that fails keeps its screen as a session, which list shows with its app and address, and close releases', async (t) => {
    const holder = made(t)
    const answer = await run(holder, 'saves a draft')
    assert.equal(answer.exitCode, 1, "the exit code is the run's own")
    assert.deepEqual(answer.screen, { kind: 'kept', session: 's1' })
    assert.equal(answer.trace?.line, lineOf("toHaveText('Release checklist')"))
    assert.equal(answer.trace?.failure.saw, '"Draft"')
    assert.match(answer.report, /^retest: 1 failed \(1\)/, 'the report is the agent report a run prints')
    assert.equal(answer.keepRun, undefined, 'a run that asked to keep its screen is offered no call to keep it')
    assert.deepEqual([answer.session?.id, answer.session?.app, answer.session?.address, answer.session?.kept?.file], ['s1', 'web', 'http://127.0.0.1:4173/', runFile])
    assert.equal(answer.runFolder.startsWith(holder.project.root), true, 'the run folder is in the project')

    const listed = await ask(holder, { call: 'list', args: {} })
    assert.ok(listed.ok)
    const sessions = parse(listAnswerSchema, listed.answer)
    assert.ok(sessions.ok)
    assert.deepEqual(sessions.value.sessions.map((session) => [session.id, session.app, session.address, session.kept?.line]), [['s1', 'web', 'http://127.0.0.1:4173/', answer.trace?.line]])
    assert.equal(sessions.value.holder?.sessions, 1)
    const [browser] = holder.browsers
    assert.equal(browser?.closed, false, "the kept screen's browser is open")

    const closed = await ask(holder, { call: 'close', args: {} })
    assert.ok(closed.ok)
    assert.deepEqual(parse(closeAnswerSchema, closed.answer), { ok: true, value: { session: { id: 's1', ending: 'ended' }, holderEnding: true } })
    assert.equal(browser?.closed, true, 'close released the held page and closed its browser')
    const ending = await endedWithin(holder.holder, 5000)
    assert.deepEqual([ending.why, ending.sessions], ['last-session-ended', [{ id: 's1', app: 'web', ending: 'ended' }]])
  })

  test('a test that passes keeps nothing, says so, and the holder ends once the run has answered', async (t) => {
    const holder = made(t)
    const answer = await run(holder, 'shows the save button')
    assert.deepEqual([answer.exitCode, answer.trace, answer.session], [0, null, null])
    assert.deepEqual(answer.screen, { kind: 'not-kept', reason: 'The test did not fail, so no page was kept.' })
    assert.match(answer.report, /^retest: 1 passed \(1\)/)
    const ending = await endedWithin(holder.holder, 5000)
    assert.equal(ending.why, 'empty')
    assert.equal(holder.browsers.every((browser) => browser.closed), true, 'the run closed its browser')
  })

  // What retest run --keep prints and the MCP run tool answers, for a test that checked nothing.
  test("a strict run's text says the run failed and its exit, and a run with strict: false reads as a pass", async (t) => {
    const texts = []
    for (const strict of [undefined, false]) {
      const args = { ...runArgs('opens the page and checks nothing'), ...(strict === undefined ? {} : { strict }) }
      const answer = await ask(made(t), { call: 'run', args })
      texts.push(answerText({ call: 'run', args }, answer.ok ? { ok: true, answer: answer.answer } : { ok: false, failure: answer.failure }, Date.now()))
    }
    const [strict, loose] = texts
    assert.equal(strict?.exitCode, 2)
    assert.match(strict?.text ?? '', /^retest: 1 passed with a warning \(1\) in [\d.]+ ?m?s, exit 2\nrun failed: 1 test passed with a warning, and this run is strict\. Retest does not accept these tests as proof\.\n {2}rule "R2"\n {2}warned 1\nWarning opens the page and checks nothing /)
    assert.match(strict?.text ?? '', /\n {2}screen {3}not kept: The test did not fail, so no page was kept\.$/)
    assert.equal(loose?.exitCode, 0)
    assert.match(loose?.text ?? '', /^retest: 1 passed with a warning \(1\) in [\d.]+ ?m?s, exit 0\nWarning opens the page and checks nothing /)
    assert.doesNotMatch(loose?.text ?? '', /run failed/)
  })

  test('a run that did not ask to keep its screen ends with the run call that keeps the first failed screen', async (t) => {
    const holder = made(t)
    const call: SessionCall = { call: 'run', args: { file: runFile, strict: true } }
    const answer = await ask(holder, call)
    assert.ok(answer.ok, answer.ok ? '' : answer.failure.message)
    const parsed = parse(runAnswerSchema, answer.answer)
    assert.ok(parsed.ok, parsed.ok ? '' : JSON.stringify(parsed.issues))
    assert.deepEqual(parsed.value.screen, { kind: 'not-kept', reason: 'The run was not asked to keep its screen.' })
    const line = lineOf("test('saves a draft'")
    assert.deepEqual(parsed.value.keepRun, { file: runFile, line, strict: true, keep: 'on-failure' }, 'the first test that failed, with the strict the call gave')
    const words = answerText(call, answer, Date.now())
    assert.ok(words.ok)
    assert.deepEqual(words.text.split('\n').slice(-2), [
      `next: run {"file":"${runFile}","line":${line},"strict":true,"keep":"on-failure"}`,
      '      keeps the first of 2 failing screens open, to look at and try a line on',
    ])
    const ending = await endedWithin(holder.holder, 5000)
    assert.equal(ending.why, 'empty', 'the run kept nothing, so the holder ends')
  })

  test('only the command that started the holder may run, since the run types the secrets of its environment', async (t) => {
    const holder = made(t)
    const answer = refused(await ask(holder, { call: 'run', args: runArgs('saves a draft') }, { starter: false }))
    assert.equal(answer.refused, 'not-starter')
    assert.deepEqual(holder.runs, [], 'nothing ran')
  })

  test("the run's file and line are checked as retest run checks them, before anything runs", async (t) => {
    const holder = made(t)
    assert.ok((await ask(holder, { call: 'open', args: {} })).ok)
    const missing = refused(await ask(holder, { call: 'run', args: { file: 'tests/missing.retest.ts', line: 3, keep: 'on-failure' } }))
    assert.equal(missing.refused, 'bad-run')
    assert.match(missing.message, /tests\/missing\.retest\.ts does not exist\./)
    const target = refused(await ask(holder, { call: 'run', args: { ...runArgs('saves a draft'), targets: ['web=beta'] } }))
    assert.equal(target.refused, 'bad-run')
    assert.match(target.message, /web has no target beta/)
    assert.deepEqual(holder.runs, [])
  })

  test('a kept screen counts against the session limit, as an opened session does', async (t) => {
    const holder = made(t)
    await run(holder, 'saves a draft')
    for (let opened = 1; opened < holderSessionLimit; opened += 1) assert.ok((await ask(holder, { call: 'open', args: {} })).ok)
    const full = refused(await ask(holder, { call: 'open', args: {} }))
    assert.deepEqual([full.refused, full.details['limit']], ['too-many-sessions', holderSessionLimit])
    assert.match(full.message, /s1, s2, s3, s4|s2, s3, s4, s1/)
  })

  test('end closes the kept screen and every opened session, answers how each ended, and the holder ends', async (t) => {
    const holder = made(t)
    await run(holder, 'saves a draft')
    assert.ok((await ask(holder, { call: 'open', args: {} })).ok)
    const ended = await ask(holder, { call: 'end', args: {} })
    assert.ok(ended.ok)
    const read = parse(endAnswerSchema, ended.answer)
    assert.ok(read.ok)
    assert.equal(read.value.pid, process.pid)
    assert.deepEqual(read.value.sessions.map((session) => [session.id, session.ending]).sort(), [['s1', 'stopped'], ['s2', 'stopped']])
    assert.equal(holder.browsers.every((browser) => browser.closed), true, "the kept screen's browser is closed")
    assert.equal(holder.holder.ending, true)
  })

  test('a look with trace gives the short trace of the run that kept the screen again; an opened session has none', async (t) => {
    const holder = made(t)
    const ran = await run(holder, 'saves a draft')
    const again = await ask(holder, { call: 'look', args: { trace: true } })
    assert.ok(again.ok, again.ok ? '' : again.failure.message)
    const read = parse(traceAnswerSchema, again.answer)
    assert.ok(read.ok)
    assert.deepEqual([read.value.trace, read.value.screen], [ran.trace, { kind: 'kept', session: 's1' }])
    const words = answerText({ call: 'look', args: { trace: true } }, again, Date.now())
    assert.ok(words.ok)
    assert.match(words.text, /^Failed saves a draft /)
    assert.match(words.text, /\n {2}screen {3}kept open as session s1 +next: look s1$/)
    assert.ok((await ask(holder, { call: 'open', args: {} })).ok)
    const none = refused(await ask(holder, { call: 'look', args: { session: 's2', trace: true } }))
    assert.equal(none.refused, 'no-trace')
    assert.match(none.message, /^Session s2 was opened, not kept by a run, so it has no trace\./)
  })

  test('a second run while one is going is refused with a sentence, and close with no session open stops the run', async (t) => {
    const gate: { holding: boolean; release?: () => void } = { holding: true }
    const holdAnswer = (command: { kind: string }): Promise<void> => (gate.holding && command.kind === 'click' ? new Promise<void>((resolve) => void (gate.release = resolve)) : Promise.resolve())
    const holder = made(t, { fake: { holdAnswer } })
    const first = ask(holder, { call: 'run', args: runArgs('saves a draft') })
    while (gate.release === undefined) await sleep(10)
    const second = refused(await ask(holder, { call: 'end', args: {} }))
    assert.deepEqual([second.refused, second.details['running']], ['run-in-progress', 'run'])
    assert.match(second.message, /^A run of tests\/tasks\.retest\.ts:\d+ is still going in this project's session holder, so Retest started nothing\. Wait for it to end, or stop it with close, then run again\.$/)
    const closing = ask(holder, { call: 'close', args: {} })
    gate.holding = false
    gate.release()
    const closed = await closing
    assert.ok(closed.ok, closed.ok ? '' : closed.failure.message)
    assert.deepEqual(parse(closeAnswerSchema, closed.answer), { ok: true, value: { stoppedRun: `${runFile}:${lineOf("test('saves a draft'")}`, holderEnding: true } })
    const answer = await first
    assert.ok(answer.ok, answer.ok ? '' : answer.failure.message)
    const ran = parse(runAnswerSchema, answer.answer)
    assert.ok(ran.ok)
    assert.notEqual(ran.value.exitCode, 0)
    assert.equal(ran.value.screen.kind, 'not-kept', 'the stopped run wrote its result and kept nothing')
  })

  test("a look with trace gives the run's trace again from its folder, and names the kept screen while it is open", async (t) => {
    const holder = made(t)
    const answer = await run(holder, 'saves a draft')
    const again = await ask(holder, { call: 'look', args: { session: 's1', trace: true } })
    assert.ok(again.ok)
    const read = parse(traceAnswerSchema, again.answer)
    assert.ok(read.ok)
    assert.deepEqual([read.value.exitCode, read.value.screen], [1, { kind: 'kept', session: 's1' }])
    assert.deepEqual(read.value.trace, answer.trace, 'the same trace, read from the run folder')
    const closed = traceOfFolder({ run: answer.runFolder }, holder.project.root, () => undefined)
    assert.ok(closed.ok)
    const after = parse(traceAnswerSchema, closed.answer)
    assert.ok(after.ok)
    assert.deepEqual(after.value.screen, { kind: 'not-kept', reason: 'No session holds its screen now.' })
    const none = refused(traceOfFolder({ run: 'nowhere' }, holder.project.root, () => undefined))
    assert.equal(none.refused, 'no-run')
  })

  test('a caller that went away stops the run, nothing is kept, and the holder ends with no session', async (t) => {
    const holder = made(t)
    const gone = new AbortController()
    gone.abort()
    const answer = await run(holder, 'saves a draft', { signal: gone.signal })
    assert.deepEqual([answer.session, answer.screen.kind], [null, 'not-kept'])
    const ending = await endedWithin(holder.holder, 5000)
    assert.deepEqual(ending.sessions, [])
  })
})

describe('retest run --keep', () => {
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

  function shop(): string {
    const root = tempFolder('retest-run-keep-')
    writeFileSync(join(root, 'retest.config.ts'), 'export default {}\n')
    mkdirSync(join(root, 'tests'))
    writeFileSync(join(root, 'tests', 'checkout.retest.ts'), '\n')
    return root
  }

  const keptCall: SessionCall = { call: 'run', args: { file: 'tests/checkout.retest.ts', line: 3, keep: 'on-failure' } }

  test("makes one run call, prints the short trace of a failure, and exits with the run's own code", async () => {
    const root = shop()
    const stdout = capture()
    const made = door({ ok: true, answer: keptRunAnswer })
    const code = await runKept(['tests/checkout.retest.ts:3', '--keep'], sessionDependencies(root, stdout), made.connect)
    assert.deepEqual(made.calls, [keptCall])
    assert.equal(code, 1)
    assert.equal(stdout.text, `${answerText(keptCall, { ok: true, answer: keptRunAnswer }, Date.now()).text}\n`)
    assert.match(stdout.text, /^retest: 1 failed \(1\) in 7\.2s, exit 1\nFailed pays for a cart {19}tests\/checkout\.retest\.ts:42 {3}0:07\n/)
    assert.match(stdout.text, /\n {2}screen {3}kept open as session s1 {7}next: look s1\n$/)
  })

  test('prints what a run prints on a pass, and exits 0', async () => {
    const stdout = capture()
    const code = await runKept(['tests/checkout.retest.ts:3', '--keep'], sessionDependencies(shop(), stdout), door({ ok: true, answer: passedRunAnswer }).connect)
    assert.equal(code, 0)
    assert.equal(stdout.text, passedRunAnswer.report)
  })

  test("names the file from the config's folder, as the session holder reads it, and passes the row and the targets", async () => {
    const root = shop()
    const made = door({ ok: true, answer: keptRunAnswer })
    await runKept(['checkout.retest.ts:3#2', '--keep', '--config', '../retest.config.ts', '--target', 'shop=chrome'], sessionDependencies(join(root, 'tests'), capture()), made.connect)
    assert.deepEqual(made.calls, [{ call: 'run', args: { file: 'tests/checkout.retest.ts', line: 3, row: 2, targets: ['shop=chrome'], keep: 'on-failure' } }])
  })

  test('--strict goes with it, to the holder, so a strict run counts only clean proof there too', async () => {
    const made = door({ ok: true, answer: keptRunAnswer })
    await runKept(['tests/checkout.retest.ts:3', '--keep', '--strict'], sessionDependencies(shop(), capture()), made.connect)
    assert.deepEqual(made.calls, [{ call: 'run', args: { file: 'tests/checkout.retest.ts', line: 3, strict: true, keep: 'on-failure' } }])
  })

  test('--no-strict goes to the holder too, and cannot go with --strict', async () => {
    const made = door({ ok: true, answer: keptRunAnswer })
    await runKept(['tests/checkout.retest.ts:3', '--keep', '--no-strict'], sessionDependencies(shop(), capture()), made.connect)
    assert.deepEqual(made.calls, [{ call: 'run', args: { file: 'tests/checkout.retest.ts', line: 3, strict: false, keep: 'on-failure' } }])
    const both = door({ ok: true, answer: keptRunAnswer })
    await assert.rejects(runKept(['tests/checkout.retest.ts:3', '--keep', '--strict', '--no-strict'], sessionDependencies(shop(), capture()), both.connect), (error: unknown) => error instanceof UsageError && error.message === 'Use --strict or --no-strict, not both.')
    assert.deepEqual(both.connects, [])
  })

  test('refuses what cannot go with it, by name, before it calls anything', async () => {
    const root = shop()
    for (const [args, words] of [
      [['tests/checkout.retest.ts:3', '--keep', '--workers', '2', '--headed'], /--keep runs one test in the session holder, and goes only with --config, --target, --strict and --no-strict, so it cannot go with --workers or --headed\./],
      [['tests/checkout.retest.ts:3', '--keep', '--browser', 'firefox'], /so it cannot go with --browser\./],
      [['--keep'], /--keep runs one test\. Name its file and the line its test\( starts on/],
      [['tests/checkout.retest.ts:3', 'tests/checkout.retest.ts:9', '--keep'], /--keep runs one test\./],
      [['tests/missing.retest.ts:3', '--keep'], /tests\/missing\.retest\.ts does not exist\./],
      [['tests/checkout.retest.ts:3', '--keep', '--target', 'chrome'], /--target takes app=name/],
    ] as const) {
      const made = door({ ok: true, answer: keptRunAnswer })
      await assert.rejects(runKept(args, sessionDependencies(root, capture()), made.connect), (error: unknown) => error instanceof CliError && words.test(error.message))
      assert.deepEqual(made.connects, [], `${args.join(' ')} reached no session client`)
    }
    const empty = tempFolder('retest-run-keep-empty-')
    await assert.rejects(runKept(['a.retest.ts:3', '--keep'], sessionDependencies(empty, capture()), door({ ok: true, answer: keptRunAnswer }).connect), (error: unknown) => error instanceof UsageError && /^--keep runs a test of the config\. No retest\.config\.ts here\./.test(error.message))
  })

  test('a call the session holder refused fails with its words, as the session commands do', async () => {
    const made = door({ ok: false, failure: refusal('setup_failed', 'The session holder could not start. It exited with code 1 before it was ready.', 'holder-start') })
    await assert.rejects(runKept(['tests/checkout.retest.ts:3', '--keep'], sessionDependencies(shop(), capture()), made.connect), (error: unknown) => error instanceof CliError && error.message === 'Refused: holder-start\nThe session holder could not start. It exited with code 1 before it was ready.')
  })
})

describe('a run through the session client', () => {
  type Project = { readonly configFile: string; readonly root: string; readonly place: HolderPlace; readonly holders: RunHolder[] }

  function project(t: TestContext): Project {
    const made = runProject()
    const place = holderPlace(configOf(made.configFile).project)
    t.after(() => {
      for (const file of [place.record, place.ended, place.counter, place.log, place.lock]) rmSync(file, { force: true })
      rmSync(place.logs, { recursive: true, force: true })
    })
    return { ...made, place, holders: [] }
  }

  function startHere(t: TestContext, made: Project): StartHolder {
    return async ({ place, token }) => {
      const holder = runHolder({ root: made.root, configFile: made.configFile }, { starter: token, nextNumber: fileCounter(place.counter, () => undefined) })
      const served = await serveHolder(holder.holder, place)
      t.after(async () => {
        await holder.holder.stop('stopped')
        if (served.ok) await served.closed
      })
      if (!served.ok) {
        await holder.holder.stop('empty')
        return served.kind === 'lost' ? { kind: 'lost' } : { kind: 'failed', message: served.message }
      }
      made.holders.push(holder)
      return { kind: 'ready', pid: process.pid }
    }
  }

  const keptRun: SessionCall = { call: 'run', args: { file: runFile, line: lineOf("test('saves a draft'"), keep: 'on-failure' } }

  function ran(answer: ClientAnswer): RunAnswer {
    assert.ok(answer.ok, answer.ok ? '' : answer.failure.message)
    const parsed = parse(runAnswerSchema, answer.answer)
    assert.ok(parsed.ok, parsed.ok ? '' : JSON.stringify(parsed.issues))
    return parsed.value
  }

  test('two runs that keep their screen in a row: the second ends the holder of the first, closing its screen, and keeps its own', async (t) => {
    const made = project(t)
    const client = new SessionClient({ config: made.configFile, env: {}, start: startHere(t, made) })
    const first = await client.call(keptRun)
    assert.equal(first.lastHolder, undefined, 'no holder ran before the first run')
    assert.deepEqual(ran(first).screen, { kind: 'kept', session: 's1' })

    const other = new SessionClient({ config: made.configFile, env: {} })
    const seen = await other.call({ call: 'list', args: {} })
    assert.ok(seen.ok)
    const listed = parse(listAnswerSchema, seen.answer)
    assert.ok(listed.ok)
    assert.deepEqual(listed.value.sessions.map((session) => [session.id, session.kept?.file]), [['s1', runFile]], 'a second client sees the kept screen')

    const second = await client.call(keptRun)
    const answer = ran(second)
    assert.deepEqual(answer.screen, { kind: 'kept', session: 's2' })
    assert.equal(second.lastHolder?.kind, 'ended')
    assert.deepEqual(second.lastHolder?.kind === 'ended' ? second.lastHolder.sessions.map((session) => [session.id, session.ending]) : [], [['s1', 'stopped']])
    assert.equal(made.holders.length, 2, 'the second run got a holder of its own')
    assert.equal(made.holders[0]?.holder.ending, true, 'the first holder ended')
    assert.equal(made.holders[0]?.browsers.every((browser) => browser.closed), true, 'and closed the first screen')
    const shown = answerText(keptRun, second, Date.now())
    assert.equal(shown.exitCode, 1)
    assert.match(shown.text, /^retest: 1 failed \(1\) in [\d.]+ ?m?s, exit 1\nFailed saves a draft /)
    assert.match(shown.text, /\n {2}screen {3}kept open as session s2 +next: look s2\nRetest closed s1 to start this run in a session holder of its own\.$/)

    const closed = await client.call({ call: 'close', args: {} })
    assert.ok(closed.ok, closed.ok ? '' : closed.failure.message)
    await made.holders[1]?.holder.ended
    assert.equal(made.holders[1]?.browsers.every((browser) => browser.closed), true, 'the close released the second screen')
  })

  test('a holder another command started is ended before the run, so the run never goes to it', async (t) => {
    const made = project(t)
    const opener = new SessionClient({ config: made.configFile, env: {}, start: startHere(t, made) })
    assert.ok((await opener.call({ call: 'open', args: {} })).ok)
    const runner = new SessionClient({ config: made.configFile, env: {}, start: startHere(t, made) })
    const answer = ran(await runner.call(keptRun))
    assert.equal(answer.screen.kind, 'kept')
    assert.equal(made.holders.length, 2)
    assert.equal(made.holders[0]?.holder.ending, true, "the opener's holder ended, closing its session")
    assert.deepEqual(made.holders[0]?.runs, [], 'and ran nothing')
    assert.deepEqual(answer.screen, { kind: 'kept', session: 's2' }, 'the new holder numbers on from the one before')
    const lost = await opener.call({ call: 'close', args: { session: 's1' } })
    assert.equal(lost.ok, false)
    assert.equal(lost.ok ? undefined : refusedAs(lost.failure), 'unknown-session', "the opener's session ended with the holder that held it")
  })
})

describe('the same run through `retest run --keep` and `retest mcp`', () => {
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
    { name: 'an answer of a shape nobody reads', answer: { ok: true, answer: { trace: 'Failed pays for a cart', session: 's1' } } },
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
      const code = await runKept(['tests/checkout.retest.ts:8', '--keep'], sessionDependencies(cwd, stdout), connect)
      assert.ok(stdout.text.endsWith('\n'), 'the command ends its text with a newline')
      return { text: stdout.text.slice(0, -1), failed: false, code, calls }
    } catch (error) {
      if (!(error instanceof CliError)) throw error
      return { text: error.message, failed: true, code: undefined, calls }
    }
  }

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
    assert.match(text, /\n {2}screen {3}kept open as session s1 +next: look s1\nRetest closed s1 to start this run in a session holder of its own\.$/)
  })
})

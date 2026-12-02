import type { TestContext } from 'node:test'
import type { CliDependencies } from '../../src/cli/command.ts'
import type { ConnectSession } from '../../src/cli/commands/session.ts'
import type { CallOptions, ClientAnswer } from '../../src/session/client.ts'
import type { CallAnswer, LookAnswer, SessionCall, SessionRequest, TryAnswer } from '../../src/session/wire.ts'
import type { RunHolderOptions, RunProject } from './session-run-fixtures.ts'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { describe, test } from 'node:test'
import { sessionCommandWith } from '../../src/cli/commands/session.ts'
import { CliError, UsageError } from '../../src/cli/errors.ts'
import { configFileName } from '../../src/config/load.ts'
import { parse } from '../../src/protocol/schema.ts'
import { answerText, shellLines } from '../../src/session/answer-text.ts'
import { noTreeReason, readPart } from '../../src/session/look.ts'
import { lookAnswerSchema, refusedAs, tryAnswerSchema, wireName, wireVersion } from '../../src/session/wire.ts'
import { retestVersion } from '../../src/version.ts'
import { tempFolder } from '../support/temp-folder.ts'
import { capture } from './reporters-fixtures.ts'
import { keptLook, keptLookText, noTreeLook, noTreeLookText, passedTry, passedTryText, refusedTry, refusedTryText } from './session-look-fixtures.ts'
import { lineOf, runFile, runHolder, runProject } from './session-run-fixtures.ts'

// The look and the try: their words, the same through both doors; how `retest session look` and `try` read their
// arguments; and the holder's look and try on a screen a run kept, its runs real runs of Retest's runner on the fake
// browser, and each line a real line in a test file's process of its own. tests/integration/door-sample-door.test.ts
// runs them on the lamp shop with real Chrome, and tests/integration/session-tree.test.ts reads a page's tree on the
// Playwright driver.

const now = Date.parse('2026-11-29T10:05:00.000Z')

describe('the words of a look and a try', () => {
  test('a look at a kept screen names its run, its page, the tree as Playwright writes it, and what came since', () => {
    const shown = answerText({ call: 'look', args: {} }, { ok: true, answer: keptLook }, now)
    assert.deepEqual(shown, { ok: true, text: keptLookText.join('\n') })
  })

  test("a look on a page whose driver reads no tree says so, and gives the records", () => {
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

// A session command run against a fake client: `files` are written to its folder, and `input` is its standard input.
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
  const code = await sessionCommandWith(connect, () => Readable.from([given.input ?? ''])).run(args, dependencies(cwd, stdout))
  return { code, stdout: stdout.text, calls, signals }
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
    env: {},
    cwd,
    signal: new AbortController().signal,
  }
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
    // What a shell leaves of '$TOKEN' inside double quotes: an empty string.
    const emptied = "await page.getByLabel('Token').fill('')"
    const failed = await command(['try', 's1', emptied], { ok: true, answer: refusedTry })
    const said = shellLines({ call: 'try', args: { session: 's1', line: emptied } }, { ok: true, answer: refusedTry })
    assert.equal(said.join(' '), shell)
    assert.deepEqual([failed.code, failed.stdout], [1, `${[...refusedTryText, ...said].join('\n')}\n`])
    // A line that did not parse, as the loader says it.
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

// A config of one app, web, on the fake browser, with one secret, `password`, read from TEST_PASSWORD.
const secretConfig = `import { chromium, defineConfig, env } from '@rehearsal-labs/retest'
export default defineConfig({
  apps: { web: chromium({ baseUrl: 'http://127.0.0.1:4173' }) },
  secrets: { password: env('TEST_PASSWORD') },
  timeouts: { action: 500, navigation: 1000, assertion: 300, test: 8000, cleanup: 1000 },
})
`

const password = 'correct-horse-battery'

type Kept = { readonly holder: ReturnType<typeof runHolder>['holder']; readonly project: RunProject }

// A holder whose run of the test that fails at its check kept the screen as s1.
async function kept(t: TestContext, options: RunHolderOptions = {}): Promise<Kept> {
  const project = runProject({ [configFileName]: secretConfig })
  const { holder } = runHolder(project, { env: { TEST_PASSWORD: password }, ...options })
  t.after(() => holder.stop('stopped'))
  const made = { holder, project }
  const ran = await ask(made, { call: 'run', args: { file: runFile, line: lineOf("test('saves a draft'"), keep: 'on-failure' } })
  assert.ok(ran.ok, ran.ok ? '' : ran.failure.message)
  return made
}

function ask(made: Kept, call: SessionCall, signal?: AbortSignal): Promise<CallAnswer> {
  const sent: SessionRequest = { wire: wireName, version: wireVersion, id: 'c-1', retest: retestVersion, config: made.project.configFile, starter: 'start-mark', ...call }
  return made.holder.answer(sent, signal)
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
    assert.equal(plain.keep, undefined, 'a line that holds a secret\'s value is never one to keep')
    const look = await looked(made)
    for (const text of [JSON.stringify(filled), JSON.stringify(plain), JSON.stringify(look), answerText({ call: 'try', args: { line: 'x' } }, { ok: true, answer: plain }, now).text]) {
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

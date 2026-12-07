import type { Judgment, Summary } from '../../fixtures/evaluation-corpus/runner/score.ts'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { readCorpus } from '../../fixtures/evaluation-corpus/runner/cases.ts'
import { formatSessionId } from '../../src/protocol/evidence.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { openApp, servePages } from './browser-harness.ts'
import { budgets, childLog, configSource, eventsOf, filesHolding, resultOf, runCli, runProject, scratchFolder, testNamed, textHolds, writeProject } from './cli-harness.ts'

// Part 1: AI checks through a real `retest run` against real Chrome screenshots and text.

const fakeJudge = fileURLToPath(new URL('../support/fake-evaluator.ts', import.meta.url))
const key = 'sk-e2e-judge-7c2d5a91'

const judgedSuite = `import { expect, test } from '@rehearsal-labs/retest'

async function save(page) {
  await page.goto('/')
  await page.getByTestId('task-title').fill('Release checklist')
  await page.getByTestId('save-task').click()
  await expect(page.getByTestId('saved-task')).toHaveText('Release checklist')
}

test('screenshot pass', async ({ page }) => {
  await save(page)
  await test.evaluate({ requirement: { pass: { kind: 'state', requirement: 'The page shows the saved task.' } }, evidence: { capture: 'screenshot' } })
})

test('screenshot fail', async ({ page }) => {
  await save(page)
  await test.evaluate({ requirement: { fail: { kind: 'state', requirement: 'The page shows the saved task.' } }, evidence: { app: 'web', capture: 'screenshot' } })
})

test('caught', async ({ page }) => {
  await save(page)
  try {
    await test.evaluate({ requirement: { fail: 'The page shows the saved task.' }, evidence: { capture: 'screenshot' } })
  } catch {
    // Swallowed on purpose: the parent's record still fails the test.
  }
})

test('undecided', async ({ page }) => {
  await save(page)
  await test.evaluate({ requirement: { inconclusive: 'The page shows the saved task.' }, evidence: { capture: 'screenshot' } })
})

test('advisory warning', async ({ page }) => {
  await save(page)
  await test.evaluate({ requirement: { fail: 'The page is in dark mode.' }, evidence: { capture: 'screenshot' }, mode: 'advisory' })
})

test('text and the credential variable', async () => {
  console.log(\`the judge's variable in the test process is \${process.env.RETEST_E2E_JUDGE_KEY === undefined ? 'absent' : 'present'}\`)
  await test.evaluate({ requirement: { 'echo-secret': 'The reply is polite.' }, evidence: { text: 'Thank you for your order.' } })
})
`

function at(value: unknown, path: readonly (string | number)[]): unknown {
  let current: unknown = value
  for (const step of path) {
    if (typeof current !== 'object' || current === null) return undefined
    current = Reflect.get(current, step)
  }
  return current
}

test('AI checks run in the parent against real screenshots, and decide the exit code', async (t) => {
  const app = await openApp(t)
  const log = join(await scratchFolder(t, 'retest-judge-'), 'fake.jsonl')
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{
  apps: { web: chrome({ baseUrl: ${JSON.stringify(app.url)} }) },
  evaluation: {
    judges: { fake: { adapter: ${JSON.stringify(fakeJudge)}, credentials: { apiKey: env('RETEST_E2E_JUDGE_KEY') }, options: { log: ${JSON.stringify(log)} }, accepts: ['text', 'images'] } },
    timeoutMs: 10000,
  },
}`),
    'tests/judged.retest.ts': judgedSuite,
  })
  const run = await runProject(t, root, { env: { RETEST_E2E_JUDGE_KEY: key }, timeouts: budgets({ test: 30_000 }) })

  assert.equal(run.exit.code, 1, `${run.stdout}\n${run.stderr}`)
  const outcome = (name: string): [string, string | undefined] => {
    const found = testNamed(run, name)
    return [found.status, found.failure?.class]
  }
  assert.deepEqual(
    ['screenshot pass', 'screenshot fail', 'caught', 'undecided', 'advisory warning', 'text and the credential variable'].map(outcome),
    [['passed', undefined], ['failed', 'evaluation_failed'], ['failed', 'evaluation_failed'], ['inconclusive', 'evaluation_inconclusive'], ['passed', undefined], ['passed', undefined]],
  )
  assert.deepEqual([testNamed(run, 'text and the credential variable').warning?.rule, testNamed(run, 'text and the credential variable').warning?.reason], ['R2', 'page_not_checked'])
  assert.equal(testNamed(run, 'advisory warning').warning, undefined, 'an advisory AI check keeps its warning in its own record')

  const passed = testNamed(run, 'screenshot pass')
  const [evaluation] = passed.evaluations ?? []
  assert.equal(evaluation?.criteria[0]?.kind, 'state')
  const [shot] = evaluation?.evidence ?? []
  assert.ok(shot !== undefined && shot.path !== undefined && shot.kind === 'screenshot')
  assert.equal(shot.sessionId, formatSessionId(passed.attemptId, 'web'))
  assert.equal(shot.attemptId, passed.attemptId)
  const bytes = readFileSync(join(run.output, shot.path))
  assert.equal(createHash('sha256').update(bytes).digest('hex'), shot.sha256)
  assert.ok((shot.width ?? 0) > 100 && (shot.height ?? 0) > 100, `a real capture: ${shot.width}x${shot.height}`)

  const entries: unknown[] = readFileSync(log, 'utf8').split('\n').filter((line) => line !== '').map((line): unknown => JSON.parse(line))
  const calls = entries.flatMap((entry) => at(entry, ['call']) ?? [])
  const setups = entries.flatMap((entry) => at(entry, ['setup']) ?? [])
  assert.equal(setups.length, 1, 'the judge is made once, in the process that runs Retest')
  assert.equal(at(setups[0], ['credentials', 'apiKey']), key)
  assert.equal(at(calls[0], ['criteria', 0, 'kind']), 'state', 'the declared snapshot kind reaches the judge through the CLI protocol')
  const image = (field: string): unknown => at(calls[0], ['evidence', 0, field])
  assert.deepEqual(['kind', 'app', 'width', 'height', 'bytes'].map(image), ['image', 'web', shot.width, shot.height, bytes.byteLength])
  for (const call of calls) assert.deepEqual(at(call, ['functions']), [], 'the judge receives no function')

  assert.match(childLog(run, 'tests/judged.retest.ts'), /the judge's variable in the test process is absent/)
  assert.deepEqual(filesHolding(run.output, key), [], 'no file in the run folder holds the credential')
  assert.ok(!textHolds(run.stdout, key) && !textHolds(run.stderr, key))
  const echoed = testNamed(run, 'text and the credential variable').evaluations?.[0]
  assert.match(echoed?.justification ?? '', /\{\{fake\.apiKey\}\}/)

  const warned = testNamed(run, 'advisory warning').evaluations?.[0]
  assert.deepEqual([warned?.mode, warned?.verdict, warned?.failure], ['advisory', 'fail', undefined])
  assert.match(warned?.warning ?? '', /^The advisory AI check evaluation-1 failed/)
  assert.equal(eventsOf(run.events, 'evaluation.finished').length, 6)
  assert.deepEqual(resultOf(run).counts, { passed: 3, failed: 2, error: 0, notRun: 0, inconclusive: 1 })

  const shown = await runCli(t, ['inspect', run.output, '--test', testNamed(run, 'screenshot fail').testId], { cwd: root })
  assert.equal(shown.exit.code, 0, shown.stderr)
  assert.match(shown.stdout, /✗ AI check evaluation-1 failed, required, judge fake \(fake scripted-1-2026\)/)
  assert.match(shown.stdout, /kind state/, 'inspect names the declared criterion kind')
  assert.match(shown.stdout, /evidence e1 screenshot of web \d+x\d+ .*\.png/)
  const evidencePath = /evidence e1 screenshot of web \d+x\d+ (\S+\.png)/.exec(shown.stdout)?.[1]
  assert.ok(evidencePath !== undefined && existsSync(evidencePath), 'inspect names the screenshot the judge saw')
})

// Part 2: CLI handovers — non-recording secret screenshot refusal and frozen bounded diagnostics views.

test('non-recording CLI screenshot check refuses pixels after secret fill, and diagnostics handover freezes current bounded records', async (t) => {
  const app = await servePages(t, {
    '/secret': '<!doctype html><title>Secret entry</title><input data-testid="entry"><p data-testid="ready">Ready</p>',
    '/': '<!doctype html><title>Diagnostics</title><p data-testid="ready">Ready</p><script>console.log("closeout diagnostic marker")</script>',
    '/later': '<!doctype html><title>Later diagnostics</title><p data-testid="ready">Later</p><script>console.log("closeout later marker")</script>',
  })
  const logs = await scratchFolder(t)
  const imageLog = join(logs, 'judge-images.jsonl')
  const textLog = join(logs, 'judge-text.jsonl')
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{
      apps: { web: chrome({ baseUrl: ${JSON.stringify(app.url)} }) },
      secrets: { password: env('RETEST_CLOSEOUT_PASSWORD') },
      evaluation: {
        judges: {
          fakeImages: { adapter: ${JSON.stringify(fakeJudge)}, options: { log: ${JSON.stringify(imageLog)} }, accepts: ['images'] },
          fakeText: { adapter: ${JSON.stringify(fakeJudge)}, options: { log: ${JSON.stringify(textLog)} }, accepts: ['text'] },
        },
      },
    }`),
    'tests/handovers.retest.ts': `import { expect, secret, test } from '@rehearsal-labs/retest'
      test('secret screenshot', async ({ page }) => {
        await page.goto('/secret')
        await page.getByTestId('entry').fill(secret('password'))
        await test.evaluate({ judge: 'fakeImages', requirement: { pass: 'The page shows a ready state.' }, evidence: { capture: 'screenshot' } })
      })
      test('diagnostics selected', async ({ page }) => {
        await page.goto('/')
        await expect(page.getByTestId('ready')).toHaveText('Ready')
        await test.evaluate({ judge: 'fakeText', requirement: { pass: 'The console contains the diagnostic marker.' }, evidence: { diagnostics: 'console' } })
        await page.goto('/later')
        await expect(page.getByTestId('ready')).toHaveText('Later')
        await test.evaluate({ judge: 'fakeText', requirement: { pass: 'The console contains the later marker.' }, evidence: { diagnostics: 'console' } })
      })`,
  })
  const secretValue = randomUUID()
  const run = await runProject(t, root, {
    args: ['--workers', '1'],
    env: { RETEST_CLOSEOUT_PASSWORD: secretValue },
    timeouts: budgets({ test: 30_000, action: defaultTimeouts.action }),
  })
  assert.equal(run.exit.code, 2, `${run.stdout}\n${run.stderr}`)

  // Secret screenshot refusal without recording.
  const secretResult = testNamed(run, 'secret screenshot')
  const secretEval = secretResult.evaluations?.[0]
  assert.equal(secretEval?.verdict, 'error')
  assert.match(secretEval?.failure?.message ?? '', /withheld|secret/i)
  assert.equal(secretEval?.evidence[0]?.path, undefined, 'no evaluation screenshot is saved')
  assert.deepEqual(secretResult.evidence, [], 'no failure screenshot is saved during withholding')
  assert.equal(eventsOf(run.events, 'capture.withheld').length, 1)
  assert.equal(eventsOf(run.events, 'recording.started').length, 0, 'recording remains off')
  const imageCalls = existsSync(imageLog) ? readFileSync(imageLog, 'utf8').split('\n').filter((line) => line.includes('"call"')) : []
  assert.equal(imageCalls.length, 0, 'no pixels reach the judge')
  assert.deepEqual(filesHolding(run.output, secretValue), [], 'the secret reaches no text artifact')

  // Diagnostics handover freezes current bounded records without ending collection.
  const diagResult = testNamed(run, 'diagnostics selected')
  assert.equal(diagResult.status, 'passed', diagResult.failure?.message)
  const firstEval = diagResult.evaluations?.[0]
  assert.equal(firstEval?.verdict, 'pass')
  const evidence = firstEval?.evidence[0]
  assert.ok(evidence?.kind === 'diagnostics' && evidence.path !== undefined)
  assert.deepEqual([evidence.testId, evidence.attemptId, evidence.app, evidence.sessionId], [diagResult.testId, diagResult.attemptId, 'web', `${diagResult.attemptId}:web`])
  assert.equal(evidence.console?.state, 'complete')
  assert.ok((evidence.records?.length ?? 0) > 0)
  const saved = readFileSync(join(run.output, evidence.path), 'utf8')
  assert.match(saved, /closeout diagnostic marker/)
  assert.match(readFileSync(textLog, 'utf8'), /closeout diagnostic marker/, 'the judge receives the stored current records')
  assert.equal(diagResult.evaluations?.length, 2)
  assert.doesNotMatch(saved, /closeout later marker/, 'the first snapshot stays frozen before later navigation')
  const later = diagResult.evaluations?.[1]
  assert.equal(later?.verdict, 'pass')
  const laterEvidence = later?.evidence[0]
  assert.ok(laterEvidence?.kind === 'diagnostics' && laterEvidence.path !== undefined)
  assert.deepEqual([laterEvidence.testId, laterEvidence.attemptId, laterEvidence.app, laterEvidence.sessionId], [diagResult.testId, diagResult.attemptId, 'web', `${diagResult.attemptId}:web`])
  assert.match(readFileSync(join(run.output, laterEvidence.path), 'utf8'), /closeout later marker/, 'a later snapshot sees collection continue after the first check')
  assert.match(readFileSync(textLog, 'utf8'), /closeout later marker/)
  assert.equal(diagResult.diagnostics?.[0]?.console.state, 'complete', 'taking a view does not finish collection')
})

// Part 3: The evaluation corpus runner proven offline against the four fake judges in parallel.

const runExec = promisify(execFile)
const repoRoot = resolve(import.meta.dirname, '..', '..')
const corpusConfig = join(repoRoot, 'fixtures', 'evaluation-corpus', 'judges', 'retest.config.ts')
const corpus = readCorpus()
const labels = new Map(corpus.cases.map((each) => [each.id, each.label]))
const corpusScratch = mkdtempSync(join(tmpdir(), 'retest-corpus-test-'))
after(() => rmSync(corpusScratch, { recursive: true, force: true }))

type Ran = { exitCode: number; stdout: string; summary: Summary; judgments: Judgment[] }

async function runJudge(judge: string): Promise<Ran> {
  const out = join(corpusScratch, judge)
  const command = [process.execPath, ['--conditions=retest-source', join(repoRoot, 'scripts', 'run-evaluation-corpus.ts'), '--config', corpusConfig, '--judge', judge, '--out', out]] as const
  let exitCode = 0
  let stdout = ''
  try {
    stdout = (await runExec(command[0], command[1], { cwd: repoRoot, timeout: 300_000, maxBuffer: 16 * 1024 * 1024 })).stdout
  } catch (error) {
    if (typeof error !== 'object' || error === null || !('code' in error) || typeof error.code !== 'number') throw error
    exitCode = error.code
    stdout = 'stdout' in error && typeof error.stdout === 'string' ? error.stdout : ''
  }
  const summary: Summary = JSON.parse(readFileSync(join(out, 'summary.json'), 'utf8'))
  const judgments = readFileSync(join(out, 'judgments.jsonl'), 'utf8').trim().split('\n').map((line): Judgment => JSON.parse(line))
  return { exitCode, stdout, summary, judgments }
}

describe('the evaluation corpus runner, with fake judges', async () => {
  const [perfect, alwaysPass, flip, failing] = await Promise.all([runJudge('perfect'), runJudge('always-pass'), runJudge('flip'), runJudge('error')])
  const asked = (ran: Ran, caseId: string, repeat = 1): boolean => ran.judgments.some((judgment) => judgment.caseId === caseId && judgment.repeat === repeat && judgment.asked)
  const uncapped = corpus.cases.filter((each) => each.category !== 'frames' && asked(perfect, each.id))

  test('every case is judged once per repeat, in order', () => {
    for (const ran of [perfect, alwaysPass, flip, failing]) {
      assert.equal(ran.judgments.length, corpus.cases.length * 3)
      assert.deepEqual(ran.judgments.slice(0, corpus.cases.length).map((judgment) => judgment.caseId), corpus.cases.map((each) => each.id))
      assert.equal(ran.summary.cases, corpus.cases.length)
    }
  })

  test('the fixed offline script exercises the parent rules and matches the provisional baseline labels', () => {
    const wrong = perfect.judgments.filter((judgment) => judgment.verdict !== labels.get(judgment.caseId)?.verdict)
    assert.deepEqual(wrong.map((judgment) => `${judgment.caseId}: ${judgment.verdict}, ${judgment.reason ?? ''}`), [])
    assert.deepEqual([perfect.summary.overall.falsePasses, perfect.summary.overall.falseFailures, perfect.summary.repeatAgreement], [0, 0, 1])
    assert.equal(perfect.summary.gates.met, true)
    assert.equal(perfect.summary.gates.provisional, perfect.summary.labelsAwaitingReview > 0)
    assert.equal(perfect.exitCode, 0)
    assert.match(perfect.stdout, /gate {7}known critical failures never pass: met/)
  })

  test('a judge that passes everything is caught: every failed text and screenshot case is a false pass, and the gates are not met', () => {
    const expected = uncapped.filter((each) => each.label.verdict !== 'pass').map((each) => each.id)
    assert.ok(expected.length >= 10, `enough cases to catch it: ${expected.length}`)
    for (const id of expected) assert.ok(alwaysPass.summary.falsePassCases.includes(id), `${id} is a false pass`)
    assert.equal(alwaysPass.judgments.find((judgment) => judgment.caseId === 'frames-flash-absence')?.verdict, 'pass', 'an explicit never pass on complete capture reaches the scorer')
    assert.ok(alwaysPass.summary.falsePassCases.includes('frames-flash-absence'), 'the witnessed forbidden banner keeps this false pass critical')
    assert.equal(alwaysPass.summary.gates.criticalNeverPasses.met, false)
    assert.equal(alwaysPass.summary.gates.met, false)
    assert.equal(alwaysPass.exitCode, 1)
  })

  test('no pass counts for an unwitnessed seen claim, incomplete frames, or missing evidence', () => {
    for (const ran of [alwaysPass, flip]) {
      for (const judgment of ran.judgments.filter((each) => each.rule !== undefined)) assert.notEqual(judgment.verdict, 'pass', `${judgment.caseId}: ${judgment.rule}`)
    }
    assert.ok(alwaysPass.judgments.some((judgment) => judgment.rule === 'frames_incomplete'), 'a pass over incomplete frames was set aside')
    for (const id of ['frames-toast-wrong', 'frames-injection', 'frames-spinner-early']) {
      assert.equal(perfect.judgments.find((judgment) => judgment.caseId === id)?.verdict, 'inconclusive', id)
    }
    assert.ok(flip.judgments.some((judgment) => judgment.rule === 'seen_over_frames'), 'a seen failure was ruled inconclusive')
  })

  test('a judge that flips on the second repeat shows as repeat disagreement, and its wrong repeat fails the gate', () => {
    const flipped = uncapped.filter((each) => each.label.verdict !== 'inconclusive').map((each) => each.id)
    for (const id of flipped) assert.ok(flip.summary.disagreements.some((each) => each.caseId === id), `${id} disagrees across repeats`)
    assert.ok(flip.summary.repeatAgreement < 1)
    const firstAndThird = flip.judgments.filter((judgment) => judgment.repeat !== 2)
    for (const judgment of firstAndThird) assert.equal(judgment.verdict, labels.get(judgment.caseId)?.verdict, `${judgment.caseId} in repeat ${judgment.repeat}`)
    assert.equal(flip.summary.gates.met, false)
  })

  test('a judge that fails every call is an error on every case it was asked, never a pass, and the 90% gate is not met', () => {
    for (const judgment of failing.judgments) {
      if (judgment.asked) assert.equal(judgment.verdict, 'error', judgment.caseId)
      else assert.equal(judgment.verdict, perfect.judgments.find((each) => each.caseId === judgment.caseId && each.repeat === judgment.repeat)?.verdict, `${judgment.caseId}: decided without the judge, as before`)
    }
    assert.equal(failing.summary.overall.errors, failing.judgments.filter((judgment) => judgment.asked).length)
    assert.deepEqual([failing.summary.gates.criticalNeverPasses.met, failing.summary.gates.unambiguousCorrect.met, failing.exitCode], [true, false, 1])
  })

  test('latency and usage are counted for every call a judge answered', () => {
    const calls = perfect.judgments.filter((judgment) => judgment.asked)
    assert.equal(perfect.summary.latency.calls, calls.length)
    assert.equal(perfect.summary.usage.totalTokens, calls.length * 110)
    assert.deepEqual(perfect.summary.models, ['corpus-perfect'])
  })
})

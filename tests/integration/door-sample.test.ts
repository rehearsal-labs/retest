import type { TestContext } from 'node:test'
import type { ConsoleRecord, DiagnosticLine, DiagnosticRecord, NetworkRequestRecord, NetworkResponseRecord } from '../../src/protocol/diagnostics.ts'
import type { FailureDetail } from '../../src/protocol/failures.ts'
import type { TestResult } from '../../src/protocol/result.ts'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, sep } from 'node:path'
import { test } from 'node:test'
import { parseArtifact } from '../../src/diagnostics/artifact.ts'
import {
  assertSucceeded,
  compilers,
  eventsOf,
  freePort,
  onlyTest,
  repositoryRoot,
  resultOf,
  runProject,
  testNamed,
  typecheck,
  writeProject,
  type FinishedRun,
} from './cli-harness.ts'
import { engineUnderTest } from './engines.ts'

// The lamp shop in examples/door-sample is what a person hands a coding agent to try Retest's door with: one red test,
// its cause in the page's script, and an order list to write a second test about. These checks keep it as the hand
// test needs it. The test is red at its check for the paid order, and that check saw the page's "Card declined". The
// answer's patch, in tests/support/door-sample-answer.md, turns it green, and the answer's order list test passes too.
// The cookie banner refuses a click on "Pay now" while it is open. Each run is of a copy of the shop outside the
// repository, which imports Retest by its package name, on the engine under test.

const shopFolder = join(repositoryRoot, 'examples/door-sample')
const answer = readFileSync(join(repositoryRoot, 'tests/support/door-sample-answer.md'), 'utf8')
const redTest = 'tests/checkout.retest.ts'
const engine = engineUnderTest()

type Files = Record<string, string>

/** Every file of the shop, by its path inside the shop's folder written with `/`. */
function shopFiles(): Files {
  const files: Files = {}
  for (const path of readdirSync(shopFolder, { recursive: true, encoding: 'utf8' })) {
    const file = join(shopFolder, path)
    if (statSync(file).isFile()) files[path.split(sep).join('/')] = readFileSync(file, 'utf8')
  }
  return files
}

// On Chromium the shop runs from its own config. On another engine its one app is that engine's target, with the same
// address, window and start command.
function onEngine(files: Files): Files {
  if (engine.name === 'chromium') return files
  const settings = 'baseUrl, viewport: { width: 1280, height: 800 }, start: { command: `node server.ts --port ${port}`, ready: `${baseUrl}/` }'
  const config = [
    "import { defineConfig } from '@rehearsal-labs/retest'",
    '',
    "const port = process.env['SHOP_PORT'] ?? '4310'",
    'const baseUrl = `http://127.0.0.1:${port}`',
    '',
    `export default defineConfig({ apps: { shop: ${engine.target(settings)} } })`,
    '',
  ].join('\n')
  return { ...files, 'retest.config.ts': config }
}

/** The text of the answer's first fenced block of this kind, such as `diff`. */
function answerBlock(kind: string): string {
  const block = new RegExp(`^\`\`\`${kind}\\n([\\s\\S]*?)^\`\`\`$`, 'm').exec(answer)?.[1]
  assert.ok(block !== undefined, `the answer holds a ${kind} block`)
  return block
}

type Hunk = { before: string[]; after: string[] }
type FilePatch = { path: string; hunks: Hunk[] }

function readPatch(text: string): FilePatch[] {
  const patches: FilePatch[] = []
  let hunk: Hunk | undefined
  for (const line of text.split('\n')) {
    if (line.startsWith('--- ')) continue
    if (line.startsWith('+++ ')) {
      patches.push({ path: line.slice(4).replace(/^b\//, ''), hunks: [] })
      hunk = undefined
    } else if (line.startsWith('@@')) {
      hunk = { before: [], after: [] }
      patches.at(-1)?.hunks.push(hunk)
    } else if (hunk !== undefined && line.startsWith('-')) {
      hunk.before.push(line.slice(1))
    } else if (hunk !== undefined && line.startsWith('+')) {
      hunk.after.push(line.slice(1))
    } else if (hunk !== undefined && line.startsWith(' ')) {
      hunk.before.push(line.slice(1))
      hunk.after.push(line.slice(1))
    }
  }
  return patches
}

/** The shop's files with the answer's patch applied, each hunk matching its file exactly once. */
function patched(files: Files): Files {
  const result = { ...files }
  const patches = readPatch(answerBlock('diff'))
  assert.ok(patches.length > 0 && patches.every((patch) => patch.hunks.length > 0), 'the answer patches at least one file')
  for (const { path, hunks } of patches) {
    let text = result[path]
    assert.ok(text !== undefined, `the answer patches ${path}, a file of the shop`)
    for (const { before, after } of hunks) {
      const old = before.join('\n')
      assert.equal(text.split(old).length, 2, `a hunk of ${path} matches the shop's file once:\n${old}`)
      text = text.replace(old, () => after.join('\n'))
    }
    result[path] = text
  }
  return result
}

/** Runs a copy of the shop with these files, on its own port, printing what the run printed under the test. */
async function runShop(t: TestContext, files: Files, tests: readonly string[], reporter: 'jsonl' | 'agent'): Promise<FinishedRun> {
  const root = await writeProject(t, onEngine(files))
  const run = await runProject(t, root, { files: tests, reporter, timeouts: false, env: { SHOP_PORT: String(await freePort()) } })
  if (reporter === 'agent') for (const line of run.stdout.trimEnd().split('\n')) t.diagnostic(line)
  return run
}

/** The line of a test file of the shop that holds `text`. */
function lineOf(files: Files, file: string, text: string): number {
  const lines = (files[file] ?? '').split('\n')
  const index = lines.findIndex((line) => line.includes(text))
  assert.ok(index !== -1, `${file} holds ${text}`)
  return index + 1
}

function receivedText(detail: FailureDetail | undefined): string | undefined {
  return typeof detail === 'object' && detail !== null ? detail.text : undefined
}

/** How each step of the run's test finished, by its name. */
function stepOutcomes(run: FinishedRun): Record<string, string> {
  const finished = new Map(eventsOf(run.events, 'step.finished').map((event) => [event.stepId, event.status]))
  return Object.fromEntries(eventsOf(run.events, 'step.started').map((event) => [event.name, finished.get(event.stepId) ?? 'unfinished']))
}

/** Every record of a test's diagnostics, read from its artifacts and checked against their schema. */
function diagnosticRecords(run: FinishedRun, result: TestResult): DiagnosticRecord[] {
  const lines: DiagnosticLine[] = (result.diagnostics ?? []).flatMap((summary) => {
    assert.ok(summary.path !== undefined, `${summary.sessionId} names its artifact`)
    const reading = parseArtifact(readFileSync(join(run.output, summary.path), 'utf8'), summary.path)
    assert.ok(reading.ok, reading.ok ? '' : reading.problem)
    return reading.lines
  })
  return lines.filter((line): line is DiagnosticRecord => line.type !== 'capture.started' && line.type !== 'capture.finished')
}

/** Each answered request of a test's pages, as its method, path and status, in the order the requests went. */
function answers(records: readonly DiagnosticRecord[]): { method: string; path: string; status: number }[] {
  const responses = records.filter((record): record is NetworkResponseRecord => record.type === 'network.response')
  return records
    .filter((record): record is NetworkRequestRecord => record.type === 'network.request')
    .flatMap((request) => {
      const path = new URL(request.url.replace(/…/g, '')).pathname
      return responses.filter((response) => response.requestId === request.requestId).map(({ status }) => ({ method: request.method, path, status }))
    })
}

/** The statuses the shop answered `POST /orders` with, one for each such request that got an answer. */
function orderAnswers(records: readonly DiagnosticRecord[]): number[] {
  return answers(records).filter(({ method, path }) => method === 'POST' && path === '/orders').map(({ status }) => status)
}

const bannerTest = `import { expect, test } from '@rehearsal-labs/retest'

test('pays with the cookie banner open', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click()
  await expect(page.getByRole('link', { name: 'Cart (1)' })).toBeVisible()
  await page.goto('/checkout')
  await page.getByLabel('Name on card').fill('Ada Lovelace')
  await page.getByLabel('Card number').fill('4242 4242 4242 4242')
  await page.getByLabel('I accept the terms of sale').check()
  await expect(page.getByRole('region', { name: 'Cookies' })).toBeVisible()
  await page.getByRole('button', { name: 'Pay now' }).click()
  await expect(page.getByTestId('notice')).toHaveText(/^Order #\\d+ is paid\\.$/)
})
`

if (engine.name === 'chromium') {
  for (const [name, compiler] of Object.entries(compilers)) {
    test(`the lamp shop type-checks with ${name}`, async () => {
      assertSucceeded(await typecheck(compiler, repositoryRoot, 'tests/support/door-sample.tsconfig.json'), `${name} on examples/door-sample`)
    })
  }
}

test(`the lamp shop's test is red at its check for the paid order, which saw "Card declined", on ${engine.label}`, async (t) => {
  const files = shopFiles()
  const run = await runShop(t, files, [redTest], 'agent')

  assert.equal(run.exit.code, 1, run.stderr)
  const result = onlyTest(run)
  assert.deepEqual([result.name, result.status, result.failure?.class], ['pays for a cart', 'failed', 'check_failed'])
  assert.deepEqual(
    [result.failure?.location?.file, result.failure?.location?.line],
    [redTest, lineOf(files, redTest, "getByTestId('notice')")],
    'it fails at the check for the order, not at an action before it',
  )
  assert.equal(receivedText(result.failure?.details?.['received']), 'Card declined', 'the check saw the alert the page showed')
  assert.match(run.stdout, /Card declined/, 'the report says what the check saw')
  assert.deepEqual(stepOutcomes(run), {
    'open the shop': 'passed',
    'add a desk lamp and a bulb': 'passed',
    'take a second bulb': 'passed',
    'fill in the payment': 'passed',
    'close the cookie banner': 'passed',
    pay: 'passed',
    'see the paid order': 'failed',
  })

  const records = diagnosticRecords(run, result)
  assert.deepEqual(orderAnswers(records), [500], 'the page asked for the order once, and the shop answered 500')
  assert.deepEqual(
    answers(records).filter(({ status }) => status >= 400).map(({ method, path, status }) => `${method} ${path} ${status}`),
    ['POST /orders 500'],
    'the failed payment is the only request the shop refused',
  )
  const capture = result.diagnostics?.[0]?.console
  if (capture?.state === 'complete') {
    const logged = records.filter((record): record is ConsoleRecord => record.type === 'console' && record.origin === 'page' && record.level === 'error')
    assert.deepEqual(logged.map((record) => record.text.text), ['Payment failed: POST /orders answered 500: Something went wrong.'])
  } else {
    t.diagnostic(`The page's console was not checked: its capture is ${capture?.state ?? 'absent'} on ${engine.label}.`)
  }
})

test(`with the answer's patch, the lamp shop's test and the answer's order list test pass, on ${engine.label}`, async (t) => {
  const files = { ...patched(shopFiles()), 'tests/order-list.retest.ts': answerBlock('ts') }
  const run = await runShop(t, files, [redTest, 'tests/order-list.retest.ts'], 'jsonl')

  const tests = resultOf(run).files.flatMap((file) => file.tests)
  assert.equal(run.exit.code, 0, JSON.stringify(tests.map(({ name, status, failure }) => ({ name, status, failure })), null, 2))
  assert.deepEqual(tests.map((each) => [each.name, each.status]).sort(), [
    ['a paid order appears in the order list', 'passed'],
    ['pays for a cart', 'passed'],
  ])
  assert.deepEqual(orderAnswers(diagnosticRecords(run, testNamed(run, 'pays for a cart'))), [201], 'the shop made the order')
})

test(`the cookie banner refuses a click on "Pay now" while it is open, on ${engine.label}`, async (t) => {
  const files = { ...shopFiles(), 'tests/banner.retest.ts': bannerTest }
  const run = await runShop(t, files, ['tests/banner.retest.ts'], 'jsonl')

  assert.equal(run.exit.code, 1, run.stderr)
  const result = onlyTest(run)
  const failure = result.failure
  assert.deepEqual([result.status, failure?.class], ['failed', 'not_actionable'])
  assert.equal(failure?.location?.line, lineOf(files, 'tests/banner.retest.ts', "name: 'Pay now'"), 'the click on "Pay now" is what failed')
  assert.match(String(failure?.details?.['covering']), /cookie/, `the failure names the banner: ${failure?.message ?? ''}`)
  // Retest's rule ids ride in the failure's details once each refusal names its rule.
  const rule = failure?.details?.['rule']
  if (rule !== undefined) assert.equal(rule, 'R7')
  assert.deepEqual(orderAnswers(diagnosticRecords(run, result)), [], 'the click never reached the page, so no order was asked for')
})

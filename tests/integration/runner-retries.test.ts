import type { TestContext } from 'node:test'
import type { FinishedRun } from './cli-harness.ts'
import assert from 'node:assert/strict'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { lastRunFile, lastRunSchema } from '../../src/protocol/last-run.ts'
import { resultFile } from '../../src/protocol/run-folder.ts'
import { rebuildRecordedResult } from '../support/rebuild-recorded-result.ts'
import { servePages } from './browser-harness.ts'
import { configSource, eventsOf, hostScript, parseLine, resultOf, runCli, runHost, runProject, testNamed, writeProject } from './cli-harness.ts'
import { engineUnderTest } from './engines.ts'

// Retries: off by default, set by the config or --retries. A test that fails every attempt is failed with its first
// failure, and a retry that checks nothing is no pass. A retry that passes is the R5 case in runner-checks-rules.

const engine = engineUnderTest()

const names = {
  second: 'passes on its second attempt',
  every: 'fails every attempt',
  nothing: 'checks nothing on its second attempt',
  refused: 'asks for a forced click',
} as const

const page = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Tasks</title><link rel="icon" href="data:,"></head>
<body><h1>Tasks</h1></body>
</html>`

// Each test counts its attempts in a file of its own beside this one.
const retriedTests = `import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { expect, test } from '@rehearsal-labs/retest'

function attempt(name: string): number {
  const counter = new URL(\`./\${name}.count\`, import.meta.url)
  const count = existsSync(counter) ? Number(readFileSync(counter, 'utf8')) + 1 : 1
  writeFileSync(counter, String(count))
  return count
}

test(${JSON.stringify(names.second)}, async ({ page }) => {
  const count = attempt('second')
  await page.goto('/')
  await expect(page.getByRole('heading')).toHaveText(count === 1 ? 'Attempt 1' : 'Tasks', { timeout: 300 })
})

test(${JSON.stringify(names.every)}, async ({ page }) => {
  const count = attempt('every')
  await page.goto('/')
  await expect(page.getByRole('heading')).toHaveText(\`Attempt \${count}\`, { timeout: 300 })
})

test(${JSON.stringify(names.nothing)}, async ({ page }) => {
  const count = attempt('nothing')
  await page.goto('/')
  if (count === 1) await expect(page.getByRole('heading')).toHaveText('Attempt 1', { timeout: 300 })
})

test(${JSON.stringify(names.refused)}, async ({ page }) => {
  await page.goto('/')
  await page.getByRole('heading').click({ force: true })
})
`

async function retriesProject(t: TestContext): Promise<string> {
  const site = await servePages(t, { '/': page })
  const web = engine.target(`baseUrl: ${JSON.stringify(site.url)}`)
  return writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: ${web} } }`),
    'retest.retries.config.ts': configSource(`{ apps: { web: ${web} }, retries: 2 }`),
    'tests/retried.retest.ts': retriedTests,
  })
}

function statuses(run: FinishedRun): Record<string, [string, number | undefined]> {
  return Object.fromEntries([names.second, names.every, names.nothing].map((name) => {
    const result = testNamed(run, name)
    return [name, [result.status, result.attempts]]
  }))
}

test(`retries are off by default, and the run is as it was without them, on ${engine.label}`, async (t) => {
  const root = await retriesProject(t)
  const run = await runProject(t, root, { env: engine.environment })
  assert.equal(run.exit.code, 1, run.stderr)
  assert.deepEqual(statuses(run), { [names.second]: ['failed', undefined], [names.every]: ['failed', undefined], [names.nothing]: ['failed', undefined] })
  assert.equal(eventsOf(run.events, 'test.started').length, 4, 'each test ran once')
  assert.ok(eventsOf(run.events, 'test.started').every((event) => event.retry === undefined))
})

test(`the config's retries run a failed test again: each attempt failed is failed with its first failure, and a retry that checks nothing is no pass, on ${engine.label}`, async (t) => {
  const root = await retriesProject(t)
  const run = await runProject(t, root, { reporter: 'human', args: ['--config', 'retest.retries.config.ts'], env: engine.environment })
  assert.equal(run.exit.code, 1, run.stderr)
  assert.deepEqual(statuses(run), { [names.second]: ['unsteady', 2], [names.every]: ['failed', 3], [names.nothing]: ['failed', 3] })
  const second = testNamed(run, names.second)
  const endings = eventsOf(run.events, 'test.finished').filter((event) => event.testId === second.testId).map((event) => event.ending?.kind)
  assert.deepEqual(endings, ['assertion_failed', 'unsteady'], "the retry's ending is the status it shows")
  const refused = testNamed(run, names.refused)
  assert.deepEqual([refused.failure?.class, refused.attempts], ['usage', undefined], 'a refusal of the test code is not retried')
  assert.deepEqual(rebuildRecordedResult(run.events), resultOf(run), 'the result rebuilt from the events is result.json')

  const every = testNamed(run, names.every)
  assert.match(JSON.stringify(every.failure?.details?.['expected']), /Attempt 1/, 'the result keeps the first failure')
  assert.equal(eventsOf(run.events, 'assertion.failed').filter((event) => event.testId === every.testId).length, 3, 'every failed check stays in the events')
  assert.equal(run.stdout.match(/- Expected +"Attempt 1"/g)?.length, 3, "each test's card prints its first failure in full")
  assert.doesNotMatch(run.stdout, /- Expected +"Attempt [23]"/, 'and no later one in its place')
  assert.match(run.stdout, /^ +Attempts +3$/m)

  const nothing = testNamed(run, names.nothing)
  assert.equal(nothing.warning, undefined)
  const retried = eventsOf(run.events, 'test.finished').filter((event) => event.testId === nothing.testId).map((event) => [event.status, event.warning?.rule])
  assert.deepEqual(retried, [['failed', undefined], ['unsteady', 'R2'], ['unsteady', 'R2']], "each retry passed with R2's warning, which proves nothing, so the next one ran")

  const recorded = parseLine(lastRunSchema, readFileSync(join(root, lastRunFile), 'utf8'), lastRunFile)
  assert.deepEqual(recorded.tests.map((entry) => entry.status).sort(), ['failed', 'failed', 'failed', 'unsteady'], '--last-failed runs the unsteady test again too')

  rmSync(join(run.output, resultFile))
  const inspected = await runCli(t, ['inspect', run.output, '--test', second.testId], { cwd: root, env: { NO_COLOR: '1' } })
  assert.match(inspected.stdout, /- Expected +"Attempt 1"/, 'inspect without result.json prints the full card')
  assert.match(inspected.stdout, /^ +Attempts +2, the last one passed$/m)
  assert.equal(inspected.stdout.match(/^ +file .+\.jsonl$/gm)?.length, 2, "each attempt's diagnostics file is named")
})

test(`--retries 0 turns the config's retries off, and --retries takes a whole number, on ${engine.label}`, async (t) => {
  const root = await retriesProject(t)
  const off = await runProject(t, root, { args: ['--config', 'retest.retries.config.ts', '--retries', '0', '--grep', names.every], env: engine.environment })
  assert.equal(off.exit.code, 1, off.stderr)
  assert.deepEqual(eventsOf(off.events, 'test.started').length, 1)
  for (const given of ['two', '101']) {
    const wrong = await runProject(t, root, { args: ['--retries', given], env: engine.environment })
    assert.equal(wrong.exit.code, 2)
    assert.match(wrong.stderr, new RegExp(`--retries takes a whole number from 0 to 100, not ${given}\\.`))
  }
})

const setupTests = `import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { expect, test } from '@rehearsal-labs/retest'

function attempt(name: string): number {
  const counter = new URL(\`./\${name}.count\`, import.meta.url)
  const count = existsSync(counter) ? Number(readFileSync(counter, 'utf8')) + 1 : 1
  writeFileSync(counter, String(count))
  return count
}

test.setup('warned', async ({ page }) => {
  const count = attempt('warned')
  await page.goto('/')
  if (count === 1) await expect(page.getByRole('heading')).toHaveText('Attempt 1', { timeout: 300 })
})

test.setup('signed', async ({ page }) => {
  const count = attempt('signed')
  await page.goto('/')
  await expect(page.getByRole('heading')).toHaveText(count === 1 ? 'Attempt 1' : 'Tasks', { timeout: 300 })
})

test('starts from the warned setup', { state: 'warned' }, async ({ page }) => {
  await page.goto('/')
  await expect(page.getByRole('heading')).toHaveText('Tasks')
})

test('starts from the signed setup', { state: 'signed' }, async ({ page }) => {
  const count = attempt('uses-signed')
  await page.goto('/')
  await expect(page.getByRole('heading')).toHaveText(count === 1 ? 'Attempt 1' : 'Tasks', { timeout: 300 })
})
`

const slowTests = `import { test } from '@rehearsal-labs/retest'

test('runs out of time', { timeout: 1000 }, async ({ page }) => {
  await page.goto('/')
  await new Promise((resolve) => setTimeout(resolve, 5000))
})
`

test(`a setup that ends failed shares no state, a state line is printed once for each attempt, and a test whose process ended is not retried, on ${engine.label}`, async (t) => {
  const site = await servePages(t, { '/': page })
  const web = engine.target(`baseUrl: ${JSON.stringify(site.url)}`)
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: ${web} }, states: ['warned', 'signed'] }`),
    'tests/setups.retest.ts': setupTests,
    'tests/slow.retest.ts': slowTests,
  })
  const run = await runProject(t, root, { reporter: 'human', args: ['--retries', '1'], env: engine.environment })
  assert.equal(run.exit.code, 1, run.stderr)
  assert.deepEqual([testNamed(run, 'warned').status, testNamed(run, 'warned').attempts], ['failed', 2])
  const kept = testNamed(run, 'starts from the warned setup')
  assert.deepEqual([kept.status, kept.failure?.message.startsWith('Not run: the setup "warned" did not pass')], ['not_run', true], 'its dependent did not run')
  assert.deepEqual([testNamed(run, 'signed').status, testNamed(run, 'starts from the signed setup').status], ['unsteady', 'unsteady'])
  assert.equal(run.stdout.match(/restored state signed for web/g)?.length, 2, 'once under each attempt')
  const slow = testNamed(run, 'runs out of time')
  assert.deepEqual([slow.status, slow.attempts], ['failed', undefined])
  assert.match(run.stdout, /^ +Attempts +1\. The process for this file ended, so no retry ran$/m)
})

test(`a run that keeps a screen runs no retry, a test whose cleanup failed is not retried, and runFiles takes retries from 0 to 100, on ${engine.label}`, async (t) => {
  const site = await servePages(t, { '/': page })
  const config = `{ apps: { web: ${engine.target(`baseUrl: ${JSON.stringify(site.url)}`)} }, retries: 2 }`
  const files = ['tests/retried.retest.ts']
  // The kept screen is the host's until it releases it, so the host prints its events only after the release. On
  // Windows the harness reads what the command holds as it reads the end of the run: by then the release has closed
  // the screen, and nothing the command started may be left.
  const kept = hostScript({ config, files, options: "keep: 'on-failure', selection: { grep: 'passes on its second' }," })
    .replace('const reporter: Reporter = {', 'const printed: string[] = []\nconst reporter: Reporter = {')
    .replace('void process.stdout.write(', 'void printed.push(')
    .replace('const result = await runFiles(', 'const { result, held } = await runFiles(')
    .replace('process.stderr.write(`result', "await held?.release()\nprocess.stdout.write(printed.join(''))\nprocess.stderr.write(`result")
  const cleaned = hostScript({ config, files, options: "selection: { grep: 'passes on its second' }, prepare: { 'tests/retried.retest.ts': { cleanup: async () => { throw new Error('The cleanup failed.') } } }," })
  const fraction = hostScript({ config, files, options: 'retries: 1.5,' })
  const root = await writeProject(t, { 'package.json': '{ "type": "module" }\n', 'kept.ts': kept, 'cleaned.ts': cleaned, 'fraction.ts': fraction, 'tests/retried.retest.ts': retriedTests })
  const host = (script: string) => runHost(t, { cwd: root, command: [process.execPath, '--conditions=retest-source', script] })

  const keeping = await host('kept.ts')
  assert.deepEqual([testNamed(keeping, names.second).status, testNamed(keeping, names.second).attempts], ['failed', undefined], keeping.stderr)
  rmSync(join(root, 'tests', 'second.count'))
  const cleaning = await host('cleaned.ts')
  const second = testNamed(cleaning, names.second)
  assert.deepEqual([second.status, second.attempts, second.cleanupFailures?.length], ['failed', undefined, 1], cleaning.stderr)
  const refused = await host('fraction.ts')
  assert.equal(refused.exit.code, 2)
  assert.equal(resultOf(refused).failure?.message, 'retries: expected a whole number from 0 to 100, received 1.5.')
})

// A block whose test passes on its second attempt, and one whose beforeAll fails. Each hook writes its name to a file
// of its block beside the test file each time it runs.
const steadyBlock = `import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { expect, test } from '@rehearsal-labs/retest'

const hooks = new URL('./steady.log', import.meta.url)

test.describe('steady', (test) => {
  test.beforeAll(() => appendFileSync(hooks, 'beforeAll\\n'))
  test.afterAll(() => appendFileSync(hooks, 'afterAll\\n'))

  test('passes on its second attempt in a block', async ({ page }) => {
    const counter = new URL('./steady.count', import.meta.url)
    const count = existsSync(counter) ? Number(readFileSync(counter, 'utf8')) + 1 : 1
    writeFileSync(counter, String(count))
    await page.goto('/')
    await expect(page.getByRole('heading')).toHaveText(count === 1 ? 'Attempt 1' : 'Tasks', { timeout: 300 })
  })
})
`

const unseededBlock = `import { appendFileSync } from 'node:fs'
import { expect, test } from '@rehearsal-labs/retest'

const hooks = new URL('./unseeded.log', import.meta.url)

test.describe('unseeded', (test) => {
  test.beforeAll(() => {
    appendFileSync(hooks, 'beforeAll\\n')
    throw new Error('the seed failed')
  })
  test.afterAll(() => appendFileSync(hooks, 'afterAll\\n'))

  test('first after a failed beforeAll', async ({ page }) => {
    await page.goto('/')
    await expect(page.getByRole('heading')).toHaveText('Tasks')
  })

  test('second after a failed beforeAll', async ({ page }) => {
    await page.goto('/')
    await expect(page.getByRole('heading')).toHaveText('Tasks')
  })
})
`

test(`a block's beforeAll and afterAll run once around a test and its retry, and a test that failed by its block's beforeAll is not retried, on ${engine.label}`, async (t) => {
  const site = await servePages(t, { '/': page })
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: ${engine.target(`baseUrl: ${JSON.stringify(site.url)}`)} } }`),
    'tests/steady.retest.ts': steadyBlock,
    'tests/unseeded.retest.ts': unseededBlock,
  })
  const hooksRan = (block: string): string[] => readFileSync(join(root, 'tests', `${block}.log`), 'utf8').trim().split('\n')

  const steady = await runProject(t, root, { args: ['tests/steady.retest.ts', '--retries', '1'], env: engine.environment })
  assert.equal(steady.exit.code, 0, steady.stderr)
  const retried = testNamed(steady, 'passes on its second attempt in a block')
  assert.deepEqual([retried.status, retried.attempts], ['unsteady', 2])
  assert.deepEqual(hooksRan('steady'), ['beforeAll', 'afterAll'], 'each hook ran once: the retry runs in the same process, in the open block')

  const unseeded = await runProject(t, root, { reporter: 'human', args: ['tests/unseeded.retest.ts', '--retries', '2'], env: engine.environment })
  assert.equal(unseeded.exit.code, 1, unseeded.stderr)
  const blocked = ['first after a failed beforeAll', 'second after a failed beforeAll'].map((name) => testNamed(unseeded, name))
  assert.deepEqual(blocked.map((result) => [result.status, result.attempts]), [['failed', undefined], ['failed', undefined]])
  assert.deepEqual(eventsOf(unseeded.events, 'test.started').filter((event) => event.retry !== undefined), [], 'no test of the block ran again')
  assert.doesNotMatch(unseeded.stdout, /Attempts/)
  assert.deepEqual(hooksRan('unseeded'), ['beforeAll', 'afterAll'])
})

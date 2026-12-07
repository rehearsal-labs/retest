import type { TestContext } from 'node:test'
import type { FinishedRun } from './cli-harness.ts'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { lastRunFile, lastRunSchema } from '../../src/protocol/last-run.ts'
import { servePages } from './browser-harness.ts'
import { configSource, eventsOf, parseLine, runProject, testNamed, writeProject } from './cli-harness.ts'
import { engineUnderTest } from './engines.ts'

// Retries: off by default, set by the config or --retries. A test that fails every attempt is failed with its first
// failure, and a retry that checks nothing is no pass. A retry that passes is the R5 case in runner-checks-rules.

const engine = engineUnderTest()

const names = {
  second: 'passes on its second attempt',
  every: 'fails every attempt',
  nothing: 'checks nothing on its second attempt',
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
  return Object.fromEntries(Object.values(names).map((name) => {
    const result = testNamed(run, name)
    return [name, [result.status, result.attempts]]
  }))
}

test(`retries are off by default, and the run is as it was without them, on ${engine.label}`, async (t) => {
  const root = await retriesProject(t)
  const run = await runProject(t, root, { env: engine.environment })
  assert.equal(run.exit.code, 1, run.stderr)
  assert.deepEqual(statuses(run), { [names.second]: ['failed', undefined], [names.every]: ['failed', undefined], [names.nothing]: ['failed', undefined] })
  assert.equal(eventsOf(run.events, 'test.started').length, 3, 'each test ran once')
  assert.ok(eventsOf(run.events, 'test.started').every((event) => event.retry === undefined))
})

test(`the config's retries run a failed test again: each attempt failed is failed with its first failure, and a retry that checks nothing is no pass, on ${engine.label}`, async (t) => {
  const root = await retriesProject(t)
  const run = await runProject(t, root, { reporter: 'human', args: ['--config', 'retest.retries.config.ts'], env: engine.environment })
  assert.equal(run.exit.code, 1, run.stderr)
  assert.deepEqual(statuses(run), { [names.second]: ['unsteady', 2], [names.every]: ['failed', 3], [names.nothing]: ['failed', 2] })

  const every = testNamed(run, names.every)
  assert.match(JSON.stringify(every.failure?.details?.['expected']), /Attempt 1/, 'the result keeps the first failure')
  assert.equal(eventsOf(run.events, 'assertion.failed').filter((event) => event.testId === every.testId).length, 3, 'every failed check stays in the events')
  assert.equal(run.stdout.match(/- Expected +"Attempt 1"/g)?.length, 3, "each test's card prints its first failure in full")
  assert.doesNotMatch(run.stdout, /- Expected +"Attempt [23]"/, 'and no later one in its place')
  assert.match(run.stdout, /^ +Attempts +3$/m)

  const nothing = testNamed(run, names.nothing)
  assert.equal(nothing.warning, undefined)
  const retried = eventsOf(run.events, 'test.finished').filter((event) => event.testId === nothing.testId).map((event) => [event.status, event.warning?.rule])
  assert.deepEqual(retried, [['failed', undefined], ['passed', 'R2']], "the retry passed with R2's warning, which proves nothing, so no further retry ran")

  const recorded = parseLine(lastRunSchema, readFileSync(join(root, lastRunFile), 'utf8'), lastRunFile)
  assert.deepEqual(recorded.tests.map((entry) => entry.status).sort(), ['failed', 'failed', 'unsteady'], '--last-failed runs the unsteady test again too')
})

test(`--retries 0 turns the config's retries off, and --retries takes a whole number, on ${engine.label}`, async (t) => {
  const root = await retriesProject(t)
  const off = await runProject(t, root, { args: ['--config', 'retest.retries.config.ts', '--retries', '0', '--grep', names.every], env: engine.environment })
  assert.equal(off.exit.code, 1, off.stderr)
  assert.deepEqual(eventsOf(off.events, 'test.started').length, 1)
  const wrong = await runProject(t, root, { args: ['--retries', 'two'], env: engine.environment })
  assert.equal(wrong.exit.code, 2)
  assert.match(wrong.stderr, /--retries takes a whole number from 0, not two\./)
})

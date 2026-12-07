import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { openApp, servePages } from './browser-harness.ts'
import { budgets, configSource, finishRun, linkPackage, repositoryRoot, RetestProcess, scratchFolder, waitFor, writeFiles, writeProject } from './cli-harness.ts'

const secretValue = 'orchid-harbor-7731'

const suiteSource = `import { expect, secret, test } from '@rehearsal-labs/retest'

test('saves a task', async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('task-title').fill('Release checklist')
  await page.getByTestId('save-task').click()
  await expect(page.getByTestId('saved-task')).toHaveText('Release checklist')
})

test('shows the title it was given', async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('task-title').fill('Release checklist')
  await page.getByTestId('save-task').click()
  await expect(page.getByTestId('saved-task')).toHaveText('Another task')
})

test.skip('archives a task', async ({ page }) => {
  await page.goto('/')
})

test('keeps a secret out of failure reports', async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('task-title').fill(secret('note'))
  await page.getByTestId('save-task').click()
  await expect(page.getByTestId('saved-task')).toHaveText('Different value')
})
`

const strictSource = `import { test } from '@rehearsal-labs/retest'

test('checks nothing on the page', async ({ page }) => {
  await page.goto('/')
})
`

test('writes a valid JUnit report, GitHub Actions annotations and a step summary with no secret leaked', async (t) => {
  const app = await openApp(t)
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: chrome({ baseUrl: ${JSON.stringify(app.url)} }) }, secrets: { note: env('RETEST_CI_NOTE') } }`),
    'tests/ci.retest.ts': suiteSource,
  })
  const folder = await scratchFolder(t)
  const output = join(folder, 'run')
  const summaryFile = join(folder, 'step-summary.md')
  writeFileSync(summaryFile, 'Existing step output\n')

  const retest = await RetestProcess.start(t, {
    args: ['run', '--reporter', 'junit', '--output', output, '--timeouts', budgets({ assertion: 1000 })],
    cwd: root,
    tmp: join(folder, 'tmp'),
    env: { RETEST_CI_NOTE: secretValue, GITHUB_ACTIONS: 'true', GITHUB_STEP_SUMMARY: summaryFile },
  })
  const run = await finishRun({ retest, output })
  assert.equal(run.exit.code, 1, `${run.stdout}\n${run.stderr}`)

  const junitPath = join(output, 'junit.xml')
  const xml = readFileSync(junitPath, 'utf8')
  execFileSync('xmllint', ['--noout', junitPath])
  assert.match(xml, /<testsuites tests="4" failures="2" errors="0" skipped="1"/)
  assert.match(xml, /<testsuite name="tests\/ci\.retest\.ts" tests="4" failures="2" errors="0" skipped="1"/)
  assert.match(xml, /<testcase classname="tests\/ci\.retest\.ts" name="saves a task" time="[^"]+"\/>/)
  assert.match(xml, /<testcase classname="tests\/ci\.retest\.ts" name="archives a task" time="0\.000">\n      <skipped\/>\n    <\/testcase>/)
  assert.ok(xml.includes(`Report: ${output}`), xml)
  assert.ok(xml.includes('{{note}}'), xml)

  assert.match(run.stdout, /::error file=tests\/ci\.retest\.ts,line=14::shows the title it was given: /)
  assert.match(run.stdout, /::error file=tests\/ci\.retest\.ts,line=25::keeps a secret out of failure reports: /)

  const summary = readFileSync(summaryFile, 'utf8')
  assert.ok(summary.startsWith('Existing step output\n\n### Retest\n'), summary)
  assert.match(summary, /\| Tests \| Time \| Exit \|/)
  assert.match(summary, /\| 2 failed · 1 passed · 1 skipped \| [^\n]+ \| 1 \|/)
  assert.match(summary, /\| `tests\/ci\.retest\.ts:14` shows the title it was given \| [^\n]+\|/)
  assert.match(summary, /\| `tests\/ci\.retest\.ts:25` keeps a secret out of failure reports \| [^\n]+\{\{note\}\}[^\n]+\|/)

  for (const [label, text] of [['junit.xml', xml], ['stdout', run.stdout], ['GITHUB_STEP_SUMMARY', summary]] as const) {
    assert.ok(!text.includes(secretValue), `${label} leaked the secret value`)
  }
})

test('a strict run turns a rule warning into a JUnit failure, a GitHub annotation and a summary row', async (t) => {
  const app = await openApp(t)
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: chrome({ baseUrl: ${JSON.stringify(app.url)} }) } }`),
    'tests/warn.retest.ts': strictSource,
  })
  const folder = await scratchFolder(t)
  const output = join(folder, 'strict-run')
  const summaryFile = join(folder, 'strict-summary.md')

  const retest = await RetestProcess.start(t, {
    args: ['run', '--reporter', 'junit', '--strict', '--output', output, '--timeouts', budgets()],
    cwd: root,
    tmp: join(folder, 'tmp'),
    env: { GITHUB_ACTIONS: 'true', GITHUB_STEP_SUMMARY: summaryFile },
  })
  const run = await finishRun({ retest, output })
  assert.equal(run.exit.code, 2, `${run.stdout}\n${run.stderr}`)

  const junitPath = join(output, 'junit.xml')
  const xml = readFileSync(junitPath, 'utf8')
  execFileSync('xmllint', ['--noout', junitPath])
  assert.match(xml, /<testsuites tests="1" failures="1" errors="0" skipped="0"/)
  assert.match(xml, /<failure message="Warning: R2 must-check/)
  assert.match(xml, /type="R2">/)
  assert.ok(xml.includes(`Report: ${output}`), xml)

  assert.match(run.stdout, /::error file=tests\/warn\.retest\.ts,line=3::checks nothing on the page: Warning: R2 must-check/)
  const summary = readFileSync(summaryFile, 'utf8')
  assert.match(summary, /\| 1 passed with a warning \| [^\n]+ \| 2 \|/)
  assert.match(summary, /\| `tests\/warn\.retest\.ts:3` checks nothing on the page \| Warning: R2 must-check/)
})

test('prefixes GitHub annotation paths when the config sits in a subfolder under GITHUB_WORKSPACE', async (t) => {
  const app = await openApp(t)
  const repo = await scratchFolder(t, 'retest-mono-')
  const webDir = join(repo, 'web')
  await writeFiles(webDir, {
    'retest.config.ts': configSource(`{ apps: { web: chrome({ baseUrl: ${JSON.stringify(app.url)} }) } }`),
    'tests/cart.retest.ts': `import { expect, test } from '@rehearsal-labs/retest'

test('shows cart total', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('saved-task')).toHaveText('Total: 10')
})
`,
  })
  await linkPackage(webDir, '@rehearsal-labs/retest', repositoryRoot)
  const folder = await scratchFolder(t)
  const output = join(folder, 'mono-run')

  const retest = await RetestProcess.start(t, {
    args: ['run', '--output', output, '--timeouts', budgets({ assertion: 1000 })],
    cwd: webDir,
    tmp: join(folder, 'tmp'),
    env: { GITHUB_ACTIONS: 'true', GITHUB_WORKSPACE: repo },
  })
  const run = await finishRun({ retest, output })
  assert.equal(run.exit.code, 1, `${run.stdout}\n${run.stderr}`)
  assert.match(run.stdout, /::error file=web\/tests\/cart\.retest\.ts,line=5::shows cart total: /)
})

test('a run stopped by SIGTERM never reads as passed in junit.xml, annotations or the step summary', { timeout: 60_000 }, async (t) => {
  const app = await servePages(t, {
    '/': '<div data-testid="ready">Ready</div>',
    '/wait': '<div data-testid="wait">Waiting</div>',
  })
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: chrome({ baseUrl: ${JSON.stringify(app.url)} }) } }`),
    'tests/stop.retest.ts': `import { expect, test } from '@rehearsal-labs/retest'

test('passes first', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('ready')).toBeVisible()
})

test('waits until stopped', async ({ page }) => {
  await page.goto('/wait')
  await expect(page.getByTestId('never-appears')).toBeVisible()
})
`,
  })
  const folder = await scratchFolder(t)
  const output = join(folder, 'stopped-run')
  const summaryFile = join(folder, 'stopped-summary.md')
  const eventsPath = join(output, 'events.jsonl')

  const retest = await RetestProcess.start(t, {
    args: ['run', '--reporter', 'junit', '--output', output, '--timeouts', budgets({ assertion: 30_000, test: 40_000 })],
    cwd: root,
    tmp: join(folder, 'tmp'),
    env: { GITHUB_ACTIONS: 'true', GITHUB_STEP_SUMMARY: summaryFile },
  })
  await waitFor(
    'second test opened /wait',
    () => existsSync(eventsPath) && readFileSync(eventsPath, 'utf8').includes('/wait'),
    30_000,
  )
  retest.signal('SIGTERM')
  const run = await finishRun({ retest, output })
  assert.equal(run.exit.code, 143, `${run.stdout}\n${run.stderr}`)

  const junitPath = join(output, 'junit.xml')
  const xml = readFileSync(junitPath, 'utf8')
  execFileSync('xmllint', ['--noout', junitPath])
  assert.match(xml, /<testsuites tests="\d+" failures="0" errors="[1-9]\d*" skipped="0"/)
  assert.match(xml, /<testsuite name="retest"/)
  assert.match(xml, /The run was stopped by SIGTERM\./)

  assert.match(run.stdout, /::error::The run was stopped by SIGTERM\./)
  const summary = readFileSync(summaryFile, 'utf8')
  assert.match(summary, /143 · interrupted, incomplete/)
  assert.match(summary, /\| Run \| The run was stopped by SIGTERM\. \|/)
})

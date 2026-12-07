import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { readRunFolder } from '../../src/store/read-run-folder.ts'
import { openApp } from './browser-harness.ts'
import { budgets, configSource, runCli, runProject, writeProject } from './cli-harness.ts'

describe('sharding, report merge and --repeat-each', () => {
  const passTest = (name: string): string => `import { expect, test } from '@rehearsal-labs/retest'

test(${JSON.stringify(name)}, async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Title').fill(${JSON.stringify(name)})
  await page.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByTestId('saved-task')).toHaveText(${JSON.stringify(name)})
})
`

  const failTest = `import { expect, test } from '@rehearsal-labs/retest'

test('checks a different title', async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Title').fill('Actual')
  await page.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByTestId('saved-task')).toHaveText('Expected', { timeout: 500 })
})
`

  test('three shares run every test once, their merge equals a whole run, and a missing share fails naming it', async (t) => {
    const app = await openApp(t)
    const root = await writeProject(t, {
      'retest.config.ts': configSource(`{ apps: { web: chrome({ baseUrl: ${JSON.stringify(app.url)} }) } }`),
      'tests/alpha.retest.ts': passTest('alpha saves'),
      'tests/beta.retest.ts': `${passTest('beta saves')}\n${failTest.replace("import { expect, test } from '@rehearsal-labs/retest'\n\n", '')}`,
      'tests/gamma.retest.ts': passTest('gamma saves'),
      'tests/delta.retest.ts': passTest('delta saves'),
    })

    const whole = await runProject(t, root, { timeouts: budgets() })
    assert.equal(whole.exit.code, 1, whole.stderr)
    assert.ok(whole.result !== undefined)
    const wholeIds = whole.result.files.flatMap((file) => file.tests).map((item) => item.testId).sort()
    const wholeFailed = whole.result.files.flatMap((file) => file.tests).filter((item) => item.status === 'failed').map((item) => item.testId)

    const shares = []
    for (const index of [1, 2, 3]) {
      const share = await runProject(t, root, { args: [`--shard=${index}/3`], timeouts: budgets() })
      shares.push(share)
    }

    const shareTestIds = shares.flatMap((share) => (share.result?.files ?? []).flatMap((file) => file.tests).map((item) => item.testId))
    assert.equal(new Set(shareTestIds).size, shareTestIds.length, 'no test ran twice')
    assert.deepEqual([...shareTestIds].sort(), wholeIds, 'three shares ran every test once')

    // Merge all three shares and compare with the whole run.
    const mergedDir = join(root, 'merged-report')
    const merged = await runCli(t, ['report', 'merge', ...shares.map((share) => share.output), '--output', mergedDir], { cwd: root })
    assert.equal(merged.exit.code, whole.exit.code, merged.stderr)
    assert.match(merged.stdout, /checks a different title/)
    assert.match(merged.stdout, /Exit\s+1/)
    assert.equal(existsSync(join(mergedDir, 'report.html')), true)

    const mergedFolder = readRunFolder(mergedDir)
    assert.deepEqual(mergedFolder.result.counts, whole.result.counts)
    const mergedFailed = mergedFolder.result.files.flatMap((file) => file.tests).filter((item) => item.status === 'failed').map((item) => item.testId)
    assert.deepEqual(mergedFailed, wholeFailed)
    const html = readFileSync(join(mergedDir, 'report.html'), 'utf8')
    assert.match(html, /data-exit-code="1" data-complete="true"/)
    assert.ok(!html.includes('cannot be shown'), 'failure screenshot was copied into merged folder')

    // Missing share 2/3 must exit non-zero and name share 2/3.
    const [firstShare, , thirdShare] = shares
    assert.ok(firstShare !== undefined && thirdShare !== undefined)
    const missingShare = await runCli(t, ['report', 'merge', firstShare.output, thirdShare.output, '--output', join(root, 'missing-out')], { cwd: root })
    assert.equal(missingShare.exit.code, 2)
    assert.match(missingShare.stderr, /2\/3/)

    // A missing folder path also exits non-zero and names it.
    const missingFolder = await runCli(t, ['report', 'merge', firstShare.output, 'no-such-share', thirdShare.output], { cwd: root })
    assert.equal(missingFolder.exit.code, 2)
    assert.match(missingFolder.stderr, /no-such-share/)
  })

  test('an empty share exits 0 and says so', async (t) => {
    const app = await openApp(t)
    const root = await writeProject(t, {
      'retest.config.ts': configSource(`{ apps: { web: chrome({ baseUrl: ${JSON.stringify(app.url)} }) } }`),
      'tests/only.retest.ts': passTest('only test'),
    })
    const empty = await runProject(t, root, { args: ['--shard=2/2'], reporter: 'human', timeouts: budgets() })
    assert.equal(empty.exit.code, 0, empty.stderr)
    assert.match(empty.stdout, /Share 2\/2 has no tests to run\./)
    assert.equal(empty.result?.counts.passed, 0)
  })

  test('--repeat-each 3 runs each test three times and fails the run if one repeat fails', async (t) => {
    let visits = 0
    const server = createServer((request, response) => {
      if (request.url !== '/') {
        response.writeHead(204)
        response.end()
        return
      }
      visits += 1
      const label = visits === 2 ? 'Flaked' : 'Ready'
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      response.end(`<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,"><p data-testid="state">${label}</p>`)
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => { server.closeAllConnections(); server.close() })
    const address = server.address()
    assert.ok(address !== null && typeof address === 'object')
    const url = `http://127.0.0.1:${address.port}`
    const root = await writeProject(t, {
      'retest.config.ts': configSource(`{ apps: { web: chrome({ baseUrl: ${JSON.stringify(url)} }) } }`),
      'tests/repeat.retest.ts': `import { expect, test } from '@rehearsal-labs/retest'

test('stays ready', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('state')).toHaveText('Ready', { timeout: 400 })
})
`,
    })
    const run = await runProject(t, root, { args: ['--repeat-each', '3'], reporter: 'human', timeouts: budgets() })
    assert.equal(run.exit.code, 1, run.stderr)
    const results = run.result?.files[0]?.tests ?? []
    assert.equal(results.length, 3)
    assert.deepEqual(results.map((item) => [item.repeat, item.status]), [[1, 'passed'], [2, 'failed'], [3, 'passed']])
    assert.deepEqual(run.result?.counts, { passed: 2, failed: 1, error: 0, notRun: 0, inconclusive: 0 })
    assert.match(run.stdout, /stays ready \(repeat 2\)/)
  })
})

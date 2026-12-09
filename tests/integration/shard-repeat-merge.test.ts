import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { readRunFolder } from '../../src/store/read-run-folder.ts'
import { openApp } from './browser-harness.ts'
import { appServerCommand, budgets, configSource, freePort, runCli, runProject, writeProject } from './cli-harness.ts'

describe('sharding, report merge and --repeat-each', () => {
  const passTest = (name: string): string => `import { expect, test } from 'retest'

test(${JSON.stringify(name)}, async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Title').fill(${JSON.stringify(name)})
  await page.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByTestId('saved-task')).toHaveText(${JSON.stringify(name)})
})
`

  const failTest = `import { expect, test } from 'retest'

test('checks a different title', async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Title').fill('Actual')
  await page.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByTestId('saved-task')).toHaveText('Expected', { timeout: 500 })
})
`

  // A page that reads Flaked on its second visit and Ready on every other one.
  async function flakyPage(t: TestContext): Promise<string> {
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
    return `http://127.0.0.1:${address.port}`
  }

  const readyTest = (name: string): string => `test(${JSON.stringify(name)}, async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('state')).toHaveText('Ready', { timeout: 400 })
})
`

  test('three shares equal a whole run, refuse missing or differently filtered shares, and catch a forged exit 0', async (t) => {
    const app = await openApp(t)
    const root = await writeProject(t, {
      'retest.config.ts': configSource(`{ apps: { web: chrome({ baseUrl: ${JSON.stringify(app.url)} }) } }`),
      'tests/alpha.retest.ts': passTest('alpha saves'),
      'tests/beta.retest.ts': `${passTest('beta saves')}\n${failTest.replace("import { expect, test } from 'retest'\n\n", '')}`,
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
    const [firstShare, secondShare, thirdShare] = shares
    assert.ok(firstShare !== undefined && secondShare !== undefined && thirdShare !== undefined)
    const missingShare = await runCli(t, ['report', 'merge', firstShare.output, thirdShare.output, '--output', join(root, 'missing-out')], { cwd: root })
    assert.equal(missingShare.exit.code, 2)
    assert.match(missingShare.stderr, /Share 2\/3 is missing/)

    // A missing folder path also exits non-zero and names it.
    const missingFolder = await runCli(t, ['report', 'merge', firstShare.output, 'no-such-share', thirdShare.output], { cwd: root })
    assert.equal(missingFolder.exit.code, 2)
    assert.match(missingFolder.stderr, /no-such-share/)

    // Shares made with different filters are refused, naming both folders.
    const filteredShare = await runProject(t, root, { args: ['--shard=2/3', '--grep', 'gamma'], timeouts: budgets() })
    assert.equal(filteredShare.exit.code, 0, filteredShare.stderr)
    const mismatch = await runCli(t, ['report', 'merge', firstShare.output, filteredShare.output, thirdShare.output, '--output', join(root, 'mismatch-out')], { cwd: root })
    assert.equal(mismatch.exit.code, 2)
    assert.match(mismatch.stderr, /different test selections/)
    assert.ok(mismatch.stderr.includes(firstShare.output) && mismatch.stderr.includes(filteredShare.output))

    // A share whose result.json is edited to exit 0 while holding a failed test still merges to exit 1.
    const forgedDir = join(root, 'forged-share-1')
    cpSync(firstShare.output, forgedDir, { recursive: true })
    const raw = JSON.parse(readFileSync(join(forgedDir, 'result.json'), 'utf8')) as Record<string, unknown>
    raw['exitCode'] = 0
    raw['status'] = 'passed'
    delete raw['failure']
    writeFileSync(join(forgedDir, 'result.json'), JSON.stringify(raw, null, 2))
    const forgedOut = join(root, 'forged-merged')
    const forged = await runCli(t, ['report', 'merge', forgedDir, secondShare.output, thirdShare.output, '--output', forgedOut], { cwd: root })
    assert.equal(forged.exit.code, 1, forged.stderr)
    assert.equal(readRunFolder(forgedOut).result.status, 'failed')
    assert.equal(readRunFolder(forgedOut).result.counts.failed, 1)
  })

  test('an empty share exits 0 when other shares have tests, while an unmatched --grep exits 2 in every share', async (t) => {
    const app = await openApp(t)
    const root = await writeProject(t, {
      'retest.config.ts': configSource(`{ apps: { web: chrome({ baseUrl: ${JSON.stringify(app.url)} }) } }`),
      'tests/alpha.retest.ts': passTest('alpha test'),
      'tests/beta.retest.ts': passTest('beta test'),
    })

    const empty = await runProject(t, root, { args: ['--shard=3/3'], reporter: 'human', timeouts: budgets() })
    assert.equal(empty.exit.code, 0, empty.stderr)
    assert.match(empty.stdout, /Share 3\/3 has no tests to run\./)
    assert.equal(empty.result?.counts.passed, 0)

    const wholeUnmatched = await runProject(t, root, { args: ['--grep', 'f0x typo'], timeouts: budgets() })
    assert.equal(wholeUnmatched.exit.code, 2)
    const expectedMessage = wholeUnmatched.result?.failure?.message
    assert.ok(expectedMessage !== undefined && expectedMessage.includes('f0x typo'))

    for (const index of [1, 2, 3]) {
      const share = await runProject(t, root, { args: [`--shard=${index}/3`, '--grep', 'f0x typo'], reporter: 'human', timeouts: budgets() })
      assert.equal(share.exit.code, 2, `share ${index}/3 should exit 2`)
      assert.equal(share.result?.failure?.message, expectedMessage)
      assert.doesNotMatch(share.stdout, /has no tests to run/)
    }
  })

  test('a file of setups alone is in no share, an empty share runs no setup, and the merge prints no server or browser start', async (t) => {
    const port = await freePort()
    const url = `http://127.0.0.1:${port}`
    const opens = "  await page.goto('/')\n  await expect(page.getByRole('heading')).toHaveText('Served by the app server')\n"
    const root = await writeProject(t, {
      'retest.config.ts': configSource(`{ apps: { web: chrome({ baseUrl: ${JSON.stringify(url)}, start: { command: ${JSON.stringify(appServerCommand(port))}, ready: ${JSON.stringify(url)} } }) }, states: ['opened'] }`),
      'tests/a.setup.retest.ts': `import { expect, test } from 'retest'\n\ntest.setup('opened', async ({ page }) => {\n${opens}})\n`,
      'tests/b.retest.ts': `import { expect, test } from 'retest'\n\ntest('starts from the opened page', { state: 'opened' }, async ({ page }) => {\n${opens}})\n`,
    })

    const first = await runProject(t, root, { args: ['--shard=1/2'], reporter: 'human', timeouts: budgets() })
    assert.equal(first.exit.code, 0, first.stderr)
    assert.deepEqual(first.result?.files.flatMap((file) => file.tests).map((item) => item.name).sort(), ['opened', 'starts from the opened page'])
    assert.match(first.stdout, /web {2}started, /)
    const second = await runProject(t, root, { args: ['--shard=2/2'], reporter: 'human', timeouts: budgets() })
    assert.equal(second.exit.code, 0, second.stderr)
    assert.match(second.stdout, /Share 2\/2 has no tests to run\./)
    assert.deepEqual(second.result?.files, [])

    const merged = await runCli(t, ['report', 'merge', first.output, second.output, '--output', join(root, 'merged')], { cwd: root })
    assert.equal(merged.exit.code, 0, merged.stderr)
    assert.match(merged.stdout, /starts from the opened page/)
    assert.doesNotMatch(merged.stdout, /web {2}started/, 'the merge started no server')
    assert.doesNotMatch(merged.stdout, /started web=/, 'the merge started no browser')
  })

  test('test.only with three shares runs only what the whole run runs', async (t) => {
    const app = await openApp(t)
    const root = await writeProject(t, {
      'retest.config.ts': configSource(`{ apps: { web: chrome({ baseUrl: ${JSON.stringify(app.url)} }) } }`),
      'tests/alpha.retest.ts': passTest('focused test').replace('test(', 'test.only('),
      'tests/beta.retest.ts': passTest('beta test'),
      'tests/gamma.retest.ts': passTest('gamma test'),
    })

    const whole = await runProject(t, root, { args: ['--allow-only'], timeouts: budgets() })
    assert.equal(whole.exit.code, 0, whole.stderr)
    assert.deepEqual(whole.result?.counts, { passed: 1, failed: 0, error: 0, notRun: 0, inconclusive: 0 })

    const shares = []
    for (const index of [1, 2, 3]) {
      const share = await runProject(t, root, { args: [`--shard=${index}/3`, '--allow-only'], timeouts: budgets() })
      assert.equal(share.exit.code, 0, `share ${index}/3 failed: ${share.stderr}`)
      shares.push(share)
    }
    const mergedDir = join(root, 'only-merged')
    const merged = await runCli(t, ['report', 'merge', ...shares.map((share) => share.output), '--output', mergedDir], { cwd: root })
    assert.equal(merged.exit.code, 0, merged.stderr)
    const mergedResult = readRunFolder(mergedDir).result
    assert.deepEqual(mergedResult.counts, whole.result?.counts)
    assert.deepEqual(mergedResult.narrowed, whole.result?.narrowed)
  })

  test('--repeat-each 3 fails on repeat 2, names the repeat, and inspect opens repeat 2 from the agent hint', async (t) => {
    const url = await flakyPage(t)
    const root = await writeProject(t, {
      'retest.config.ts': configSource(`{ apps: { web: chrome({ baseUrl: ${JSON.stringify(url)} }) } }`),
      'tests/repeat.retest.ts': `import { expect, test } from 'retest'\n\n${readyTest('stays ready')}`,
    })
    const run = await runProject(t, root, { args: ['--repeat-each', '3'], reporter: 'agent', timeouts: budgets() })
    assert.equal(run.exit.code, 1, run.stderr)
    const results = run.result?.files[0]?.tests ?? []
    assert.equal(results.length, 3)
    assert.deepEqual(results.map((item) => [item.repeat, item.status]), [[1, 'passed'], [2, 'failed'], [3, 'passed']])
    assert.deepEqual(run.result?.counts, { passed: 2, failed: 1, error: 0, notRun: 0, inconclusive: 0 })
    assert.match(run.stdout, /stays ready \(repeat 2\)/)

    const nextLine = run.stdout.split('\n').find((line) => line.startsWith('next: '))
    assert.ok(nextLine !== undefined && nextLine.includes('--repeat 2'))
    const inspect = await runCli(t, ['inspect', run.output, '--test', 'tests/repeat.retest.ts > stays ready', '--repeat', '2', '--json'], { cwd: root })
    assert.equal(inspect.exit.code, 0, inspect.stderr)
    const report = JSON.parse(inspect.stdout) as { test: { repeat?: number; status: string } }
    assert.deepEqual([report.test.repeat, report.test.status], [2, 'failed'])
  })

  test('--retries with --repeat-each retries each repeat on its own, and its card and inspect --repeat name the repeat and its attempts', async (t) => {
    const url = await flakyPage(t)
    const root = await writeProject(t, {
      'retest.config.ts': configSource(`{ apps: { web: chrome({ baseUrl: ${JSON.stringify(url)} }) } }`),
      'tests/repeat.retest.ts': `import { expect, test } from 'retest'\n\n${readyTest('stays ready')}`,
    })
    const run = await runProject(t, root, { args: ['--repeat-each', '3', '--retries', '1'], reporter: 'agent', timeouts: budgets() })
    assert.equal(run.exit.code, 0, run.stderr)
    const results = run.result?.files[0]?.tests ?? []
    assert.deepEqual(results.map((item) => [item.repeat, item.status, item.attempts]), [[1, 'passed', undefined], [2, 'unsteady', 2], [3, 'passed', undefined]])
    assert.equal(run.result?.status, 'unsteady')
    assert.match(run.stdout, /^unsteady \S+ stays ready \(repeat 2\)$/m)
    assert.match(run.stdout, /^ {2}attempts 2, the last one passed$/m)

    const inspect = await runCli(t, ['inspect', run.output, '--test', 'tests/repeat.retest.ts > stays ready', '--repeat', '2'], { cwd: root, env: { NO_COLOR: '1' } })
    assert.equal(inspect.exit.code, 0, inspect.stderr)
    assert.match(inspect.stdout, /started retry 1/)
    assert.match(inspect.stdout, /stays ready \(repeat 2\)/)
    assert.match(inspect.stdout, /^ +Attempts +2, the last one passed$/m)
  })

  test('shares run with different retries still merge, and a merged run whose only trouble is an unsteady test is unsteady and exits 0', async (t) => {
    const url = await flakyPage(t)
    const root = await writeProject(t, {
      'retest.config.ts': configSource(`{ apps: { web: chrome({ baseUrl: ${JSON.stringify(url)} }) } }`),
      'tests/alpha.retest.ts': `import { expect, test } from 'retest'\n\n${readyTest('alpha first')}\n${readyTest('alpha second')}`,
      'tests/beta.retest.ts': `import { expect, test } from 'retest'\n\n${readyTest('beta')}`,
    })
    const retried = await runProject(t, root, { args: ['--shard=1/2', '--retries', '1'], timeouts: budgets() })
    const plain = await runProject(t, root, { args: ['--shard=2/2'], timeouts: budgets() })
    assert.deepEqual([retried.exit.code, retried.result?.status, plain.exit.code], [0, 'unsteady', 0], retried.stderr)

    const mergedDir = join(root, 'merged-unsteady')
    const merged = await runCli(t, ['report', 'merge', retried.output, plain.output, '--output', mergedDir], { cwd: root, env: { NO_COLOR: '1' } })
    assert.equal(merged.exit.code, 0, merged.stderr)
    assert.match(merged.stdout, /Unsteady +1 test did not pass at first, then passed on a retry/)
    const result = readRunFolder(mergedDir).result
    assert.deepEqual([result.status, result.exitCode, result.counts], ['unsteady', 0, { passed: 2, failed: 0, error: 0, notRun: 0, inconclusive: 0, unsteady: 1 }])
    assert.equal(result.files.flatMap((file) => file.tests).find((item) => item.status === 'unsteady')?.attempts, 2)
  })
})

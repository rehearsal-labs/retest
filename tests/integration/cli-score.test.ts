import type { TestContext } from 'node:test'
import type { ScoreResult } from '../../src/runner/score.ts'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { openApp } from './browser-harness.ts'
import { configSource, runCli, scratchFolder, writeProject } from './cli-harness.ts'
import { engineUnderTest } from './engines.ts'

// `retest score <url>` against small local pages, in Chromium, from a folder whose config would fail if it were read.

const icon = '<svg width="16" height="16"></svg>'

const pages: Readonly<Record<string, string>> = {
  // Controls no person can see are not counted: hidden, cut off whole by a container, in a fixed sheet below the
  // viewport, or faded out and taking no pointer.
  '/clean': `<!doctype html><title>Tasks</title><main><h1>Tasks</h1><label>Task <input></label><button>Add</button><a href="/clean">Home</a>
    <button hidden>${icon}</button><div style="display: none"><button>${icon}</button></div>
    <div style="overflow: hidden; width: 300px"><aside style="transform: translateX(100%)"><button>${icon}</button></aside></div>
    <nav style="position: fixed; bottom: 0; left: 0; width: 100%; transform: translateY(100%)"><button>${icon}</button><a href="/clean">Home</a></nav>
    <div style="height: 0; overflow: hidden"><button>Add</button></div><button style="opacity: 0; pointer-events: none">${icon}</button></main>`,
  '/names': `<!doctype html><title>Names</title>
    <button class="icon edit">${icon}</button><button class="icon trash">${icon}</button><button data-testid="trash">${icon}</button>
    <main><h2>Milk</h2><button>Delete</button><h2>Eggs</h2><button>Delete</button></main><a href="/clean">Home</a>`,
  '/layout': `<!doctype html><title>Layout</title><style>body { margin: 0 }</style><button>Save</button><div style="width: 2000px; height: 10px"></div>
    <a href="/clean" style="display: inline-block; margin-left: 1250px; white-space: nowrap">Far away</a><img src="/missing.png" alt="Logo"><img src="/gone.png" style="display: none">`,
  '/blank': '<!doctype html><title>Blank</title><body> <div id="app"></div></body>',
  '/logo.svg': '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><text y="20">Tasks</text></svg>',
  '/errors': `<!doctype html><title>Errors</title><button>Save</button>
    <script>console.error('could not read the tasks'); fetch('/api/tasks', { method: 'POST' }); setTimeout(() => { throw new Error('tasks is undefined') })</script>`,
}

async function serve(t: TestContext): Promise<string> {
  const server = createServer((request, response) => {
    if (request.url === '/api/tasks') return response.writeHead(500, { 'content-type': 'application/json' }).end('{"error":"down"}')
    if (request.url === '/start') return response.writeHead(302, { location: '/names' }).end()
    const html = pages[request.url ?? '']
    const type = request.url?.endsWith('.svg') === true ? 'image/svg+xml' : 'text/html; charset=utf-8'
    response.writeHead(html === undefined ? 404 : 200, { 'content-type': type }).end(html ?? 'Not found')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  return `http://127.0.0.1:${address.port}`
}

// The address of a port that was just free, which refuses the connection.
async function closedAddress(): Promise<string> {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  server.close()
  await once(server, 'close')
  return `http://127.0.0.1:${address.port}`
}

// A folder with a config that throws as it loads, so a score that read it would fail.
async function projectFolder(t: TestContext): Promise<string> {
  const folder = await scratchFolder(t)
  await writeFile(join(folder, 'retest.config.ts'), "throw new Error('retest score read the config')\n")
  return folder
}

async function score(t: TestContext, args: readonly string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const run = await runCli(t, ['score', ...args], { cwd: await projectFolder(t) })
  return { code: run.exit.code, stdout: run.stdout, stderr: run.stderr }
}

function json(stdout: string): ScoreResult {
  const parsed: ScoreResult = JSON.parse(stdout)
  return parsed
}

describe('retest score <url>', () => {
  test('a clean page scores 100, with --json matching the result type, and --min-score 100 passes', async (t) => {
    const site = await serve(t)
    const run = await score(t, [`${site}/clean`, '--json', '--min-score', '100'])
    assert.equal(run.code, 0, run.stderr)
    assert.deepEqual(json(run.stdout), {
      mode: 'url',
      score: 100,
      parts: [
        { id: 'naming', points: 35, max: 35, facts: '3 of 3 controls named' },
        { id: 'unique', points: 25, max: 25, facts: '3 of 3 named controls unique' },
        { id: 'layout', points: 20, max: 20, facts: '4 of 4 checks clean' },
        { id: 'runtime', points: 20, max: 20, facts: '0 uncaught errors, 0 console errors, 0 answers with a 5xx status' },
      ],
      pages: 1,
      fixes: [],
      exitCode: 0,
    })
  })

  test('unnamed icon buttons and duplicate names lose points on fix lines that find them, after a redirect, and --min-score above the score exits 1', async (t) => {
    const site = await serve(t)
    const run = await score(t, [`${site}/start`, '--min-score', '90'])
    assert.equal(run.code, 1, run.stderr)
    assert.equal(run.stdout, [
      `retest score: 71 / 100 for ${site}/names`,
      '',
      '  Named controls  23/35  4 of 6 controls named',
      '  Unique names    8/25   1 of 3 named controls unique',
      '  Layout          20/20  4 of 4 checks clean',
      '  Runtime errors  20/20  0 uncaught errors, 0 console errors, 0 answers with a 5xx status',
      '',
      'Fix next:',
      `  1. (+17 pts) ${site}/names: 2 buttons are named "Delete", under heading "Milk" and under heading "Eggs". Give each a name of its own, such as an aria-label that names its item.`,
      `  2. (+12 pts) ${site}/names: 2 buttons have no name: <button class="icon edit"> and <button class="icon trash">. Give each a name people can read or hear: its text, a label or an aria-label. A data-testid only helps a test find them.`,
      '',
      '71 is below --min-score 90.',
      '',
    ].join('\n'))
  })

  test('sideways scroll, a link past the right edge and a broken image lose layout points, and a hidden image does not', async (t) => {
    const site = await serve(t)
    const result = json((await score(t, [`${site}/layout`, '--json'])).stdout)
    assert.deepEqual(result.parts[2], { id: 'layout', points: 5, max: 20, facts: 'scrolls sideways at 1280 pixels wide, 1 control past the right edge and 1 broken image' })
    assert.deepEqual(result.fixes.slice(-3), [
      { points: 5, where: `${site}/layout`, what: 'The page is 2000 pixels wide, so it scrolls sideways at 1280 pixels wide. Find what runs past the right edge and let it wrap or shrink.' },
      { points: 5, where: `${site}/layout`, what: '1 link ends past the right edge at 1280 pixels wide. Let it wrap or shrink to fit.' },
      { points: 5, where: `${site}/layout`, what: `1 image did not load: ${site}/missing.png. Fix each address.` },
    ])
  })

  test('an uncaught error, a console error and a 500 answer lose runtime points, and --agent ends with the next step', async (t) => {
    const site = await serve(t)
    const run = await score(t, [`${site}/errors`, '--agent', '--min-score', '70'])
    assert.equal(run.code, 0, run.stderr)
    assert.match(run.stdout, /^ {2}Runtime errors {2}0\/20 {3}1 uncaught error, 1 console error, 1 answer with a 5xx status$/m)
    assert.match(run.stdout, /\(\+7 pts\) .*\/errors: The page had 1 uncaught error, first: Error: tasks is undefined\. Fix the code that throws it\./)
    assert.match(run.stdout, /\(\+7 pts\) .*\/errors: The page had 1 console error, first: could not read the tasks\. Fix what logs it\./)
    assert.match(run.stdout, new RegExp(`\\(\\+6 pts\\) .*/errors: The page had 1 answer with a 5xx status, first: POST ${site.replaceAll('.', '\\.')}/api/tasks answered 500\\. Fix the server's answer\\.`))
    assert.ok(run.stdout.endsWith('\nFix the first line, then run the same retest score command again.\n'), run.stdout)
  })

  test('a server that refuses the connection and a page that answers 404 each exit 2', async (t) => {
    const site = await serve(t)
    const closed = await closedAddress()
    const unanswered = await score(t, [`${closed}/`])
    assert.equal(unanswered.code, 2)
    assert.equal(unanswered.stdout, '')
    assert.match(unanswered.stderr, /^error: Retest could not score http:\/\/127\.0\.0\.1:\d+\/: Could not open http:\/\/127\.0\.0\.1:\d+\/: net::ERR_CONNECTION_REFUSED/)
    const missing = await score(t, [`${site}/missing`])
    assert.equal(missing.code, 2)
    assert.equal(missing.stderr, `error: Retest could not score ${site}/missing: The page answered 404, so there is no page to grade.\n`)
  })

  test('a page with no text and no control, and a document with no body, each exit 2', async (t) => {
    const site = await serve(t)
    const blank = await score(t, [`${site}/blank`])
    assert.deepEqual([blank.code, blank.stdout, blank.stderr], [2, '', `error: Retest could not score ${site}/blank: The page has no text and no control, so there is no page to grade.\n`])
    const logo = await score(t, [`${site}/logo.svg`])
    assert.deepEqual([logo.code, logo.stdout, logo.stderr], [2, '', `error: Retest could not score ${site}/logo.svg: The page has no body, so there is no page to grade.\n`])
  })
})

// A suite on the task app's notes page: an honest test, a hollow one that passes when the save fails, and a test that
// ends on a page with two icon buttons that have no name.
const suiteTests = `import { randomUUID } from 'node:crypto'
import { expect, test } from 'retest'

const add = async (page, note) => {
  await page.goto('/notes')
  await page.getByLabel('Note', { exact: true }).fill(note)
  await page.getByRole('button', { name: 'Add to inbox' }).click()
}

test('shows the note the server saved', async ({ page }) => {
  const note = \`Milk \${randomUUID().slice(0, 8)}\`
  await add(page, note)
  await expect(page.getByRole('status')).toHaveText(\`Saved \${note}\`)
})

test('shows the note before the server answers', async ({ page }) => {
  const note = \`Eggs \${randomUUID().slice(0, 8)}\`
  await add(page, note)
  await expect(page.getByRole('listitem').filter({ hasText: note })).toBeVisible()
})

test('opens the tools', async ({ page }) => {
  await page.goto('/notes/tools')
  await expect(page.getByRole('heading', { name: 'Tools' })).toBeVisible()
})
`

describe('retest score [files...]', () => {
  test('a suite gets its strict and kill-rate parts from verify and its app parts from the pages its tests end on', async (t) => {
    const app = await openApp(t)
    const root = await writeProject(t, { 'retest.config.ts': configSource(`{ apps: { web: ${engineUnderTest().target(`baseUrl: ${JSON.stringify(app.url)}`)} } }`), 'tests/suite.retest.ts': suiteTests })
    const env = engineUnderTest().environment
    const hollow = `tests/suite.retest.ts:${suiteTests.split('\n').findIndex((line) => line.includes('before the server answers')) + 1}`
    const tools = `${app.url}/notes/tools`

    const scored = await runCli(t, ['score', 'tests/suite.retest.ts', '--json', '--min-score', '90'], { cwd: root, env })
    assert.equal(scored.exit.code, 1, scored.stderr)
    assert.deepEqual(json(scored.stdout), {
      mode: 'suite',
      score: 86,
      parts: [
        { id: 'strict', points: 25, max: 25, facts: '3 of 3 tests strict' },
        { id: 'kill-rate', points: 26, max: 35, facts: '3 of 4 mutants killed' },
        { id: 'naming', points: 9, max: 14, facts: '4 of 6 controls named' },
        { id: 'unique', points: 10, max: 10, facts: '4 of 4 named controls unique' },
        { id: 'layout', points: 8, max: 8, facts: '8 of 8 checks clean' },
        { id: 'runtime', points: 8, max: 8, facts: '0 uncaught errors, 0 console errors, 0 answers with a 5xx status' },
      ],
      pages: 2,
      fixes: [
        { points: 9, where: hollow, what: 'The test still passes when POST /notes/api/inbox answers 500. Check what the server kept, such as the record after a reload.' },
        { points: 5, where: tools, what: '2 buttons have no name: <button type="button" class="icon undo"> and <button type="button" class="icon redo">. Give each a name people can read or hear: its text, a label or an aria-label. A data-testid only helps a test find them.' },
      ],
      exitCode: 1,
    })

    const shown = await runCli(t, ['score', 'tests/suite.retest.ts', '--min-score', '80'], { cwd: root, env })
    assert.equal(shown.exit.code, 0, shown.stderr)
    assert.equal(shown.stdout, [
      'retest score: 86 / 100 (test honesty 51/60, app testability 35/40)',
      '',
      'Test honesty',
      '  Strict tests    25/25  3 of 3 tests strict',
      '  Mutants killed  26/35  3 of 4 mutants killed',
      '',
      'App testability (2 pages)',
      '  Named controls  9/14   4 of 6 controls named',
      '  Unique names    10/10  4 of 4 named controls unique',
      '  Layout          8/8    8 of 8 checks clean',
      '  Runtime errors  8/8    0 uncaught errors, 0 console errors, 0 answers with a 5xx status',
      '',
      'Fix next:',
      `  1. (+9 pts) ${hollow}: The test still passes when POST /notes/api/inbox answers 500. Check what the server kept, such as the record after a reload.`,
      `  2. (+5 pts) ${tools}: 2 buttons have no name: <button type="button" class="icon undo"> and <button type="button" class="icon redo">. Give each a name people can read or hear: its text, a label or an aria-label. A data-testid only helps a test find them.`,
      '',
    ].join('\n'))

    const both = await runCli(t, ['score', 'tests/suite.retest.ts', app.url], { cwd: root, env })
    assert.equal(both.exit.code, 2)
    assert.match(both.stderr, /retest score grades a page or test files, not both, so give it an address or files\./)

    const bareHost = await runCli(t, ['score', 'localhost:3000'], { cwd: root, env })
    assert.equal(bareHost.exit.code, 2)
    assert.match(bareHost.stderr, /Include http:\/\/ or https:\/\/ in the address, such as http:\/\/localhost:3000\./)
  })
})

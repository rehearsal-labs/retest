import type { TestContext } from 'node:test'
import type { ScoreResult } from '../../src/runner/score.ts'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { runCli, scratchFolder } from './cli-harness.ts'

// `retest score <url>` against small local pages, in Chromium, from a folder whose config would fail if it were read.

const icon = '<svg width="16" height="16"></svg>'

const pages: Readonly<Record<string, string>> = {
  // Controls no person can see are not counted: hidden, cut off whole by a container, or faded out and taking no pointer.
  '/clean': `<!doctype html><title>Tasks</title><main><h1>Tasks</h1><label>Task <input></label><button>Add</button><a href="/clean">Home</a>
    <button hidden>${icon}</button><div style="display: none"><button>${icon}</button></div>
    <div style="overflow: hidden; width: 300px"><aside style="transform: translateX(100%)"><button>${icon}</button></aside></div>
    <div style="height: 0; overflow: hidden"><button>Add</button></div><button style="opacity: 0; pointer-events: none">${icon}</button></main>`,
  '/names': `<!doctype html><title>Names</title>
    <button class="icon edit">${icon}</button><button class="icon trash">${icon}</button><button data-testid="trash">${icon}</button>
    <main><h2>Milk</h2><button>Delete</button><h2>Eggs</h2><button>Delete</button></main><a href="/clean">Home</a>`,
  '/layout': `<!doctype html><title>Layout</title><style>body { margin: 0 }</style><button>Save</button><div style="width: 2000px; height: 10px"></div>
    <a href="/clean" style="display: inline-block; margin-left: 1250px; white-space: nowrap">Far away</a><img src="/missing.png" alt="Logo"><img src="/gone.png" style="display: none">`,
  '/errors': `<!doctype html><title>Errors</title><button>Save</button>
    <script>console.error('could not read the tasks'); fetch('/api/tasks', { method: 'POST' }); setTimeout(() => { throw new Error('tasks is undefined') })</script>`,
}

async function serve(t: TestContext): Promise<string> {
  const server = createServer((request, response) => {
    if (request.url === '/api/tasks') return response.writeHead(500, { 'content-type': 'application/json' }).end('{"error":"down"}')
    if (request.url === '/start') return response.writeHead(302, { location: '/names' }).end()
    const html = pages[request.url ?? '']
    response.writeHead(html === undefined ? 404 : 200, { 'content-type': 'text/html; charset=utf-8' }).end(html ?? 'Not found')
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
      `  2. (+12 pts) ${site}/names: 2 buttons have no name: <button class="icon edit"> and <button class="icon trash">. Add an aria-label, a label or a data-testid.`,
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

  test('a server that refuses the connection, a page that answers 404 and a file name each exit 2', async (t) => {
    const site = await serve(t)
    const closed = await closedAddress()
    const unanswered = await score(t, [`${closed}/`])
    assert.equal(unanswered.code, 2)
    assert.equal(unanswered.stdout, '')
    assert.match(unanswered.stderr, /^error: Retest could not score http:\/\/127\.0\.0\.1:\d+\/: Could not open http:\/\/127\.0\.0\.1:\d+\/: net::ERR_CONNECTION_REFUSED/)
    const missing = await score(t, [`${site}/missing`])
    assert.equal(missing.code, 2)
    assert.equal(missing.stderr, `error: Retest could not score ${site}/missing: The page answered 404, so there is no page to grade.\n`)
    const file = await score(t, ['tests/tasks.retest.ts'])
    assert.equal(file.code, 2)
    assert.match(file.stderr, /retest score takes the address of a page, such as retest score http:\/\/localhost:3000/)
  })
})

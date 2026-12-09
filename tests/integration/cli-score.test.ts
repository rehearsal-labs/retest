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

const pages: Readonly<Record<string, string>> = {
  '/clean': '<!doctype html><title>Tasks</title><main><h1>Tasks</h1><label>Task <input></label><button>Add</button><a href="/clean">Home</a></main>',
  '/names': `<!doctype html><title>Names</title>
    <button><svg width="16" height="16"></svg></button><button><svg width="16" height="16"></svg></button><button data-testid="trash"><svg width="16" height="16"></svg></button>
    <ul><li>Milk <button>Delete</button></li><li>Eggs <button>Delete</button></li></ul><a href="/clean">Home</a>`,
  '/layout': '<!doctype html><title>Layout</title><style>body { margin: 0 }</style><button>Save</button><div style="width: 2000px; height: 10px"></div><img src="/missing.png" alt="Logo">',
  '/errors': `<!doctype html><title>Errors</title><button>Save</button>
    <script>console.error('could not read the tasks'); fetch('/api/tasks', { method: 'POST' })</script>`,
}

async function serve(t: TestContext): Promise<string> {
  const server = createServer((request, response) => {
    if (request.url === '/api/tasks') return response.writeHead(500, { 'content-type': 'application/json' }).end('{"error":"down"}')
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
        { id: 'naming', points: 35, max: 35, facts: 'all 3 controls have a name' },
        { id: 'unique', points: 25, max: 25, facts: 'all 3 named controls are unique' },
        { id: 'layout', points: 20, max: 20, facts: '4 of 4 checks clean' },
        { id: 'runtime', points: 20, max: 20, facts: '0 uncaught errors, 0 console errors, 0 answers with a 5xx status' },
      ],
      pages: 1,
      fixes: [],
      exitCode: 0,
    })
  })

  test('unnamed icon buttons and duplicate names lose points on fix lines, and --min-score above the score exits 1', async (t) => {
    const site = await serve(t)
    const run = await score(t, [`${site}/names`, '--min-score', '90'])
    assert.equal(run.code, 1, run.stderr)
    assert.equal(run.stdout, [
      `retest score: 71 / 100 for ${site}/names`,
      '',
      '  Named controls  23/35  2 of 6 controls have no name',
      '  Unique names    8/25   2 of 3 named controls share a role and name',
      '  Layout          20/20  4 of 4 checks clean',
      '  Runtime errors  20/20  0 uncaught errors, 0 console errors, 0 answers with a 5xx status',
      '',
      'Fix next:',
      `  1. (+17 pts) ${site}/names: 2 buttons are named "Delete". Give each a name of its own, such as an aria-label that names its item.`,
      `  2. (+12 pts) ${site}/names: 2 buttons have no name. Add an aria-label, a label or a data-testid.`,
      '',
    ].join('\n'))
  })

  test('sideways scroll and a broken image lose layout points', async (t) => {
    const site = await serve(t)
    const result = json((await score(t, [`${site}/layout`, '--json'])).stdout)
    assert.deepEqual(result.parts[2], { id: 'layout', points: 10, max: 20, facts: 'scrolls sideways at 1280 pixels and 1 broken image' })
    assert.deepEqual(result.fixes, [
      { points: 5, where: `${site}/layout`, what: 'The page is 2000 pixels wide in a 1280 pixel viewport. Find what runs past the right edge and let it wrap or shrink.' },
      { points: 5, where: `${site}/layout`, what: `1 image did not load: ${site}/missing.png. Fix each address.` },
    ])
  })

  test('a console error and a 500 answer lose runtime points, and --agent ends with the next step', async (t) => {
    const site = await serve(t)
    const run = await score(t, [`${site}/errors`, '--agent', '--min-score', '80'])
    assert.equal(run.code, 0, run.stderr)
    assert.match(run.stdout, /^ {2}Runtime errors {2}7\/20 {3}0 uncaught errors, 1 console error, 1 answer with a 5xx status$/m)
    assert.match(run.stdout, /\(\+7 pts\) .*\/errors: The page had 1 console error, first: could not read the tasks\. Fix what logs it\./)
    assert.match(run.stdout, /\(\+6 pts\) .*\/errors: The page had 1 answer with a 5xx status, first: POST \/api\/tasks answered 500\. Fix the server's answer\./)
    assert.ok(run.stdout.endsWith(`\nFix the first line, then run retest score ${site}/errors again.\n`), run.stdout)
  })

  test('an address that does not answer exits 2, and so does a file name', async (t) => {
    const site = await serve(t)
    const closed = `${site.replace(/:\d+$/, '')}:9`
    const unanswered = await score(t, [`${closed}/`])
    assert.equal(unanswered.code, 2)
    assert.equal(unanswered.stdout, '')
    assert.match(unanswered.stderr, /^error: Retest could not score http:\/\/127\.0\.0\.1:9\/: Could not open http:\/\/127\.0\.0\.1:9\/: net::ERR_/)
    const file = await score(t, ['tests/tasks.retest.ts'])
    assert.equal(file.code, 2)
    assert.match(file.stderr, /retest score takes the address of a page, such as retest score http:\/\/localhost:3000/)
  })
})

import type { TestContext } from 'node:test'
import type { VerifyResult } from '../../src/protocol/verify.ts'
import type { ScoreResult } from '../../src/runner/score.ts'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { isPlainObject } from '../../src/protocol/schema.ts'
import { browserPath, openApp, servePages } from './browser-harness.ts'
import { configSource, environmentOutsideJob, scratchFolder, sourceCommand, writeProject } from './cli-harness.ts'

// The verify and score tools of a real `retest mcp`, in Chromium: each answers the JSON its command's --json prints, and
// standard output holds the one answer and nothing else.

type Called = { text: string; isError: boolean; stderr: string }

// One tool call in 2026-07-28, which needs no handshake. Standard input ends once the answer is in, and the server
// ends with it.
async function callTool(t: TestContext, cwd: string, name: string, args: Readonly<Record<string, unknown>>): Promise<Called> {
  const tmp = join(await scratchFolder(t), 'tmp')
  await mkdir(tmp, { recursive: true })
  const [executable = process.execPath, ...leading] = sourceCommand
  const env = { ...environmentOutsideJob(), TMPDIR: tmp, ...(process.platform === 'win32' ? { TEMP: tmp, TMP: tmp } : {}) }
  const child = spawn(executable, [...leading, 'mcp'], { cwd, env, windowsHide: true })
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', (text: string) => {
    stdout += text
    if (stdout.includes('\n')) child.stdin.end()
  })
  child.stderr.setEncoding('utf8').on('data', (text: string) => (stderr += text))
  const closed = once(child, 'close')
  const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} }
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args, _meta: meta } })}\n`)
  const [code] = await closed
  assert.equal(code, 0, stderr)
  assert.equal(stdout.split('\n').length, 2, `standard output holds the one answer and nothing else: ${stdout}`)
  const message: unknown = JSON.parse(stdout)
  const result = isPlainObject(message) ? message['result'] : undefined
  const content = isPlainObject(result) ? result['content'] : undefined
  const [item] = Array.isArray(content) ? content : []
  assert.ok(isPlainObject(result) && isPlainObject(item) && typeof item['text'] === 'string', stdout)
  return { text: item['text'], isError: result['isError'] === true, stderr }
}

test('the score tool answers the JSON of retest score --json for a local page, in a folder with no config', async (t) => {
  const site = await servePages(t, { '/clean': '<!doctype html><title>Tasks</title><main><h1>Tasks</h1><label>Task <input></label><button>Add</button><a href="/clean">Home</a></main>' })
  const called = await callTool(t, await scratchFolder(t), 'score', { url: `${site.url}/clean` })

  assert.equal(called.isError, false, called.text)
  const result: ScoreResult = JSON.parse(called.text)
  assert.deepEqual([result.mode, result.score, result.parts.map((part) => part.id), result.pages, result.fixes, result.exitCode], ['url', 100, ['naming', 'unique', 'layout', 'runtime'], 1, [], 0])
})

test('the verify tool answers the JSON of retest verify --json: a hollow test survives one mutant and kills the other', async (t) => {
  const app = await openApp(t)
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: chromium({ executablePath: ${JSON.stringify(browserPath())}, baseUrl: ${JSON.stringify(app.url)} }) } }`),
    'tests/notes.retest.ts': `import { randomUUID } from 'node:crypto'
import { expect, test } from 'retest'

test('shows the note before the server answers', async ({ page }) => {
  const note = \`Milk \${randomUUID().slice(0, 8)}\`
  await page.goto('/notes')
  await page.getByLabel('Note', { exact: true }).fill(note)
  await page.getByRole('button', { name: 'Add to inbox' }).click()
  await expect(page.getByRole('listitem').filter({ hasText: note })).toBeVisible()
})
`,
  })
  const called = await callTool(t, root, 'verify', { files: ['tests/notes.retest.ts'] })

  assert.equal(called.isError, false, called.text)
  const result: VerifyResult = JSON.parse(called.text)
  assert.equal(result.exitCode, 1)
  assert.deepEqual(result.tests.map((each) => [each.name, each.baseline, each.mutants.map((mutant) => `${mutant.name}: ${mutant.outcome}`)]), [
    ['shows the note before the server answers', 'passed', ['network-fail: survived', 'skip-action: killed']],
  ])
  assert.deepEqual(result.totals, { tests: 1, killed: 1, survived: 1, notApplicable: 0, error: 0, leftOut: 0 })
})

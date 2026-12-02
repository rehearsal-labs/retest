import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { budgets, configSource, runProject, writeProject } from './cli-harness.ts'

// What watching a typed secret costs the page under test: the page counts the tiny tasks its own thread runs each second,
// for three seconds before a secret goes into a field and eight after, once with a text field, which has the page looked
// at, and once with a password field, which does not. The fill itself holds a large page's thread for seconds, so what
// counts is the last four seconds, once the fill's work is done. A measurement, run when RETEST_MEASURE_LOOK_COST is set:
// it prints the medians and judges nothing.

type Engine = 'chromium' | 'firefox' | 'webkit'
const engines = (process.env['RETEST_MEASURE_ENGINES'] ?? 'chromium,firefox').split(',').filter((name): name is Engine => name === 'chromium' || name === 'firefox' || name === 'webkit')
const sizes = (process.env['RETEST_MEASURE_SIZES'] ?? '1000,20000,100000').split(',').map(Number)
const measuring = process.env['RETEST_MEASURE_LOOK_COST'] === undefined ? 'a measurement, run with RETEST_MEASURE_LOOK_COST set' : false
const value = 'pk-live-7Rq2x91vTpL4w8zN'

function page(elements: number, type: 'text' | 'password' | 'emptied'): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Cost</title><link rel="icon" href="data:,"></head>
<body><label>Key <input type="${type === 'password' ? 'password' : 'text'}"></label><div id="bulk" style="display:none"></div>
<script>
const holder = document.getElementById('bulk'); for (let at = 0; at < ${elements}; at++) holder.appendChild(document.createElement('i'))
const channel = new MessageChannel()
let count = 0
let second = performance.now()
channel.port1.onmessage = () => {
  count++
  const now = performance.now()
  if (now - second >= 1000) { navigator.sendBeacon('/count', String(count)); count = 0; second = now }
  channel.port2.postMessage(0)
}
channel.port2.postMessage(0)
</script></body></html>`
}

async function serve(t: TestContext, html: string, counts: number[]): Promise<string> {
  const server = createServer((request, response) => {
    if (request.url === '/count') {
      let body = ''
      request.on('data', (chunk: Buffer) => { body += chunk.toString() })
      request.on('end', () => { counts.push(Number(body)); response.end() })
      return
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    response.end(html)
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

const source = `import { secret, test } from '@rehearsal-labs/retest'
test('cost', async ({ page }) => {
  await page.goto('/')
  await new Promise((resolve) => setTimeout(resolve, 3500)) // three seconds counted before any secret
  await page.getByLabel('Key').fill(secret('apiKey'))
  await new Promise((resolve) => setTimeout(resolve, 8500)) // eight seconds counted while the secret is watched
})
`

// The same, and then the field is emptied, which has every look walk the whole page for two seconds.
const emptied = `import { secret, test } from '@rehearsal-labs/retest'
test('cost', async ({ page }) => {
  await page.goto('/')
  await new Promise((resolve) => setTimeout(resolve, 3500)) // three seconds counted before any secret
  await page.getByLabel('Key').fill(secret('apiKey'))
  await new Promise((resolve) => setTimeout(resolve, 8500)) // the fill's own work is done
  await page.getByLabel('Key').fill('')
  await new Promise((resolve) => setTimeout(resolve, 4500)) // the two seconds of whole walks, and after
})
`

function target(engine: Engine, baseUrl: string): string {
  const settings = `baseUrl: ${JSON.stringify(baseUrl)}`
  return engine === 'chromium' ? `chrome({ ${settings} })` : `{ browser: '${engine}', ${settings} }`
}

for (const engine of engines) {
  for (const type of ['text', 'password', 'emptied'] as const) {
    for (const elements of sizes) {
      test(`${engine}, a ${type} field, ${elements} elements: tiny tasks a second before and after the secret went in`, { skip: measuring, timeout: 120_000 }, async (t) => {
        const counts: number[] = []
        const url = await serve(t, page(elements, type), counts)
        const root = await writeProject(t, {
          'retest.config.ts': configSource(`{ apps: { web: ${target(engine, url)} }, secrets: { apiKey: env('RETEST_PIXELS_KEY') } }`),
          'cost.retest.ts': type === 'emptied' ? emptied : source,
        })
        const run = await runProject(t, root, { timeouts: budgets({ test: 60_000, setup: 30_000, cleanup: 15_000 }), env: { RETEST_PIXELS_KEY: value } }) // a whole test of eight seconds, with room for a loaded machine
        assert.ok(run.result, run.stderr)
        const median = (values: readonly number[]): number => [...values].sort((left, right) => left - right)[Math.floor(values.length / 2)] ?? 0
        const before = median(counts.slice(0, 3))
        // For an emptied field, the lowest of the last four seconds, which hold the two of whole walks after the emptying.
        const after = type === 'emptied' ? Math.min(...counts.slice(-5, -1)) : median(counts.slice(-5, -1))
        t.diagnostic(`${engine}, ${type}, ${elements} elements: before ${before}, after ${after}, ${Math.round((1 - after / before) * 100)}% fewer; every second ${JSON.stringify(counts)}`)
      })
    }
  }
}

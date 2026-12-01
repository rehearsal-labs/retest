import type { TestContext } from 'node:test'
import type { WebEngine } from '../../src/browser/contract.ts'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { budgets, configSource, runProject, testNamed, writeProject } from './cli-harness.ts'
import { drivenByPlaywright } from './engines.ts'

// Lane R3 (review 3): a key a test holds down with keyboard.down() and never lets up stays down to the test's end, and
// Retest lets nothing up for it (D152). What carries over to the next test of the same file in the same browser: nothing.
// Each test has a page of its own in a context of its own, so the next test's keys go with no Shift, and its page hears
// no key it did not send. The page notes every key it hears with whether Shift was down.

const engines: readonly WebEngine[] = ['chromium', 'firefox', 'webkit']
const skip = drivenByPlaywright() ? false : 'keyboard.down() is the Playwright driver one; run with RETEST_DRIVER=playwright'
const timeouts = budgets()

const page = `<!doctype html><meta charset="utf-8"><input aria-label="Name"><p data-testid="heard"></p><script>
  const heardList = []
  for (const type of ['keydown', 'keyup']) {
    addEventListener(type, (event) => {
      heardList.push(type + ':' + event.key + (event.shiftKey ? ':shift' : ''))
      document.querySelector('[data-testid="heard"]').textContent = heardList.join(' ')
    }, true)
  }
</script>`

const tests = `import { expect, test } from '@rehearsal-labs/retest'

test('holds Shift down and ends', async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Name').click()
  await page.keyboard.down('Shift')
  await expect(page.getByTestId('heard')).toHaveText('keydown:Shift:shift')
})

test('types after it in the same file', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('heard')).toHaveText('')
  await page.getByLabel('Name').pressSequentially('ab')
  await expect(page.getByLabel('Name')).toHaveValue('ab')
  await expect(page.getByTestId('heard')).toHaveText('keydown:a keyup:a keydown:b keyup:b')
})
`

async function serve(t: TestContext): Promise<string> {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    response.end(page)
  })
  server.listen(0)
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  return `http://127.0.0.1:${address.port}`
}

function targetOf(engine: WebEngine, baseUrl: string): string {
  return engine === 'chromium' ? `chrome({ baseUrl: ${JSON.stringify(baseUrl)} })` : `{ browser: '${engine}', baseUrl: ${JSON.stringify(baseUrl)} }`
}

for (const engine of engines) {
  test(`${engine}: a key one test leaves down is down in no later test of the file, whose page hears only its own keys`, { skip, timeout: 120_000 }, async (t) => {
    const baseUrl = await serve(t)
    const root = await writeProject(t, {
      'retest.config.ts': configSource(`{ apps: { web: ${targetOf(engine, baseUrl)} } }`),
      'tests/keys.retest.ts': tests,
    })
    const run = await runProject(t, root, { timeouts })
    for (const name of ['holds Shift down and ends', 'types after it in the same file']) {
      const result = testNamed(run, name)
      assert.equal(result.status, 'passed', `${name}: ${JSON.stringify(result.failure)}`)
    }
  })
}

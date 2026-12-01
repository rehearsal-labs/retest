import type { WebEngine } from '../../src/browser/contract.ts'
import assert from 'node:assert/strict'
import { randomInt } from 'node:crypto'
import { readdirSync } from 'node:fs'
import { test } from 'node:test'
import { servePages } from './browser-harness.ts'
import { eventsOf, hostScript, runHost, testNamed, writeProject } from './cli-harness.ts'
import { drivenByPlaywright } from './engines.ts'

// C-162 (R1): a run with an inbox, and no secret, no recording and no pixel rules, still has a pixel policy, so a code
// from an email typed into a field never stays in a picture. Retest 0.5.2 had none in such a run: a screenshot check
// after the code compared, and kept, a picture of the page with the code on it, and so did a failed test's screenshot.

const engines: readonly WebEngine[] = drivenByPlaywright() ? ['chromium', 'firefox', 'webkit'] : ['chromium']
const file = 'tests/code.retest.ts'

const codePage = `<!doctype html><meta charset="utf-8"><title>Code</title>
<label for="code">Code</label><input id="code" style="font-size:32px">
<p data-testid="status">Waiting</p>`

const tests = `import { expect, inbox, test } from '@rehearsal-labs/retest'

test('a code typed into a field keeps the page out of a screenshot check', async ({ page }) => {
  await page.goto('/')
  const message = await inbox('owner').latest()
  await page.getByLabel('Code').fill(message.code)
  await expect(page).toHaveScreenshot('code-typed')
})

test('a test that fails with a code in a field leaves no screenshot of it', async ({ page }) => {
  await page.goto('/')
  const message = await inbox('owner').latest()
  await page.getByLabel('Code').fill(message.code)
  await expect(page.getByTestId('status')).toHaveText('Never shown', { timeout: 500 }) // the check is meant to fail, soon
})
`

function targetOf(engine: WebEngine, baseUrl: string): string {
  return engine === 'chromium' ? `chrome({ baseUrl: ${JSON.stringify(baseUrl)} })` : `{ browser: '${engine}', baseUrl: ${JSON.stringify(baseUrl)} }`
}

for (const engine of engines) {
  test(`${engine}: an inbox switches the pixel policy on, so a code typed from it stays out of every picture`, async (t) => {
    const code = String(randomInt(10_000_000, 100_000_000))
    const site = await servePages(t, { '/': codePage })
    const config = `{
  apps: { web: ${targetOf(engine, site.url)} },
  inboxes: { owner: { messages: async () => [{ subject: 'Your code', from: 'noreply@tasks.test', text: 'Your code is ${code}', codes: ['${code}'], links: [], receivedAt: Date.now() }] } },
}`
    const root = await writeProject(t, { 'package.json': '{ "type": "module" }\n', 'host.ts': hostScript({ config, files: [file] }), [file]: tests })
    const run = await runHost(t, { cwd: root, command: [process.execPath, '--conditions=retest-source', 'host.ts'] })

    const compared = testNamed(run, 'a code typed into a field keeps the page out of a screenshot check')
    // A picture the policy refuses is Retest's own refusal, so the test ends as an error, not as the app's failure.
    assert.deepEqual([compared.status, compared.failure?.class], ['error', 'unsupported'], JSON.stringify(compared.failure))
    // The Playwright driver reads the field and finds it shows its text; Retest's own drivers read no field (C-063).
    const field = drivenByPlaywright() ? 'a field that shows its text' : 'a field Retest could not read'
    // R1 keeps a secret out of pictures, so the refusal is in the rule's form (lane C4).
    assert.match(compared.failure?.message ?? '', new RegExp(`^Refused: R1 secret-stays-out\nRetest withheld this capture of web by policy: the secret "code" was typed into ${field}.*\nCheck the picture once the field that took the secret shows it no longer\.$`))
    assert.equal(compared.failure?.details?.['rule'], 'R1')
    const pictures = readdirSync(run.output, { recursive: true, encoding: 'utf8' }).filter((path) => path.endsWith('.png'))
    assert.deepEqual(pictures, [], 'the run folder keeps no picture at all')

    const failed = testNamed(run, 'a test that fails with a code in a field leaves no screenshot of it')
    assert.equal(failed.status, 'failed')
    const withheld = eventsOf(run.events, 'evidence.failed').filter((event) => event.attemptId === failed.attemptId)
    assert.deepEqual(withheld.map((event) => [event.kind, event.withheld]), [['screenshot', 'secret_entry']])
    assert.deepEqual(eventsOf(run.events, 'evidence.captured').filter((event) => event.attemptId === failed.attemptId), [])
  })
}

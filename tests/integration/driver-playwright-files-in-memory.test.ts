import type { TestContext } from 'node:test'
import type { WebEngine } from '../../src/browser/contract.ts'
import type { FinishedRun } from './cli-harness.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { servePages } from './browser-harness.ts'
import { configSource, eventsOf, filesHolding, runRetest, testNamed, writeProject } from './cli-harness.ts'
import { drivenByPlaywright } from './engines.ts'

// Lane D3 (C-029), in a real run on each engine: a file given in memory as Playwright writes it, `{ name, mimeType,
// buffer }`, reaches the page as a file of that name, size and text; the step's record names the file and its size,
// and no file of the run and nothing it printed holds the bytes; a folder is refused by name with the raw access
// sentence. The cases need RETEST_DRIVER=playwright.

const engines: readonly WebEngine[] = ['chromium', 'firefox', 'webkit']
const skip = drivenByPlaywright() ? false : 'lane D3 tests the Playwright driver, and RETEST_DRIVER is not playwright'
// Made up, with spaces, so its encoded forms differ.
const text = 'Qz7 in-memory Wk4 payload Rt9'

const page = `<!doctype html><meta charset="utf-8"><title>Upload</title>
<label for="notes">Notes</label><input id="notes" type="file">
<p data-testid="received"></p>
<script>
  const input = document.getElementById('notes')
  input.addEventListener('change', async () => {
    const [file] = input.files
    const read = file === undefined ? '' : await file.text()
    document.querySelector('[data-testid="received"]').textContent = file === undefined ? 'nothing' : file.name + ' ' + file.size + ' ' + file.type + ' ' + (read === ${JSON.stringify(text)} ? 'same' : 'other')
  })
</script>`

const tests = `import { expect, test } from '@rehearsal-labs/retest'

test('a file given in memory as a buffer reaches the page', async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Notes').setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from(${JSON.stringify(text)}) })
  await expect(page.getByTestId('received')).toHaveText('notes.txt ${Buffer.byteLength(text)} text/plain same')
})

test('a folder is refused by name', async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Notes').setInputFiles('.')
})
`

function targetOf(engine: WebEngine, baseUrl: string): string {
  return engine === 'chromium' ? `chrome({ baseUrl: ${JSON.stringify(baseUrl)} })` : `{ browser: '${engine}', baseUrl: ${JSON.stringify(baseUrl)} }`
}

async function run(t: TestContext, engine: WebEngine): Promise<FinishedRun> {
  const site = await servePages(t, { '/': page })
  const root = await writeProject(t, { 'retest.config.ts': configSource(`{ apps: { web: ${targetOf(engine, site.url)} } }`), 'tests/upload.retest.ts': tests })
  return runRetest(t, { files: [], cwd: root, browser: false, reporter: 'human', args: ['--no-agent'], timeouts: 'action=5000,test=30000' })
}

for (const engine of engines) {
  test(`${engine}: a file given in memory reaches the page, its record names it and its size, and nothing keeps its bytes; a folder is refused by name`, { skip, timeout: 120_000 }, async (t) => {
    const finished = await run(t, engine)
    const given = testNamed(finished, 'a file given in memory as a buffer reaches the page')
    assert.equal(given.status, 'passed', JSON.stringify(given.failure))
    const [upload] = eventsOf(finished.events, 'action.completed').filter((event) => event.command === 'setInputFiles')
    assert.deepEqual(upload?.files, [{ name: 'notes.txt', size: Buffer.byteLength(text), type: 'text/plain' }])
    const folder = testNamed(finished, 'a folder is refused by name')
    assert.equal(folder.failure?.class, 'usage', JSON.stringify(folder.failure))
    assert.match(folder.failure?.message ?? '', /^setInputFiles\(\) received .+, which is a folder\. Retest gives an input files, never a folder\. Raw Playwright access has folder uploads: give the test \{ raw: true \} and call page\.raw\(\)\.$/)
    assert.deepEqual(filesHolding(finished.output, text), [], 'no file of the run holds the bytes')
    assert.ok(!finished.stdout.includes(text) && !finished.stderr.includes(text), 'nothing the run printed holds the bytes')
  })
}

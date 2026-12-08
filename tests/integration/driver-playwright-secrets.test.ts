import type { WebEngine } from '../../src/driver/contract.ts'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { servePages } from './browser-harness.ts'
import { serveBrowsersSite } from './browsers-site.ts'
import { configSource, eventsOf, finishRun, runProject, startRun, testNamed, writeProject } from './cli-harness.ts'
import { filesHolding, textHolds } from './secret-search.ts'

// R1 secret contracts on the Playwright driver, each on all 3 engines:
// 1. Live secret gate (run folder, terminal, live Playwright/browser profile dirs, HTTP credentials).
// 2. A secret typed in a test that has a route, beside a made-up frame that reads it.

const allEngines: readonly WebEngine[] = ['chromium', 'firefox', 'webkit']

function targetOf(engine: WebEngine, baseUrl: string, more = ''): string {
  return engine === 'chromium' ? `chrome({ baseUrl: ${JSON.stringify(baseUrl)}${more} })` : `{ browser: '${engine}', baseUrl: ${JSON.stringify(baseUrl)}${more} }`
}

// --- 1. Live secret gate across all 3 engines ---

const gateSecret = 'Kq7v Zt3m-W9xp 2Lr8'
const gateBasicSecret = 'Hx4n Pw8t-Rb2k 6Jy3'

const gateSignInHtml = String.raw`<!doctype html><meta charset="utf-8"><title>Sign in</title>
<label for="password">Password</label><input id="password" type="password">
<label for="echo">Echo</label><input id="echo">
<button type="button" id="sign-in">Sign in</button>
<button type="button" id="cover-echo" data-testid="cover-echo">Cover</button>
<p data-testid="status">Signed out</p>
<div id="cover" style="position:fixed;left:0;top:0;width:100vw;height:100vh;display:none"></div>
<script>
  const echo = document.getElementById('echo')
  echo.addEventListener('input', () => echo.setAttribute('value', echo.value))
  document.getElementById('cover-echo').addEventListener('click', () => { document.getElementById('cover').style.display = 'block' })
  document.getElementById('sign-in').addEventListener('click', async () => {
    const password = document.getElementById('password').value
    await fetch('/signin', { method: 'POST', body: new URLSearchParams({ password }) })
    history.pushState(null, '', '/signed/' + encodeURIComponent(password))
    document.querySelector('[data-testid="status"]').textContent = 'Signed in'
  })
</script>`

const gateTests = `import { expect, secret, test } from '@rehearsal-labs/retest'

test('types a secret, reads the field back by its name, and signs in', async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Password').fill(secret('password'))
  await expect(page.getByLabel('Password')).toHaveValue('{{password}}')
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByTestId('status')).toHaveText('Signed in')
})

test('a failed action on a field whose value attribute holds the secret quotes only its name', async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Echo').fill(secret('password'))
  await page.getByTestId('cover-echo').click()
  await page.getByLabel('Echo').click()
})

test('signs in to a page that asks for HTTP credentials', async ({ page }) => {
  await page.goto('/private')
  await expect(page.getByTestId('who')).toHaveText('Signed in as gate')
})
`

type NamedForm = { readonly name: string; readonly bytes: Buffer }

function namedForms(secretValue: string): NamedForm[] {
  const base: NamedForm[] = [
    { name: 'as typed', bytes: Buffer.from(secretValue) },
    { name: 'percent-encoded', bytes: Buffer.from(encodeURIComponent(secretValue)) },
    { name: 'form-encoded', bytes: Buffer.from(secretValue.replaceAll(' ', '+')) },
    { name: 'JSON-escaped', bytes: Buffer.from(JSON.stringify(secretValue).slice(1, -1)) },
    { name: 'UTF-16', bytes: Buffer.from(secretValue, 'utf16le') },
    { name: 'base64', bytes: Buffer.from(Buffer.from(secretValue).toString('base64')) },
    { name: 'base64url', bytes: Buffer.from(Buffer.from(secretValue).toString('base64url')) },
  ]
  const parts: NamedForm[] = Array.from({ length: secretValue.length - 9 }, (_, index) => ({ name: 'a part', bytes: Buffer.from(secretValue.slice(index, index + 10)) }))
  return [...base, ...parts]
}

const gateWanted: readonly NamedForm[] = [...namedForms(gateSecret), ...namedForms(gateBasicSecret)]

function listedSafe(folder: string): string[] | undefined {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (!existsSync(folder)) return []
    try {
      return readdirSync(folder, { recursive: true, encoding: 'utf8' })
    } catch {
      // A folder went while it was listed.
    }
  }
  return undefined
}

function searchGateFolder(folder: string): string[] | undefined {
  const paths = listedSafe(folder)
  if (paths === undefined) return undefined
  const found: string[] = []
  for (const path of paths) {
    const file = join(folder, path)
    try {
      const stat = statSync(file)
      if (!stat.isFile() || stat.size > 64 * 1024 * 1024) continue
      const bytes = readFileSync(file)
      const held = [...new Set(gateWanted.filter((form) => bytes.includes(form.bytes)).map((form) => form.name))]
      if (held.length > 0) found.push(`${path}: ${held.join(', ')}`)
    } catch {
      // The browser removed or locked the file between the listing and the read.
    }
  }
  return found
}

function gateShows(text: string): boolean {
  const bytes = Buffer.from(text)
  return gateWanted.some((form) => bytes.includes(form.bytes))
}

function holdsPlaceholderName(folder: string): boolean {
  return readdirSync(folder, { recursive: true, encoding: 'utf8' }).some((path) => {
    const file = join(folder, path)
    return statSync(file).isFile() && readFileSync(file, 'utf8').includes('{{password}}')
  })
}

for (const engine of allEngines) {
  test(`${engine}: a secret typed in a run is in nothing the run wrote, nothing it printed and nothing Playwright kept`, async (t) => {
    const site = await serveBrowsersSite(t, { username: 'gate', password: gateBasicSecret }, { '/': gateSignInHtml })
    const credentials = ", httpCredentials: { username: 'gate', password: { secret: 'basic' } }"
    const root = await writeProject(t, {
      'retest.config.ts': configSource(`{ apps: { web: ${targetOf(engine, site.url, credentials)} }, secrets: { password: env('RETEST_GATE_PASSWORD'), basic: env('RETEST_GATE_BASIC') } }`),
      'tests/gate.retest.ts': gateTests,
    })
    const env = { RETEST_GATE_PASSWORD: gateSecret, RETEST_GATE_BASIC: gateBasicSecret }
    const started = await startRun(t, { files: [], cwd: root, browser: false, reporter: 'human', args: ['--no-agent'], env })
    let running = true
    void started.retest.exited.finally(() => {
      running = false
    })
    const live = new Set<string>()
    let scans = 0
    while (running) {
      const hits = searchGateFolder(started.retest.tmp)
      for (const path of hits ?? []) live.add(path)
      if (hits !== undefined) scans += 1
      await delay(200)
    }
    const run = await finishRun(started)
    t.diagnostic(`searched the temporary folder ${scans} times while the run was live`)

    await t.test('the run took every path the gate means to search', () => {
      const passed = testNamed(run, 'types a secret, reads the field back by its name, and signs in')
      assert.equal(passed.status, 'passed', passed.failure?.message)
      assert.equal(site.requests('/signin'), 1, 'the page sent the password once')
      const signedIn = testNamed(run, 'signs in to a page that asks for HTTP credentials')
      assert.equal(signedIn.status, 'passed', signedIn.failure?.message)

      const failed = testNamed(run, 'a failed action on a field whose value attribute holds the secret quotes only its name')
      assert.notEqual(failed.status, 'passed', 'the covered field could not be clicked')
      const fills = eventsOf(run.events, 'action.completed').filter((event) => event.command === 'fill')
      assert.equal(fills.length, 2)
      for (const fill of fills) assert.deepEqual([fill.secret, fill.valueLength], ['password', undefined], 'a fill names the secret and never the length of its text')
    })
    await t.test('the run folder holds the name and never the value', () => {
      assert.ok(holdsPlaceholderName(run.output), 'the search finds what is there: the events name the secret')
      assert.deepEqual(searchGateFolder(run.output) ?? [], [], 'no file of the run folder holds the value in any form or part')
    })
    await t.test('the terminal never shows the value', () => {
      assert.equal(gateShows(run.stdout), false, 'stdout holds no form of the value')
      assert.equal(gateShows(run.stderr), false, 'stderr holds no form of the value')
    })
    await t.test("Playwright's folders and the browser's profile never held the value", () => {
      assert.ok(scans > 0, 'the temporary folder was searched whole while the run was live')
      assert.deepEqual([...live], [], 'no file of the temporary folder held the value while the run was live')
      assert.deepEqual(searchGateFolder(started.retest.tmp) ?? [], [], 'no file left in the temporary folder holds the value')
    })
  })
}

// --- 2. Typing a secret in a test that has a route ---

// The made-up frame copies what the field holds into its own text and the console, where Retest reads it.
const copyingWidget = `<!doctype html><p data-testid="copy">Widget</p><script>
const field = parent.document.querySelector('input')
field.addEventListener('input', () => {
  document.querySelector('[data-testid="copy"]').textContent = 'copied ' + field.value
  console.log('copied ' + field.value)
})
</script>`

for (const engine of allEngines) {
  test(`${engine}: a secret is typed in a test that has a route, a made-up frame that reads it writes it nowhere, and a route answers after it`, async (t) => {
    const routedSecret = 'Rt9k Xm2p-Vw4q 7Hn6'
    const site = await servePages(t, {
      '/': '<!doctype html><meta charset="utf-8"><title>Sign in</title><label>Password <input type="password"></label><iframe src="/widget"></iframe>',
    })
    const root = await writeProject(t, {
      'retest.config.ts': configSource(`{ apps: { web: ${targetOf(engine, site.url)} }, secrets: { password: env('RETEST_ROUTED_PASSWORD') } }`),
      'tests/routed-secret.retest.ts': `import { expect, secret, test } from '@rehearsal-labs/retest'

test('types a secret beside a made-up frame and answers a route after it', async ({ page }) => {
  await page.route('**/widget', { contentType: 'text/html', body: ${JSON.stringify(copyingWidget)} })
  await page.goto('/')
  const widget = page.frame(page.locator('iframe'))
  await expect(widget.getByText('Widget')).toBeVisible()
  await page.getByLabel('Password').fill(secret('password'))
  await expect(page.getByLabel('Password')).toHaveValue('{{password}}')
  await expect(widget.getByTestId('copy')).toHaveText('copied {{password}}')
  await page.route('**/after', { contentType: 'text/html', body: '<!doctype html><p>After</p>' })
  await page.goto('/after')
  await expect(page.getByText('After')).toBeVisible()
})
`,
    })
    const run = await runProject(t, root, { reporter: 'human', args: ['--no-agent'], env: { RETEST_ROUTED_PASSWORD: routedSecret } })
    const result = testNamed(run, 'types a secret beside a made-up frame and answers a route after it')
    assert.equal(run.exit.code, 0, run.stderr)
    assert.equal(result.status, 'passed', result.failure?.message)
    assert.deepEqual(filesHolding(run.output, routedSecret, (paths) => t.diagnostic(`locked: ${paths.join(', ')}`)), [])
    assert.equal(textHolds(`${run.stdout}\n${run.stderr}`, routedSecret), false)
  })
}

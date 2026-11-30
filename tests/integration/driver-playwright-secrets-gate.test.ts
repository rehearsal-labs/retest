import type { TestContext } from 'node:test'
import type { WebEngine } from '../../src/browser/contract.ts'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { servePages } from './browser-harness.ts'
import { serveBrowsersSite } from './browsers-site.ts'
import { configSource, eventsOf, finishRun, startRun, testNamed, writeProject } from './cli-harness.ts'
import { drivenByPlaywright } from './engines.ts'

// Step 2's secret gate, first version (R1): a made-up secret typed in a real run, on each engine, is in nothing the run
// wrote and nothing it printed. The search covers the run folder (events, results, reports, every log, the browser's
// among them), the terminal, and the temporary folder the run was given, where Playwright keeps its own folders and
// each browser's profile, searched again and again while the run is live, since Playwright removes them as it closes.
// Each value is looked for whole, in every form a page or a tool could write it, and in every part of ten characters.
// Later lanes extend it: lane B5 adds the pictures and recordings, lane B4 the console and network records, and lane D5,
// on the Playwright driver, a password the browser sends a site that asks for HTTP credentials, from a second secret.

const engines: readonly WebEngine[] = drivenByPlaywright() ? ['chromium', 'firefox', 'webkit'] : ['chromium']
// Made up, with spaces so its encoded forms differ, and no run of ten characters that English or Retest's own words hold.
const value = 'Kq7v Zt3m-W9xp 2Lr8'

// A sign-in form whose password field the test fills, a second field that writes what it holds into its own value
// attribute, as some frameworks do, a cover a test can put over that field, and a page that puts the password into its
// address and sends it in a request body once signed in.
const signIn = String.raw`<!doctype html><meta charset="utf-8"><title>Sign in</title>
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

const tests = `import { expect, secret, test } from '@rehearsal-labs/retest'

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
`

type Form = { readonly name: string; readonly bytes: Buffer }

/** Every form a value could be written in: as it is, percent- and form-encoded, JSON-escaped, as UTF-16 and as base64. */
function forms(secretValue: string): Form[] {
  return [
    { name: 'as typed', bytes: Buffer.from(secretValue) },
    { name: 'percent-encoded', bytes: Buffer.from(encodeURIComponent(secretValue)) },
    { name: 'form-encoded', bytes: Buffer.from(secretValue.replaceAll(' ', '+')) },
    { name: 'JSON-escaped', bytes: Buffer.from(JSON.stringify(secretValue).slice(1, -1)) },
    { name: 'UTF-16', bytes: Buffer.from(secretValue, 'utf16le') },
    { name: 'base64', bytes: Buffer.from(Buffer.from(secretValue).toString('base64')) },
    { name: 'base64url', bytes: Buffer.from(Buffer.from(secretValue).toString('base64url')) },
  ]
}

/** Every run of ten characters of the value, the parts a cut could leave behind. */
function parts(secretValue: string): Form[] {
  return Array.from({ length: secretValue.length - 9 }, (_, index) => ({ name: 'a part', bytes: Buffer.from(secretValue.slice(index, index + 10)) }))
}

// Lane D5: the password of the target's HTTP credentials, made up as the other is, which the Playwright driver sends
// a site that asks; Retest's own drivers refuse HTTP credentials, so their runs leave it out.
const basicValue = 'Hx4n Pw8t-Rb2k 6Jy3'
const credentialed = drivenByPlaywright()

const wanted = [...forms(value), ...parts(value), ...(credentialed ? [...forms(basicValue), ...parts(basicValue)] : [])]

// The files under `folder` that hold the value in any form or part, as paths relative to it, each with the forms it
// holds. A file that goes while it is read is skipped; one larger than 64 MiB is read in no case Retest writes.
function holding(folder: string): string[] {
  return search(folder) ?? []
}

// `holding`, or undefined when the folder could not be listed.
function search(folder: string): string[] | undefined {
  const paths = listed(folder)
  if (paths === undefined) return undefined
  const found: string[] = []
  for (const path of paths) {
    const file = join(folder, path)
    try {
      const stat = statSync(file)
      if (!stat.isFile() || stat.size > 64 * 1024 * 1024) continue
      const bytes = readFileSync(file)
      const held = [...new Set(wanted.filter((form) => bytes.includes(form.bytes)).map((form) => form.name))]
      if (held.length > 0) found.push(`${path}: ${held.join(', ')}`)
    } catch {
      // The browser removed or locked the file between the listing and the read.
    }
  }
  return found
}

// Every path under `folder`, or undefined when it could not be listed. A browser removes its profile as it closes, so
// a listing that a folder's removal cuts short is taken again, up to three times.
function listed(folder: string): string[] | undefined {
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

function shows(text: string): boolean {
  const bytes = Buffer.from(text)
  return wanted.some((form) => bytes.includes(form.bytes))
}

function targetOf(engine: WebEngine, baseUrl: string): string {
  const credentials = credentialed ? ", httpCredentials: { username: 'gate', password: { secret: 'basic' } }" : ''
  return engine === 'chromium' ? `chrome({ baseUrl: ${JSON.stringify(baseUrl)}${credentials} })` : `{ browser: '${engine}', baseUrl: ${JSON.stringify(baseUrl)}${credentials} }`
}

// Lane D5: a page behind HTTP authentication, which the browser answers with the second secret.
const signedInOverHttp = `
test('signs in to a page that asks for HTTP credentials', async ({ page }) => {
  await page.goto('/private')
  await expect(page.getByTestId('who')).toHaveText('Signed in as gate')
})
`

async function gate(t: TestContext, engine: WebEngine): Promise<void> {
  const site = credentialed ? await serveBrowsersSite(t, { username: 'gate', password: basicValue }, { '/': signIn }) : await servePages(t, { '/': signIn })
  const secrets = credentialed ? "{ password: env('RETEST_GATE_PASSWORD'), basic: env('RETEST_GATE_BASIC') }" : "{ password: env('RETEST_GATE_PASSWORD') }"
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: ${targetOf(engine, site.url)} }, secrets: ${secrets} }`),
    'tests/gate.retest.ts': credentialed ? `${tests}${signedInOverHttp}` : tests,
  })
  const env = credentialed ? { RETEST_GATE_PASSWORD: value, RETEST_GATE_BASIC: basicValue } : { RETEST_GATE_PASSWORD: value }
  const started = await startRun(t, { files: [], cwd: root, browser: false, reporter: 'human', args: ['--no-agent'], env })
  // While the run is live, its temporary folder holds Playwright's own folders and each browser's profile.
  let running = true
  void started.retest.exited.finally(() => {
    running = false
  })
  const live = new Set<string>()
  let scans = 0
  while (running) {
    const hits = search(started.retest.tmp)
    for (const path of hits ?? []) live.add(path)
    if (hits !== undefined) scans += 1
    await delay(200) // the folder is searched again and again while the run lives, not waited on
  }
  const run = await finishRun(started)
  t.diagnostic(`searched the temporary folder ${scans} times while the run was live`)

  await t.test('the run took every path the gate means to search', () => {
    const passed = testNamed(run, 'types a secret, reads the field back by its name, and signs in')
    assert.equal(passed.status, 'passed', passed.failure?.message)
    assert.equal('posts' in site ? site.posts('/signin') : site.requests('/signin'), 1, 'the page sent the password once')
    if (credentialed) {
      const signedIn = testNamed(run, 'signs in to a page that asks for HTTP credentials')
      assert.equal(signedIn.status, 'passed', signedIn.failure?.message)
    }
    const failed = testNamed(run, 'a failed action on a field whose value attribute holds the secret quotes only its name')
    assert.notEqual(failed.status, 'passed', 'the covered field could not be clicked')
    const fills = eventsOf(run.events, 'action.completed').filter((event) => event.command === 'fill')
    assert.equal(fills.length, 2)
    for (const fill of fills) assert.deepEqual([fill.secret, fill.valueLength], ['password', undefined], 'a fill names the secret and never the length of its text')
  })
  await t.test('the run folder holds the name and never the value', () => {
    assert.ok(holdsName(run.output), 'the search finds what is there: the events name the secret')
    assert.deepEqual(holding(run.output), [], 'no file of the run folder holds the value in any form or part')
  })
  await t.test('the terminal never shows the value', () => {
    assert.equal(shows(run.stdout), false, 'stdout holds no form of the value')
    assert.equal(shows(run.stderr), false, 'stderr holds no form of the value')
  })
  await t.test("Playwright's folders and the browser's profile never held the value", () => {
    assert.ok(scans > 0, 'the temporary folder was searched whole while the run was live')
    assert.deepEqual([...live], [], 'no file of the temporary folder held the value while the run was live')
    assert.deepEqual(holding(started.retest.tmp), [], 'no file left in the temporary folder holds the value')
  })
}

function holdsName(folder: string): boolean {
  return readdirSync(folder, { recursive: true, encoding: 'utf8' }).some((path) => {
    const file = join(folder, path)
    return statSync(file).isFile() && readFileSync(file, 'utf8').includes('{{password}}')
  })
}

for (const engine of engines) {
  test(`${engine}: a secret typed in a run is in nothing the run wrote, nothing it printed and nothing Playwright kept`, (t) => gate(t, engine))
}

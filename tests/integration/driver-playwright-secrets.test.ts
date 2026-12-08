import type { WebEngine } from '../../src/driver/contract.ts'
import type { FinishedRun } from './cli-harness.ts'
import type { EngineName, TestEngine } from './engines.ts'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { PASSWORD_CANARY } from '../../fixtures/task-app/reads-page.ts'
import { openApp, servePages } from './browser-harness.ts'
import { serveBrowsersSite } from './browsers-site.ts'
import { configSource, eventsOf, finishRun, runCli, runProject, startRun, testNamed, writeProject } from './cli-harness.ts'
import { engineUnderTest } from './engines.ts'
import { filesHolding, reformattedForms, textHolds } from './secret-search.ts'

// R1 secret contracts on the Playwright driver:
// 1. Live secret gate across all 3 engines (run folder, terminal, live Playwright/browser profile dirs, HTTP credentials).
// 2. Typing a secret in a test that has a route.
// 3. Password-field & typed-secret value/attribute withholding (full matrix on Chromium + password withholding on Firefox & WebKit).

const allEngines: readonly WebEngine[] = ['chromium', 'firefox', 'webkit']

function engineNamed(name: EngineName): TestEngine {
  const saved = process.env['RETEST_TEST_ENGINE']
  process.env['RETEST_TEST_ENGINE'] = name
  try {
    return engineUnderTest()
  } finally {
    if (saved === undefined) delete process.env['RETEST_TEST_ENGINE']
    else process.env['RETEST_TEST_ENGINE'] = saved
  }
}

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

// --- 3. Password-field & typed-secret value/attribute withholding (D143, D190) ---

const typedPlainPassword = 'typed-plain-5520'
const passwordFile = 'tests/password.retest.ts'
const typedFile = 'tests/typed.retest.ts'

const typedSecrets = { card: '4242424242424242', code: 'code-canary-xyz7', note: 'note-canary-qwer', key: 'key-canary-asdfgh', rev: 'rev-canary-plmk', pin: '7391' } as const
const searchedTypedSecrets = [typedSecrets.card, typedSecrets.code, typedSecrets.note, typedSecrets.key, typedSecrets.rev, PASSWORD_CANARY]
const reversedKey = [...typedSecrets.rev].reverse().join('')

const pwNames = {
  failing: 'a failing value check on a password field the page filled writes none of its value',
  passing: 'a passing value check on a password field writes none of its value',
  read: "a read of a password field's value is refused",
  attributeCheck: "a check of a password field's value attribute is refused",
  attributeRead: "a read of a password field's value attribute is refused",
  typed: 'a failing value check on a password field the test typed plain text into writes none of it',
  shown: 'a field shown as text after a look saw it as a password field keeps its value out of every record',
  shownRead: 'a read of a field shown as text after a look saw it as a password field is refused',
  shadow: 'a password field in an open shadow root that no look found, shown as text by its own button, keeps its value out',
} as const

const typedNames = {
  cardAttribute: 'a check of the value attribute of a field a secret was typed into is refused, whatever the page made of it',
  cardRead: 'a read of the value attribute of a field a secret was typed into is refused',
  cardMirror: "a read of a data- attribute that holds a secret field's value in groups is refused",
  upper: "a failing check of a data- attribute that holds a secret field's value upper-cased says it holds what the field holds",
  pin: 'a check of the maxlength of a PIN field that equals the PIN typed says it holds what the field holds',
  stateSecret: 'a data-state of a field a secret was typed into reads as any attribute does',
  statePassword: 'a data-state and a data-invalid of a password field read as any attribute does',
  reversed: 'a read of a data- attribute holding a secret reversed gives it, which is the named loss',
  code: 'a failing value check on a field whose secret the page upper-cased writes none of it',
  note: 'a failing text check on an editable element a secret was typed into writes [withheld] for its text',
  box: 'a failing text check on an element holding a textarea a secret was typed into leaves the textarea out',
  swap: 'a password field the page swapped for a new text field keeps its value out',
  swapRead: 'a read of a password field the page swapped for a new text field is refused',
  frame: 'a password field in a frame, turned to text from the top page, keeps its value out',
} as const

const passwordValueSource = `import { expect, test } from '@rehearsal-labs/retest'

test(${JSON.stringify(pwNames.failing)}, async ({ page }) => {
  await page.goto('/reads/password')
  await expect(page.getByTestId('password')).toHaveValue('nothing like it', { timeout: 500 })
})

test(${JSON.stringify(pwNames.passing)}, async ({ page }) => {
  await page.goto('/reads/password')
  await expect(page.getByTestId('password')).toHaveValue(/^pw-/)
  await expect(page.getByTestId('password')).not.toHaveValue('nothing like it')
})

test(${JSON.stringify(pwNames.read)}, async ({ page }) => {
  await page.goto('/reads/password')
  await page.getByTestId('password').inputValue()
})

test(${JSON.stringify(pwNames.attributeCheck)}, async ({ page }) => {
  await page.goto('/reads/password')
  await expect(page.getByTestId('password')).toHaveAttribute('value', 'nothing like it', { timeout: 500 })
})

test(${JSON.stringify(pwNames.attributeRead)}, async ({ page }) => {
  await page.goto('/reads/password')
  await page.getByTestId('password').getAttribute('value')
})

test(${JSON.stringify(pwNames.typed)}, async ({ page }) => {
  await page.goto('/reads/password')
  await page.getByTestId('password').fill(${JSON.stringify(typedPlainPassword)})
  await expect(page.getByTestId('password')).toHaveValue('nothing like it', { timeout: 500 })
})

test(${JSON.stringify(pwNames.shown)}, async ({ page }) => {
  await page.goto('/reads/password')
  await expect(page.getByTestId('shown')).toHaveValue(/^pw-/)
  await page.getByTestId('show').click()
  await expect(page.getByTestId('status')).toHaveText('Shown')
  await expect(page.getByTestId('shown')).toHaveValue('nothing like it', { timeout: 500 })
})

test(${JSON.stringify(pwNames.shadow)}, async ({ page }) => {
  await page.goto('/reads/password')
  await expect(page.getByTestId('status')).toHaveText('Hidden')
  await page.getByTestId('reveal').click()
  await expect(page.getByTestId('status')).toHaveText('Revealed')
  await expect(page.getByTestId('inner')).toHaveValue('nothing like it', { timeout: 500 })
})

test(${JSON.stringify(pwNames.shownRead)}, async ({ page }) => {
  await page.goto('/reads/password')
  await expect(page.getByTestId('shown')).toHaveValue(/^pw-/)
  await page.getByTestId('show').click()
  await expect(page.getByTestId('status')).toHaveText('Shown')
  await page.getByTestId('shown').inputValue()
})
`

const typedValuesSource = `import { expect, secret, test } from '@rehearsal-labs/retest'

async function typed(page, field, name) {
  await page.goto('/reads/typed')
  await page.getByTestId(field).fill(secret(name))
  await page.getByTestId('other').focus()
}

test(${JSON.stringify(typedNames.cardAttribute)}, async ({ page }) => {
  await typed(page, 'card', 'card')
  await expect(page.getByTestId('card')).toHaveAttribute('value', /\\d{4}$/, { timeout: 500 })
})

test(${JSON.stringify(typedNames.cardRead)}, async ({ page }) => {
  await typed(page, 'card', 'card')
  await page.getByTestId('card').getAttribute('value')
})

test(${JSON.stringify(typedNames.cardMirror)}, async ({ page }) => {
  await typed(page, 'card', 'card')
  await page.getByTestId('card').getAttribute('data-value')
})

test(${JSON.stringify(typedNames.upper)}, async ({ page }) => {
  await typed(page, 'code', 'code')
  await expect(page.getByTestId('code')).toHaveAttribute('data-upper', 'nothing like it', { timeout: 500 })
})

test(${JSON.stringify(typedNames.pin)}, async ({ page }) => {
  await typed(page, 'pin', 'pin')
  await expect(page.getByTestId('pin')).toHaveAttribute('maxlength', '7391', { timeout: 500 })
})

test(${JSON.stringify(typedNames.stateSecret)}, async ({ page }) => {
  await typed(page, 'code', 'code')
  await expect(page.getByTestId('code')).toHaveAttribute('data-state', 'ready')
})

test(${JSON.stringify(typedNames.statePassword)}, async ({ page }) => {
  await page.goto('/reads/swap')
  await expect(page.getByLabel('Secret')).toHaveAttribute('data-state', 'invalid')
  await expect(page.getByLabel('Secret')).toHaveAttribute('data-invalid', '')
})

test(${JSON.stringify(typedNames.reversed)}, async ({ page }) => {
  await typed(page, 'rev', 'rev')
  await expect(page.getByTestId('rev')).toBeVisible()
  const shown = await page.getByTestId('rev').getAttribute('data-reversed')
  expect(shown?.length).toBe(15)
})

test(${JSON.stringify(typedNames.code)}, async ({ page }) => {
  await typed(page, 'code', 'code')
  await expect(page.getByTestId('code')).toHaveValue('nothing like it', { timeout: 500 })
})

test(${JSON.stringify(typedNames.note)}, async ({ page }) => {
  await typed(page, 'note', 'note')
  await expect(page.getByTestId('note')).toHaveText('nothing like it', { timeout: 500 })
})

test(${JSON.stringify(typedNames.box)}, async ({ page }) => {
  await typed(page, 'key', 'key')
  await expect(page.getByTestId('box')).toContainText('nothing like it', { timeout: 500 })
})

test(${JSON.stringify(typedNames.swap)}, async ({ page }) => {
  await page.goto('/reads/swap')
  await expect(page.getByTestId('status')).toHaveText('Hidden')
  await page.getByTestId('show').click()
  await expect(page.getByTestId('status')).toHaveText('Shown')
  await expect(page.getByLabel('Secret')).toHaveValue('nothing like it', { timeout: 500 })
})

test(${JSON.stringify(typedNames.swapRead)}, async ({ page }) => {
  await page.goto('/reads/swap')
  await expect(page.getByTestId('status')).toHaveText('Hidden')
  await page.getByTestId('show').click()
  await expect(page.getByTestId('status')).toHaveText('Shown')
  await page.getByLabel('Secret').inputValue()
})

test(${JSON.stringify(typedNames.frame)}, async ({ page }) => {
  await page.goto('/reads/framed')
  await expect(page.getByTestId('status')).toHaveText('Hidden')
  await page.getByTestId('show').click()
  await expect(page.getByTestId('status')).toHaveText('Shown')
  await expect(page.frame(page.getByTestId('widget')).getByTestId('inner')).toHaveValue('nothing like it', { timeout: 500 })
})
`

function secretEnding(finished: FinishedRun, name: string): { status: string; class?: string; message?: string; details?: Readonly<Record<string, unknown>> } {
  const result = testNamed(finished, name)
  const failed = result.failure
  return { status: result.status, ...(failed === undefined ? {} : { class: failed.class, message: failed.message, ...(failed.details === undefined ? {} : { details: failed.details }) }) }
}

const passwordActualText = 'withheld: the value of a password field (R1)'
const passwordWithheldWords = /^getByTestId\('(password|shown|inner)'\) has a value Retest does not write down, since it is the value of a password field \(R1\), expected "nothing like it"\./
const textWithheldNote = 'Retest writes [withheld] in place of the text of a field it typed a secret into (R1).'

test('Chrome: password-field values and what a page makes of typed secrets reach no record', async (t) => {
  const engine = engineNamed('chromium')
  const app = await openApp(t)
  const declared = Object.keys(typedSecrets)
    .map((name) => `${name}: env('RETEST_TYPED_${name.toUpperCase()}')`)
    .join(', ')
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: ${engine.target(`baseUrl: ${JSON.stringify(app.url)}`)} }, secrets: { ${declared} } }`),
    [passwordFile]: passwordValueSource,
    [typedFile]: typedValuesSource,
  })
  const values = Object.fromEntries(Object.entries(typedSecrets).map(([name, value]) => [`RETEST_TYPED_${name.toUpperCase()}`, value]))
  const finished = await runProject(t, root, { env: { ...engine.environment, ...values }, reporter: 'human' })
  assert.equal(finished.exit.code, 1, finished.stderr)
  const reported = await runCli(t, ['report', finished.output], { env: { NO_COLOR: '1' } })
  assert.equal(reported.exit.code, 0, reported.stderr)

  // Password-field checks & reads (D143)
  for (const name of [pwNames.failing, pwNames.typed, pwNames.shown, pwNames.shadow]) {
    const failed = secretEnding(finished, name)
    assert.equal(failed.class, 'check_failed', `${name}: ${JSON.stringify(failed)}`)
    assert.match(failed.message ?? '', passwordWithheldWords, name)
    const assertion = eventsOf(finished.events, 'assertion.failed').find((event) => event.testId === testNamed(finished, name).testId && event.matcher === 'toHaveValue')
    assert.equal(assertion?.actual?.text, passwordActualText, name)
  }
  assert.deepEqual(secretEnding(finished, pwNames.passing), { status: 'passed' })
  const passed = eventsOf(finished.events, 'assertion.passed').filter((event) => event.testId === testNamed(finished, pwNames.passing).testId)
  assert.deepEqual(passed.map((event) => [event.matcher, event.actual?.text]), [['toHaveValue', passwordActualText], ['not.toHaveValue', passwordActualText]])

  const pwLooks = eventsOf(finished.events, 'observation').filter((event) => event.testId.startsWith(`${passwordFile} > `) && event.locator.by === 'testId' && typeof event.locator.value === 'string' && ['password', 'shown', 'inner'].includes(event.locator.value) && event.observed.count === 1)
  assert.ok(pwLooks.length >= 6, `looks at the password fields: ${pwLooks.length}`)
  for (const look of pwLooks) assert.deepEqual([look.observed.value, look.observed.valueWithheld], [null, 'password'], JSON.stringify(look.observed))

  for (const name of [pwNames.read, pwNames.attributeRead, pwNames.shownRead]) {
    const refused = secretEnding(finished, name)
    assert.deepEqual([refused.class, refused.details?.['rule'], refused.details?.['withheld']], ['usage', 'R1', 'password'], `${name}: ${JSON.stringify(refused)}`)
  }
  const attributeCheck = secretEnding(finished, pwNames.attributeCheck)
  assert.equal(attributeCheck.class, 'check_failed', JSON.stringify(attributeCheck))
  assert.match(attributeCheck.message ?? '', /^Retest does not read the value attribute of a password field, since a page can keep what was typed there \(R1\)\./)
  assert.equal(attributeCheck.details?.['received'], null)

  // Typed-secret checks & reads (D190)
  const cardAttr = secretEnding(finished, typedNames.cardAttribute)
  assert.equal(cardAttr.class, 'check_failed', JSON.stringify(cardAttr))
  assert.match(cardAttr.message ?? '', /^Retest does not read the value attribute of a field it typed a secret into, since the page may have changed the secret into a form no redactor finds \(R1\)\./)
  for (const name of [typedNames.cardRead, typedNames.cardMirror]) {
    const refused = secretEnding(finished, name)
    assert.deepEqual([refused.class, refused.details?.['rule'], refused.details?.['withheld']], ['usage', 'R1', 'secret'], `${name}: ${JSON.stringify(refused)}`)
  }
  const cardLooks = eventsOf(finished.events, 'observation').filter((event) => [typedNames.cardAttribute, typedNames.cardRead, typedNames.cardMirror].some((name) => event.testId === testNamed(finished, name).testId) && event.observed.read !== undefined)
  assert.ok(cardLooks.length > 0, 'the looks of the card checks and reads are recorded')
  for (const look of cardLooks) assert.deepEqual(look.observed.read, { withheld: 'secret' }, JSON.stringify(look.observed))

  for (const [name, attribute] of [[typedNames.upper, 'data-upper'], [typedNames.pin, 'maxlength']] as const) {
    const held = secretEnding(finished, name)
    assert.equal(held.class, 'check_failed', `${name}: ${JSON.stringify(held)}`)
    assert.match(held.message ?? '', new RegExp(`^Retest does not read the attribute "${attribute}" of a field it typed a secret into: it holds what the field holds, which Retest never writes down \\(R1\\)\\.`), name)
  }
  for (const name of [typedNames.stateSecret, typedNames.statePassword]) assert.deepEqual(secretEnding(finished, name), { status: 'passed' }, name)
  const states = eventsOf(finished.events, 'assertion.passed').filter((event) => [typedNames.stateSecret, typedNames.statePassword].some((name) => event.testId === testNamed(finished, name).testId))
  assert.deepEqual(states.map((event) => event.actual?.text), ['ready', 'invalid', ''])
  assert.equal(secretEnding(finished, typedNames.reversed).status, 'passed', JSON.stringify(secretEnding(finished, typedNames.reversed)))

  const code = secretEnding(finished, typedNames.code)
  assert.equal(code.class, 'check_failed', JSON.stringify(code))
  assert.match(code.message ?? '', /has a value Retest does not write down, since it is the value of a field Retest typed a secret into \(R1\)/)

  const note = secretEnding(finished, typedNames.note)
  assert.equal(note.class, 'check_failed', JSON.stringify(note))
  assert.match(note.message ?? '', /^getByTestId\('note'\) has text "\[withheld\]", expected "nothing like it"\./)
  assert.ok(note.message?.includes(textWithheldNote), note.message)
  const box = secretEnding(finished, typedNames.box)
  assert.equal(box.class, 'check_failed', JSON.stringify(box))
  assert.match(box.message ?? '', /^getByTestId\('box'\) has text "[^"]*\[withheld\][^"]*Saved[^"]*", expected it to contain "nothing like it"\./)
  assert.ok(box.message?.includes(textWithheldNote), box.message)
  const textLooks = eventsOf(finished.events, 'observation').filter((event) => [typedNames.note, typedNames.box].some((name) => event.testId === testNamed(finished, name).testId) && event.observed.textWithheld === true)
  assert.ok(textLooks.length > 0 && textLooks.every((look) => look.observed.text?.text.includes('[withheld]') === true), 'each look at the note and the box writes [withheld]')

  for (const name of [typedNames.swap, typedNames.frame]) {
    const failed = secretEnding(finished, name)
    assert.equal(failed.class, 'check_failed', `${name}: ${JSON.stringify(failed)}`)
    assert.match(failed.message ?? '', /has a value Retest does not write down, since it is the value of a password field \(R1\)/, name)
    const assertion = eventsOf(finished.events, 'assertion.failed').find((event) => event.testId === testNamed(finished, name).testId && event.matcher === 'toHaveValue')
    assert.equal(assertion?.actual?.text, passwordActualText, name)
  }
  const swapRead = secretEnding(finished, typedNames.swapRead)
  assert.deepEqual([swapRead.class, swapRead.details?.['rule'], swapRead.details?.['withheld']], ['usage', 'R1', 'password'], JSON.stringify(swapRead))

  const inspectedSingle = await runCli(t, ['inspect', finished.output, '--test', `${passwordFile} > ${pwNames.failing}`], { env: { NO_COLOR: '1' } })
  assert.equal(inspectedSingle.exit.code, 0, inspectedSingle.stderr)
  assert.match(inspectedSingle.stdout, /a password field, its value withheld/)

  const inspectedAll = await runCli(t, ['inspect', finished.output], { env: { NO_COLOR: '1' } })
  const searched = {
    events: JSON.stringify(finished.events),
    run: `${finished.stdout}\n${finished.stderr}`,
    report: `${reported.stdout}\n${reported.stderr}`,
    inspect: `${inspectedAll.stdout}\n${inspectedAll.stderr}`,
  }
  for (const [where, text] of Object.entries(searched)) assert.equal(textHolds(text, PASSWORD_CANARY), false, `${where} holds no page password value`)
  assert.deepEqual(filesHolding(finished.output, PASSWORD_CANARY, (paths) => t.diagnostic(`files a running browser held for itself, not searched: ${paths.join(', ')}`)), [], 'no file of the run holds the password value in any form')
  assert.equal(textHolds(searched.events, typedPlainPassword), false, 'no event holds the plain text typed into a password field')
  const found: string[] = []
  for (const value of searchedTypedSecrets) {
    for (const form of reformattedForms(value)) {
      for (const [where, text] of Object.entries(searched)) if (textHolds(text, form)) found.push(`${where}: ${form}`)
      for (const held of filesHolding(finished.output, form, (paths) => t.diagnostic(`files a running browser held for itself, not searched: ${paths.join(', ')}`))) found.push(`file ${JSON.stringify(held)}: ${form}`)
    }
  }
  assert.deepEqual(found.filter((line) => !line.endsWith(`: ${reversedKey}`)), [], 'nothing but the named loss is found')
  assert.ok(found.includes(`events: ${reversedKey}`), `the search finds the named loss in the events: ${found.join('; ')}`)
})

// Cross-engine R1 password-field withholding check on Firefox & WebKit
const crossEnginePasswordSource = `import { expect, test } from '@rehearsal-labs/retest'

test(${JSON.stringify(pwNames.failing)}, async ({ page }) => {
  await page.goto('/reads/password')
  await expect(page.getByTestId('password')).toHaveValue('nothing like it', { timeout: 500 })
})

test(${JSON.stringify(pwNames.read)}, async ({ page }) => {
  await page.goto('/reads/password')
  await page.getByTestId('password').inputValue()
})
`

for (const engine of (['firefox', 'webkit'] as const).map(engineNamed)) {
  test(`${engine.label}: a password field's value reaches no record`, async (t) => {
    const app = await openApp(t)
    const root = await writeProject(t, {
      'retest.config.ts': configSource(`{ apps: { web: ${engine.target(`baseUrl: ${JSON.stringify(app.url)}`)} } }`),
      [passwordFile]: crossEnginePasswordSource,
    })
    const finished = await runProject(t, root, { env: engine.environment, reporter: 'human' })
    assert.equal(finished.exit.code, 1, finished.stderr)
    const failed = secretEnding(finished, pwNames.failing)
    assert.equal(failed.class, 'check_failed', JSON.stringify(failed))
    assert.match(failed.message ?? '', passwordWithheldWords)
    const refused = secretEnding(finished, pwNames.read)
    assert.deepEqual([refused.class, refused.details?.['rule'], refused.details?.['withheld']], ['usage', 'R1', 'password'], JSON.stringify(refused))
    assert.equal(textHolds(JSON.stringify(finished.events), PASSWORD_CANARY), false)
    assert.deepEqual(filesHolding(finished.output, PASSWORD_CANARY, (paths) => t.diagnostic(`locked: ${paths.join(', ')}`)), [])
  })
}

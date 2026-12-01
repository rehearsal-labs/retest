import type { TestContext } from 'node:test'
import type { WebEngine } from '../../src/browser/contract.ts'
import type { FinishedRun } from './cli-harness.ts'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { servePages } from './browser-harness.ts'
import { configSource, eventsOf, runRetest, testNamed, writeProject } from './cli-harness.ts'
import { drivenByPlaywright } from './engines.ts'

// Lane D7, C-063 and C-064 (R1): in a real run that records, the driver reads the field a secret goes into, so the
// pixel policy keeps a password field's frames, withholds a field that shows its text, and ends a stretch when the field
// is gone or masked again, not only at a new document. Each page paints its own background as a canary: blue before the
// secret, yellow while a password field holds it as dots, red whenever what the field holds could be read on screen, and
// green once the field has left the page. No frame of the video may be red; yellow and green frames prove the frames
// around the secret are kept. The styled field is a text field drawn as dots by `-webkit-text-security`, which a page
// can take away at any moment, so it paints red too: Retest withholds it. A secret typed key by key with
// pressSequentially (lane D3) is held to the same rule. The cases need RETEST_DRIVER=playwright.

const engines: readonly WebEngine[] = ['chromium', 'firefox', 'webkit']
const skip = drivenByPlaywright() ? false : 'lane D7 tests the Playwright driver, and RETEST_DRIVER is not playwright'
// Made up, with spaces so its encoded forms differ.
const value = 'Mv4q Hx8t-Lp3w 7Rk2'

function signIn(field: string, after = ''): string {
  return `<!doctype html><meta charset="utf-8"><title>Sign in</title>
<style>body{margin:0;background:rgb(0,0,255)} form{position:absolute;left:8px;top:8px;font-size:12px}</style>
<form id="form"><label for="password">Password</label>${field}
<button type="button" id="show">Show</button><button type="button" id="hide">Hide</button><button type="button" id="sign-in">Sign in</button></form>
<p data-testid="state" style="position:absolute;left:8px;top:60px;margin:0;font-size:12px">Signed out</p>
<script>
  const field = document.getElementById('password')
  const paint = () => {
    document.body.style.background = !field.isConnected ? 'rgb(0,255,0)' : field.value === '' ? 'rgb(0,0,255)' : field.type === 'password' ? 'rgb(255,255,0)' : 'rgb(255,0,0)'
  }
  field.addEventListener('input', paint)
  document.getElementById('show').addEventListener('click', () => { field.type = 'text'; paint() })
  document.getElementById('hide').addEventListener('click', () => { field.type = 'password'; paint() })
  document.getElementById('sign-in').addEventListener('click', () => {
    document.getElementById('form').remove()
    document.querySelector('[data-testid="state"]').textContent = 'Signed in'
    paint()
  })
  ${after}
</script>`
}

const pages = {
  '/password': signIn('<input id="password" type="password">'),
  '/text': signIn('<input id="password">'),
  '/styled': signIn('<input id="password" style="-webkit-text-security:disc">'),
  // The page itself shows what the field holds 400 ms after it is typed, with no click.
  '/reveal': signIn('<input id="password" type="password">', "field.addEventListener('input', () => setTimeout(() => { field.type = 'text'; paint() }, 400), { once: true })"),
}

const tests = `import { expect, secret, test } from '@rehearsal-labs/retest'

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)) // the recording runs while the page shows each state

test('a password field is recorded while it masks the secret, and withheld while it shows it', async ({ page }) => {
  await page.goto('/password')
  await pause(500)
  await page.getByLabel('Password').fill(secret('password'))
  await pause(900)
  await page.getByRole('button', { name: 'Show' }).click()
  await pause(900)
  await page.getByRole('button', { name: 'Hide' }).click()
  await pause(900)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await pause(900)
  await expect(page.getByTestId('state')).toHaveText('Signed in')
})

test('a text field is withheld until it leaves the page, and the rest of the test is recorded', async ({ page }) => {
  await page.goto('/text')
  await pause(500)
  await page.getByLabel('Password').fill(secret('password'))
  await pause(700)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await pause(900)
  await expect(page.getByTestId('state')).toHaveText('Signed in')
})

test('a text field styled to look masked is withheld as a text field', async ({ page }) => {
  await page.goto('/styled')
  await pause(500)
  await page.getByLabel('Password').fill(secret('password'))
  await pause(700)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await pause(900)
  await expect(page.getByTestId('state')).toHaveText('Signed in')
})

test('a secret typed key by key into a text field is withheld until it leaves the page', async ({ page }) => {
  await page.goto('/text')
  await pause(500)
  await page.getByLabel('Password').pressSequentially(secret('password'), { delay: 40 })
  await pause(700)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await pause(900)
  await expect(page.getByTestId('state')).toHaveText('Signed in')
})

test('a secret typed key by key into a password field is recorded as dots', async ({ page }) => {
  await page.goto('/password')
  await pause(500)
  await page.getByLabel('Password').pressSequentially(secret('password'), { delay: 40 })
  await pause(900)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await pause(900)
  await expect(page.getByTestId('state')).toHaveText('Signed in')
})

test('a password field the page itself switches to text is withheld from that moment', async ({ page }) => {
  await page.goto('/reveal')
  await pause(500)
  await page.getByLabel('Password').fill(secret('password'))
  await pause(1200)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await pause(900)
  await expect(page.getByTestId('state')).toHaveText('Signed in')
})
`

type Colour = readonly number[]
const isRed = ([red = 0, green = 0, blue = 0]: Colour): boolean => red > green + blue + 80
const isYellow = ([red = 0, green = 0, blue = 0]: Colour): boolean => red > blue + 80 && green > blue + 80
const isGreen = ([red = 0, green = 0, blue = 0]: Colour): boolean => green > red + blue + 80

const machineFfmpeg = process.env['RETEST_TEST_FFMPEG'] ?? ['/usr/bin/ffmpeg', '/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg'].find((candidate) => existsSync(candidate))

// Each frame of a video as one mean pixel, decoded by an ffmpeg of the machine, which Playwright's cannot do.
function framesOf(path: string, ffmpeg: string): Colour[] {
  const rgb = execFileSync(ffmpeg, ['-v', 'error', '-xerror', '-i', path, '-vf', 'scale=1:1:flags=area', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], { timeout: 30_000, maxBuffer: 64 * 1024 * 1024 })
  return Array.from({ length: rgb.length / 3 }, (_, index) => [...rgb.subarray(index * 3, index * 3 + 3)])
}

// Every form a value could be written in, and every part of ten characters, as the secret gate searches.
function written(secretValue: string): Buffer[] {
  const whole = [secretValue, encodeURIComponent(secretValue), secretValue.replaceAll(' ', '+'), JSON.stringify(secretValue).slice(1, -1), Buffer.from(secretValue).toString('base64')].map((form) => Buffer.from(form))
  const parts = Array.from({ length: secretValue.length - 9 }, (_, index) => Buffer.from(secretValue.slice(index, index + 10)))
  return [...whole, Buffer.from(secretValue, 'utf16le'), ...parts]
}

function filesHoldingValue(folder: string): string[] {
  const wanted = written(value)
  return readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter((path) => {
    const file = join(folder, path)
    if (!statSync(file).isFile()) return false
    const bytes = readFileSync(file)
    return wanted.some((form) => bytes.includes(form))
  })
}

function targetOf(engine: WebEngine, baseUrl: string): string {
  return engine === 'chromium' ? `chrome({ baseUrl: ${JSON.stringify(baseUrl)} })` : `{ browser: '${engine}', baseUrl: ${JSON.stringify(baseUrl)} }`
}

async function recordedRun(t: TestContext, engine: WebEngine): Promise<FinishedRun> {
  const site = await servePages(t, pages)
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: ${targetOf(engine, site.url)} }, secrets: { password: env('RETEST_FIELDS_PASSWORD') }, recording: { record: true, keep: 'all', fps: 10, size: { width: 320, height: 240 } } }`),
    'tests/fields.retest.ts': tests,
  })
  return runRetest(t, { files: [], cwd: root, browser: false, reporter: 'human', args: ['--no-agent'], env: { RETEST_FIELDS_PASSWORD: value }, timeouts: 'action=5000,test=30000' })
}

// The colours of each frame of the one recording a test made.
function colours(run: FinishedRun, name: string, ffmpeg: string): Colour[] {
  const result = testNamed(run, name)
  assert.equal(result.status, 'passed', JSON.stringify(result.failure))
  const [recording] = result.recordings ?? []
  assert.ok(recording?.path !== undefined, `${name}: the test was recorded: ${JSON.stringify(recording)}`)
  return framesOf(join(run.output, recording.path), ffmpeg)
}

function stretchesOf(run: FinishedRun, name: string): { withheld: unknown[]; resumed: unknown[]; masked: number } {
  const { attemptId } = testNamed(run, name)
  const mine = <T extends { attemptId?: string }>(events: T[]): T[] => events.filter((event) => event.attemptId === attemptId)
  return {
    withheld: mine(eventsOf(run.events, 'capture.withheld')).map((event) => event.cause),
    resumed: mine(eventsOf(run.events, 'capture.resumed')).map((event) => event.endedBy),
    masked: mine(eventsOf(run.events, 'capture.masked_entry')).length,
  }
}

for (const engine of engines) {
  test(`${engine}: the frames around a secret are kept where the field hides it, and withheld while it could show it`, { skip, timeout: 240_000 }, async (t) => {
    const run = await recordedRun(t, engine)

    await t.test('the policy read each field and ended each stretch when the field stopped showing the secret', () => {
      assert.deepEqual(stretchesOf(run, 'a password field is recorded while it masks the secret, and withheld while it shows it'), { withheld: ['text'], resumed: ['field_masked'], masked: 1 })
      assert.deepEqual(stretchesOf(run, 'a text field is withheld until it leaves the page, and the rest of the test is recorded'), { withheld: ['text'], resumed: ['field_gone'], masked: 0 })
      assert.deepEqual(stretchesOf(run, 'a text field styled to look masked is withheld as a text field'), { withheld: ['text'], resumed: ['field_gone'], masked: 0 })
      assert.deepEqual(stretchesOf(run, 'a password field the page itself switches to text is withheld from that moment'), { withheld: ['text'], resumed: ['field_gone'], masked: 1 })
      // Lane D3: a secret typed key by key, with pressSequentially, is read before its first character and after its
      // last, and kept or withheld by the same rule as a fill's.
      assert.deepEqual(stretchesOf(run, 'a secret typed key by key into a text field is withheld until it leaves the page'), { withheld: ['text'], resumed: ['field_gone'], masked: 0 })
      assert.deepEqual(stretchesOf(run, 'a secret typed key by key into a password field is recorded as dots'), { withheld: [], resumed: [], masked: 1 })
    })

    await t.test('no frame of any video shows the secret, and the frames around it are kept', { skip: machineFfmpeg === undefined ? 'unverified: no ffmpeg of the machine to decode the videos with' : false }, () => {
      assert.ok(machineFfmpeg !== undefined)
      const password = colours(run, 'a password field is recorded while it masks the secret, and withheld while it shows it', machineFfmpeg)
      assert.deepEqual(password.filter(isRed), [], 'no frame while the field showed its text')
      assert.ok(password.some(isYellow), 'frames of the password field holding the secret as dots were kept')
      assert.ok(password.some(isGreen), 'frames after the sign-in were kept')
      const typedPassword = colours(run, 'a secret typed key by key into a password field is recorded as dots', machineFfmpeg)
      assert.deepEqual(typedPassword.filter(isRed), [], 'no frame of the password typed key by key showed its text')
      assert.ok(typedPassword.some(isYellow), 'frames of the password typed key by key, held as dots, were kept')
      for (const name of ['a text field is withheld until it leaves the page, and the rest of the test is recorded', 'a text field styled to look masked is withheld as a text field', 'a password field the page itself switches to text is withheld from that moment', 'a secret typed key by key into a text field is withheld until it leaves the page']) {
        const frames = colours(run, name, machineFfmpeg)
        assert.deepEqual(frames.filter(isRed), [], `${name}: no frame shows the field's text`)
        assert.ok(frames.some(isGreen), `${name}: the rest of the test after the sign-in was recorded`)
      }
      t.diagnostic(`${engine}: ${password.filter(isYellow).length} frames of a masked password kept, of ${password.length}`)
    })

    await t.test('no file of the run and nothing it printed holds the value', () => {
      assert.deepEqual(filesHoldingValue(run.output), [])
      for (const form of written(value)) assert.ok(!Buffer.from(run.stdout).includes(form) && !Buffer.from(run.stderr).includes(form))
    })
  })
}

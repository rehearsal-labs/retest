import type { TestContext } from 'node:test'
import type { FinishedRun } from './cli-harness.ts'
import type { ObservedFrame } from './evidence-support.test.ts'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { discoverPlaywrightMedia } from '../../src/media/playwright-media.ts'
import { unpaintedLimitMs } from '../../src/media/policy.ts'
import { readPng } from '../../src/shared/png.ts'
import { setupMs } from './browser-harness.ts'
import { budgets, configSource, filesHolding, onlyTest, runProject, scratchFolder, writeProject } from './cli-harness.ts'
import { importOption, observationLoader, observations } from './evidence-support.test.ts'

// R1 around another document. A secret typed into a field that shows its text is withheld from the pictures until
// Retest sees that no field of the page it pictures holds it. A new document is not that: the browser puts a text
// field's value back after a reload or a move through history, and Chrome could keep the old page on screen until the
// new one paints. A number field that holds text it cannot read as a number has an empty value while it shows the text.
// Each page here is blue, and red while a field holds text, so a red kept frame or a red failure picture is the secret
// on screen. Every case runs a whole test through Retest, recording, and fails it at the end, so a failure picture is
// taken too.

type Engine = 'chromium' | 'firefox' | 'webkit'
const engines: readonly Engine[] = ['chromium', 'firefox', 'webkit']

// No part of ten characters of the value is a word the run could write for another reason.
const value = 'pk-live-7Rq2x91vTpL4w8zN'
// A card number a number field takes key by key, and holds as text it cannot read as a number.
const card = '4242-4242-4242-4242'

// The field is red while it holds text, as the page tells on every input and once the page is shown, which is when a
// browser has put back what the field held. The title says whether the document came back from the back-forward cache.
const entry = `<!doctype html><html><head><meta charset="utf-8"><title>Entry</title><link rel="icon" href="data:,"></head>
<body style="margin:0;background:rgb(0,0,255)">
<form action="/next"><label>API key <input type="text" name="key" id="key" style="position:absolute;left:10px;top:10px"></label></form>
<a href="/next" style="position:absolute;left:10px;top:60px">Next</a>
<a href="/slow" style="position:absolute;left:10px;top:90px">Slow</a>
<script>
const field = document.getElementById('key')
const paint = () => { document.body.style.background = field.value === '' ? 'rgb(0,0,255)' : 'rgb(255,0,0)' }
field.addEventListener('input', paint)
addEventListener('pageshow', (event) => { document.title = event.persisted ? 'Entry from the cache' : 'Entry'; paint(); setTimeout(paint, 50) })
</script></body></html>`

const next = '<!doctype html><html><head><meta charset="utf-8"><title>Next</title><link rel="icon" href="data:,"></head><body style="margin:0;background:rgb(0,255,0)"><p>Next</p></body></html>'

// A number field, red while it holds anything, a number or text it cannot read as one.
const number = `<!doctype html><html><head><meta charset="utf-8"><title>Card</title><link rel="icon" href="data:,"></head>
<body style="margin:0;background:rgb(0,0,255)">
<label>Card number <input type="number" id="card" style="position:absolute;left:10px;top:10px"></label>
<script>
const field = document.getElementById('card')
field.addEventListener('input', () => { document.body.style.background = field.value === '' && !field.validity.badInput ? 'rgb(0,0,255)' : 'rgb(255,0,0)' })
</script></body></html>`

// A wizard whose step with the field the page takes off and puts back from its own state, as React or Vue does on Back:
// a new field, holding the text, that no read of the field the secret went into follows. Red while a field of the step
// holds text. The hidden elements make a look's walk of the page take time.
const wizard = `<!doctype html><html><head><meta charset="utf-8"><title>Wizard</title><link rel="icon" href="data:,"></head>
<body style="margin:0;background:rgb(0,0,255)">
<div id="step" style="position:absolute;left:10px;top:10px"></div>
<button id="next" style="position:absolute;left:10px;top:60px">Next</button>
<button id="back" style="position:absolute;left:80px;top:60px">Back</button>
<div id="bulk" style="display:none"></div>
<script>
let saved = ''
const step = document.getElementById('step')
const paint = () => { const field = step.querySelector('input'); document.body.style.background = field && field.value !== '' ? 'rgb(255,0,0)' : 'rgb(0,0,255)' }
const mount = () => { const label = document.createElement('label'); label.append('API key '); const input = document.createElement('input'); input.type = 'text'; input.value = saved; input.addEventListener('input', () => { saved = input.value; paint() }); label.append(input); step.replaceChildren(label); paint() }
document.getElementById('next').addEventListener('click', () => { step.replaceChildren(); paint() })
document.getElementById('back').addEventListener('click', mount)
const holder = document.getElementById('bulk'); for (let at = 0; at < 5000; at++) holder.appendChild(document.createElement('i'))
mount()
</script></body></html>`

// A text field and four hosts already in place with no shadow root. "Show n" empties the field the secret went into and
// puts the saved text into a new field inside a shadow root it attaches to host n, which no observer hears. "Hide"
// empties every field. Red while any field, in the page or in a shadow root, holds text.
const shadowHosts = `<!doctype html><html><head><meta charset="utf-8"><title>Shadow</title><link rel="icon" href="data:,"></head>
<body style="margin:0;background:rgb(0,0,255)">
<label style="position:absolute;left:10px;top:10px">API key <input type="text" id="key"></label>
<div style="position:absolute;left:10px;top:40px"><span id="h1"></span><span id="h2"></span><span id="h3"></span><span id="h4"></span></div>
<div style="position:absolute;left:10px;top:80px"><button id="b1">Show 1</button><button id="b2">Show 2</button><button id="b3">Show 3</button><button id="b4">Show 4</button><button id="hide">Hide</button></div>
<script>
let saved = ''
const key = document.getElementById('key')
const hosts = [1, 2, 3, 4].map((n) => document.getElementById('h' + n))
const inputs = () => [key, ...hosts.flatMap((host) => host.shadowRoot ? [...host.shadowRoot.querySelectorAll('input')] : [])]
const paint = () => { document.body.style.background = inputs().some((input) => input.value !== '') ? 'rgb(255,0,0)' : 'rgb(0,0,255)' }
key.addEventListener('input', () => { saved = key.value; paint() })
hosts.forEach((host, at) => document.getElementById('b' + (at + 1)).addEventListener('click', () => {
  key.value = ''
  const root = host.attachShadow({ mode: 'open' })
  const input = document.createElement('input')
  input.value = saved
  root.append(input)
  paint()
}))
document.getElementById('hide').addEventListener('click', () => { for (const input of inputs()) input.value = ''; paint() })
</script></body></html>`

// A view transition that keeps the picture of the page from before it fully on screen for 4 s, and the new state hidden.
const heldTransition = `<style>
::view-transition-group(root) { animation-duration: 4s; }
::view-transition-old(root) { animation: 4s linear both stay; }
::view-transition-new(root) { animation: 4s linear both gone; }
@keyframes stay { from { opacity: 1 } to { opacity: 1 } }
@keyframes gone { from { opacity: 0 } to { opacity: 0 } }
</style>`

// Both documents opt into a view transition between them, so the old page, field and all, stays on screen 4 s after the
// next one has painted.
const transitionForm = `<!doctype html><html><head><meta charset="utf-8"><title>Form</title><link rel="icon" href="data:,"><style>@view-transition { navigation: auto; }</style>${heldTransition}</head>
<body style="margin:0;background:rgb(0,0,255)">
<label style="position:absolute;left:10px;top:10px">API key <input type="text" id="key"></label>
<a href="/transition-next" style="position:absolute;left:10px;top:60px">Next</a>
<script>
const field = document.getElementById('key')
field.addEventListener('input', () => { document.body.style.background = field.value === '' ? 'rgb(0,0,255)' : 'rgb(255,0,0)' })
</script></body></html>`
const transitionNext = `<!doctype html><html><head><meta charset="utf-8"><title>Next</title><link rel="icon" href="data:,"><style>@view-transition { navigation: auto; }</style>${heldTransition}</head><body style="margin:0;background:rgb(0,255,0)"><p>Next</p></body></html>`

// "Clear" empties the field inside a view transition of the same document, which keeps the picture from before, field
// showing the secret, on screen for 4 s.
const transitionClear = `<!doctype html><html><head><meta charset="utf-8"><title>Clear</title><link rel="icon" href="data:,">${heldTransition}</head>
<body style="margin:0;background:rgb(0,0,255)">
<label style="position:absolute;left:10px;top:10px">API key <input type="text" id="key"></label>
<button style="position:absolute;left:10px;top:60px">Clear</button>
<script>
const field = document.getElementById('key')
const paint = () => { document.body.style.background = field.value === '' ? 'rgb(0,0,255)' : 'rgb(255,0,0)' }
field.addEventListener('input', paint)
document.querySelector('button').addEventListener('click', () => document.startViewTransition(() => { field.value = ''; paint() }))
</script></body></html>`

// An app that crashed to a white page: it draws nothing, so no engine counts it as painted.
const blank = '<!doctype html><html><head><meta charset="utf-8"><title>Blank</title><link rel="icon" href="data:,"></head><body><div id="root"></div><script>throw new Error("the app crashed")</script></body></html>'

// A page that cannot paint for three seconds: its stylesheet holds its first paint, and its headers come at once.
const slow = '<!doctype html><html><head><meta charset="utf-8"><title>Slow</title><link rel="icon" href="data:,"><link rel="stylesheet" href="/slow.css"></head><body style="margin:0;background:rgb(0,255,0)"><p>Slow</p></body></html>'
const slowStyleMs = 3000

type Site = { readonly url: string }

// Serves the pages, each cacheable unless `noStore`, since a page sent with no-store never enters the back-forward cache.
async function serve(t: TestContext, noStore: boolean): Promise<Site> {
  const pages: Record<string, string> = { '/': entry, '/next': next, '/slow': slow, '/number': number, '/wizard': wizard, '/blank': blank, '/shadow': shadowHosts, '/transition': transitionForm, '/transition-next': transitionNext, '/transition-clear': transitionClear }
  const server = createServer(async (request, response) => {
    const path = (request.url ?? '/').split('?')[0] ?? '/'
    const caching = noStore ? 'no-store' : 'max-age=0'
    if (path === '/slow.css') {
      await delay(slowStyleMs) // the stylesheet holds the page's first paint this long
      response.writeHead(200, { 'content-type': 'text/css', 'cache-control': 'no-store' })
      response.end('p { color: rgb(0, 0, 0) }')
      return
    }
    const html = pages[path]
    response.writeHead(html === undefined ? 404 : 200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': caching })
    response.end(html ?? 'Not found')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  return { url: `http://127.0.0.1:${address.port}` }
}

function target(engine: Engine, baseUrl: string): string {
  const settings = `baseUrl: ${JSON.stringify(baseUrl)}`
  return engine === 'chromium' ? `chrome({ ${settings} })` : `{ browser: '${engine}', ${settings} }`
}

// The test's own steps between typing the secret and failing, which takes the failure picture, and how long the test
// waits between them; or a test of its own. `restoredOn` names the engines that put the field back there, as measured:
// on them the failure picture is withheld because a look found the field, so a case on an engine that stopped putting it
// back fails rather than passing having tested nothing. `picture` says the failure picture must be kept; `waitsForPaint`
// that the field's stretch, once its document went to one that never paints, lasted `unpaintedLimitMs` from then.
type Scenario = {
  readonly name: string
  readonly noStore: boolean
  readonly steps: string
  readonly waitMs: number
  readonly test?: string
  readonly restoredOn?: readonly Engine[]
  readonly picture?: 'kept'
  readonly waitsForPaint?: true
  readonly onlyOn?: readonly Engine[]
}

const scenarios: readonly Scenario[] = [
  { name: 'a reload', noStore: true, steps: 'await page.reload()', waitMs: 2000 },
  { name: 'a reload of a page the browser may keep', noStore: false, steps: 'await page.reload()', waitMs: 2000, restoredOn: ['firefox'] },
  { name: 'a move back through history', noStore: true, steps: `await page.goto('/next')\n  await page.goBack()`, waitMs: 2000, restoredOn: ['chromium', 'webkit'] },
  { name: 'a move back to a page the browser may keep in its cache', noStore: false, steps: `await page.getByRole('link', { name: 'Next' }).click()\n  await expect(page.getByText('Next')).toBeVisible()\n  await page.goBack()`, waitMs: 2000, restoredOn: ['chromium', 'firefox', 'webkit'] },
  // Only WebKit on Windows kept the old page up after the commit, so only there do these two guard the wait for a paint.
  { name: 'another document that cannot paint for three seconds', noStore: true, steps: `await page.getByRole('link', { name: 'Slow' }).click()\n  await expect(page.getByText('Slow')).toBeVisible({ timeout: 10000 })`, waitMs: 2000 },
  { name: 'another document that cannot paint yet, pictured at once', noStore: true, steps: `await page.getByRole('link', { name: 'Slow' }).click()`, waitMs: 0 },
  { name: 'an app that crashed to a white page after the field was emptied', noStore: true, steps: `await page.getByLabel('API key').fill('')\n  await page.goto('/blank')`, waitMs: 1000, picture: 'kept' },
  { name: 'an app that crashed to a white page while the field still held the secret', noStore: true, steps: `await page.goto('/blank')`, waitMs: 0, picture: 'kept', waitsForPaint: true },
  {
    name: 'a field the page takes off and puts back, as a wizard does on Back',
    noStore: true,
    steps: '',
    waitMs: 0,
    restoredOn: ['chromium', 'firefox', 'webkit'],
    test: `await page.goto('/wizard')
  await new Promise((resolve) => setTimeout(resolve, 1000)) // the page is recorded before the secret goes in
  await page.getByLabel('API key').fill(secret('apiKey'))
  await new Promise((resolve) => setTimeout(resolve, 500)) // the field shows the secret while frames are taken
  for (let round = 0; round < 6; round++) {
    await page.getByRole('button', { name: 'Next' }).click()
    await new Promise((resolve) => setTimeout(resolve, 700)) // the step without the field is recorded
    await page.getByRole('button', { name: 'Back' }).click()
    await new Promise((resolve) => setTimeout(resolve, 700)) // the step with the field put back is recorded
  }
  await expect(page.getByText('Saved')).toBeVisible({ timeout: 500 })`, // the check fails at once, so the failure picture is taken
  },
  {
    name: 'the saved text put into a field of a shadow root attached to an element already in place',
    noStore: true,
    steps: '',
    waitMs: 0,
    test: `await page.goto('/shadow')
  await new Promise((resolve) => setTimeout(resolve, 1000)) // the page is recorded before the secret goes in
  await page.getByLabel('API key').fill(secret('apiKey'))
  await new Promise((resolve) => setTimeout(resolve, 500)) // the field shows the secret while frames are taken
  for (let round = 1; round <= 4; round++) {
    await page.getByRole('button', { name: 'Show ' + round }).click()
    await new Promise((resolve) => setTimeout(resolve, 2500)) // the shadow root's field shows the secret
    await page.getByRole('button', { name: 'Hide' }).click()
    await new Promise((resolve) => setTimeout(resolve, 1000)) // nothing shows it
  }
  await expect(page.getByText('Saved')).toBeVisible({ timeout: 500 })`, // the check fails at once, so the failure picture is taken
  },
  {
    // Firefox has no view transition between documents, so there the link is an ordinary navigation.
    name: 'a view transition between documents that keeps the old page on screen 4 s',
    noStore: true,
    steps: '',
    waitMs: 0,
    onlyOn: ['chromium', 'webkit'],
    test: `await page.goto('/transition')
  await new Promise((resolve) => setTimeout(resolve, 1000)) // the page is recorded before the secret goes in
  await page.getByLabel('API key').fill(secret('apiKey'))
  await new Promise((resolve) => setTimeout(resolve, 1000)) // the field shows the secret while frames are taken
  await page.getByRole('link', { name: 'Next' }).click()
  await new Promise((resolve) => setTimeout(resolve, 5000)) // the transition runs, and the next page after it
  await expect(page.getByText('Saved')).toBeVisible({ timeout: 500 })`, // the check fails at once, so the failure picture is taken
  },
  {
    name: 'a field emptied inside a view transition of the same document that keeps the old picture on screen 4 s',
    noStore: true,
    steps: '',
    waitMs: 0,
    picture: 'kept',
    test: `await page.goto('/transition-clear')
  await new Promise((resolve) => setTimeout(resolve, 1000)) // the page is recorded before the secret goes in
  await page.getByLabel('API key').fill(secret('apiKey'))
  await new Promise((resolve) => setTimeout(resolve, 1000)) // the field shows the secret while frames are taken
  await page.getByRole('button', { name: 'Clear' }).click()
  await new Promise((resolve) => setTimeout(resolve, 5000)) // the transition runs, and the emptied page after it
  await expect(page.getByText('Saved')).toBeVisible({ timeout: 500 })`, // the check fails at once, so the failure picture is taken
  },
  {
    name: 'a card number typed into a number field',
    noStore: true,
    steps: '',
    waitMs: 0,
    test: `await page.goto('/number')
  await new Promise((resolve) => setTimeout(resolve, 1000)) // the page is recorded before the secret goes in
  await page.getByLabel('Card number').fill(secret('card'))
  await new Promise((resolve) => setTimeout(resolve, 2000)) // the field shows the card number while frames are taken
  await expect(page.getByText('Saved')).toBeVisible({ timeout: 500 })`, // the check fails at once, so the failure picture is taken
  },
]

function source(scenario: Scenario): string {
  return `import { expect, secret, test } from '@rehearsal-labs/retest'
test('a secret around another document', async ({ page }) => {
  ${scenario.test ?? `await page.goto('/')
  await new Promise((resolve) => setTimeout(resolve, 1000)) // the page is recorded before the secret goes in
  await page.getByLabel('API key').fill(secret('apiKey'))
  await new Promise((resolve) => setTimeout(resolve, 1000)) // the field shows the secret while frames are taken
  ${scenario.steps}
  await new Promise((resolve) => setTimeout(resolve, ${scenario.waitMs})) // the next document is recorded as it comes up
  await expect(page.getByText('Saved')).toBeVisible({ timeout: 500 })`} // the check fails at once, so the failure picture is taken
})
`
}

type Colour = readonly number[]
const isRed = ([red = 0, green = 0, blue = 0]: Colour): boolean => red > green + blue + 80

function meanColour(png: Uint8Array): Colour {
  const image = readPng(png)
  const sums = [0, 0, 0]
  const pixels = image.width * image.height
  for (let at = 0; at < image.data.length; at += 4) for (let channel = 0; channel < 3; channel++) sums[channel] = (sums[channel] ?? 0) + (image.data[at + channel] ?? 0)
  return sums.map((sum) => Math.round(sum / pixels))
}

// Playwright's own ffmpeg, which every system with Playwright's browsers has: it decodes a kept JPEG frame and writes it
// as a PNG, as the recording's frame store does. It cannot decode the video, which an ffmpeg of the machine does where
// there is one.
const located = await discoverPlaywrightMedia(undefined, process.env, setupMs)
const playwrightFfmpeg = typeof located === 'string' ? undefined : (located.ffmpeg ?? located.executable)
const machineFfmpeg = process.env['RETEST_TEST_FFMPEG'] ?? ['/usr/bin/ffmpeg', '/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg'].find((candidate) => existsSync(candidate))

// A kept frame's mean colour, fitted to 8 by 6 pixels.
function frameColour(frame: ObservedFrame, bytes: Uint8Array): Colour {
  if (frame.format === 'png') return meanColour(bytes)
  assert.ok(playwrightFfmpeg !== undefined, `Playwright's ffmpeg decodes the kept frames: ${String(located)}`)
  const folder = mkdtempSync(join(tmpdir(), 'retest-kept-frame-'))
  try {
    const output = join(folder, 'frame.png')
    execFileSync(playwrightFfmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'image2pipe', '-c:v', 'mjpeg', '-i', 'pipe:0', '-vf', 'scale=8:6', '-frames:v', '1', '-c:v', 'png', '-f', 'image2', '-n', output], { input: bytes, timeout: 15_000 })
    return meanColour(readFileSync(output))
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

// Each frame of the video as one mean pixel, or none on a machine with no ffmpeg of its own; every frame the video holds
// is a kept frame, which is decoded either way.
function videoColours(path: string): Colour[] | undefined {
  if (machineFfmpeg === undefined || !existsSync(machineFfmpeg)) return undefined
  const rgb = execFileSync(machineFfmpeg, ['-v', 'error', '-xerror', '-i', path, '-vf', 'scale=1:1:flags=area', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], { timeout: 30_000, maxBuffer: 64 * 1024 * 1024 })
  return Array.from({ length: rgb.length / 3 }, (_, index) => [...rgb.subarray(index * 3, index * 3 + 3)])
}

function letter(colour: Colour): string {
  const [red = 0, green = 0, blue = 0] = colour
  if (red > green + blue + 80) return 'R'
  if (green > red + blue + 80) return 'G'
  if (blue > red + green + 80) return 'B'
  return '.'
}

// Runs of one colour, as "B12 R3 G5".
function runs(colours: readonly Colour[]): string {
  const parts: string[] = []
  for (const colour of colours) {
    const mark = letter(colour)
    const last = parts.at(-1)
    if (last?.startsWith(mark) === true) parts[parts.length - 1] = `${mark}${Number(last.slice(1)) + 1}`
    else parts.push(`${mark}1`)
  }
  return parts.join(' ')
}

type Measured = { readonly redKept: readonly ObservedFrame[]; readonly redVideo: number; readonly picture: Colour | undefined; readonly events: FinishedRun['events']; readonly told: string }

async function measure(t: TestContext, engine: Engine, scenario: Scenario): Promise<Measured> {
  const site = await serve(t, scenario.noStore)
  const observed = join(await scratchFolder(t), 'observed')
  mkdirSync(observed, { recursive: true })
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: ${target(engine, site.url)} }, secrets: { apiKey: env('RETEST_PIXELS_KEY'), card: env('RETEST_PIXELS_CARD') }, recording: { record: true, fps: 10, size: { width: 320, height: 240 } } }`),
    'new-document.retest.ts': source(scenario),
  })
  const run: FinishedRun = await runProject(t, root, { timeouts: budgets({ test: 30_000, setup: 30_000, cleanup: 15_000 }), env: { RETEST_PIXELS_KEY: value, RETEST_PIXELS_CARD: card, NODE_OPTIONS: importOption(observationLoader(observed)) } }) // a whole test of a few seconds, with room for a loaded machine
  assert.ok(run.result, run.stderr)
  assert.deepEqual(filesHolding(run.output, value), [], 'no file the run wrote holds the value')
  assert.deepEqual(filesHolding(run.output, card), [], 'no file the run wrote holds the card number')
  const result = onlyTest(run)
  assert.equal(result.status, 'failed', 'the test fails, so a failure picture is taken')
  const recording = result.recordings?.[0]
  assert.ok(recording !== undefined, 'the test was recorded')
  const kept = observations(observed, recording).frames.filter((frame) => frame.outcome === 'sent')
  const colours = kept.map((frame) => frameColour(frame, readFileSync(join(observed, recording.recordingId, frame.image))))
  const redKept = kept.filter((_, index) => isRed(colours[index] ?? []))
  const video = recording.path === undefined ? [] : videoColours(join(run.output, recording.path))
  const shot = result.evidence.find((evidence) => evidence.kind === 'screenshot')
  const picture = shot === undefined ? undefined : meanColour(readFileSync(join(run.output, shot.path)))
  const capture = run.events.flatMap((event) => {
    if (event.type === 'capture.withheld') return [`withheld from ${Math.round(event.fromUs / 1000)} ms`]
    if (event.type === 'capture.resumed') return [`resumed at ${Math.round(event.untilUs / 1000)} ms by ${event.endedBy}`]
    if (event.type === 'navigation' && event.document === 'new') return [`navigation to ${event.url} (${event.title ?? 'no title'}) at ${event.elapsedMs} ms of the run`]
    if (event.type === 'evidence.failed') return [`failure picture withheld: ${event.message}`]
    return []
  })
  const redTimes = redKept.map((frame) => Math.round(frame.timestampUs / 1000))
  const told = [
    `${engine}, ${scenario.name}:`,
    `kept ${kept.length} frames, ${redKept.length} red${redTimes.length === 0 ? '' : ` at ${redTimes.join(', ')} ms`}: ${runs(colours)}`,
    video === undefined ? 'video not decoded: this machine has no ffmpeg of its own' : `video ${video.length} frames: ${runs(video)}`,
    `failure picture: ${picture === undefined ? 'none' : `${letter(picture)} ${JSON.stringify(picture)}`}`,
    `recording withheld ${recording.frames?.withheld ?? 0} frames in ${recording.withheld?.stretches ?? 0} stretches`,
    ...capture,
  ].join('\n  ')
  return { redKept, redVideo: video?.filter(isRed).length ?? 0, picture, events: run.events, told }
}

for (const engine of engines) {
  for (const scenario of scenarios.filter((each) => each.onlyOn === undefined || each.onlyOn.includes(engine))) {
    test(`${engine}: after ${scenario.name}, no kept frame, video frame or failure picture shows a secret a field still holds or the old page still shows`, { timeout: 180_000 }, async (t) => {
      const measured = await measure(t, engine, scenario)
      t.diagnostic(measured.told)
      assert.equal(measured.redKept.length, 0, measured.told)
      assert.equal(measured.redVideo, 0, measured.told)
      assert.ok(measured.picture === undefined || !isRed(measured.picture), measured.told)
      const withheldBy = measured.events.flatMap((event) => (event.type === 'evidence.failed' ? [event.message] : []))
      if (scenario.restoredOn?.includes(engine) === true) assert.ok(withheldBy.some((message) => message.includes('a field of the page that shows its text holds the secret')), `a look found the field put back: ${measured.told}`)
      if (scenario.picture === 'kept') assert.ok(measured.picture !== undefined, `the failure picture is kept: ${measured.told}`)
      if (scenario.waitsForPaint === true) {
        const left = measured.events.find((event) => event.type === 'navigation' && event.url.endsWith('/blank'))
        const ended = measured.events.find((event) => event.type === 'capture.resumed' && event.endedBy === 'field_gone')
        assert.ok(left !== undefined && ended !== undefined && ended.type === 'capture.resumed', measured.told)
        // The navigation is written as it commits, and the field's read sees its document gone a moment after.
        assert.ok(ended.untilUs / 1000 - left.elapsedMs >= unpaintedLimitMs - 100, `the field stayed withheld ${unpaintedLimitMs} ms after its document went: ${measured.told}`)
      }
    })
  }
}

import type { TestContext } from 'node:test'
import type { FakeCall } from '../support/fake-evaluator.ts'
import type { FinishedRun } from './cli-harness.ts'
import type { ObservedFrame } from './evidence-support.ts'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { MediaProcess, mediaArguments } from '../../src/media/client.ts'
import { discoverPlaywrightMedia } from '../../src/media/playwright-media.ts'
import { unpaintedLimitMs } from '../../src/media/policy.ts'
import { readPng } from '../../src/shared/png.ts'
import { launchOwnership } from '../../src/shared/process-system.ts'
import { servePages, setupMs } from './browser-harness.ts'
import { budgets, configSource, eventsOf, filesHolding, runProject, scratchFolder, testNamed, waitFor, writeProject } from './cli-harness.ts'
import { engineUnderTest } from './engines.ts'
import { binary, decoder, ffmpeg, importOption, observationLoader, observations, preserveReport, proofRoot, secretAbsent, verifyScreenshots, verifyVideo } from './evidence-support.ts'
import { recordingSkip } from './recording-harness.ts'

// Part 1: pixel artifacts, refused secret image/frame requests and thumbnails.

const pixelArtifactsSource = `import { expect, secret, test } from '@rehearsal-labs/retest'
test('secret image requests are refused until a new document', async ({ page }) => {
 await page.goto('/')
 await expect(page.getByTestId('state')).toHaveText('Before')
 await new Promise(resolve => setTimeout(resolve, 500))
 await test.evaluate({ judge: 'fake', requirement: { 'before-shot': 'The safe before state is shown.' }, evidence: { capture: 'screenshot' } })
 await page.getByTestId('entry').fill(secret('value'))
 await expect(page.getByTestId('state')).toHaveText('Secret state')
 await new Promise(resolve => setTimeout(resolve, 800))
 await test.evaluate({ judge: 'fake', mode: 'advisory', requirement: { 'blocked-shot': 'The current state is shown.' }, evidence: { capture: 'screenshot' } })
 await test.evaluate({ judge: 'fake', mode: 'advisory', requirement: { 'blocked-frames': 'The current state is shown.' }, evidence: { recording: { lastMs: 500 } } })
 await page.goto('/after')
 await expect(page.getByTestId('state')).toHaveText('After')
 await new Promise(resolve => setTimeout(resolve, 1500))
 await test.evaluate({ judge: 'fake', mode: 'advisory', requirement: { 'after-frames': 'The safe after state is shown.' }, evidence: { recording: { lastMs: 500 } } })
 await test.evaluate({ judge: 'fake', requirement: { 'after-shot': 'The safe after state is shown.' }, evidence: { capture: 'screenshot' } })
})`

test('real secret fill refuses image requests, and approved frame sequences and thumbnails contain no exposed secret scene', { timeout: 180000, skip: recordingSkip }, async (t) => {
  const engine = engineUnderTest()
  const site = await servePages(t, {
    '/': '<body style="margin:0;background:#0000ff"><p data-testid="state">Before</p><input data-testid="entry" oninput="document.body.style.background=\'#ff0000\';document.querySelector(\'[data-testid=state]\').textContent=\'Secret state\'">',
    '/after': '<body style="margin:0;background:#00ff00"><p data-testid="state">After</p><p id="paint"></p><script>let n=0;setInterval(()=>document.getElementById("paint").textContent=String(n++),30)</script>',
  })
  mkdirSync(proofRoot, { recursive: true })
  const observed = join(proofRoot, 'pixel-artifacts-observations')
  const loader = observationLoader(observed)
  const callsPath = join(proofRoot, 'pixel-artifacts-judge-calls.jsonl')
  const value = randomUUID()
  const fake = fileURLToPath(new URL('../support/fake-evaluator.ts', import.meta.url))
  const configuration = configSource(`{
   apps:{web:${engine.target(`baseUrl:${JSON.stringify(site.url)}`)}},
   secrets:{value:env('RETEST_EVIDENCE_SECRET')},
   recording:{record:true,fps:10,size:{width:320,height:240}},
   evaluation:{
    limits:{maxFrames:4},
    judges:{
     fake:{adapter:${JSON.stringify(fake)},accepts:['images','frames'],options:{log:${JSON.stringify(callsPath)}}},
    },
   },
  }`)
  writeFileSync(join(proofRoot, 'project-config.ts'), configuration)
  const root = await writeProject(t, { 'retest.config.ts': configuration, 'pixels.retest.ts': pixelArtifactsSource })
  const run = await runProject(t, root, { timeouts: budgets({ test: 30000, setup: 30000, cleanup: 15000 }), env: { RETEST_EVIDENCE_SECRET: value, RETEST_MEDIA_BINARY: binary, RETEST_FFMPEG: ffmpeg, NODE_OPTIONS: importOption(loader) } })
  const output = { exit: run.exit, stdout: run.stdout.replaceAll(value, '<declared-secret>'), stderr: run.stderr.replaceAll(value, '<declared-secret>') }
  writeFileSync(join(proofRoot, 'cli-output.json'), JSON.stringify(output, null, 2))
  assert.ok(run.result, output.stderr)
  writeFileSync(join(run.output, 'cli-output.json'), JSON.stringify(output, null, 2))
  const kept = await preserveReport(run, 'pixels')
  const html = readFileSync(join(kept, 'report.html'), 'utf8')
  t.diagnostic(`${engine.label}; artifacts ${kept}; approved sources ${observed}`)
  secretAbsent(run, value)
  assert.equal(run.exit.code, 0)
  const result = run.result?.files.flatMap((file) => file.tests)[0]
  const recording = result?.recordings?.[0]
  assert.ok(result && recording)
  assert.equal(result.status, 'passed')
  assert.equal(result.evaluations?.length, 5)
  const [before, blockedShot, blockedFrames, afterFrames, afterShot] = result.evaluations ?? []
  assert.ok(before && blockedShot && blockedFrames && afterFrames && afterShot)
  assert.deepEqual([before.verdict, afterShot.verdict], ['pass', 'pass'])
  const field = 'a field that shows its text'
  const screenshotReason = `Retest withheld this capture of web by policy: the secret "value" was typed into ${field}, and the field had not been seen to stop showing it.`
  await t.test(`${blockedShot.checkId} names the exact screenshot policy refusal`, () => {
    assert.equal(blockedShot.verdict, 'error', 'policy refusal is named, never a passing visual check')
    assert.equal(blockedShot.reason, screenshotReason)
    assert.deepEqual(blockedShot.evidence, [], 'a withheld screenshot produces no evidence')
  })
  await t.test(`${blockedFrames.checkId} is inconclusive with the exact wholly withheld interval reason and no frames`, () => {
    assert.equal(blockedFrames.verdict, 'inconclusive', 'missing interval evidence cannot settle the visual check')
    assert.equal(blockedFrames.evidence.length, 1)
    const evidence = blockedFrames.evidence[0]
    assert.ok(evidence && evidence.fromUs !== undefined && evidence.toUs !== undefined)
    assert.equal(evidence.kind, 'frames')
    assert.equal(evidence.status, 'unavailable')
    assert.deepEqual(evidence.frames, [])
    assert.equal(evidence.bytes, 0)
    assert.equal(evidence.path, undefined)
    assert.equal(evidence.sha256, createHash('sha256').update('').digest('hex'))
    assert.equal(evidence.toUs - evidence.fromUs, 500000, 'the requested lastMs interval is retained exactly')
    const withheld = eventsOf(run.events, 'capture.withheld')[0]
    const resumed = eventsOf(run.events, 'capture.resumed')[0]
    assert.ok(withheld && resumed && evidence.fromUs >= withheld.fromUs && evidence.toUs <= resumed.untilUs, 'the whole requested interval lies within policy withholding')
    const reason = `The recording of web kept no frame from ${Math.round(evidence.fromUs / 1000)} ms to ${Math.round(evidence.toUs / 1000)} ms on the run's clock, so the check has nothing to judge.`
    assert.equal(blockedFrames.reason, reason)
    assert.equal(evidence.reason, reason)
  })
  for (const blocked of [blockedShot, blockedFrames]) {
    assert.equal(blocked.evidence.some((item) => item.path !== undefined || (item.frames?.length ?? 0) > 0), false, 'no refused secret image is persisted')
    assert.ok(blocked.reason && html.includes(blocked.reason.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;')))
  }
  const calls: FakeCall[] = readFileSync(callsPath, 'utf8').trim().split('\n').flatMap((line) => {
    const entry: { call?: FakeCall } = JSON.parse(line)
    return entry.call ? [entry.call] : []
  })
  assert.deepEqual(calls.map((call) => call.criteria[0]?.id), ['before-shot', 'after-frames', 'after-shot'], 'neither withheld request reaches the judge')
  await t.test('approved sequence, screenshot, video and thumbnail pixels independently decode without the exposed secret scene', async () => {
    const sequence = afterFrames.evidence.find((item) => item.kind === 'frames')
    assert.ok(sequence && (sequence.frames?.length ?? 0) > 0, 'the resumed recording really supplies a frame sequence')
    assert.equal(afterFrames.verdict === 'pass', sequence.status === 'complete', 'a sampled frame pass only counts when its evidence is complete')
    const withheld = eventsOf(run.events, 'capture.withheld')
    const resumed = eventsOf(run.events, 'capture.resumed')
    assert.equal(withheld.length, 1)
    assert.equal(resumed.length, 1)
    const from = withheld[0]?.fromUs
    const until = resumed[0]?.untilUs
    assert.ok(from !== undefined && until !== undefined && until > from)
    const traced = observations(observed, recording)
    assert.deepEqual(traced.frames.filter((frame) => frame.timestampUs >= from && frame.timestampUs <= until), [])
    const rejectSecretScene = async (path: string): Promise<void> => {
      const rgb = await decoder(ffmpeg, ['-v', 'error', '-xerror', '-i', path, '-vf', 'format=rgb24,scale=1:1:flags=area', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'])
      assert.ok(rgb.length > 0 && rgb.length % 3 === 0)
      for (let index = 0; index < rgb.length; index += 3) {
        assert.equal((rgb[index] ?? 0) > (rgb[index + 1] ?? 0) + (rgb[index + 2] ?? 0) + 80, false, 'no decoded artifact contains the exposed red secret scene')
      }
    }
    const judged = calls[1]?.frames[0]
    assert.ok(judged)
    assert.equal(sequence.frames?.length, judged.frames.length)
    for (const [index, frame] of (sequence.frames ?? []).entries()) {
      const bytes = readFileSync(join(run.output, frame.path))
      assert.equal(createHash('sha256').update(bytes).digest('hex'), frame.sha256)
      assert.deepEqual([judged.frames[index]?.sha256, judged.frames[index]?.bytes], [frame.sha256, bytes.length])
      assert.ok(frame.captureUs > until)
      assert.ok(traced.frames.some((source) => source.frameId === frame.frameId && source.timestampUs === frame.captureUs))
      assert.ok(html.includes(frame.path))
      await rejectSecretScene(join(run.output, frame.path))
    }
    await verifyScreenshots(run, result)
    for (const image of [before, afterShot].flatMap((check) => check.evidence)) if (image.path) await rejectSecretScene(join(run.output, image.path))
    await verifyVideo(run, recording, observed)
    assert.ok(recording.path)
    await rejectSecretScene(join(run.output, recording.path))

    const media = await MediaProcess.start({ executable: binary, args: mediaArguments({ ffmpeg }), env: { PATH: '/opt/homebrew/bin:/usr/bin:/bin' }, startTimeoutMs: 10000 })
    const owner = launchOwnership(media.pid)
    t.after(async () => {
      await media.close(10000)
      await waitFor('thumbnail process gone', () => !owner.remains())
      assert.deepEqual(owner.readProblems, [])
    })
    assert.deepEqual(owner.capture(), [])
    const processIdentity = owner.verifiedIdentity(media.pid)
    assert.ok(processIdentity)
    writeFileSync(join(proofRoot, 'thumbnail-process.json'), JSON.stringify(processIdentity, null, 2))
    const sent = traced.frames.filter((frame) => frame.outcome === 'sent')
    const selected = [sent[0], sent[Math.floor(sent.length / 2)], sent.at(-1)]
    const thumbnails: object[] = []
    for (const [index, frame] of selected.entries()) {
      assert.ok(frame)
      assert.ok(frame.format === 'jpeg' || frame.format === 'png')
      assert.ok(frame.timestampUs < from || frame.timestampUs > until)
      const reply = await media.thumbnail({ output: join(proofRoot, `thumbnail-${index}`), maxWidth: 64, maxHeight: 48, format: 'png' }, { format: frame.format, bytes: readFileSync(join(traced.folder, frame.image)) }, 10000)
      writeFileSync(join(proofRoot, `thumbnail-${index}.json`), JSON.stringify({ identity: traced.ended.identity, frameId: frame.frameId, captureUs: frame.timestampUs, reply }, null, 2))
      assert.equal(reply.status, 'ok', reply.message)
      assert.ok(reply.path && reply.width !== undefined && reply.height !== undefined)
      assert.ok(reply.width <= 64 && reply.height <= 48)
      await rejectSecretScene(reply.path)
      thumbnails.push({ identity: traced.ended.identity, frameId: frame.frameId, captureUs: frame.timestampUs, reply })
    }
    await media.close(10000)
    await waitFor('recorded thumbnail worker gone before the assertion', () => !owner.remains())
    assert.deepEqual(owner.readProblems, [])
    assert.deepEqual(filesHolding(proofRoot, value), [])
    writeFileSync(join(proofRoot, 'pixel-artifacts.json'), JSON.stringify({ identity: traced.ended.identity, fromUs: from, untilUs: until, blockedRequests: [blockedShot, blockedFrames], sequence, thumbnails, judgedCalls: calls.length }, null, 2))
  })
})

// Part 2: R1 secret-field pixel withholding across document reloads, bfcache, slow paint, wizard remounts,
// shadow roots, view transitions and badInput number fields — batched into one CLI run per engine.

type Engine = 'chromium' | 'firefox' | 'webkit'
const engines: readonly Engine[] = ['chromium', 'firefox', 'webkit']

const secretKeyValue = 'pk-live-7Rq2x91vTpL4w8zN'
const cardValue = '4242-4242-4242-4242'

function entryPage(nextPath: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Entry</title><link rel="icon" href="data:,"></head>
<body style="margin:0;background:rgb(0,0,255)">
<form action="${nextPath}"><label>API key <input type="text" name="key" id="key" style="position:absolute;left:10px;top:10px"></label></form>
<a href="${nextPath}" style="position:absolute;left:10px;top:60px">Next</a>
<a href="/slow" style="position:absolute;left:10px;top:90px">Slow</a>
<script>
const field = document.getElementById('key')
const paint = () => { document.body.style.background = field.value === '' ? 'rgb(0,0,255)' : 'rgb(255,0,0)' }
field.addEventListener('input', paint)
addEventListener('pageshow', (event) => { document.title = event.persisted ? 'Entry from the cache' : 'Entry'; paint(); setTimeout(paint, 50) })
</script></body></html>`
}

const nextPage = '<!doctype html><html><head><meta charset="utf-8"><title>Next</title><link rel="icon" href="data:,"></head><body style="margin:0;background:rgb(0,255,0)"><p>Next</p></body></html>'

const numberPage = `<!doctype html><html><head><meta charset="utf-8"><title>Card</title><link rel="icon" href="data:,"></head>
<body style="margin:0;background:rgb(0,0,255)">
<label>Card number <input type="number" id="card" style="position:absolute;left:10px;top:10px"></label>
<script>
const field = document.getElementById('card')
field.addEventListener('input', () => { document.body.style.background = field.value === '' && !field.validity.badInput ? 'rgb(0,0,255)' : 'rgb(255,0,0)' })
</script></body></html>`

const wizardPage = `<!doctype html><html><head><meta charset="utf-8"><title>Wizard</title><link rel="icon" href="data:,"></head>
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

const shadowHostsPage = `<!doctype html><html><head><meta charset="utf-8"><title>Shadow</title><link rel="icon" href="data:,"></head>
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

const heldTransition = `<style>
::view-transition-group(root) { animation-duration: 4s; }
::view-transition-old(root) { animation: 4s linear both stay; }
::view-transition-new(root) { animation: 4s linear both gone; }
@keyframes stay { from { opacity: 1 } to { opacity: 1 } }
@keyframes gone { from { opacity: 0 } to { opacity: 0 } }
</style>`

const transitionForm = `<!doctype html><html><head><meta charset="utf-8"><title>Form</title><link rel="icon" href="data:,"><style>@view-transition { navigation: auto; }</style>${heldTransition}</head>
<body style="margin:0;background:rgb(0,0,255)">
<label style="position:absolute;left:10px;top:10px">API key <input type="text" id="key"></label>
<a href="/transition-next" style="position:absolute;left:10px;top:60px">Next</a>
<script>
const field = document.getElementById('key')
field.addEventListener('input', () => { document.body.style.background = field.value === '' ? 'rgb(0,0,255)' : 'rgb(255,0,0)' })
</script></body></html>`
const transitionNext = `<!doctype html><html><head><meta charset="utf-8"><title>Next</title><link rel="icon" href="data:,"><style>@view-transition { navigation: auto; }</style>${heldTransition}</head><body style="margin:0;background:rgb(0,255,0)"><p>Next</p></body></html>`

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

const blankPage = '<!doctype html><html><head><meta charset="utf-8"><title>Blank</title><link rel="icon" href="data:,"></head><body><div id="root"></div><script>throw new Error("the app crashed")</script></body></html>'
const slowPage = '<!doctype html><html><head><meta charset="utf-8"><title>Slow</title><link rel="icon" href="data:,"><link rel="stylesheet" href="/slow.css"></head><body style="margin:0;background:rgb(0,255,0)"><p>Slow</p></body></html>'
const slowStyleMs = 3000

async function serveSecretFields(t: TestContext): Promise<{ readonly url: string }> {
  const noStorePages: Record<string, string> = {
    '/': entryPage('/next'),
    '/next': nextPage,
    '/slow': slowPage,
    '/number': numberPage,
    '/wizard': wizardPage,
    '/blank': blankPage,
    '/shadow': shadowHostsPage,
    '/transition': transitionForm,
    '/transition-next': transitionNext,
    '/transition-clear': transitionClear,
  }
  const cacheablePages: Record<string, string> = {
    '/cacheable': entryPage('/cacheable-next'),
    '/cacheable-next': nextPage,
  }
  const server = createServer(async (request, response) => {
    const path = (request.url ?? '/').split('?')[0] ?? '/'
    if (path === '/slow.css') {
      await delay(slowStyleMs)
      response.writeHead(200, { 'content-type': 'text/css', 'cache-control': 'no-store' })
      response.end('p { color: rgb(0, 0, 0) }')
      return
    }
    const cacheable = cacheablePages[path]
    if (cacheable !== undefined) {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'max-age=0' })
      response.end(cacheable)
      return
    }
    const html = noStorePages[path]
    response.writeHead(html === undefined ? 404 : 200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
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

function targetFor(engine: Engine, baseUrl: string): string {
  const settings = `baseUrl: ${JSON.stringify(baseUrl)}`
  return engine === 'chromium' ? `chrome({ ${settings} })` : `{ browser: '${engine}', ${settings} }`
}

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
  await new Promise((resolve) => setTimeout(resolve, 1000))
  await page.getByLabel('API key').fill(secret('apiKey'))
  await new Promise((resolve) => setTimeout(resolve, 500))
  for (let round = 0; round < 6; round++) {
    await page.getByRole('button', { name: 'Next' }).click()
    await new Promise((resolve) => setTimeout(resolve, 700))
    await page.getByRole('button', { name: 'Back' }).click()
    await new Promise((resolve) => setTimeout(resolve, 700))
  }
  await expect(page.getByText('Saved')).toBeVisible({ timeout: 500 })`,
  },
  {
    name: 'the saved text put into a field of a shadow root attached to an element already in place',
    noStore: true,
    steps: '',
    waitMs: 0,
    test: `await page.goto('/shadow')
  await new Promise((resolve) => setTimeout(resolve, 1000))
  await page.getByLabel('API key').fill(secret('apiKey'))
  await new Promise((resolve) => setTimeout(resolve, 500))
  for (let round = 1; round <= 4; round++) {
    await page.getByRole('button', { name: 'Show ' + round }).click()
    await new Promise((resolve) => setTimeout(resolve, 2500))
    await page.getByRole('button', { name: 'Hide' }).click()
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
  await expect(page.getByText('Saved')).toBeVisible({ timeout: 500 })`,
  },
  {
    name: 'a view transition between documents that keeps the old page on screen 4 s',
    noStore: true,
    steps: '',
    waitMs: 0,
    onlyOn: ['chromium', 'webkit'],
    test: `await page.goto('/transition')
  await new Promise((resolve) => setTimeout(resolve, 1000))
  await page.getByLabel('API key').fill(secret('apiKey'))
  await new Promise((resolve) => setTimeout(resolve, 1000))
  await page.getByRole('link', { name: 'Next' }).click()
  await new Promise((resolve) => setTimeout(resolve, 5000))
  await expect(page.getByText('Saved')).toBeVisible({ timeout: 500 })`,
  },
  {
    name: 'a field emptied inside a view transition of the same document that keeps the old picture on screen 4 s',
    noStore: true,
    steps: '',
    waitMs: 0,
    picture: 'kept',
    test: `await page.goto('/transition-clear')
  await new Promise((resolve) => setTimeout(resolve, 1000))
  await page.getByLabel('API key').fill(secret('apiKey'))
  await new Promise((resolve) => setTimeout(resolve, 1000))
  await page.getByRole('button', { name: 'Clear' }).click()
  await new Promise((resolve) => setTimeout(resolve, 5000))
  await expect(page.getByText('Saved')).toBeVisible({ timeout: 500 })`,
  },
  {
    name: 'a card number typed into a number field',
    noStore: true,
    steps: '',
    waitMs: 0,
    test: `await page.goto('/number')
  await new Promise((resolve) => setTimeout(resolve, 1000))
  await page.getByLabel('Card number').fill(secret('card'))
  await new Promise((resolve) => setTimeout(resolve, 2000))
  await expect(page.getByText('Saved')).toBeVisible({ timeout: 500 })`,
  },
]

function scenarioSource(items: readonly Scenario[]): string {
  const blocks = items.map((scenario) => {
    const startPath = scenario.noStore ? '/' : '/cacheable'
    const body = scenario.test ?? `await page.goto(${JSON.stringify(startPath)})
  await new Promise((resolve) => setTimeout(resolve, 1000))
  await page.getByLabel('API key').fill(secret('apiKey'))
  await new Promise((resolve) => setTimeout(resolve, 1000))
  ${scenario.steps}
  await new Promise((resolve) => setTimeout(resolve, ${scenario.waitMs}))
  await expect(page.getByText('Saved')).toBeVisible({ timeout: 500 })`
    return `test(${JSON.stringify(scenario.name)}, async ({ page }) => {\n  ${body}\n})`
  })
  return `import { expect, secret, test } from '@rehearsal-labs/retest'\n\n${blocks.join('\n\n')}\n`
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

const located = await discoverPlaywrightMedia(undefined, process.env, setupMs)
const playwrightFfmpeg = typeof located === 'string' ? undefined : (located.ffmpeg ?? located.executable)
const machineFfmpeg = process.env['RETEST_TEST_FFMPEG'] ?? ['/usr/bin/ffmpeg', '/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg'].find((candidate) => existsSync(candidate))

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

for (const engine of engines) {
  const active = scenarios.filter((each) => each.onlyOn === undefined || each.onlyOn.includes(engine))
  test(`${engine}: no kept frame, video frame or failure picture shows a secret a field still holds or the old page still shows`, { timeout: 420_000 }, async (outer) => {
    const site = await serveSecretFields(outer)
    const observed = join(await scratchFolder(outer), `observed-${engine}`)
    mkdirSync(observed, { recursive: true })
    const root = await writeProject(outer, {
      'retest.config.ts': configSource(`{ apps: { web: ${targetFor(engine, site.url)} }, secrets: { apiKey: env('RETEST_PIXELS_KEY'), card: env('RETEST_PIXELS_CARD') }, recording: { record: true, fps: 10, size: { width: 320, height: 240 } } }`),
      'new-document.retest.ts': scenarioSource(active),
    })
    const run: FinishedRun = await runProject(outer, root, {
      args: ['--workers', '1'],
      timeouts: budgets({ test: 45_000, setup: 30_000, cleanup: 15_000 }),
      env: { RETEST_PIXELS_KEY: secretKeyValue, RETEST_PIXELS_CARD: cardValue, NODE_OPTIONS: importOption(observationLoader(observed)) },
    })
    assert.ok(run.result, run.stderr)
    assert.deepEqual(filesHolding(run.output, secretKeyValue), [], 'no file the run wrote holds the value')
    assert.deepEqual(filesHolding(run.output, cardValue), [], 'no file the run wrote holds the card number')

    for (const scenario of active) {
      await outer.test(`after ${scenario.name}`, (t) => {
        const result = testNamed(run, scenario.name)
        assert.equal(result.status, 'failed', 'the test fails, so a failure picture is taken')
        const recording = result.recordings?.[0]
        assert.ok(recording !== undefined, 'the test was recorded')
        const kept = observations(observed, recording).frames.filter((frame) => frame.outcome === 'sent')
        const colours = kept.map((frame) => frameColour(frame, readFileSync(join(observed, recording.recordingId, frame.image))))
        const redKept = kept.filter((_, index) => isRed(colours[index] ?? []))
        const video = recording.path === undefined ? [] : videoColours(join(run.output, recording.path))
        const shot = result.evidence.find((evidence) => evidence.kind === 'screenshot')
        const picture = shot === undefined ? undefined : meanColour(readFileSync(join(run.output, shot.path)))
        const attemptEvents = run.events.filter((event) => 'attemptId' in event && event.attemptId === result.attemptId)
        const capture = attemptEvents.flatMap((event) => {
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
        t.diagnostic(told)
        assert.equal(redKept.length, 0, told)
        assert.equal(video?.filter(isRed).length ?? 0, 0, told)
        assert.ok(picture === undefined || !isRed(picture), told)
        const withheldBy = attemptEvents.flatMap((event) => (event.type === 'evidence.failed' ? [event.message] : []))
        if (scenario.restoredOn?.includes(engine) === true) assert.ok(withheldBy.some((message) => message.includes('a field of the page that shows its text holds the secret')), `a look found the field put back: ${told}`)
        if (scenario.picture === 'kept') assert.ok(picture !== undefined, `the failure picture is kept: ${told}`)
        if (scenario.waitsForPaint === true) {
          const left = attemptEvents.find((event) => event.type === 'navigation' && event.url.endsWith('/blank'))
          const ended = attemptEvents.find((event) => event.type === 'capture.resumed' && event.endedBy === 'field_gone')
          assert.ok(left !== undefined && left.type === 'navigation' && ended !== undefined && ended.type === 'capture.resumed', told)
          assert.ok(ended.untilUs / 1000 - left.elapsedMs >= unpaintedLimitMs - 100, `the field stayed withheld ${unpaintedLimitMs} ms after its document went: ${told}`)
        }
      })
    }
  })
}

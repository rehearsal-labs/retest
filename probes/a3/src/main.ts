// Probe A3 of the round "Retest on Playwright": can Playwright's frame stream and its own ffmpeg give a recording that
// matches Retest's, so the Rust media process and the machine's ffmpeg can go? Runs one engine, prints and writes what
// it measured. Run on GitHub only.

import type { BrowserType } from 'playwright'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { arch, cpus, release, tmpdir, totalmem } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { chromium, firefox, webkit } from 'playwright'
import { within } from './clock.ts'
import { measureEncoding } from './encoding.ts'
import { capabilities as readCapabilities } from './ffmpeg.ts'
import { measureOwnOutputs } from './outputs.ts'
import { serve } from './pages.ts'
import type { Variant } from './secret.ts'
import { measureSecretPause } from './secret.ts'
import { measureSlowReceiver, measureStream } from './stream.ts'
import { measureTearing } from './tearing.ts'

const { values } = parseArgs({ options: { engine: { type: 'string' }, out: { type: 'string' }, only: { type: 'string' }, seconds: { type: 'string' }, variants: { type: 'string' }, frames: { type: 'string' } } })
const engines: Record<string, BrowserType> = { chromium, firefox, webkit }
const engineName = values.engine ?? 'chromium'
const engine = engines[engineName]
if (engine === undefined) throw new Error(`no engine named ${engineName}`)
const outFolder = resolve(values.out ?? 'results')
mkdirSync(outFolder, { recursive: true })
const workFolder = mkdtempSync(join(tmpdir(), 'probe-a3-work-'))
const only = values.only === undefined ? undefined : new Set(values.only.split(','))
const encodeSeconds = Number(values.seconds ?? '60')
// Pause variants as `name:trials`, comma separated, such as `settle-screenshot:50,loop-screenshots:40`.
const variants = values.variants === undefined ? undefined : values.variants.split(',').map((entry) => {
  const [variant = '', trials = '20'] = entry.split(':')
  return { variant: variant as Variant, trials: Number(trials) }
})

const result: Record<string, unknown> = {
  probe: 'a3-recorder',
  engine: engineName,
  system: { platform: process.platform, arch: arch(), release: release(), cpus: cpus().length, cpu: cpus()[0]?.model, memoryGiB: Math.round(totalmem() / 2 ** 30), node: process.version },
  playwright: (createRequire(import.meta.url)('playwright/package.json') as { version: string }).version,
  startedAt: new Date().toISOString(),
}

function save(): void {
  writeFileSync(join(outFolder, 'result.json'), `${JSON.stringify(result, null, 2)}\n`)
}

async function section(name: string, limitMs: number, work: () => Promise<unknown>): Promise<void> {
  if (only !== undefined && !only.has(name)) return
  const started = performance.now()
  process.stdout.write(`\n== ${name}\n`)
  try {
    result[name] = await within(limitMs, name, work)
  } catch (error) {
    result[name] = { error: error instanceof Error ? error.stack ?? error.message : String(error) }
  }
  process.stdout.write(`${JSON.stringify(result[name], null, 1).slice(0, 6000)}\n-- ${name} took ${Math.round((performance.now() - started) / 1000)} s\n`)
  save()
}

const site = await serve()
const minute = 60_000
let capabilities: Awaited<ReturnType<typeof readCapabilities>> | undefined
await section('ffmpeg', minute, async () => {
  capabilities = await readCapabilities()
  const { encoders, decoders, muxers, demuxers, filters, ...rest } = capabilities
  return { ...rest, counts: { encoders: encoders.length, decoders: decoders.length, muxers: muxers.length, demuxers: demuxers.length, filters: filters.length }, encoders, decoders, muxers, demuxers, filters }
})

const browser = await engine.launch({ headless: true })
result['browserVersion'] = browser.version()
try {
  await section('stream', 4 * minute, () => measureStream(browser, site))
  await section('slowReceiver', 2 * minute, () => measureSlowReceiver(browser, site))
  // WebKit gave stale whole pictures before, so it gets twice the frames.
  const streamTarget = values.frames !== undefined ? Number(values.frames) : engineName === 'webkit' ? 2400 : 1200
  await section('tearing', 14 * minute, () => measureTearing(browser, site, { outFolder, target: streamTarget, maxMs: 450_000, loopTarget: 600, loopMaxMs: 150_000 }))
  await section('secretPause', 16 * minute, async () => {
    if (capabilities === undefined) throw new Error('the ffmpeg section did not finish')
    return measureSecretPause(browser, site, { capabilities, workFolder, engine: engineName, ...(variants === undefined ? {} : { variants }) })
  })
  await section('encoding', 15 * minute, async () => {
    if (capabilities === undefined) throw new Error('the ffmpeg section did not finish')
    return measureEncoding(browser, site, { capabilities, workFolder, outFolder, engine: engineName, seconds: encodeSeconds })
  })
  await section('ownOutputs', 3 * minute, () => measureOwnOutputs(browser, engine, site))
} finally {
  await browser.close()
  await site.close()
  result['finishedAt'] = new Date().toISOString()
  save()
}
process.stdout.write(`\nwrote ${join(outFolder, 'result.json')}\n`)

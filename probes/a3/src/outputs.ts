import type { Browser, BrowserType } from 'playwright'
import type { Arrived } from './cadence.ts'
import { mkdtempSync, readdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { delay, microsecondsSince } from './clock.ts'
import { decodeJpeg } from './jpeg.ts'
import type { Site } from './pages.ts'
import { UNIFORM_CHECK, VIEWPORT } from './pages.ts'
import { arrived, FULL_SIZE, startScreencast } from './screencast.ts'
import { newPage } from './stream.ts'

/** Whether a frame of the uniform page has anything drawn over the part of it that never changes. */
function drawnOver(bytes: Buffer): boolean {
  const image = decodeJpeg(bytes)
  const left = Math.floor(UNIFORM_CHECK.x * image.width)
  const top = Math.floor(UNIFORM_CHECK.y * image.height)
  const right = Math.floor((UNIFORM_CHECK.x + UNIFORM_CHECK.width) * image.width)
  const bottom = Math.floor((UNIFORM_CHECK.y + UNIFORM_CHECK.height) * image.height)
  let off = 0
  for (let y = top; y < bottom; y++) {
    for (let x = left; x < right; x++) {
      const at = (y * image.width + x) * 3
      const worst = Math.max(Math.abs((image.data[at] ?? 0) - 128), Math.abs((image.data[at + 1] ?? 0) - 128), Math.abs((image.data[at + 2] ?? 0) - 128))
      if (worst > 48) off += 1
    }
  }
  return off > ((right - left) * (bottom - top)) / 500
}

async function framesWhileFilling(browser: Browser, site: Site, showActions: boolean): Promise<{ frames: number; drawnOver: number }> {
  const clock = microsecondsSince(performance.now())
  const { context, page } = await newPage(browser)
  try {
    await page.goto(site.url('/uniform'))
    await delay(300)
    const frames: Arrived[] = []
    await startScreencast(page, (frame) => frames.push(arrived(frame, clock)), FULL_SIZE)
    if (showActions) await page.screencast.showActions()
    for (let round = 0; round < 5; round++) {
      await page.locator('#entry').fill(`CANARY-93f1-${round}`)
      await delay(250)
    }
    await page.screencast.stop()
    return { frames: frames.length, drawnOver: frames.filter((frame) => drawnOver(frame.bytes)).length }
  } finally {
    await context.close()
  }
}

type Listed = { path: string; bytes: number }

function listTree(root: string, depth = 4): Listed[] {
  const found: Listed[] = []
  const walk = (folder: string, level: number): void => {
    if (level > depth || found.length > 400) return
    let names: string[]
    try { names = readdirSync(folder) } catch { return }
    for (const name of names) {
      const path = join(folder, name)
      try {
        const facts = statSync(path)
        if (facts.isDirectory()) walk(path, level + 1)
        else found.push({ path: path.slice(root.length + 1), bytes: facts.size })
      } catch { /* gone while listed */ }
    }
  }
  walk(root, 0)
  return found
}

function playwrightTempFolders(): string[] {
  return readdirSync(tmpdir()).filter((name) => /playwright/i.test(name))
}

/** What Playwright writes on its own while the probe takes frames, and what its video option writes, for contrast. */
async function filesWritten(engine: BrowserType, site: Site): Promise<Record<string, unknown>> {
  const clock = microsecondsSince(performance.now())
  const before = new Set(playwrightTempFolders())
  const browser = await engine.launch({ headless: true })
  let duringFrames: Record<string, Listed[]> = {}
  try {
    const { context, page } = await newPage(browser)
    await page.goto(site.url('/clock'))
    const frames: Arrived[] = []
    await startScreencast(page, (frame) => frames.push(arrived(frame, clock)), FULL_SIZE)
    await page.goto(site.url('/uniform'))
    await page.locator('#entry').fill('CANARY-93f1')
    await delay(2000)
    await page.screencast.stop()
    const video = page.video()
    duringFrames = Object.fromEntries(playwrightTempFolders().filter((name) => !before.has(name)).map((name) => [name, listTree(join(tmpdir(), name))]))
    await context.close()
    const videoFolder = mkdtempSync(join(tmpdir(), 'probe-a3-video-'))
    const recorded = await browser.newContext({ viewport: { width: VIEWPORT.width, height: VIEWPORT.height }, recordVideo: { dir: videoFolder, size: FULL_SIZE } })
    const recordedPage = await recorded.newPage()
    await recordedPage.goto(site.url('/clock'))
    await delay(2000)
    await recorded.close()
    return {
      screencastFrames: frames.length,
      pageVideoWithoutRecordVideo: video === null ? 'null' : 'a video',
      newPlaywrightTempFoldersWhileTakingFrames: duringFrames,
      recordVideoFolder: listTree(videoFolder),
    }
  } finally {
    await browser.close()
  }
}

/** Action titles drawn into frames, with Playwright's decorations off and on, and the files Playwright writes. */
export async function measureOwnOutputs(browser: Browser, engine: BrowserType, site: Site): Promise<Record<string, unknown>> {
  const results: Record<string, unknown> = {}
  try { results['decorationsOff'] = await framesWhileFilling(browser, site, false) } catch (error) { results['decorationsOff'] = { error: String(error) } }
  try { results['decorationsOn'] = await framesWhileFilling(browser, site, true) } catch (error) { results['decorationsOn'] = { error: String(error) } }
  try { results['files'] = await filesWritten(engine, site) } catch (error) { results['files'] = { error: String(error) } }
  return results
}

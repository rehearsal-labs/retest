// The test that pins the signs the Playwright driver relies on to tell "not sent" from "may have arrived". It fails
// when a Playwright release changes one of them: the exact version, the class of a timeout, the call log being
// attached, or the lines the rule reads. It reads only what a driver reads (the error) and what the page heard.
//
// Usage: node src/pin.ts <engine> [result file, by default results/<system>-<engine>/pin.json]
// PROBE_ALLOW_VERSION=1 runs it against another Playwright version, to see which signs hold there.

import type { Browser, BrowserType, Page } from 'playwright'
import type { ActionName, Engine, ErrorFacts, HeardEvent, PageConfig } from './types.ts'
import type { InputState } from './rule.ts'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, firefox, webkit } from 'playwright'
import { callLog } from './call-log.ts'
import { describeError } from './error-facts.ts'
import { testPage } from './page.ts'
import { readInputState } from './rule.ts'
import { startServer } from './server.ts'

const PINNED = '1.65.1'

type Check = { name: string; pass: boolean; detail: string }

function engineType(engine: Engine): BrowserType {
  if (engine === 'chromium') return chromium
  if (engine === 'firefox') return firefox
  return webkit
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function main(): Promise<void> {
  const [, , engineArgument, resultArgument] = process.argv
  const engine = engineArgument as Engine
  if (!['chromium', 'firefox', 'webkit'].includes(engine)) throw new Error('usage: node src/pin.ts <engine> [result file]')
  const system = process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : process.platform
  const resultFile = resultArgument ?? join(dirname(dirname(fileURLToPath(import.meta.url))), 'results', `${system}-${engine}`, 'pin.json')
  mkdirSync(dirname(resultFile), { recursive: true })
  const require = createRequire(import.meta.url)
  const version = (require('playwright/package.json') as { version: string }).version
  const checks: Check[] = []
  const record = (name: string, pass: boolean, detail: string) => {
    checks.push({ name, pass, detail })
    process.stdout.write(`${pass ? 'PASS' : 'FAIL'} ${name}${pass ? '' : `: ${detail}`}\n`)
  }
  if (!process.env.PROBE_ALLOW_VERSION) record('Playwright is the pinned version', version === PINNED, `found ${version}, pinned ${PINNED}`)

  const server = await startServer((url) => (url.pathname === '/page' ? { body: testPage() } : undefined))
  const browser: Browser = await engineType(engine).launch({ headless: true })
  const upload = join(tmpdir(), `probe-a2-pin-${process.pid}.txt`)
  writeFileSync(upload, 'pin\n')

  type Outcome = { error: ErrorFacts | null; state: InputState; reason: string; heard: HeardEvent[]; lines: string[] }

  async function attempt(action: ActionName, config: Omit<PageConfig, 'caseId'>, run: (page: Page) => Promise<unknown>, during?: (page: Page) => void): Promise<Outcome> {
    const context = await browser.newContext()
    const page = await context.newPage()
    await page.goto(`${server.origin}/page?config=${encodeURIComponent(JSON.stringify({ caseId: 'pin', ...config }))}`)
    await page.locator('#warmup').scrollIntoViewIfNeeded()
    await page.evaluate(() => (Reflect.get(window, '__heardLocal') as unknown[]).splice(0))
    server.heard.splice(0, server.heard.length)
    let error: ErrorFacts | null = null
    const running = run(page)
    during?.(page)
    try {
      await running
    } catch (caught) {
      error = describeError(caught)
    }
    await sleep(300)
    const local = page.isClosed() ? undefined : await page.evaluate(() => Reflect.get(window, '__heardLocal') as HeardEvent[]).catch(() => undefined)
    const heard = (local ?? server.heard).filter((event) => event.listener === 'window-early' && event.trusted)
    await context.close().catch(() => undefined)
    const reading = readInputState(action, error)
    return { error, state: reading.state, reason: reading.reason, heard, lines: error ? callLog(error) : [] }
  }

  const heardAny = (outcome: Outcome, types: string[]) => outcome.heard.some((event) => types.includes(event.type))
  const show = (outcome: Outcome) => `${outcome.error ? `${outcome.error.constructorName}: ${outcome.error.firstLine}` : 'no error'} | state ${outcome.state} (${outcome.reason}) | heard ${outcome.heard.map((event) => event.type).join(',') || 'nothing'} | log ${outcome.lines.join(' / ')}`

  const covered = await attempt('click', { cover: ['target'] }, (page) => page.locator('#target').click({ timeout: 1500 }))
  record('a covered click times out as TimeoutError', covered.error?.isTimeoutError === true, show(covered))
  record('the timeout message keeps its first line', covered.error?.firstLine === 'locator.click: Timeout 1500ms exceeded.', show(covered))
  record('the call log rides on the error as log', covered.error?.log !== null && covered.lines.length > 0, show(covered))
  record('a covered click reads not sent, and nothing reached the page', covered.state === 'not_sent' && !heardAny(covered, ['pointerdown', 'mousedown', 'click']), show(covered))
  record('a covered click names what covers it', covered.lines.some((line) => / intercepts pointer events$/.test(line)), show(covered))

  const clickCut = await attempt('click', {}, (page) => page.locator('#target').click({ delay: 4000, timeout: 1500 }))
  record('a click cut after the press reads unknown, and the page heard the press', clickCut.state === 'unknown' && heardAny(clickCut, ['pointerdown', 'mousedown']), show(clickCut))
  record('a click cut after the press logs "performing click action"', clickCut.lines.includes('performing click action'), show(clickCut))

  const hoverCut = await attempt('hover', { block: { events: ['pointermove', 'mousemove'], element: 'target', ms: 4000 } }, (page) => page.locator('#target').hover({ timeout: 1500 }))
  record('a hover cut after the move reads unknown', hoverCut.state === 'unknown' && heardAny(hoverCut, ['pointermove', 'mousemove']), show(hoverCut))

  const fillLocked = await attempt('fill', { readonly: ['text'] }, (page) => page.locator('#text').fill('hello', { timeout: 1500 }))
  record('a fill on a read-only field reads not sent', fillLocked.state === 'not_sent' && !heardAny(fillLocked, ['beforeinput', 'input']), show(fillLocked))
  record('a fill on a read-only field says the field is not editable', fillLocked.lines.includes('element is not editable'), show(fillLocked))

  const fillCut = await attempt('fill', { block: { events: ['beforeinput'], element: 'text', ms: 4000 } }, (page) => page.locator('#text').fill('hello', { timeout: 1500 }))
  record('a fill cut after the text went reads unknown', fillCut.state === 'unknown' && heardAny(fillCut, ['beforeinput']), show(fillCut))

  const pressMissing = await attempt('press', {}, (page) => page.locator('#nothing').press('a', { timeout: 1500 }))
  record('a press on nothing reads not sent', pressMissing.state === 'not_sent' && !heardAny(pressMissing, ['keydown']), show(pressMissing))

  const pressCut = await attempt('press', {}, (page) => page.locator('#text').press('a', { delay: 4000, timeout: 1500 }))
  record('a press cut after the key went down reads unknown', pressCut.state === 'unknown' && heardAny(pressCut, ['keydown']), show(pressCut))

  const filesMissing = await attempt('setInputFiles', {}, (page) => page.locator('#nothing').setInputFiles(upload, { timeout: 1500 }))
  record('files for nothing read not sent', filesMissing.state === 'not_sent', show(filesMissing))
  const filesWrong = await attempt('setInputFiles', {}, (page) => page.locator('#target').setInputFiles(upload, { timeout: 1500 }))
  record('files for a button read not sent, from the error Playwright raises before input', filesWrong.state === 'not_sent' && /Node is not an HTMLInputElement/.test(filesWrong.error?.firstLine ?? ''), show(filesWrong))

  const dragCovered = await attempt('dragTo', { cover: ['dest'] }, (page) => page.locator('#source').dragTo(page.locator('#dest'), { timeout: 2000 }))
  record('a drag whose target is covered reads sent: the button went down at the source', dragCovered.state === 'sent' && heardAny(dragCovered, ['mousedown', 'pointerdown']) && dragCovered.lines.includes('move and down action done'), show(dragCovered))

  let closing: Promise<void> | undefined
  const closed = await attempt(
    'click',
    { hide: ['target'] },
    (page) => page.locator('#target').click({ timeout: 6000 }),
    (page) => {
      closing = sleep(800).then(() => page.context().close())
    },
  )
  await closing
  record('a context closed while Playwright waits gives the closed-target message', /Target page, context or browser has been closed/.test(closed.error?.firstLine ?? ''), show(closed))
  record('a context closed while Playwright waits reads not sent', closed.state === 'not_sent', show(closed))

  await browser.close()
  await server.close()
  writeFileSync(resultFile, JSON.stringify({ engine, version, checks }, null, 2))
  if (checks.some((check) => !check.pass)) process.exitCode = 1
}

main().catch((error: unknown) => {
  process.stderr.write(`pin failed to run: ${error instanceof Error ? error.stack : String(error)}\n`)
  process.exitCode = 1
})

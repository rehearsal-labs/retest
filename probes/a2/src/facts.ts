// Runs the five facts of SURFACE part 5 against this Playwright, one engine at a time. Facts 2 and 4 are measured by the
// A2 cases too; this file adds what they do not: a zero time limit, `trial` on actions that have none, the error
// classes Playwright exports, and whether any public call reaches a place apart from the page's own scripts.
//
// Usage: node src/facts.ts <engine> <result file>

import type { BrowserType, Page } from 'playwright'
import type { Engine } from './types.ts'
import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, errors, firefox, selectors, webkit } from 'playwright'
import { describeError } from './error-facts.ts'
import { testPage } from './page.ts'
import { startServer } from './server.ts'

type Fact = { fact: string; check: string; outcome: Record<string, unknown> }

function engineType(engine: Engine): BrowserType {
  if (engine === 'chromium') return chromium
  if (engine === 'firefox') return firefox
  return webkit
}

async function timed<T>(work: () => Promise<T>): Promise<{ elapsedMs: number; value?: T; error?: string }> {
  const started = Date.now()
  try {
    const value = await work()
    return { elapsedMs: Date.now() - started, value }
  } catch (error) {
    return { elapsedMs: Date.now() - started, error: describeError(error).message.split('\n').slice(0, 6).join(' | ') }
  }
}

async function main(): Promise<void> {
  const [, , engineArgument, resultFile] = process.argv
  const engine = engineArgument as Engine
  if (!resultFile) throw new Error('usage: node src/facts.ts <engine> <result file>')
  const facts: Fact[] = []
  const server = await startServer((url) => (url.pathname === '/page' ? { body: testPage() } : undefined))

  // Fact 5 needs its finders registered before the first context exists.
  const engineSource = () => ({
    query(root: Element | Document, selector: string): Element | null {
      const marker: unknown = Reflect.get(window, '__pageMarker')
      const nativeRect = String(Element.prototype.getBoundingClientRect).includes('[native code]')
      return root.querySelector(marker === undefined && nativeRect && selector.length > 0 ? '#isolated-yes' : '#isolated-no')
    },
    queryAll(root: Element | Document, selector: string): Element[] {
      const found = this.query(root, selector)
      return found ? [found] : []
    },
  })
  await selectors.register('probeApart', engineSource, { contentScript: true })
  await selectors.register('probeMain', engineSource)

  const browser = await engineType(engine).launch({ headless: true })
  const context = await browser.newContext()
  const page = await context.newPage()
  const open = (config: object) => page.goto(`${server.origin}/page?config=${encodeURIComponent(JSON.stringify({ caseId: 'facts', ...config }))}`)

  // Fact 1: no action without its own wait. A time limit of zero means no limit, and `force` still waits for the element.
  await open({})
  await page.evaluate(() => setTimeout(() => ((document.getElementById('late') as HTMLElement).style.display = 'block'), 4000))
  facts.push({ fact: '1', check: 'click({ timeout: 0 }) on a button shown after 4 s', outcome: await timed(() => page.locator('#late').click({ timeout: 0 })) })
  await open({})
  await page.evaluate(() =>
    setTimeout(() => {
      const button = document.createElement('button')
      button.id = 'added'
      button.textContent = 'Added'
      document.body.appendChild(button)
    }, 2000),
  )
  facts.push({ fact: '1', check: 'click({ force: true }) on a button added after 2 s', outcome: await timed(() => page.locator('#added').click({ force: true, timeout: 6000 })) })
  await open({ hide: ['target'] })
  facts.push({ fact: '1', check: 'click({ force: true }) on a hidden button', outcome: await timed(() => page.locator('#target').click({ force: true, timeout: 3000 })) })

  // Fact 3: no probe without acting. `trial` is not in the types of fill, press or setInputFiles; given anyway, is it ignored?
  await open({})
  const fillOptions = { timeout: 3000, trial: true }
  const fill = await timed(() => page.locator('#text').fill('trial text', fillOptions))
  facts.push({ fact: '3', check: 'fill with trial: true', outcome: { ...fill, value: await page.locator('#text').inputValue() } })
  const pressOptions = { timeout: 3000, trial: true }
  const press = await timed(() => page.locator('#text').press('b', pressOptions))
  facts.push({ fact: '3', check: 'press with trial: true', outcome: { ...press, value: await page.locator('#text').inputValue() } })
  const upload = join(tmpdir(), `probe-a2-facts-${process.pid}.txt`)
  writeFileSync(upload, 'facts\n')
  const filesOptions = { timeout: 3000, trial: true }
  const files = await timed(() => page.locator('#file').setInputFiles(upload, filesOptions))
  facts.push({ fact: '3', check: 'setInputFiles with trial: true', outcome: { ...files, files: await page.locator('#file').evaluate((input) => (input as HTMLInputElement).files?.length ?? 0) } })

  // Fact 4: how far input got is free text. Which error classes does Playwright export, and what fields does a timeout carry?
  await open({ cover: ['target'] })
  let timeoutFields: Record<string, unknown> = {}
  try {
    await page.locator('#target').click({ timeout: 1500 })
  } catch (error) {
    const described = describeError(error)
    timeoutFields = { constructorName: described.constructorName, name: described.name, ownKeys: described.ownKeys, details: error instanceof Error ? Reflect.get(error, 'details') ?? null : null, logIsArray: described.log !== null }
  }
  facts.push({ fact: '4', check: 'what playwright.errors exports, and the fields of a timeout', outcome: { exported: Object.keys(errors), timeoutFields } })

  // Fact 5: no place apart from the page, except on Chromium. A finder registered as a content script, and Chrome's own protocol.
  await open({})
  await page.evaluate(() => {
    Reflect.set(window, '__pageMarker', 'page')
    Element.prototype.getBoundingClientRect = function () {
      return new DOMRect(-1, -1, 0, 0)
    }
  })
  const apart = await timed(() => page.locator('probeApart=x').getAttribute('id', { timeout: 3000 }))
  const main = await timed(() => page.locator('probeMain=x').getAttribute('id', { timeout: 3000 }))
  facts.push({ fact: '5', check: 'a finder registered with contentScript: true sees the page globals and prototypes or not', outcome: { contentScript: apart, mainWorld: main } })
  facts.push({ fact: '5', check: "Chrome's own protocol: a world made apart from the page", outcome: await timed(() => isolatedWorld(page)) })

  const browserVersion = browser.version()
  await browser.close()
  await server.close()
  writeFileSync(resultFile, JSON.stringify({ engine, browserVersion, facts }, null, 2))
  process.stdout.write(`${JSON.stringify(facts, null, 1)}\n`)
}

async function isolatedWorld(page: Page): Promise<unknown> {
  const session = await page.context().newCDPSession(page)
  const tree = (await session.send('Page.getFrameTree')) as { frameTree: { frame: { id: string } } }
  const world = (await session.send('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: 'probe-apart' })) as { executionContextId: number }
  const read = (await session.send('Runtime.evaluate', {
    contextId: world.executionContextId,
    expression: "typeof window.__pageMarker + ' ' + String(Element.prototype.getBoundingClientRect).includes('[native code]')",
    returnByValue: true,
  })) as { result: { value: unknown } }
  return { executionContextId: world.executionContextId, sees: read.result.value }
}

main().catch((error: unknown) => {
  process.stderr.write(`facts failed: ${error instanceof Error ? error.stack : String(error)}\n`)
  process.exitCode = 1
})

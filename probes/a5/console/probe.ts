import type { BrowserType, ConsoleMessage, Frame, JSHandle, Page, Worker } from 'playwright'
import { chromium, firefox, webkit } from 'playwright'
import { consoleCases } from '../lib/console-cases.ts'
import { delay, firstLine, Recorder, within } from '../lib/record.ts'
import { startSite } from '../lib/site.ts'

// Probe A6: does reading a console message or a page error run the page's own code? Each case page counts every
// getter, conversion and proxy trap it is asked for. The probe reads the counts before and after each read, so a
// cell is the page code that one read ran. Usage: node console/probe.ts <chromium|firefox|webkit>

const engine = process.argv[2] ?? 'chromium'
const types: Record<string, BrowserType> = { chromium, firefox, webkit }
const record = new Recorder('a6-console', engine)
setTimeout(() => {
  process.stdout.write('watchdog: 10 minutes passed, stopping\n')
  process.exit(3)
}, 10 * 60_000).unref()

const site = await startSite()
const browser = await (types[engine] ?? chromium).launch()
record.browserVersion = browser.version()
const context = await browser.newContext()

type Counts = Record<string, number>
type Target = Page | Frame | Worker

async function counts(target: Target): Promise<Counts> {
  const read = await within(5000, target.evaluate(() => JSON.stringify(Reflect.get(globalThis, '__count') ?? {})))
  if (read.state !== 'done') return { 'count read failed': 1 }
  return JSON.parse(read.value) as Counts
}

function difference(before: Counts, after: Counts): string {
  const changed = Object.keys(after).filter((key) => (after[key] ?? 0) !== (before[key] ?? 0)).map((key) => `${key} +${(after[key] ?? 0) - (before[key] ?? 0)}`)
  return changed.length === 0 ? '0' : changed.join(', ')
}

// Who called each count last: the stack of the getter's last call, with the page's own frames, if any.
async function stacks(target: Target, before: Counts, after: Counts): Promise<string> {
  const changed = Object.keys(after).filter((key) => (after[key] ?? 0) !== (before[key] ?? 0))
  if (changed.length === 0) return ''
  const read = await within(5000, target.evaluate(() => JSON.stringify(Reflect.get(globalThis, '__stacks') ?? {})))
  if (read.state !== 'done') return 'stacks not read'
  const all = JSON.parse(read.value) as Record<string, string>
  return changed.map((key) => `${key}: ${all[key] ?? '?'}`).join(' | ').slice(0, 400)
}

async function noted(target: Target, name: string): Promise<string> {
  const read = await within(5000, target.evaluate((global) => String(Reflect.get(globalThis, global) ?? 'not noted'), name))
  return read.state === 'done' ? read.value : 'not read'
}

/** Runs one read, records the page code it ran, and records what it gave. */
async function read(target: Target, key: string, previous: Counts, run: () => Promise<unknown>): Promise<Counts> {
  const result = await within(10_000, run())
  const now = await counts(target)
  record.set(`${key}.ran`, difference(previous, now))
  const who = await stacks(target, previous, now)
  if (who !== '') record.set(`${key}.who`, who)
  const shown = result.state === 'done' ? JSON.stringify(result.value) ?? 'undefined' : result.state === 'failed' ? `error: ${result.error}` : 'hung'
  record.set(`${key}.gave`, shown.slice(0, 300))
  return now
}

function argumentsOf(messages: readonly ConsoleMessage[]): JSHandle[] {
  return messages.flatMap((message) => message.args())
}

async function waitFor(check: () => boolean, ms: number): Promise<void> {
  const end = Date.now() + ms
  while (!check() && Date.now() < end) await delay(50)
}

async function where(page: Page, name: string): Promise<{ target: Target; from: string }> {
  if (name === 'worker') {
    await waitFor(() => page.workers().length > 0, 3000)
    const worker = page.workers()[0]
    if (worker !== undefined) return { target: worker, from: 'worker' }
  }
  if (name === 'frame') {
    await waitFor(() => page.frames().some((frame) => frame.url().includes('/a6frame')), 3000)
    const frame = page.frames().find((each) => each.url().includes('/a6frame'))
    if (frame !== undefined) return { target: frame, from: 'frame' }
  }
  return { target: page, from: 'page' }
}

async function withListeners(name: string): Promise<void> {
  const key = `listening.${name}`
  const page = await context.newPage()
  const messages: ConsoleMessage[] = []
  const errors: Error[] = []
  page.on('console', (message) => messages.push(message))
  page.on('pageerror', (error) => errors.push(error))
  await page.goto(`${site.base}/a6?case=${name}`)
  const { target, from } = await where(page, name)
  await waitFor(() => messages.length + errors.length > 0, 4000)
  await delay(700)
  let previous = await counts(target)
  record.set(`${key}.delivery.ran`, difference({}, previous))
  const deliveredBy = await stacks(target, {}, previous)
  if (deliveredBy !== '') {
    record.set(`${key}.delivery.who`, deliveredBy)
    record.set(`${key}.delivery.countsAsTheCallReturned`, await noted(target, '__afterCall'))
    record.set(`${key}.delivery.countsAtThePagesErrorEvent`, await noted(target, '__atErrorEvent'))
  }
  record.set(`${key}.delivered`, `${messages.length} console, ${errors.length} page errors, counted in the ${from}`)
  if (name === 'worker' || name === 'frame') {
    record.set(`${key}.worker`, messages.map((message) => (message.worker() === null ? 'no worker' : 'worker')).join(' ') || 'no message')
    record.set(`${key}.page`, messages.map((message) => (message.page() === null ? 'no page' : 'page')).join(' ') || 'no message')
    record.set(`${key}.mainPageCounts`, difference({}, await counts(page)))
  }
  previous = await read(target, `${key}.type`, previous, async () => messages.map((message) => message.type()))
  previous = await read(target, `${key}.text`, previous, async () => messages.map((message) => message.text()))
  previous = await read(target, `${key}.location`, previous, async () => messages.map((message) => {
    const place = message.location()
    return `${place.url.replace(/^https?:\/\/[^/]+/, '')}:${place.lineNumber}:${place.columnNumber}`
  }))
  previous = await read(target, `${key}.args`, previous, async () => messages.map((message) => message.args().length))
  previous = await read(target, `${key}.argToString`, previous, async () => argumentsOf(messages).map((handle) => handle.toString()))
  previous = await read(target, `${key}.getProperties`, previous, async () => {
    const sizes: string[] = []
    for (const handle of argumentsOf(messages)) {
      const properties = await within(5000, handle.getProperties())
      sizes.push(properties.state === 'done' ? String(properties.value.size) : properties.state === 'failed' ? `error: ${properties.error}` : 'hung')
    }
    return sizes
  })
  previous = await read(target, `${key}.jsonValue`, previous, async () => {
    const values: string[] = []
    for (const handle of argumentsOf(messages)) {
      const value = await within(5000, handle.jsonValue())
      values.push(value.state === 'done' ? (JSON.stringify(value.value) ?? 'undefined').slice(0, 80) : value.state === 'failed' ? `error: ${value.error}` : 'hung')
    }
    return values
  })
  if (errors.length > 0) {
    previous = await read(target, `${key}.errorFields`, previous, async () => errors.map((error) => ({ name: error.name, message: error.message, stack: (error.stack ?? '').split('\n')[0] })))
  }
  await page.close()
}

// A page with no listener: what Playwright does by itself, and the stored messages page.consoleMessages() gives.
async function withoutListeners(name: string): Promise<void> {
  const key = `stored.${name}`
  const page = await context.newPage()
  await page.goto(`${site.base}/a6?case=${name}`)
  await delay(1500)
  const { target } = await where(page, name)
  await delay(700)
  let previous = await counts(target)
  record.set(`${key}.delivery.ran`, difference({}, previous))
  const deliveredBy = await stacks(target, {}, previous)
  if (deliveredBy !== '') record.set(`${key}.delivery.who`, deliveredBy)
  let stored: ConsoleMessage[] = []
  previous = await read(target, `${key}.consoleMessages`, previous, async () => {
    stored = await page.consoleMessages()
    return stored.length
  })
  previous = await read(target, `${key}.text`, previous, async () => stored.map((message) => message.text()))
  previous = await read(target, `${key}.pageErrors`, previous, async () => (await page.pageErrors()).map((error) => error.message))
  await page.close()
}

for (const name of Object.keys(consoleCases)) {
  try {
    await withListeners(name)
  } catch (error) {
    record.set(`listening.${name}.stopped`, `error: ${firstLine(error)}`)
  }
}
for (const name of ['getter', 'proxy', 'conversions', 'loggedError', 'thrownError', 'worker']) {
  try {
    await withoutListeners(name)
  } catch (error) {
    record.set(`stored.${name}.stopped`, `error: ${firstLine(error)}`)
  }
}
await browser.close()
await site.close()
process.exit(0)

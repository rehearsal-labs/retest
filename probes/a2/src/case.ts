// Runs one A2 case in a process of its own: one browser, one page, one action, one way for it to fail. The parent sets
// DEBUG=pw:protocol and DEBUG_FILE, so Playwright writes every message it sends the browser to a file the parent reads
// once this process has ended.
//
// Usage: node src/case.ts '<case spec as JSON>' <result file> <file to upload>

import type { Browser, BrowserContext, BrowserType, Page } from 'playwright'
import type { ProcessRow } from './processes.ts'
import type { ActionName, CaseResult, CaseSpec, Engine, ErrorFacts, HeardEvent, PageConfig, Stage, TriggerRecord } from './types.ts'
import { writeFileSync } from 'node:fs'
import { chromium, firefox, webkit } from 'playwright'
import { describeError } from './error-facts.ts'
import { testPage } from './page.ts'
import { browserProcesses, describeProcess, killNow, listProcesses, pageProcesses } from './processes.ts'
import { startServer } from './server.ts'

type ActionOptions = { timeout?: number; delay?: number; trial?: boolean; signal?: AbortSignal }

type Plan = {
  config: Omit<PageConfig, 'caseId'>
  options: ActionOptions
  selector: string
  trigger: TriggerRecord['kind']
  when: TriggerRecord['when']
}

const ELEMENT: Record<ActionName, string> = {
  click: 'target',
  dblclick: 'target',
  hover: 'target',
  tap: 'target',
  fill: 'text',
  press: 'text',
  check: 'box',
  dragTo: 'source',
  setInputFiles: 'file',
}

/** The events that start each action's input, as the page hears them. */
const FIRST: Record<ActionName, string[]> = {
  click: ['pointerdown', 'mousedown'],
  dblclick: ['pointerdown', 'mousedown'],
  hover: ['pointerover', 'pointermove', 'mouseover', 'mousemove'],
  tap: ['touchstart', 'pointerdown', 'mousedown', 'click'],
  fill: ['beforeinput', 'input'],
  press: ['keydown'],
  check: ['pointerdown', 'mousedown'],
  dragTo: ['pointerdown', 'mousedown'],
  setInputFiles: ['input', 'change'],
}

/** The event that ends each action's input, as the page hears it. */
const LAST: Record<ActionName, string[]> = {
  click: ['click'],
  dblclick: ['dblclick'],
  hover: ['mousemove'],
  tap: ['click'],
  fill: ['input'],
  press: ['keyup'],
  check: ['change'],
  dragTo: ['mouseup'],
  setInputFiles: ['change'],
}

const POINTER_ACTIONS: readonly ActionName[] = ['click', 'dblclick', 'hover', 'tap', 'check']

function planFor(action: ActionName, stage: Stage): Plan {
  const element = ELEMENT[action]
  const selector = `#${element}`
  const base: Plan = { config: {}, options: { timeout: 5000 }, selector, trigger: 'none', when: 'none' }
  switch (stage) {
    case 'ok':
      return base
    case 'missing':
      return { ...base, selector: '#nothing', options: { timeout: 2000 } }
    case 'blocked':
      if (POINTER_ACTIONS.includes(action)) return { ...base, config: { cover: [element] }, options: { timeout: 2000 } }
      if (action === 'fill') return { ...base, config: { readonly: [element] }, options: { timeout: 2000 } }
      if (action === 'press') return { ...base, config: { hide: [element] }, options: { timeout: 2000 } }
      if (action === 'dragTo') return { ...base, config: { cover: ['dest'] }, options: { timeout: 2000 } }
      return { ...base, selector: '#target', options: { timeout: 2000 } }
    case 'blocked-source':
      return { ...base, config: { cover: [element] }, options: { timeout: 2000 } }
    case 'cut':
      return { ...base, ...cutFor(action) }
    case 'crash-before':
    case 'context-before':
    case 'kill-before':
    case 'abort-before':
      return { ...base, ...beforeFor(action), options: { timeout: 8000 }, trigger: kindOf(stage), when: 'before' }
    case 'crash-during':
    case 'crash-during-stop':
    case 'context-during':
    case 'kill-during':
    case 'abort-during':
      return { ...base, config: { block: { events: FIRST[action], element, ms: 3000 } }, options: { timeout: 8000 }, trigger: kindOf(stage), when: 'during' }
    case 'crash-after':
    case 'context-after':
    case 'kill-after':
      return { ...base, config: { after: { events: LAST[action], element: action === 'dragTo' ? 'dest' : element } }, options: { timeout: 8000 }, trigger: kindOf(stage), when: 'after' }
    case 'swallow-move':
      return { ...base, config: { swallow: { events: action === 'hover' ? ['pointerover', 'mouseover'] : ['pointermove', 'mousemove'], element, ms: 500 } } }
    case 'swallow-down':
      return { ...base, config: { swallow: { events: action === 'tap' ? ['touchstart', 'pointerdown'] : ['pointerdown'], element, ms: 500 } } }
    case 'trial':
      return { ...base, options: { trial: true, timeout: 5000 } }
    case 'replaced':
      return { ...base, config: { replaceOnChange: 'keep' }, options: { timeout: 3000 } }
    case 'replaced-reset':
      return { ...base, config: { replaceOnChange: 'reset' }, options: { timeout: 3000 } }
  }
}

function kindOf(stage: Stage): TriggerRecord['kind'] {
  if (stage.startsWith('crash')) return 'crash'
  if (stage.startsWith('context')) return 'context'
  if (stage.startsWith('abort')) return 'abort'
  return 'kill'
}

/** Before the input: Playwright is still waiting for an element it cannot act on yet. */
function beforeFor(action: ActionName): Pick<Plan, 'config' | 'selector'> {
  if (action === 'press' || action === 'setInputFiles') return { config: {}, selector: '#nothing' }
  return { config: { hide: [ELEMENT[action]] }, selector: `#${ELEMENT[action]}` }
}

/** The time limit lands after the input began: a `delay` between press and release, or the page holding the first event. */
function cutFor(action: ActionName): Pick<Plan, 'config' | 'options'> {
  const options = { timeout: 3000 }
  const element = ELEMENT[action]
  if (action === 'click' || action === 'dblclick' || action === 'press') return { config: {}, options: { ...options, delay: 6000 } }
  if (action === 'dragTo') return { config: { block: { events: ['pointermove', 'mousemove'], element: 'dest', ms: 6000, pressedOnly: true } }, options }
  if (action === 'hover') return { config: { block: { events: ['pointermove', 'mousemove'], element, ms: 6000 } }, options }
  if (action === 'fill') return { config: { block: { events: ['beforeinput'], element, ms: 6000 } }, options }
  if (action === 'setInputFiles') return { config: { block: { events: ['input', 'change'], element, ms: 6000 } }, options }
  return { config: { block: { events: FIRST[action], element, ms: 6000 } }, options }
}

function engineType(engine: Engine): BrowserType {
  if (engine === 'chromium') return chromium
  if (engine === 'firefox') return firefox
  return webkit
}

function act(page: Page, action: ActionName, selector: string, options: ActionOptions, uploadFile: string): Promise<unknown> {
  const locator = page.locator(selector)
  switch (action) {
    case 'click':
      return locator.click(options)
    case 'dblclick':
      return locator.dblclick(options)
    case 'hover':
      return locator.hover(options)
    case 'tap':
      return locator.tap(options)
    case 'fill':
      return locator.fill('hello', options)
    case 'press':
      return locator.press('a', options)
    case 'check':
      return locator.check(options)
    case 'dragTo':
      return locator.dragTo(page.locator('#dest'), options)
    case 'setInputFiles':
      return locator.setInputFiles(uploadFile, options)
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function within<T>(promise: Promise<T>, ms: number, label: string): Promise<T | string> {
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve(`${label} did not settle within ${ms} ms`), ms)
  })
  try {
    return await Promise.race([promise, late])
  } finally {
    clearTimeout(timer)
  }
}

async function main(): Promise<void> {
  const [, , specText, resultFile, uploadFile] = process.argv
  if (!specText || !resultFile || !uploadFile) throw new Error('usage: node src/case.ts <spec> <result file> <upload file>')
  const spec = JSON.parse(specText) as CaseSpec
  const plan = planFor(spec.action, spec.stage)
  const caseId = `${spec.engine}-${spec.action}-${spec.stage}`
  const config: PageConfig = { caseId, ...plan.config }
  const notes: string[] = []
  const lifecycle: { event: string; at: string }[] = []
  const stamp = (event: string) => lifecycle.push({ event, at: new Date().toISOString() })
  const trigger: TriggerRecord = { kind: plan.trigger, when: plan.when, fired: false, firedAt: null, firedOnEvent: null, detail: [] }

  const server = await startServer((url) => (url.pathname === '/page' ? { body: testPage() } : undefined))
  const browser: Browser = await engineType(spec.engine).launch({ headless: true })
  const browserVersion = browser.version()
  browser.on('disconnected', () => stamp('browser.disconnected'))
  const context: BrowserContext = await browser.newContext({ hasTouch: spec.action === 'tap' })
  context.on('close', () => stamp('context.close'))
  const page = await context.newPage()
  page.on('crash', () => stamp('page.crash'))
  page.on('close', () => stamp('page.close'))

  await page.goto(`${server.origin}/page?config=${encodeURIComponent(JSON.stringify(config))}`)
  // Playwright's own script in the page, with its listeners on `window`, is made by its first look. The late listeners
  // come after it.
  await page.locator('#warmup').scrollIntoViewIfNeeded({ timeout: 5000 })
  await page.evaluate(() => (Reflect.get(window, '__addLateListeners') as () => boolean)())

  let rows: ProcessRow[] = []
  if (plan.trigger === 'crash' || plan.trigger === 'kill') {
    rows = await listProcesses()
    const chosen = plan.trigger === 'crash' ? pageProcesses(spec.engine, rows) : browserProcesses(rows)
    trigger.detail.push(`found ${chosen.map(describeProcess).join(', ') || 'no process'}`)
    if (chosen.length === 0) notes.push('no process was found for the trigger')
  }

  const stopper = new AbortController()
  if (plan.trigger === 'abort' || spec.stage === 'crash-during-stop') plan.options.signal = stopper.signal
  if (spec.stage === 'crash-during-stop') {
    page.on('crash', () => {
      trigger.detail.push(`aborted the action on the crash event at ${new Date().toISOString()}`)
      stopper.abort(new Error('the page crashed'))
    })
  }

  const fire = (onEvent: string | null) => {
    if (trigger.fired) return
    trigger.fired = true
    trigger.firedAt = new Date().toISOString()
    trigger.firedOnEvent = onEvent
    if (plan.trigger === 'crash') trigger.detail.push(...killNow(pageProcesses(spec.engine, rows)))
    else if (plan.trigger === 'kill') trigger.detail.push(...killNow(browserProcesses(rows)))
    else if (plan.trigger === 'abort') {
      trigger.detail.push('signal aborted')
      stopper.abort(new Error('the runner stopped the action'))
    } else if (plan.trigger === 'context') {
      trigger.detail.push('context.close() called')
      void context.close().catch((error: unknown) => trigger.detail.push(`context.close() failed: ${String(error)}`))
    }
  }

  await page.evaluate(() => (Reflect.get(window, '__heardLocal') as unknown[]).splice(0))
  server.heard.splice(0, server.heard.length)
  if (plan.when === 'during') server.onHeard((event) => {
    if (event.listener === 'window-early' && event.trusted && event.target === ELEMENT[spec.action] && FIRST[spec.action].includes(event.type)) fire(event.type)
  })
  if (plan.when === 'after') server.onHeard((event) => {
    if (event.listener === 'page' && event.type === 'after') fire('after')
  })
  const started = Date.now()
  let beforeTimer: NodeJS.Timeout | undefined
  if (plan.when === 'before') beforeTimer = setTimeout(() => fire(null), 1000)

  let error: ErrorFacts | null = null
  try {
    await act(page, spec.action, plan.selector, plan.options, uploadFile)
  } catch (caught) {
    error = describeError(caught)
  }
  const elapsedMs = Date.now() - started
  clearTimeout(beforeTimer)
  if (plan.trigger !== 'none' && !trigger.fired) notes.push('the trigger did not fire before the action settled')

  await sleep(1000)
  let afterState: Record<string, unknown> | null = null
  if (!page.isClosed() && browser.isConnected()) {
    const read = page
      .evaluate(() => {
        const box = document.getElementById('box') as HTMLInputElement
        const text = document.getElementById('text') as HTMLInputElement
        const file = document.getElementById('file') as HTMLInputElement
        const target = document.getElementById('target') as HTMLElement
        const state = Reflect.get(window, '__state') as Record<string, unknown>
        return {
          checked: box.checked,
          value: text.value,
          files: file.files ? file.files.length : 0,
          activeElement: document.activeElement ? document.activeElement.id || document.activeElement.nodeName : null,
          targetHovered: target.matches(':hover'),
          lastPointer: state.lastPointer ?? null,
          dropped: state.dropped ?? null,
          replaced: state.replaced ?? 0,
          heard: Reflect.get(window, '__heardLocal') as unknown[],
        }
      })
      .catch((caught: unknown) => ({ unreadable: caught instanceof Error ? caught.message.split('\n')[0] : String(caught) }))
    const settled = await within(read, 10_000, 'reading the page after the action')
    afterState = typeof settled === 'string' ? { unreadable: settled } : settled
  }
  let heard: HeardEvent[] = [...server.heard]
  let heardSource: CaseResult['heardSource'] = 'beacons'
  const local = afterState?.heard
  if (Array.isArray(local)) {
    heard = local as HeardEvent[]
    heardSource = 'page'
    delete afterState?.heard
  }
  if (spec.stage === 'trial' && spec.action === 'dragTo' && afterState !== null && !('unreadable' in afterState)) {
    // Whether the trial left the mouse button down: a move now reaches the page with the buttons it holds.
    heard.push({ caseId, listener: 'page', type: 'probe: a move after the trial', target: 'page', trusted: false, buttons: null, at: 0 })
    await page.mouse.move(700, 600).catch(() => undefined)
    await sleep(300)
    const moved = await page.evaluate(() => (Reflect.get(window, '__heardLocal') as unknown[]).slice(-6)).catch(() => [])
    heard.push(...(moved as HeardEvent[]))
  }

  const closing = await within(browser.close(), 15_000, 'browser.close()')
  if (typeof closing === 'string') notes.push(closing)
  await server.close()

  const result: CaseResult = {
    spec,
    ok: error === null,
    elapsedMs,
    error,
    heard,
    heardSource,
    beacons: server.heard.length,
    lifecycle,
    trigger,
    afterState,
    options: { ...plan.options, signal: plan.options.signal ? 'an AbortSignal' : undefined, selector: plan.selector, config: plan.config },
    browserVersion,
    notes,
  }
  writeFileSync(resultFile, JSON.stringify(result, null, 2))
}

main()
  .catch((error: unknown) => {
    process.stderr.write(`case failed to run: ${error instanceof Error ? error.stack : String(error)}\n`)
    process.exitCode = 1
  })
  .finally(() => {
    // Playwright's protocol log is written by a stream; give it a moment before the process ends.
    setTimeout(() => process.exit(), 1500)
  })

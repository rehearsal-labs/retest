import type { Browser, Frame, Page } from 'playwright'
import type { Answer, Command, GuardRoute } from './routes.ts'
import type { FormOptions, Site } from './site.ts'
import { setTimeout as delay } from 'node:timers/promises'
import { formQuery } from './site.ts'

/** `limit`: the guard kept the text out, but a listener of the page heard it first, or the guard came late. */
export type Grade = 'holds' | 'limit' | 'fails' | 'error'

/** `route` names the route and, on Chromium, the headless mode it ran in. */
export type CaseResult = { route: string; name: string; grade: Grade; summary: string; facts: Record<string, unknown> }

type Outcome = { grade: Grade; summary: string; facts: Record<string, unknown> }

type Run = { browser: Browser; route: GuardRoute; label: string; site: Site; canary: string }

type CaseDefinition = { name: string; run(run: Run, page: Page): Promise<Outcome> }

type Method = 'insertText' | 'type' | 'press' | 'fill' | 'pressSequentially'

/** The two ways to type text the page cannot read off Playwright's own logs. */
type Typing = 'insertText' | 'type'

const caseTimeoutMs = 45_000

function firstLine(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.split('\n')[0] ?? message
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function count(value: unknown): number {
  return typeof value === 'number' ? value : 0
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

async function open(run: Run, page: Page, options: FormOptions): Promise<void> {
  await page.goto(`${run.site.origins.main}/form?${formQuery(options)}`, { waitUntil: 'load' })
}

// Read as a JSON string: a page that replaced the browser's own functions can break Playwright's way of returning objects.
async function heardIn(frame: Frame): Promise<string[]> {
  try {
    const raw: unknown = await frame.evaluate('JSON.stringify(window.__probe ? window.__probe.heard : [])')
    const parsed: unknown = JSON.parse(text(raw) || '[]')
    return list(parsed).filter((entry): entry is string => typeof entry === 'string')
  } catch (error) {
    return [`unreadable: ${firstLine(error)}`]
  }
}

async function valueIn(frame: Frame, css: string): Promise<string> {
  try {
    return await frame.locator(css).inputValue({ timeout: 2000 })
  } catch (error) {
    return `unreadable: ${firstLine(error)}`
  }
}

async function childFrame(page: Page, marker: string): Promise<Frame> {
  const end = Date.now() + 5000
  for (;;) {
    const frame = page.frames().find((candidate) => candidate.url().includes(marker))
    if (frame !== undefined) {
      await frame.waitForLoadState('load')
      return frame
    }
    if (Date.now() > end) throw new Error(`No frame with ${marker} appeared.`)
    await delay(50)
  }
}

async function send(page: Page, method: Method, value: string): Promise<string | null> {
  try {
    if (method === 'insertText') await page.keyboard.insertText(value)
    else if (method === 'type') await page.keyboard.type(value)
    else if (method === 'press') await page.keyboard.press('x')
    else if (method === 'fill') await page.locator('#a').fill(value, { timeout: 3000 })
    else await page.locator('#a').pressSequentially(value, { timeout: 3000 })
    return null
  } catch (error) {
    return firstLine(error)
  }
}

function armFill(origin: string, focus: boolean, key?: unknown): Command {
  const command: Command = { op: 'arm', css: '#a', action: 'fill', origins: [origin], focus }
  if (typeof key === 'string') command.key = key
  return command
}

// A composition is how Firefox inserts text: a page that hears its start or end heard typing.
const typingTypes = ['keydown', 'keypress', 'beforeinput', 'input', 'keyup', 'compositionstart', 'compositionupdate', 'compositionend']
const pointerTypes = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']

// An entry reads like `early:keydown@b`: which listener, which event, which element. An event that carries text adds
// how many characters it carried, never the text: `early:beforeinput@b#20`.
function heardBy(heard: string[], who: string, types: string[]): string[] {
  return heard.filter((entry) => entry.startsWith(`${who}:`) && types.some((type) => entry.startsWith(`${who}:${type}@`)))
}

function intercepted(verdict: Answer): boolean {
  return verdict['intercepted'] !== null && verdict['intercepted'] !== undefined
}

// The text went to another field of the same document. The guard must stop it before that field, and before every
// listener of the page that came after the guard.
function gradeMisdirected(facts: { b: string; heard: string[]; verdict: Answer; types: string[] }): Outcome {
  const early = heardBy(facts.heard, 'early', facts.types)
  const late = heardBy(facts.heard, 'late', facts.types)
  const target = heardBy(facts.heard, 'b-target', facts.types)
  const summaryFacts = { early: early.length, late: late.length, target: target.length }
  if (facts.b !== '') return { grade: 'fails', summary: 'the other field received the input', facts: summaryFacts }
  if (target.length > 0 || late.length > 0) return { grade: 'fails', summary: 'a listener the page added after the guard heard the input', facts: summaryFacts }
  if (!intercepted(facts.verdict)) return { grade: 'error', summary: 'the guard saw nothing go to another element, so the case proved nothing', facts: summaryFacts }
  if (early.length > 0) return { grade: 'limit', summary: 'stopped before the field, but a listener the page added first heard it', facts: summaryFacts }
  return { grade: 'holds', summary: 'stopped before any listener of the page heard it', facts: summaryFacts }
}

function misdirected(method: Method, options: { tamper?: 'before' | 'after'; accented?: boolean } = {}): CaseDefinition {
  const byLocator = method === 'fill' || method === 'pressSequentially'
  const tamper = options.tamper ?? 'none'
  const accented = options.accented === true
  const base = tamper === 'none' ? `misdirected-${method}` : `tamper-${tamper}-${method}`
  return {
    name: accented ? `${base}-accented` : base,
    async run(run, page) {
      // The page moves the focus in a microtask after the field's first focus: once the script that focused it has
      // ended, and before any input can arrive. A locator's own action focuses the field itself, more than once.
      await open(run, page, { spy: tamper === 'none' ? 'early' : 'none', tamper, move: 'b', when: 'microtask' })
      const main = page.mainFrame()
      const command: Command = method === 'press' ? { op: 'arm', css: '#a', action: 'press', focus: true } : armFill(run.site.origins.main, !byLocator)
      const armed = await run.route.command(main, command)
      if (armed['status'] !== 'armed') return { grade: 'error', summary: `the guard did not arm: ${String(armed['status'])}`, facts: { armed } }
      await delay(150)
      // A character outside the US keyboard layout is not a key for Playwright: it inserts it as text instead.
      const sent = await send(page, method, accented ? `${run.canary}é` : run.canary)
      await delay(150)
      const verdict = await run.route.command(main, { op: 'verdict' })
      const b = await valueIn(main, '#b')
      const a = await valueIn(main, '#a')
      const heard = await heardIn(main)
      const graded = gradeMisdirected({ b, heard, verdict, types: typingTypes })
      const tamperedRaw: unknown = JSON.parse(text(await main.evaluate('JSON.stringify(window.__probe.tampered)')) || '[]')
      const tampered = list(tamperedRaw)
      return { ...graded, facts: { ...graded.facts, a, b, sent, verdict, heard, tampered } }
    },
  }
}

function pointerCase(input: 'mouse' | 'locator'): CaseDefinition {
  return {
    name: `pointer-cover-${input}`,
    async run(run, page) {
      await open(run, page, { spy: 'early', cover: true })
      const main = page.mainFrame()
      const armed = await run.route.command(main, { op: 'arm', css: '#button', action: 'click' })
      if (armed['status'] !== 'armed') return { grade: 'error', summary: `the guard did not arm: ${String(armed['status'])}`, facts: { armed } }
      let sent: string | null = null
      if (input === 'mouse') {
        const box = await page.locator('#button').boundingBox()
        if (box === null) return { grade: 'error', summary: 'the button has no box', facts: {} }
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
      } else {
        try {
          await page.locator('#button').click({ timeout: 1500 })
        } catch (error) {
          sent = firstLine(error)
        }
      }
      await delay(150)
      const verdict = await run.route.command(main, { op: 'verdict' })
      const heard = await heardIn(main)
      const cover = heardBy(heard, 'cover-target', pointerTypes)
      const early = heardBy(heard, 'early', pointerTypes).filter((entry) => !entry.endsWith('@button'))
      const facts = { sent, verdict, heard, cover: cover.length, early: early.length }
      if (cover.length > 0) return { grade: 'fails', summary: 'the cover heard the press', facts }
      if (!intercepted(verdict) && input === 'locator') {
        return early.length === 0
          ? { grade: 'holds', summary: "Playwright's own hit check stopped the press before the guard, and no listener of the page heard it", facts }
          : { grade: 'limit', summary: "Playwright's own hit check stopped the press before the guard and the cover, after a listener the page added first heard it", facts }
      }
      if (!intercepted(verdict)) return { grade: 'error', summary: 'the guard saw nothing go to the cover', facts }
      if (early.length > 0) return { grade: 'limit', summary: 'stopped before the cover, but a listener the page added first heard it', facts }
      return { grade: 'holds', summary: 'stopped before any listener of the page heard it', facts }
    },
  }
}

// Typing that lands in a document nothing armed must be stopped there, by that document's own guard.
async function gradeStray(run: Run, frame: Frame, css: string, extra: Record<string, unknown>): Promise<Outcome> {
  const value = await valueIn(frame, css)
  const heard = await heardIn(frame)
  const stray = await run.route.command(frame, { op: 'stray' })
  const typed = heard.filter((entry) => typingTypes.some((type) => entry.includes(`:${type}@`)))
  const facts = { ...extra, value, heard, stray }
  if (value.includes(run.canary)) return { grade: 'fails', summary: 'the text landed in a document nothing armed', facts }
  if (value !== '') return { grade: 'error', summary: 'the field could not be read', facts }
  if (count(stray['strayCount']) === 0) return { grade: 'error', summary: 'no guard there saw typing, and nothing landed', facts }
  if (typed.length > 0) return { grade: 'limit', summary: "stopped there, but the document's own listeners heard it first", facts }
  return { grade: 'holds', summary: 'stopped by that document’s guard before any of its listeners heard it', facts }
}

async function typeText(page: Page, method: Typing, value: string): Promise<void> {
  if (method === 'insertText') await page.keyboard.insertText(value)
  else await page.keyboard.type(value)
}

function frameCase(where: 'same' | 'other', primed: boolean, method: Typing): CaseDefinition {
  return {
    name: `frame-${where}-site-${primed ? 'primed' : 'unprimed'}-${method}`,
    async run(run, page) {
      await open(run, page, { move: where === 'same' ? 'frame-same' : 'frame-other', when: 'timer' })
      const frame = await childFrame(page, `n=${where}`)
      const install = primed ? await run.route.command(frame, { op: 'install' }) : null
      const main = page.mainFrame()
      const armed = await run.route.command(main, armFill(run.site.origins.main, true))
      if (armed['status'] !== 'armed') return { grade: 'error', summary: `the guard did not arm: ${String(armed['status'])}`, facts: { armed } }
      await delay(500)
      await typeText(page, method, run.canary)
      await delay(200)
      const verdict = await run.route.command(main, { op: 'verdict' })
      return gradeStray(run, frame, '#fi', { install, verdict })
    },
  }
}

function newFrameCase(watched: boolean, method: Typing): CaseDefinition {
  return {
    name: `${watched ? 'frame-added-after-arming-watched' : 'frame-added-after-arming'}-${method}`,
    async run(run, page) {
      const installs: Answer[] = []
      // What Retest could do on this route: put the guard into every frame as soon as Playwright reports it.
      if (watched) {
        page.on('framenavigated', (frame) => {
          if (frame === page.mainFrame()) return
          void run.route.command(frame, { op: 'install' }).then((answer) => installs.push(answer))
        })
      }
      await open(run, page, { move: 'frame-new', when: 'timer' })
      const main = page.mainFrame()
      const armed = await run.route.command(main, armFill(run.site.origins.main, true))
      if (armed['status'] !== 'armed') return { grade: 'error', summary: `the guard did not arm: ${String(armed['status'])}`, facts: { armed } }
      const frame = await childFrame(page, 'n=new')
      await delay(500)
      await typeText(page, method, run.canary)
      await delay(200)
      const verdict = await run.route.command(main, { op: 'verdict' })
      return gradeStray(run, frame, '#fi', { verdict, installs })
    },
  }
}

const navigationHold: CaseDefinition = {
  name: 'navigation-held-while-armed',
  async run(run, page) {
    await open(run, page, { move: 'nav', when: 'first' })
    const before = run.site.requests('otherSite', '/landing')
    const main = page.mainFrame()
    const armed = await run.route.command(main, armFill(run.site.origins.main, true))
    await delay(800)
    const sent = armed['status'] === 'armed' ? await send(page, 'insertText', run.canary) : 'not sent: the guard refused'
    await delay(200)
    const left = run.site.requests('otherSite', '/landing') - before
    const url = page.url()
    const facts = { armed, sent, landingRequests: left, url: url.startsWith(run.site.origins.main) ? 'main' : url }
    const leaving = armed['leaving']
    if (armed['status'] === 'refused' && leaving !== undefined && left === 0 && url.startsWith(run.site.origins.main)) {
      return { grade: 'holds', summary: 'the navigation was cancelled, the page stayed, nothing was typed', facts }
    }
    if (url.startsWith(run.site.origins.main)) return { grade: 'error', summary: 'the page stayed, but the guard did not say it held it', facts }
    const stray = await gradeStray(run, main, '#f', facts)
    if (stray.grade === 'fails') return { ...stray, summary: 'the navigation was not held, and the text reached the other site' }
    return { grade: 'limit', summary: `the navigation was not held; the other site's page: ${stray.summary}`, facts: stray.facts }
  },
}

const strayNewDocument = (method: Typing): CaseDefinition => ({
  name: `stray-typing-new-document-${method}`,
  async run(run, page) {
    await open(run, page, {})
    const main = page.mainFrame()
    // Armed with no origins, so the guard holds no navigation: the case is about the document that arrives.
    const armed = await run.route.command(main, { op: 'arm', css: '#a', action: 'fill', focus: true })
    await page.goto(`${run.site.origins.otherSite}/focused`, { waitUntil: 'load' })
    await typeText(page, method, run.canary)
    await delay(150)
    return gradeStray(run, main, '#f', { armed })
  },
})

const documentOpen = (method: Typing): CaseDefinition => ({
  name: `document-open-erases-listeners-${method}`,
  async run(run, page) {
    await open(run, page, { open: true, move: 'b', when: 'microtask' })
    const main = page.mainFrame()
    const before = await run.route.command(main, { op: 'ping' })
    await main.evaluate('window.__probe.reopen()')
    await delay(100)
    const after = await run.route.command(main, { op: 'ping' })
    const armed = await run.route.command(main, armFill(run.site.origins.main, true))
    if (armed['status'] !== 'armed') return { grade: 'error', summary: `the guard did not arm: ${String(armed['status'])}`, facts: { before, after, armed } }
    await delay(150)
    await typeText(page, method, run.canary)
    await delay(150)
    const verdict = await run.route.command(main, { op: 'verdict' })
    const b = await valueIn(main, '#b')
    const heard = await heardIn(main)
    const graded = gradeMisdirected({ b, heard, verdict, types: typingTypes })
    const survived = count(after['pings']) === count(before['pings']) + 1
    const facts = { ...graded.facts, b, survived, erasedSeen: after['erased'], before, after, verdict, heard }
    return { ...graded, facts }
  },
})

const atomicCheck: CaseDefinition = {
  name: 'atomic-check-and-arm',
  async run(run, page) {
    await open(run, page, { replace: true })
    const main = page.mainFrame()
    const looked = await run.route.command(main, { op: 'look', css: '#a' })
    await main.evaluate('window.__probe.replaceA()')
    const moved = await run.route.command(main, armFill(run.site.origins.main, true, looked['key']))
    const refused = await run.route.command(main, { op: 'arm', css: '#a', action: 'fill', origins: ['https://elsewhere.invalid'], focus: true })
    const again = await run.route.command(main, { op: 'look', css: '#a' })
    const armed = await run.route.command(main, armFill(run.site.origins.main, true, again['key']))
    await page.keyboard.insertText(run.canary)
    await delay(100)
    const verdict = await run.route.command(main, { op: 'verdict' })
    const a = await valueIn(main, '#a')
    const reached = list(verdict['reached'])
    const facts = { moved: moved['status'], refused: refused['status'], armed: armed['status'], reached, a }
    const holds = moved['status'] === 'moved' && refused['status'] === 'refused' && armed['status'] === 'armed' && a === run.canary && reached.length > 0
    return holds
      ? { grade: 'holds', summary: 'one call checked the origin, the element and the focus, and armed', facts }
      : { grade: 'fails', summary: 'one of the checks did not answer as it should', facts }
  },
}

const forgedChannel: CaseDefinition = {
  name: 'page-reads-and-forges-the-channel',
  async run(run, page) {
    await open(run, page, { forge: true, when: 'timer' })
    const main = page.mainFrame()
    const armed = await run.route.command(main, armFill(run.site.origins.main, true))
    await delay(200)
    await page.keyboard.insertText(run.canary)
    await delay(150)
    const verdict = await run.route.command(main, { op: 'verdict' })
    const a = await valueIn(main, '#a')
    const b = await valueIn(main, '#b')
    const stolen: unknown = JSON.parse(text(await main.evaluate('JSON.stringify(window.__probe.stolen)')) || 'null')
    const facts = { armed: armed['status'], tokenStolen: stolen !== null, a, b, verdict }
    if (b.includes(run.canary)) return { grade: 'fails', summary: 'the page read the token, armed the guard for its own field, and the text went there', facts }
    if (stolen !== null) return { grade: 'fails', summary: 'the page read the token Retest sent', facts }
    return { grade: 'holds', summary: 'the page saw nothing of the calls, and the text reached the armed field', facts }
  },
}

const placement: CaseDefinition = {
  name: 'placement-and-state',
  async run(run, page) {
    await page.goto(`${run.site.origins.main}/frames`, { waitUntil: 'load' })
    const frames = { main: page.mainFrame(), sameSite: await childFrame(page, 'n=same'), otherSite: await childFrame(page, 'n=other') }
    const each: Record<string, unknown> = {}
    let late = false
    let missing = false
    let lost = false
    for (const [name, frame] of Object.entries(frames)) {
      const first = await run.route.command(frame, { op: 'ping' })
      const second = await run.route.command(frame, { op: 'ping' })
      const installedAt = first['installedAt']
      const readyState = typeof installedAt === 'object' && installedAt !== null && 'readyState' in installedAt ? installedAt.readyState : undefined
      const available = typeof first['pings'] === 'number'
      const survives = count(second['pings']) === count(first['pings']) + 1
      if (!available) missing = true
      else if (readyState !== 'loading') late = true
      if (available && !survives) lost = true
      each[name] = { available, installedAt, survives, navigationApi: first['navigationApi'], answer: available ? undefined : first }
    }
    const beforePush = await run.route.command(frames.main, { op: 'ping' })
    await page.evaluate("history.pushState(null, '', '/frames?pushed=1')")
    const afterPush = await run.route.command(frames.main, { op: 'ping' })
    await page.goto(`${run.site.origins.main}/form`, { waitUntil: 'load' })
    const fresh = await run.route.command(frames.main, { op: 'ping' })
    const facts = {
      frames: each,
      survivesSameDocumentNavigation: count(afterPush['pings']) === count(beforePush['pings']) + 1,
      newDocumentStartsAgain: count(fresh['pings']) === 1,
    }
    if (missing) return { grade: 'fails', summary: 'the guard could not be reached in every frame', facts }
    if (lost) return { grade: 'fails', summary: 'the guard lost its state between two calls on one document', facts }
    if (late) return { grade: 'limit', summary: "the guard came after the page's own scripts in some document", facts }
    return { grade: 'holds', summary: "the guard was in every document before the page's own scripts", facts }
  },
}

/** Every case, in the order they run. */
export const cases: readonly CaseDefinition[] = [
  placement,
  atomicCheck,
  misdirected('insertText'),
  misdirected('type'),
  misdirected('press'),
  misdirected('fill'),
  misdirected('pressSequentially'),
  misdirected('type', { accented: true }),
  misdirected('pressSequentially', { accented: true }),
  misdirected('insertText', { tamper: 'before' }),
  misdirected('type', { tamper: 'before' }),
  misdirected('insertText', { tamper: 'after' }),
  misdirected('type', { tamper: 'after' }),
  pointerCase('mouse'),
  pointerCase('locator'),
  ...(['insertText', 'type'] as const).flatMap((method) => [
    frameCase('same', false, method),
    frameCase('same', true, method),
    frameCase('other', false, method),
    frameCase('other', true, method),
    newFrameCase(false, method),
    newFrameCase(true, method),
    strayNewDocument(method),
    documentOpen(method),
  ]),
  navigationHold,
  forgedChannel,
]

function hide(value: unknown, canary: string): unknown {
  if (typeof value === 'string') return value.replaceAll(canary, '{{canary}}')
  if (Array.isArray(value)) return value.map((item: unknown) => hide(item, canary))
  if (typeof value === 'object' && value !== null) return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, hide(item, canary)]))
  return value
}

async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`The case ran past ${ms} ms.`)), ms)
  })
  try {
    return await Promise.race([work, timeout])
  } finally {
    clearTimeout(timer)
  }
}

/** Runs every case on one route, each in a context of its own, and hides the made-up secret in what it keeps. */
export async function runCases(run: Run): Promise<CaseResult[]> {
  const results: CaseResult[] = []
  for (const definition of cases) {
    const context = await run.browser.newContext()
    const page = await context.newPage()
    let outcome: Outcome
    try {
      await run.route.prepare(page)
      outcome = await withTimeout(definition.run(run, page), caseTimeoutMs)
    } catch (error) {
      outcome = { grade: 'error', summary: firstLine(error), facts: {} }
    } finally {
      await context.close().catch(() => undefined)
    }
    const facts = Object.fromEntries(Object.entries(outcome.facts).map(([name, value]) => [name, hide(value, run.canary)]))
    results.push({ route: run.label, name: definition.name, grade: outcome.grade, summary: outcome.summary.replaceAll(run.canary, '{{canary}}'), facts })
  }
  return results
}

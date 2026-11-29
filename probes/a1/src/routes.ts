import type { BrowserContext, CDPSession, Frame, Page } from 'playwright'
import { randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { selectors } from 'playwright'
import { captureSource, guardSource } from './guard-source.ts'

/** The places the guard can live: a finder Playwright runs apart from the page, Chrome's own protocol, or the page's own world. */
export type RouteName = 'content' | 'cdp' | 'cdp-in-process' | 'init' | 'bridge'

export type Command = {
  op: 'install' | 'ping' | 'look' | 'arm' | 'verdict' | 'stray'
  css?: string
  action?: 'fill' | 'press' | 'click'
  origins?: string[]
  key?: string
  focus?: boolean
}

/** What the guard answered, or why no guard answered. */
export type Answer = Record<string, unknown>

export type GuardRoute = {
  readonly name: RouteName
  /** Runs before the page opens its first address. */
  prepare(page: Page): Promise<void>
  command(frame: Frame, command: Command): Promise<Answer>
}

const engineName = 'retestprobe'
const bridgeEngineName = 'retestbridge'
const worldName = 'retest-probe-world'

// The bridge's two event names, made once per process and written into both of its halves. No page script can learn
// them: they are in no global, no element and no event a page listener can ask for by name.
const bridgeNames = { request: `retest-${randomBytes(12).toString('hex')}`, reply: `retest-${randomBytes(12).toString('hex')}` }

function isAnswer(value: unknown): value is Answer {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseAnswer(text: unknown): Answer {
  if (typeof text !== 'string') return { status: 'no-answer', received: typeof text }
  const value: unknown = JSON.parse(text)
  return isAnswer(value) ? value : { status: 'not-an-object' }
}

function failed(error: unknown): Answer {
  const message = error instanceof Error ? error.message : String(error)
  return { status: 'error', message: message.split('\n')[0] ?? message }
}

// The finder's state lives in its closure, one per document and world, since Playwright makes its injected script
// once per execution context. The guard is made at the first command, never when Playwright makes the finder: a
// finder is also made in the page's own world whenever Playwright needs one there.
const engineSource = String.raw`(() => {
  let guard = null
  const results = new Map()
  const capture = ${captureSource}
  const createGuard = ${guardSource}
  const decode = (body) => JSON.parse(atob(body.replace(/-/g, '+').replace(/_/g, '/')))
  const run = (body) => {
    const request = decode(body)
    const cached = results.get(request.id)
    if (cached !== undefined) return cached
    if (guard === null) guard = createGuard(capture())
    const holder = document.createElement('retest-probe-answer')
    holder.textContent = guard.command(JSON.stringify(request.command))
    results.set(request.id, holder)
    return holder
  }
  return { query: (root, body) => run(body), queryAll: (root, body) => [run(body)] }
})()`

// The bridge's half in Playwright's utility world. It asks with an event on the window whose detail is the command,
// and the guard in the page's own world answers at once with an event of its own. Both are dispatched and heard in the
// same task. Its listener is added again before every request, since document.open() erases it.
const bridgeEngineSource = String.raw`(() => {
  const results = new Map()
  let answer = null
  const onReply = (event) => {
    event.stopImmediatePropagation()
    answer = event.detail
  }
  const decode = (body) => JSON.parse(atob(body.replace(/-/g, '+').replace(/_/g, '/')))
  const run = (body) => {
    const request = decode(body)
    const cached = results.get(request.id)
    if (cached !== undefined) return cached
    window.addEventListener(${JSON.stringify(bridgeNames.reply)}, onReply, true)
    answer = null
    window.dispatchEvent(new CustomEvent(${JSON.stringify(bridgeNames.request)}, { detail: JSON.stringify(request.command) }))
    const holder = document.createElement('retest-probe-answer')
    holder.textContent = typeof answer === 'string' ? answer : JSON.stringify({ status: 'absent', answered: typeof answer })
    results.set(request.id, holder)
    return holder
  }
  return { query: (root, body) => run(body), queryAll: (root, body) => [run(body)] }
})()`

let registered = false

/** Registers both finders with Playwright, once per process, before any context is made. */
export async function registerContentEngine(): Promise<void> {
  if (registered) return
  await selectors.register(engineName, { content: engineSource }, { contentScript: true })
  await selectors.register(bridgeEngineName, { content: bridgeEngineSource }, { contentScript: true })
  registered = true
}

/**
 * The bridge: the guard is made in the page's own world by an init script, before any page script runs, as on route 3,
 * and exposes nothing there. Retest reaches it only from Playwright's utility world, as on route 1, through two
 * events whose names no page script knows. The guard stops the request before any other listener can hear it, and
 * its reply goes to the utility world's listener alone. Retest never evaluates anything in the page's own world.
 */
export function bridgeRoute(): GuardRoute {
  const source = String.raw`(() => {
    const capture = ${captureSource}
    const createGuard = ${guardSource}
    const P = capture()
    const guard = createGuard(P)
    const options = P.create(null)
    options.capture = true
    const onRequest = (event) => {
      P.apply(P.stopImmediatePropagation, event, [])
      const command = P.apply(P.customEventDetail, event, [])
      if (typeof command !== 'string') return
      const init = P.create(null)
      init.detail = guard.command(command)
      P.apply(P.dispatchEvent, P.window, [new P.CustomEventConstructor(${JSON.stringify(bridgeNames.reply)}, init)])
    }
    const listen = () => P.apply(P.addEventListener, P.window, [${JSON.stringify(bridgeNames.request)}, onRequest, options])
    listen()
    const observerOptions = P.create(null)
    observerOptions.childList = true
    P.apply(P.observe, new P.MutationObserverConstructor(listen), [P.document, observerOptions])
  })()`
  return {
    name: 'bridge',
    async prepare(page: Page): Promise<void> {
      await page.addInitScript({ content: source })
    },
    async command(frame: Frame, command: Command): Promise<Answer> {
      const body = Buffer.from(JSON.stringify({ id: randomUUID(), command })).toString('base64url')
      try {
        return parseAnswer(await frame.locator(`${bridgeEngineName}=${body}`).textContent({ timeout: 5000 }))
      } catch (error) {
        return failed(error)
      }
    },
  }
}

/**
 * Route 1. Each command is a query of a finder Playwright runs in its utility world. The answer comes back as the text
 * of a detached element the finder made, which no page script can reach. Playwright asks a finder again when it
 * retries, so each command carries an id and a repeated query returns the first answer.
 */
export const contentRoute: GuardRoute = {
  name: 'content',
  async prepare(): Promise<void> {},
  async command(frame: Frame, command: Command): Promise<Answer> {
    const body = Buffer.from(JSON.stringify({ id: randomUUID(), command })).toString('base64url')
    try {
      return parseAnswer(await frame.locator(`${engineName}=${body}`).textContent({ timeout: 5000 }))
    } catch (error) {
      return failed(error)
    }
  },
}

/**
 * Route 3. The guard is made in the page's own world by an init script, before any page script runs, and is reached
 * through a property of the window that no script can replace, with a token. Retest's calls go through Playwright's
 * evaluate in the page's own world.
 */
export function initRoute(): GuardRoute {
  const token = randomBytes(16).toString('hex')
  const source = String.raw`(() => {
    const capture = ${captureSource}
    const createGuard = ${guardSource}
    const P = capture()
    const guard = createGuard(P)
    const descriptor = P.create(null)
    descriptor.value = function (token, command) {
      return token === ${JSON.stringify(token)} ? guard.command(command) : '{"status":"wrong-token"}'
    }
    descriptor.writable = false
    descriptor.enumerable = false
    descriptor.configurable = false
    P.defineProperty(window, '__retestProbe', descriptor)
  })()`
  return {
    name: 'init',
    async prepare(page: Page): Promise<void> {
      await page.addInitScript({ content: source })
    },
    async command(frame: Frame, command: Command): Promise<Answer> {
      const expression = `typeof globalThis.__retestProbe === 'function' ? globalThis.__retestProbe(${JSON.stringify(token)}, ${JSON.stringify(JSON.stringify(command))}) : '{"status":"absent"}'`
      try {
        return parseAnswer(await frame.evaluate(expression))
      } catch (error) {
        return failed(error)
      }
    },
  }
}

type FrameTreeNode = { frame: { id: string; url: string }; childFrames?: FrameTreeNode[] }

type Attached = { session: CDPSession; contexts: Map<string, number> }

const installSource = String.raw`(() => {
  if (globalThis.__retestProbeGuard === undefined) {
    const capture = ${captureSource}
    const createGuard = ${guardSource}
    globalThis.__retestProbeGuard = createGuard(capture())
  }
})()`

/**
 * Route 2, Chromium only. A world of Chrome's own protocol, as Retest makes today: a script for every new document in
 * that world, run before the page's scripts, and evaluate calls in the world's context. The session Playwright hands
 * out for a page reaches the page's own frames. A frame of another site lives in its own process, and Playwright hands
 * out a session for it only once it exists, so its first document gets the guard late.
 */
export function cdpRoute(name: 'cdp' | 'cdp-in-process'): GuardRoute {
  const sessions = new WeakMap<Page | Frame, Promise<Attached>>()

  async function open(context: BrowserContext, target: Page | Frame): Promise<Attached> {
    const session = await context.newCDPSession(target)
    const attached: Attached = { session, contexts: new Map() }
    session.on('Runtime.executionContextCreated', (event) => {
      const frameId = event.context.auxData?.['frameId']
      if (event.context.name === worldName && typeof frameId === 'string') attached.contexts.set(frameId, event.context.id)
    })
    session.on('Runtime.executionContextDestroyed', (event) => {
      for (const [frameId, id] of attached.contexts) if (id === event.executionContextId) attached.contexts.delete(frameId)
    })
    session.on('Runtime.executionContextsCleared', () => attached.contexts.clear())
    await session.send('Runtime.enable')
    await session.send('Page.enable')
    await session.send('Page.addScriptToEvaluateOnNewDocument', { source: installSource, worldName, runImmediately: true })
    return attached
  }

  function attach(context: BrowserContext, target: Page | Frame): Promise<Attached> {
    const existing = sessions.get(target)
    if (existing !== undefined) return existing
    const opening = open(context, target)
    sessions.set(target, opening)
    return opening
  }

  async function frameIdOf(attached: Attached, url: string, root: boolean): Promise<string | null> {
    const { frameTree } = await attached.session.send('Page.getFrameTree')
    if (root) return frameTree.frame.id
    const visit = (node: FrameTreeNode): string | null => {
      if (node.frame.url === url) return node.frame.id
      for (const child of node.childFrames ?? []) {
        const found = visit(child)
        if (found !== null) return found
      }
      return null
    }
    return visit(frameTree)
  }

  // A frame in a process of its own has a session of its own; Playwright refuses one for a frame that is part of its
  // page's. `process` says which it was, so a result can show whether a frame of another site left the page's process.
  async function sessionFor(frame: Frame): Promise<{ attached: Attached; root: boolean; process: 'main' | 'own' | 'page' }> {
    const page = frame.page()
    if (frame === page.mainFrame()) return { attached: await attach(page.context(), page), root: true, process: 'main' }
    try {
      return { attached: await attach(page.context(), frame), root: true, process: 'own' }
    } catch {
      sessions.delete(frame)
      return { attached: await attach(page.context(), page), root: false, process: 'page' }
    }
  }

  async function contextFor(attached: Attached, frameId: string): Promise<number> {
    const known = attached.contexts.get(frameId)
    if (known !== undefined) return known
    const { executionContextId } = await attached.session.send('Page.createIsolatedWorld', { frameId, worldName, grantUniveralAccess: false })
    return executionContextId
  }

  return {
    name,
    async prepare(page: Page): Promise<void> {
      await attach(page.context(), page)
    },
    async command(frame: Frame, command: Command): Promise<Answer> {
      const expression = `(() => { ${installSource}; return globalThis.__retestProbeGuard.command(${JSON.stringify(JSON.stringify(command))}) })()`
      let lastError: unknown = null
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          const { attached, root, process } = await sessionFor(frame)
          const frameId = await frameIdOf(attached, frame.url(), root)
          if (frameId === null) return { status: 'no-frame' }
          const contextId = await contextFor(attached, frameId)
          const response = await attached.session.send('Runtime.evaluate', { expression, contextId, returnByValue: true })
          if (response.exceptionDetails !== undefined) return { status: 'exception', message: response.exceptionDetails.text }
          const value: unknown = response.result.value
          return { ...parseAnswer(value), process }
        } catch (error) {
          lastError = error
          await delay(50)
        }
      }
      return failed(lastError)
    },
  }
}

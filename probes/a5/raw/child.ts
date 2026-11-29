import type { Browser, BrowserContext, BrowserType, Dialog, Page } from 'playwright'
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { chromium, firefox, webkit } from 'playwright'
import { delay, firstLine, within } from '../lib/record.ts'

// The second program: what a raw test would be. It connects to the browser the parent launched and does only what
// the parent asks, one step at a time over the IPC channel, answering with what it saw.

type Command = { id: number; step: string; args: Record<string, string> }
type Reply = { id: number; ok: boolean; value?: unknown; error?: string }

const types: Record<string, BrowserType> = { chromium, firefox, webkit }
let browser: Browser | undefined
let page: Page | undefined
let childContext: BrowserContext | undefined
let disconnected = false
let childFrames = 0
const dialogsSeen: Dialog[] = []
const pendings = new Map<string, { settled: boolean; error?: string }>()
let dialogHandler: ((dialog: Dialog) => void) | undefined

function connected(): Browser {
  if (browser === undefined) throw new Error('not connected')
  return browser
}

function current(): Page {
  if (page === undefined) throw new Error('no page chosen')
  return page
}

function allPages(): Page[] {
  return connected().contexts().flatMap((context) => context.pages())
}

function pageWith(marker: string): Page {
  const found = allPages().find((each) => each.url().includes(marker))
  if (found === undefined) throw new Error(`no page with ${marker} among ${allPages().map((each) => each.url()).join(' ')}`)
  return found
}

function track(name: string, promise: Promise<unknown>): void {
  const entry: { settled: boolean; error?: string } = { settled: false }
  pendings.set(name, entry)
  promise.then(
    () => { entry.settled = true },
    (error: unknown) => { entry.settled = true; entry.error = firstLine(error) },
  )
}

async function readRouted(target: Page): Promise<string> {
  await target.evaluate(() => { const out = document.querySelector('#routed-out'); if (out !== null) out.textContent = '' })
  await target.click('#routed', { timeout: 5000 })
  await target.waitForFunction(() => (document.querySelector('#routed-out')?.textContent ?? '') !== '', null, { timeout: 5000 })
  return (await target.textContent('#routed-out')) ?? ''
}

function registryFolder(): string {
  if (process.platform === 'linux') return join(process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache'), 'ms-playwright', 'b')
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Caches', 'ms-playwright', 'b')
  return join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'ms-playwright', 'b')
}

const steps: Record<string, (args: Record<string, string>) => Promise<unknown>> = {
  async connect({ engine, endpoint, method }) {
    const type = types[engine] ?? chromium
    browser = method === 'cdp' ? await type.connectOverCDP(endpoint, { timeout: 15_000 }) : await type.connect(endpoint, { timeout: 15_000 })
    browser.on('disconnected', () => { disconnected = true })
    return { version: browser.version(), contexts: browser.contexts().length, pages: allPages().length }
  },

  async see({ marker, otherMarker }) {
    const pages = allPages()
    const found = pages.find((each) => each.url().includes(marker))
    const other = otherMarker === undefined ? undefined : pages.find((each) => each.url().includes(otherMarker))
    if (found === undefined) return { sawRaw: false, sawOther: other !== undefined, contexts: connected().contexts().length, pages: pages.length }
    page = found
    const seen = await found.evaluate(() => ({
      width: innerWidth,
      height: innerHeight,
      language: navigator.language,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      dark: matchMedia('(prefers-color-scheme: dark)').matches,
      agent: navigator.userAgent.includes('ProbeAgent'),
      cookie: document.cookie.includes('probe_cookie'),
      storage: localStorage.getItem('probe_ls'),
    }))
    return { sawRaw: true, sawOther: other !== undefined, contexts: connected().contexts().length, pages: pages.length, viewport: found.viewportSize(), ...seen }
  },

  async gotoRelative() {
    await current().goto('/second?raw=1', { timeout: 10_000 })
    return current().url()
  },

  async home({ base }) {
    await current().goto(`${base}/?raw=1`, { timeout: 10_000 })
    return current().url()
  },

  async clickNav() {
    await current().click('#go', { timeout: 5000 })
    await current().waitForURL(/second/, { timeout: 5000 })
    return current().url()
  },

  async consoleFromPage() {
    await current().click('#log', { timeout: 5000 })
    return 'clicked'
  },

  async consoleFromChildEval() {
    await current().evaluate(() => console.log('child-eval-log'))
    return 'evaluated'
  },

  async fetchApi() {
    await current().evaluate(() => { const out = document.querySelector('#fetch-out'); if (out !== null) out.textContent = '' })
    await current().click('#fetch', { timeout: 5000 })
    await current().waitForFunction(() => (document.querySelector('#fetch-out')?.textContent ?? '') !== '', null, { timeout: 5000 })
    return (await current().textContent('#fetch-out')) ?? ''
  },

  async readRouted() {
    return readRouted(current())
  },

  async unrouteAll() {
    await current().context().unrouteAll()
    await current().unrouteAll()
    return readRouted(current())
  },

  // A route on the page, which Playwright puts ahead of a context's routes, for the path the parent answers.
  async childPageRoute({ path, body }) {
    const pattern = `**/${path}**`
    await current().route(pattern, (route) => route.fulfill({ body, contentType: 'text/plain' }))
    let served: string
    if (path === 'routed') served = await readRouted(current())
    else {
      await current().evaluate(() => { const out = document.querySelector('#fetch-out'); if (out !== null) out.textContent = '' })
      await current().click('#fetch', { timeout: 5000 })
      await current().waitForFunction(() => (document.querySelector('#fetch-out')?.textContent ?? '') !== '', null, { timeout: 5000 })
      served = (await current().textContent('#fetch-out')) ?? ''
    }
    await current().unroute(pattern)
    return served
  },

  async contextRequest({ base }) {
    const response = await current().request.get(`${base}/echo-cookie`, { timeout: 5000 })
    return `${response.status()} ${await response.text()}`
  },

  async stopTracing() {
    const stopped = await within(10_000, current().context().tracing.stop())
    return stopped.state === 'done' ? 'stopped the trace' : stopped.state === 'failed' ? `error: ${stopped.error}` : 'hung'
  },

  async childRoute() {
    await current().context().route('**/routed**', (route) => route.fulfill({ body: 'child-route', contentType: 'text/plain' }))
    const served = await readRouted(current())
    await current().context().unroute('**/routed**')
    return served
  },

  async download() {
    const [download] = await Promise.all([current().waitForEvent('download', { timeout: 10_000 }), current().click('#download', { timeout: 5000 })])
    const path = await within(5000, download.path())
    return { name: download.suggestedFilename(), path: path.state === 'done' ? 'given' : path.state === 'failed' ? `error: ${path.error}` : 'hung' }
  },

  async popup() {
    const [popup] = await Promise.all([current().waitForEvent('popup', { timeout: 10_000 }), current().click('#popup', { timeout: 5000 })])
    await popup.waitForLoadState('load', { timeout: 5000 }).catch(() => {})
    const url = popup.url()
    await popup.close()
    return url
  },

  async dialogListen({ answer }) {
    if (dialogHandler !== undefined) current().off('dialog', dialogHandler)
    dialogHandler = (dialog: Dialog) => {
      dialogsSeen.push(dialog)
      if (answer === 'accept') dialog.accept().catch(() => {})
    }
    current().on('dialog', dialogHandler)
    return `listening, ${answer}`
  },

  async dialogUnlisten() {
    if (dialogHandler !== undefined) current().off('dialog', dialogHandler)
    dialogHandler = undefined
    return 'not listening'
  },

  async clickAlert() {
    const before = dialogsSeen.length
    const clicked = await within(6000, current().click('#alert', { timeout: 5000 }))
    await delay(300)
    return { click: clicked.state === 'done' ? 'done' : clicked.state === 'failed' ? `error: ${clicked.error}` : 'hung', childSawDialog: dialogsSeen.length > before }
  },

  async clickConfirm() {
    const before = dialogsSeen.length
    await current().evaluate(() => { const out = document.querySelector('#confirm-out'); if (out !== null) out.textContent = '' })
    const clicked = await within(6000, current().click('#confirm', { timeout: 5000 }))
    await delay(500)
    const out = await within(3000, current().textContent('#confirm-out'))
    return { click: clicked.state, childSawDialog: dialogsSeen.length > before, result: out.state === 'done' ? out.value : out.state }
  },

  async dismissHeld() {
    const last = dialogsSeen.at(-1)
    if (last === undefined) return 'no dialog held'
    const dismissed = await within(3000, last.dismiss())
    return dismissed.state === 'done' ? 'dismissed' : dismissed.state === 'failed' ? `error: ${dismissed.error}` : 'hung'
  },

  async jiggle() {
    await current().evaluate(() => new Promise<void>((resolve) => {
      let step = 0
      const timer = setInterval(() => {
        document.body.style.background = step % 2 === 0 ? 'rgb(200, 40, 40)' : 'rgb(40, 40, 200)'
        step += 1
        if (step > 12) { clearInterval(timer); resolve() }
      }, 60)
    }))
    await delay(300)
    return childFrames
  },

  async screencastStart() {
    await current().screencast.start({ onFrame: () => { childFrames += 1 }, size: { width: 320, height: 240 } })
    return 'started'
  },

  async screencastStop() {
    await current().screencast.stop()
    return { stopped: true, childFrames }
  },

  async newContext({ base }) {
    childContext = await connected().newContext()
    const opened = await childContext.newPage()
    await opened.goto(`${base}/?childctx=1`, { timeout: 10_000 })
    return opened.url()
  },

  async closeChildContext() {
    await childContext?.close()
    return 'closed'
  },

  async otherContext({ marker, extraMarker }) {
    const other = pageWith(marker)
    const cookies = await other.context().cookies()
    const state = await other.context().storageState()
    const extra = pageWith(extraMarker)
    const closed = await within(5000, extra.close())
    return { url: other.url().replace(/^https?:\/\/[^/]+/, ''), cookies: cookies.length, storageCookies: state.cookies.length, closedExtra: closed.state }
  },

  async readPassword({ expected }) {
    const value = await current().inputValue('#password')
    return { sameAsTyped: value === expected, length: value.length }
  },

  async launchInfo({ engine, canaryEnv, canaryArg }) {
    const folder = registryFolder()
    const registry: Record<string, unknown> = { folder: existsSync(folder) }
    if (existsSync(folder)) {
      const files = readdirSync(folder)
      registry.files = files.length
      const texts = files.map((file) => { try { return readFileSync(join(folder, file), 'utf8') } catch { return '' } })
      registry.envCanary = texts.some((text) => text.includes(canaryEnv))
      registry.argCanary = texts.some((text) => text.includes(canaryArg))
    }
    let commandLine: string = 'not chromium'
    if (engine === 'chromium') {
      const parts: string[] = []
      try {
        const session = await connected().newBrowserCDPSession()
        parts.push('a browser-wide CDP session opened')
        try {
          const targets = await session.send('Target.getTargets') as { targetInfos: unknown[] }
          parts.push(`Target.getTargets lists ${targets.targetInfos.length} targets`)
        } catch (error) { parts.push(`Target.getTargets: ${firstLine(error)}`) }
        try {
          const info = await session.send('SystemInfo.getProcessInfo') as { processInfo: unknown[] }
          parts.push(`SystemInfo.getProcessInfo lists ${info.processInfo.length} processes`)
        } catch (error) { parts.push(`SystemInfo.getProcessInfo: ${firstLine(error)}`) }
        try {
          const answer = await session.send('Browser.getBrowserCommandLine') as { arguments: string[] }
          parts.push(answer.arguments.some((argument) => argument.includes(canaryArg)) ? 'the command line holds the arg canary' : 'the command line has no arg canary')
        } catch (error) { parts.push(`Browser.getBrowserCommandLine: ${firstLine(error)}`) }
      } catch (error) {
        parts.push(`no CDP session: ${firstLine(error)}`)
      }
      commandLine = parts.join('; ')
    }
    let processes = 'not linux'
    if (process.platform === 'linux') {
      let found = 0
      for (const entry of readdirSync('/proc')) {
        if (!/^\d+$/.test(entry)) continue
        try { if (readFileSync(`/proc/${entry}/environ`, 'utf8').includes(canaryEnv)) found += 1 } catch { /* another user's process */ }
      }
      processes = `${found} processes hold the env canary`
    }
    if (process.platform === 'darwin') {
      try {
        const listed = execFileSync('ps', ['-Ewwax', '-o', 'command'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
        processes = `${listed.split('\n').filter((line) => line.includes(canaryEnv)).length} processes show the env canary to ps -E`
      } catch (error) {
        processes = `ps failed: ${firstLine(error)}`
      }
    }
    return { registry, commandLine, processes }
  },

  async crash({ marker, engine }) {
    const target = pageWith(marker)
    const address = engine === 'chromium' ? 'chrome://crash' : engine === 'firefox' ? 'about:crashcontent' : ''
    if (address === '') return 'no public way to crash a page on this engine'
    const went = await within(5000, target.goto(address))
    await delay(1500)
    return `asked ${address}: ${went.state === 'done' ? 'loaded' : went.state === 'failed' ? went.error : 'hung'}`
  },

  async watchClose({ marker }) {
    const target = pageWith(marker)
    let closeEvent = false
    target.on('close', () => { closeEvent = true })
    track('close', target.click('#late', { timeout: 30_000 }))
    pendings.set('closeEvent', { get settled() { return closeEvent } })
    return 'waiting on a hidden button'
  },

  async closeStatus() {
    await delay(1000)
    const pending = pendings.get('close')
    return { closeEvent: pendings.get('closeEvent')?.settled ?? false, pendingClick: pending?.settled === true ? (pending.error ?? 'resolved') : 'still waiting', connected: connected().isConnected() }
  },

  async holdDialogOn({ marker }) {
    const target = pageWith(marker)
    target.on('dialog', (dialog) => { dialogsSeen.push(dialog) })
    return 'holding dialogs on that page'
  },

  async routeHang() {
    await current().route('**/hang-route**', () => { /* never answered */ })
    return 'route that never answers'
  },

  async pendingTyping() {
    track('typing', current().locator('#text').pressSequentially('abcdefghijklmnopqrstuvwxyz', { delay: 150, timeout: 30_000 }))
    return 'typing 26 letters, one each 150 ms'
  },

  async pendingClick() {
    track('late', current().click('#late', { timeout: 30_000 }))
    return 'waiting on a hidden button'
  },

  async watchDisconnect() {
    track('disconnect', current().waitForSelector('#never-there', { timeout: 30_000 }))
    return 'waiting for an element that never comes'
  },

  async disconnectStatus() {
    await delay(1000)
    const pending = pendings.get('disconnect')
    return { disconnectedEvent: disconnected, pendingWait: pending?.settled === true ? (pending.error ?? 'resolved') : 'still waiting', isConnected: browser?.isConnected() ?? false }
  },

  async browserClose() {
    const closed = await within(10_000, connected().close())
    return closed.state === 'done' ? 'closed' : closed.state === 'failed' ? `error: ${closed.error}` : 'hung'
  },
}

process.on('message', (message: Command) => {
  const step = steps[message.step]
  const reply = (body: Omit<Reply, 'id'>): void => { process.send?.({ id: message.id, ...body }) }
  if (step === undefined) return reply({ ok: false, error: `unknown step ${message.step}` })
  step(message.args).then(
    (value) => reply({ ok: true, value }),
    (error: unknown) => reply({ ok: false, error: firstLine(error) }),
  )
})

process.on('disconnect', () => process.exit(0))

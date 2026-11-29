import type { Browser, BrowserContext, BrowserContextOptions, BrowserType, Dialog, Page } from 'playwright'
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { chromium, firefox, webkit } from 'playwright'
import { asOtherUser, otherCell, otherUserReady } from '../lib/other-user.ts'
import { blocked, Child, collect, freePort, Heard, listen, normalizePath, reachFromNetwork, show, tcpReach } from '../lib/parent-tools.ts'
import { delay, describe, firstLine, Recorder, within } from '../lib/record.ts'
import { startSite } from '../lib/site.ts'
import { zipEntries } from '../lib/zip.ts'

// Probe A5, raw Playwright access. The parent (this program, standing for Retest's own process) launches a browser,
// opens the page a raw test would get, and hands it to a child (raw/child.ts, standing for the test file's process)
// over each of three routes: browser.bind() with connect(), launchServer() with connect(), and connectOverCDP().
// Each cell is what a real run did. Usage: node raw/parent.ts <chromium|firefox|webkit>

const engine = process.argv[2] ?? 'chromium'
const types: Record<string, BrowserType> = { chromium, firefox, webkit }
const type = types[engine] ?? chromium
const record = new Recorder('a5-raw', engine)
setTimeout(() => {
  process.stdout.write('watchdog: 16 minutes passed, stopping\n')
  process.exit(3)
}, 16 * 60_000).unref()

const site = await startSite()
const canaryEnv = `env-canary-${randomBytes(6).toString('hex')}`
const canaryArg = `arg-canary-${randomBytes(6).toString('hex')}`
const secret = `typed-secret-${randomBytes(6).toString('hex')}`
const launchEnv: Record<string, string> = { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)), PROBE_CANARY_ENV: canaryEnv }
// An unknown switch Chromium ignores, to see where launch arguments travel. Firefox and WebKit read unknown
// arguments as addresses, so they get none.
const launchArgs = engine === 'chromium' ? [`--probe-canary-arg=${canaryArg}`] : []

function contextOptions(): BrowserContextOptions {
  return {
    baseURL: site.base,
    viewport: { width: 777, height: 555 },
    locale: 'fr-FR',
    timezoneId: 'Asia/Tokyo',
    colorScheme: 'dark',
    userAgent: 'ProbeAgent/1.0',
    storageState: {
      cookies: [{ name: 'probe_cookie', value: 'c1', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' }],
      origins: [{ origin: site.base, localStorage: [{ name: 'probe_ls', value: 'ls1' }] }],
    },
  }
}

type DialogMode = 'dismiss' | 'record' | 'absent'

type World = {
  browser: Browser
  raw: BrowserContext
  page: Page
  second: Page
  third: Page
  crashPage: Page | undefined
  heard: Heard
  frames(): number
  setDialogMode(mode: DialogMode): void
  tracing: boolean
  thirdDialogs: Dialog[]
}

// The page a raw test would be handed, with its base address, sign-in state and emulation, and the parent's own
// listeners, route, recording and trace on it. A second context stands for another test in the same browser.
async function buildWorld(browser: Browser, route: string): Promise<World> {
  const heard = new Heard()
  browser.on('context', (context) => {
    heard.add('browser-context')
    context.on('request', (request) => heard.add(`context-request:${new URL(request.url()).pathname}${new URL(request.url()).search}`))
  })
  let raw: BrowserContext
  try {
    raw = await browser.newContext(contextOptions())
  } catch (error) {
    record.set(`${route}.setup.contextOptions`, `error: ${firstLine(error)}`)
    raw = await browser.newContext({ baseURL: site.base, storageState: contextOptions().storageState })
  }
  await raw.route('**/routed**', (served) => served.fulfill({ body: 'parent-route', contentType: 'text/plain' }))
  const page = await raw.newPage()
  listen(page, 'raw', heard)
  let mode: DialogMode = 'dismiss'
  const onDialog = (dialog: Dialog): void => {
    heard.add(`dialog:raw:${dialog.type()}:${dialog.message()}`)
    if (mode === 'dismiss') dialog.dismiss().catch((error: unknown) => heard.add(`dialog-dismiss-failed:${firstLine(error)}`))
  }
  page.on('dialog', onDialog)
  await page.goto('/?raw=1')
  await page.fill('#password', secret)
  let tracing = false
  try {
    await raw.tracing.start({ snapshots: false, screenshots: false })
    tracing = true
  } catch (error) {
    record.set(`${route}.setup.tracing`, `error: ${firstLine(error)}`)
  }
  let frames = 0
  try {
    await page.screencast.start({ onFrame: () => { frames += 1 }, size: { width: 320, height: 240 } })
  } catch (error) {
    record.set(`${route}.setup.parentScreencast`, `error: ${firstLine(error)}`)
  }
  const second = await raw.newPage()
  listen(second, 'p2', heard)
  await second.goto('/?p2=1')
  const third = await raw.newPage()
  const thirdDialogs: Dialog[] = []
  third.on('dialog', (dialog) => { thirdDialogs.push(dialog) })
  await third.goto('/?p3=1')
  // Chromium crashes a page at chrome://crash and Firefox at about:crashcontent; WebKit has no such address.
  let crashPage: Page | undefined
  if (engine !== 'webkit') {
    crashPage = await raw.newPage()
    listen(crashPage, 'crash', heard)
    await crashPage.goto('/?crashme=1')
  }
  const other = await browser.newContext({ storageState: { cookies: [{ name: 'other_cookie', value: 'o1', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' }], origins: [] } })
  await (await other.newPage()).goto(`${site.base}/?other=1`)
  await (await other.newPage()).goto(`${site.base}/?other-extra=1`)
  return {
    browser,
    raw,
    page,
    second,
    third,
    crashPage,
    heard,
    frames: () => frames,
    tracing,
    thirdDialogs,
    setDialogMode(next: DialogMode) {
      if (next === 'absent' && mode !== 'absent') page.off('dialog', onDialog)
      if (next !== 'absent' && mode === 'absent') page.on('dialog', onDialog)
      mode = next
    },
  }
}

/** Runs one child step and records its answer and what the parent's listeners heard meanwhile. */
async function step(world: World, child: Child, key: string, name: string, args: Record<string, string> = {}, prefixes: readonly string[] = []): Promise<unknown> {
  const mark = world.heard.mark()
  const reply = await child.run(name, args)
  await delay(500)
  record.set(key, show(reply))
  if (prefixes.length > 0) record.set(`${key}.parentHeard`, world.heard.since(mark, prefixes))
  return reply.ok ? reply.value : undefined
}

// Everything a raw test could try, in the order a test would, and then what happens when either side goes away.
async function tour(world: World, route: string, connect: Record<string, string>): Promise<void> {
  const { page, heard } = world
  const first = new Child()
  try {
    await step(world, first, `${route}.q1.childConnects`, 'connect', connect)
    const seen = await step(world, first, `${route}.q2.childSees`, 'see', { marker: 'raw=1', otherMarker: 'other=1' })
    if (seen === undefined || Reflect.get(Object(seen), 'sawRaw') !== true) {
      record.set(`${route}.q2.childGotTheParentsPage`, 'no')
      return
    }
    record.set(`${route}.q2.childGotTheParentsPage`, 'yes')
    record.set(`${route}.q2.parentsPageAfterChildAttached`, JSON.stringify(await page.evaluate(() => ({
      width: innerWidth,
      language: navigator.language,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      dark: matchMedia('(prefers-color-scheme: dark)').matches,
      agent: navigator.userAgent.includes('ProbeAgent'),
    }))))
    await step(world, first, `${route}.q2.relativeAddress`, 'gotoRelative', {}, ['nav:raw'])
    await step(world, first, `${route}.q3.navigation`, 'home', { base: site.base }, ['nav:raw'])
    await step(world, first, `${route}.q3.clickThatNavigates`, 'clickNav', {}, ['nav:raw'])
    await first.run('home', { base: site.base })
    await step(world, first, `${route}.q3.consoleFromPage`, 'consoleFromPage', {}, ['console:raw'])
    await step(world, first, `${route}.q3.consoleFromChildScript`, 'consoleFromChildEval', {}, ['console:raw'])
    await step(world, first, `${route}.q3.request`, 'fetchApi', {}, ['request:raw:/api'])
    await step(world, first, `${route}.q4.parentRouteAnswersChild`, 'readRouted')
    await step(world, first, `${route}.q4.childUnroutesAll`, 'unrouteAll')
    await step(world, first, `${route}.q4.childRouteBesideParents`, 'childRoute')
    await step(world, first, `${route}.q4.childPageRouteBesideParentsContextRoute`, 'childPageRoute', { path: 'routed', body: 'child-page-route' })
    await page.route('**/api**', (served) => served.fulfill({ body: 'parent-page-route', contentType: 'text/plain' }))
    await step(world, first, `${route}.q4.childPageRouteBesideParentsPageRoute`, 'childPageRoute', { path: 'api', body: 'child-page-route' })
    await page.unroute('**/api**')
    await step(world, first, `${route}.q4.requestThroughTheContext`, 'contextRequest', { base: site.base })
    await step(world, first, `${route}.q3.download`, 'download', {}, ['download:raw'])
    await step(world, first, `${route}.q3.popup`, 'popup', {}, ['popup:raw'])

    world.setDialogMode('dismiss')
    await step(world, first, `${route}.q3.dialog.parentDismisses.childNoListener`, 'clickAlert', {}, ['dialog'])
    world.setDialogMode('record')
    await first.run('dialogListen', { answer: 'accept' })
    await step(world, first, `${route}.q3.dialog.parentListens.childAccepts`, 'clickConfirm', {}, ['dialog'])
    world.setDialogMode('dismiss')
    await step(world, first, `${route}.q3.dialog.parentDismisses.childAccepts`, 'clickConfirm', {}, ['dialog'])
    world.setDialogMode('absent')
    await first.run('dialogListen', { answer: 'none' })
    await step(world, first, `${route}.q3.dialog.parentAbsent.childListensOnly`, 'clickAlert', {}, ['dialog'])
    record.set(`${route}.q3.dialog.parentAbsent.childListensOnly.page`, await blocked(page))
    await step(world, first, `${route}.q3.dialog.childDismissesItsDialog`, 'dismissHeld')
    record.set(`${route}.q3.dialog.childDismissesItsDialog.page`, await blocked(page))
    await first.run('dialogUnlisten')
    await step(world, first, `${route}.q3.dialog.nobodyListens`, 'clickAlert', {}, ['dialog'])
    record.set(`${route}.q3.dialog.nobodyListens.page`, await blocked(page))
    world.setDialogMode('dismiss')

    let mark = world.frames()
    await first.run('jiggle')
    record.set(`${route}.q3.parentFrames.whileChildConnected`, world.frames() - mark)
    await step(world, first, `${route}.q3.childStartsItsOwnScreencast`, 'screencastStart')
    mark = world.frames()
    const childFrames = await first.run('jiggle')
    record.set(`${route}.q3.parentFrames.whileChildScreencasts`, `${world.frames() - mark} (child got ${show(childFrames)})`)
    await step(world, first, `${route}.q3.childStopsScreencast`, 'screencastStop')
    mark = world.frames()
    await first.run('jiggle')
    record.set(`${route}.q3.parentFrames.afterChildStopped`, world.frames() - mark)
    record.set(`${route}.q3.parentScreenshot`, describe(await within(10_000, page.screenshot()), (bytes) => `${bytes.length} bytes`))

    await step(world, first, `${route}.q4.childOpensAContext`, 'newContext', { base: site.base }, ['browser-context', 'context-request'])
    await first.run('closeChildContext')
    await step(world, first, `${route}.q4.otherContext`, 'otherContext', { marker: 'other=1', extraMarker: 'other-extra=1' })
    // The parent types into the password field as Retest types a secret; the child then reads the field.
    record.set(`${route}.q4.parentTypesPassword`, describe(await within(5000, page.fill('#password', secret)), () => 'typed'))
    await step(world, first, `${route}.q4.typedPassword`, 'readPassword', { expected: secret })
    await step(world, first, `${route}.q4.launchArgumentsAndEnvironment`, 'launchInfo', { engine, canaryEnv, canaryArg })
    if (world.crashPage !== undefined) await step(world, first, `${route}.q3.crash`, 'crash', { marker: 'crashme=1', engine }, ['crash'])
    else record.set(`${route}.q3.crash`, 'no public way to crash a page on this engine')

    if (world.tracing) {
      const tracePath = join(tmpdir(), `a5-trace-${route}-${engine}.zip`)
      const stopped = await within(15_000, world.raw.tracing.stop({ path: tracePath }))
      if (stopped.state === 'done') {
        const text = [...zipEntries(readFileSync(tracePath)).values()].map((entry) => entry.toString('utf8')).join('\n')
        const evaluate = text.includes("console.log('child-eval-log')") ? "the child's evaluate is in it" : "the child's evaluate is not in it"
        const click = text.includes('"#go"') ? "the child's click on #go is in it" : "the child's click on #go is not in it"
        record.set(`${route}.q3.parentsTraceRecordsChildCalls`, `${evaluate}; ${click}`)
        rmSync(tracePath, { force: true })
      } else record.set(`${route}.q3.parentsTraceRecordsChildCalls`, describe(stopped))
      record.set(`${route}.q4.parentStartsTraceAgain`, describe(await within(10_000, world.raw.tracing.start({ snapshots: false, screenshots: false })), () => 'started'))
      await step(world, first, `${route}.q4.childStopsTheParentsTrace`, 'stopTracing')
      const again = join(tmpdir(), `a5-trace-again-${route}-${engine}.zip`)
      record.set(`${route}.q4.parentStopsTraceAfterChild`, describe(await within(15_000, world.raw.tracing.stop({ path: again })), () => 'stopped'))
      rmSync(again, { force: true })
    }

    await step(world, first, `${route}.q5.childWaitsOnSecondPage`, 'watchClose', { marker: 'p2=1' })
    record.set(`${route}.q5.parentClosesThatPage`, describe(await within(10_000, world.second.close()), () => 'closed'))
    await step(world, first, `${route}.q5.childAfterParentClosedPage`, 'closeStatus')

    await first.run('holdDialogOn', { marker: 'p3=1' })
    record.set(`${route}.q5.parentClickOpensDialogChildHolds`, describe(await within(6000, world.third.click('#alert', { timeout: 5000 })), () => 'clicked'))
    record.set(`${route}.q5.thirdPageWhileChildHoldsDialog`, await blocked(world.third))
    await first.run('routeHang')
    await page.evaluate(() => {
      Reflect.set(window, '__hang', 'pending')
      fetch('/hang-route?x=1').then((response) => response.text()).then((text) => { Reflect.set(window, '__hang', text) }, () => { Reflect.set(window, '__hang', 'error') })
    })
    await delay(500)
    await step(world, first, `${route}.q5.childStartsAClick`, 'pendingClick')
    await page.fill('#text', '')
    await step(world, first, `${route}.q5.childStartsTyping`, 'pendingTyping')
    await delay(1000)
    await first.kill()
    record.set(`${route}.q5.childKilledMidAction`, 'killed')
    await delay(1500)
    record.set(`${route}.q5.afterKill.parentPageAnswers`, describe(await within(5000, page.title())))
    await page.evaluate(() => { const late = document.querySelector('#late'); if (late instanceof HTMLElement) late.hidden = false })
    await delay(2500)
    record.set(`${route}.q5.afterKill.deadChildsClickLanded`, String(await page.evaluate(() => Reflect.get(window, '__lateClicks') ?? 0)))
    record.set(`${route}.q5.afterKill.requestHeldByDeadChildsRoute`, String(await page.evaluate(() => Reflect.get(window, '__hang'))))
    const typedFirst = await page.inputValue('#text')
    await delay(1500)
    const typedLater = await page.inputValue('#text')
    record.set(`${route}.q5.afterKill.lettersTheDeadChildTyped`, `${typedFirst.length} of 26, then ${typedLater.length} of 26 1.5 s later`)
    record.set(`${route}.q5.afterKill.dialogTheDeadChildHeld`, await blocked(world.third))
    const left = world.thirdDialogs.at(-1)
    record.set(`${route}.q5.afterKill.parentHeardThatDialog`, left === undefined ? 'no' : `yes, ${left.type()}`)
    if (left !== undefined) {
      record.set(`${route}.q5.afterKill.parentDismissesIt`, describe(await within(5000, left.dismiss()), () => 'dismissed'))
      record.set(`${route}.q5.afterKill.thirdPageAfterParentDismissed`, await blocked(world.third))
    }
    world.setDialogMode('absent')
    const mark2 = heard.mark()
    await within(6000, page.click('#alert', { timeout: 5000 }))
    record.set(`${route}.q5.afterKill.alertWithNoListener`, await blocked(page))
    record.set(`${route}.q5.afterKill.alertWithNoListener.parentHeard`, heard.since(mark2, ['dialog']))
    world.setDialogMode('dismiss')
  } catch (error) {
    record.set(`${route}.tour.stopped`, `error: ${firstLine(error)}`)
  } finally {
    await first.kill()
  }
}

// After the first child is gone: a second child closes its Browser, a third waits while the parent closes it.
async function endings(world: World, route: string, connect: Record<string, string>): Promise<void> {
  const second = new Child()
  try {
    await step(world, second, `${route}.q1.anotherChildConnects`, 'connect', connect)
    await second.run('see', { marker: 'raw=1' })
    await step(world, second, `${route}.q4.childClosesBrowser`, 'browserClose')
    await delay(1000)
    record.set(`${route}.q4.parentBrowserAfterChildClosedIt`, world.browser.isConnected() ? describe(await within(5000, world.page.title()), (title) => `still connected, page answers "${title}"`) : 'the browser is gone')
  } finally {
    await second.kill()
  }
  if (!world.browser.isConnected()) return
  const third = new Child()
  try {
    await third.run('connect', connect)
    await third.run('see', { marker: 'raw=1' })
    await step(world, third, `${route}.q5.childWaitsOnPage`, 'watchDisconnect')
    record.set(`${route}.q5.parentClosesBrowser`, describe(await within(15_000, world.browser.close()), () => 'closed'))
    await step(world, third, `${route}.q5.childAfterParentClosedBrowser`, 'disconnectStatus')
  } finally {
    await third.kill()
  }
}

function registryFolder(): string {
  if (process.env.PWTEST_SERVER_REGISTRY !== undefined) return process.env.PWTEST_SERVER_REGISTRY
  if (process.platform === 'linux') return join(process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache'), 'ms-playwright', 'b')
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Caches', 'ms-playwright', 'b')
  return join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'ms-playwright', 'b')
}

function mode(path: string): string {
  try {
    const stats = statSync(path)
    const bits = (stats.mode & 0o777).toString(8).padStart(3, '0')
    if (typeof process.getuid !== 'function') return `${bits} (Windows: owner and access are in the file's ACL, not these bits)`
    return `${bits}${stats.uid === process.getuid() ? ' owned by the run' : ' owned by another user'}`
  } catch (error) {
    return `error: ${firstLine(error)}`
  }
}

// The descriptor bind() writes so other programs of the user can find the browser.
function findDescriptor(endpoint: string): { path: string; text: string } | undefined {
  const folder = registryFolder()
  if (!existsSync(folder)) return undefined
  for (const file of readdirSync(folder)) {
    const path = join(folder, file)
    try {
      const text = readFileSync(path, 'utf8')
      if (String(Reflect.get(Object(JSON.parse(text)), 'endpoint')) === endpoint) return { path, text }
    } catch {
      continue
    }
  }
  return undefined
}

async function pipeAccess(endpoint: string): Promise<string> {
  const name = endpoint.replace('\\\\.\\pipe\\', '')
  const script = [
    `try { (Get-Acl -LiteralPath '${endpoint}').Access | ForEach-Object { 'acl ' + $_.IdentityReference + '=' + $_.FileSystemRights } } catch { 'get-acl failed: ' + $_.Exception.Message }`,
    `try { $client = New-Object System.IO.Pipes.NamedPipeClientStream('.', '${name}', [System.IO.Pipes.PipeDirection]::InOut); $client.Connect(3000); $client.GetAccessControl().Access | ForEach-Object { 'pipe ' + $_.IdentityReference + '=' + $_.PipeAccessRights + ' ' + $_.AccessControlType }; $client.Dispose() } catch { 'pipe stream failed: ' + $_.Exception.Message }`,
  ].join('; ')
  const output = await collect('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script])
  return output.split(/\r?\n/).filter((line) => line.trim() !== '').join('; ').slice(0, 600)
}

async function bindRoute(): Promise<void> {
  const route = 'bind'
  const browser = await type.launch({ env: launchEnv, args: launchArgs })
  record.browserVersion = browser.version()
  const world = await buildWorld(browser, route)
  const { endpoint } = await browser.bind('retest-probe-a5')
  const isPipe = endpoint.startsWith('\\\\.\\pipe\\')
  record.set(`${route}.q1.endpoint`, `${isPipe ? 'named pipe' : 'unix socket'} ${normalizePath(endpoint)}`)
  if (!isPipe) {
    record.set(`${route}.q1.socketMode`, mode(endpoint))
    record.set(`${route}.q1.socketFolderMode`, mode(dirname(endpoint)))
    record.set(`${route}.q1.socketFolderParentMode`, mode(dirname(dirname(endpoint))))
    record.set(`${route}.q1.socketFolderGrandparentMode`, `${normalizePath(dirname(dirname(dirname(endpoint))))} ${mode(dirname(dirname(dirname(endpoint))))}`)
  } else {
    record.set(`${route}.q1.pipeAccess`, await pipeAccess(endpoint))
    record.set(`${route}.q1.otherUserOpensPipeForReading`, otherCell(await asOtherUser({ kind: 'open-read', path: endpoint })))
  }
  record.set(`${route}.q1.otherUserOpensSocket`, otherCell(await asOtherUser({ kind: 'socket', path: endpoint })))
  record.set(`${route}.q1.otherUserConnects`, otherCell(await asOtherUser({ kind: 'playwright', engine, endpoint, marker: 'raw=1' })))
  const descriptor = findDescriptor(endpoint)
  if (descriptor === undefined) record.set(`${route}.q4.registryFile`, `none found in ${normalizePath(registryFolder())}`)
  else {
    const parsed = Object(JSON.parse(descriptor.text))
    const options = Object(Reflect.get(Object(Reflect.get(parsed, 'browser')), 'launchOptions'))
    const env = Object(Reflect.get(options, 'env'))
    const args = Reflect.get(options, 'args')
    record.set(`${route}.q4.registryFile`, `${normalizePath(descriptor.path)}, mode ${mode(descriptor.path)}`)
    record.set(`${route}.q4.registryHoldsLaunchEnvironment`, Reflect.get(env, 'PROBE_CANARY_ENV') === canaryEnv ? `yes, all ${Object.keys(env).length} variables` : 'no')
    record.set(`${route}.q4.registryHoldsLaunchArguments`, Array.isArray(args) && args.some((argument) => String(argument).includes(canaryArg)) ? 'yes' : engine === 'chromium' ? 'no' : 'no argument given')
    record.set(`${route}.q4.registryLaunchOptionKeys`, Object.keys(options).join(' '))
    record.set(`${route}.q4.otherUserReadsRegistryFile`, otherCell(await asOtherUser({ kind: 'read', path: descriptor.path })))
  }
  await tour(world, route, { engine, endpoint, method: 'connect' })
  if (descriptor !== undefined) {
    rmSync(descriptor.path, { force: true })
    record.set(`${route}.q1.registryFileRemovedBeforeNextChild`, 'removed')
  }
  await endings(world, route, { engine, endpoint, method: 'connect' })
  if (browser.isConnected()) await browser.close()
  if (engine === 'chromium') await socketFolders(route)
}

// Binds one more browser with the environment changed for the call, and records where its socket went.
async function bindWith(change: Record<string, string | undefined>, look: (endpoint: string) => Promise<void>): Promise<void> {
  const saved = Object.fromEntries(Object.keys(change).map((name) => [name, process.env[name]]))
  for (const [name, value] of Object.entries(change)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  try {
    const browser = await type.launch()
    const bound = await within(15_000, browser.bind('retest-probe-folder'))
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    if (bound.state === 'done') {
      await look(bound.value.endpoint)
      const descriptor = findDescriptor(bound.value.endpoint)
      if (descriptor !== undefined) rmSync(descriptor.path, { force: true })
    } else throw new Error(describe(bound))
    await browser.close()
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

// Where the socket goes: in a private folder the run names, in Playwright's own fallback, and in a folder another
// user made first. A short folder under /tmp, since macOS cuts a socket's path at 104 bytes.
async function socketFolders(route: string): Promise<void> {
  if (process.platform === 'win32') return
  const folder = mkdtempSync('/tmp/rr-')
  chmodSync(folder, 0o700)
  try {
    await bindWith({ XDG_RUNTIME_DIR: folder }, async (endpoint) => {
      record.set(`${route}.q1.privateFolder`, endpoint.startsWith(folder) ? 'with XDG_RUNTIME_DIR naming a 700 folder, the socket is inside it' : `socket elsewhere: ${normalizePath(endpoint)}`)
      record.set(`${route}.q1.privateFolder.otherUserOpensSocket`, otherCell(await asOtherUser({ kind: 'socket', path: endpoint })))
    })
  } catch (error) {
    record.set(`${route}.q1.privateFolder`, `error: ${firstLine(error)}`)
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
  if (process.platform !== 'linux') return
  try {
    await bindWith({ XDG_RUNTIME_DIR: undefined }, async (endpoint) => {
      record.set(`${route}.q1.fallbackFolder`, `without XDG_RUNTIME_DIR: ${normalizePath(endpoint)}; folder ${mode(dirname(endpoint))}; its parent ${mode(dirname(dirname(endpoint)))}; socket ${mode(endpoint)}`)
      record.set(`${route}.q1.fallbackFolder.otherUserOpensSocket`, otherCell(await asOtherUser({ kind: 'socket', path: endpoint })))
    })
  } catch (error) {
    record.set(`${route}.q1.fallbackFolder`, `error: ${firstLine(error)}`)
  }
  if (!otherUserReady) return
  // Playwright names the fallback folder after a hash of the user's name, so another user can make it first.
  const name = `probe-squat-${randomBytes(3).toString('hex')}`
  const squatted = join(tmpdir(), `pw-${createHash('sha1').update(name).digest('hex').slice(0, 8)}`, 'browser')
  record.set(`${route}.q1.folderMadeFirstByAnotherUser.made`, otherCell(await asOtherUser({ kind: 'squat', path: squatted })))
  try {
    await bindWith({ XDG_RUNTIME_DIR: undefined, USER: name, USERNAME: undefined }, async (endpoint) => {
      record.set(`${route}.q1.folderMadeFirstByAnotherUser.bind`, `${endpoint.startsWith(squatted) ? 'the socket is in the folder the other user made' : `socket elsewhere: ${normalizePath(endpoint)}`}; folder ${mode(dirname(endpoint))}`)
      record.set(`${route}.q1.folderMadeFirstByAnotherUser.otherUserMovesSocket`, otherCell(await asOtherUser({ kind: 'rename', from: endpoint, to: `${endpoint}.moved` })))
    })
  } catch (error) {
    record.set(`${route}.q1.folderMadeFirstByAnotherUser.bind`, `error: ${firstLine(error)}`)
  }
}

async function serverRoute(): Promise<void> {
  const route = 'server'
  const server = await type.launchServer({ env: launchEnv, args: launchArgs })
  const endpoint = server.wsEndpoint()
  const url = new URL(endpoint)
  record.set(`${route}.q1.endpoint`, `${url.protocol}//${url.hostname}:<port>/<id> (TCP)`)
  record.set(`${route}.q1.defaultHost`, await reachFromNetwork(Number(url.port)))
  record.set(`${route}.q1.otherUserConnects`, otherCell(await asOtherUser({ kind: 'playwright', engine, endpoint, marker: 'raw=1' })))
  record.set(`${route}.q1.otherUserWrongPath`, otherCell(await asOtherUser({ kind: 'playwright', engine, endpoint: `${url.protocol}//${url.host}/not-the-path`, marker: 'raw=1' })))
  const parentBrowser = await type.connect(endpoint)
  const heard = new Heard()
  parentBrowser.on('context', () => heard.add('browser-context'))
  const raw = await parentBrowser.newContext(contextOptions())
  raw.on('request', (request) => heard.add(`context-request:${new URL(request.url()).pathname}`))
  const page = await raw.newPage()
  listen(page, 'raw', heard)
  await page.goto('/?raw=1')
  const child = new Child()
  try {
    let mark = heard.mark()
    record.set(`${route}.q1.childConnects`, show(await child.run('connect', { engine, endpoint, method: 'connect' })))
    record.set(`${route}.q2.childSees`, show(await child.run('see', { marker: 'raw=1' })))
    mark = heard.mark()
    record.set(`${route}.q3.childOpensAContext`, show(await child.run('newContext', { base: site.base })))
    await delay(500)
    record.set(`${route}.q3.childOpensAContext.parentHeard`, heard.since(mark))
    await child.kill()
    await delay(1000)
    record.set(`${route}.q5.afterKill.parentPageAnswers`, describe(await within(5000, page.title())))
  } finally {
    await child.kill()
    await parentBrowser.close().catch(() => {})
    await server.close()
  }
}

async function cdpRoute(): Promise<void> {
  const route = 'cdp'
  if (engine === 'firefox') {
    record.set(`${route}.q1.exists`, describe(await within(10_000, firefox.connectOverCDP('http://127.0.0.1:9')), () => 'connected'))
    return
  }
  const port = await freePort()
  const endpoint = `http://127.0.0.1:${port}`
  if (engine === 'webkit') {
    const launched = await within(60_000, webkit.launch({ args: [`--remote-debugging-port=${port}`] }))
    record.set(`${route}.q1.launchWithDebuggingPort`, describe(launched, () => 'launched'))
    if (launched.state !== 'done') return
    record.set(`${route}.q1.portListens`, await tcpReach('127.0.0.1', port))
    record.set(`${route}.q1.exists`, describe(await within(10_000, webkit.connectOverCDP(endpoint)), () => 'connected'))
    await launched.value.close()
    return
  }
  const browser = await chromium.launch({ env: launchEnv, args: [...launchArgs, `--remote-debugging-port=${port}`] })
  const world = await buildWorld(browser, route)
  record.set(`${route}.q1.endpoint`, 'http://127.0.0.1:<port> (TCP), the browser-wide debugging port')
  record.set(`${route}.q1.reach`, await reachFromNetwork(port))
  record.set(`${route}.q1.otherUserConnects`, otherCell(await asOtherUser({ kind: 'playwright', engine, method: 'cdp', endpoint, marker: 'raw=1' })))
  await tour(world, route, { engine, endpoint, method: 'cdp' })
  await endings(world, route, { engine, endpoint, method: 'cdp' })
  if (browser.isConnected()) await browser.close()
}

for (const [name, run] of [['bind', bindRoute], ['server', serverRoute], ['cdp', cdpRoute]] as const) {
  try {
    await run()
  } catch (error) {
    record.set(`${name}.fatal`, `error: ${firstLine(error)}`)
  }
}
await site.close()
process.exit(0)

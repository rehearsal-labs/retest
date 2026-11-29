import type { ElectronApplication } from 'playwright'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { _electron as electron } from 'playwright'
import { asOtherUser, otherCell } from '../lib/other-user.ts'
import { Child, freePort, Heard, listen, reachFromNetwork, show } from '../lib/parent-tools.ts'
import { delay, describe, firstLine, Recorder, within } from '../lib/record.ts'
import { startSite } from '../lib/site.ts'

// Probe A5, part 6: is there a route that hands a second program the page of an Electron app? Playwright launches
// the app with its Node inspector and Chromium's debugging port both on loopback. This measures what each offers,
// who can reach it, and whether the ElectronApplication has a bind() of its own.

const record = new Recorder('a5-electron', 'electron')
setTimeout(() => {
  process.stdout.write('watchdog: 8 minutes passed, stopping\n')
  process.exit(3)
}, 8 * 60_000).unref()

const here = dirname(fileURLToPath(import.meta.url))
const site = await startSite()

type Probed = { inspectorUrl: string | null; devtools: string | null }

async function probed(app: ElectronApplication): Promise<Probed> {
  for (let tries = 0; tries < 40; tries++) {
    const value = await app.evaluate(() => Reflect.get(globalThis, 'probe') as { inspectorUrl: string | null; devtools: string | null })
    if (value.devtools !== null || tries === 39) return value
    await delay(150)
  }
  return { inspectorUrl: null, devtools: null }
}

async function measure(app: ElectronApplication, label: string, devtoolsPort: number | undefined): Promise<void> {
  const heard = new Heard()
  const window = await app.firstWindow()
  await window.waitForLoadState('load').catch(() => {})
  listen(window, 'raw', heard)
  record.set(`${label}.window`, window.url().replace(/^https?:\/\/[^/]+/, ''))
  const context = app.context()
  record.set(`${label}.q6.contextBrowser`, context.browser() === null ? 'null: no Browser, so no browser.bind()' : 'a Browser')
  record.set(`${label}.q6.electronApplicationBind`, typeof Reflect.get(app, 'bind') === 'function' ? 'has bind()' : 'no bind() on ElectronApplication')
  const found = await probed(app)
  const inspector = found.inspectorUrl === null ? undefined : new URL(found.inspectorUrl)
  const port = devtoolsPort ?? (found.devtools === null ? undefined : Number(found.devtools.split('\n')[0]))
  record.set(`${label}.q6.nodeInspector`, inspector === undefined ? 'none' : `${inspector.protocol}//${inspector.hostname}:<port>/<id>`)
  record.set(`${label}.q6.debuggingPort`, port === undefined ? 'not found' : `127.0.0.1:<port>${devtoolsPort === undefined ? ', from DevToolsActivePort' : ', named by the probe'}`)
  if (inspector !== undefined) {
    record.set(`${label}.q6.nodeInspector.reach`, await reachFromNetwork(Number(inspector.port)))
    record.set(`${label}.q6.otherUser.inspectorList`, otherCell(await asOtherUser({ kind: 'http', url: `http://127.0.0.1:${inspector.port}/json/list` })))
    record.set(`${label}.q6.otherUser.runsCodeInMainProcess`, otherCell(await asOtherUser({ kind: 'protocol', url: `http://127.0.0.1:${inspector.port}/json/list`, method: 'Runtime.evaluate' })))
  }
  if (port === undefined) return
  const endpoint = `http://127.0.0.1:${port}`
  record.set(`${label}.q6.debuggingPort.reach`, await reachFromNetwork(port))
  record.set(`${label}.q6.otherUser.browserVersion`, otherCell(await asOtherUser({ kind: 'http', url: `${endpoint}/json/version` })))
  record.set(`${label}.q6.otherUser.connectOverCDP`, otherCell(await asOtherUser({ kind: 'playwright', engine: 'chromium', method: 'cdp', endpoint, marker: 'raw=1' })))
  const child = new Child()
  try {
    record.set(`${label}.q6.sameUserChildConnects`, show(await child.run('connect', { engine: 'chromium', endpoint, method: 'cdp' })))
    record.set(`${label}.q6.sameUserChildSees`, show(await child.run('see', { marker: 'raw=1' })))
    const mark = heard.mark()
    record.set(`${label}.q6.childScript`, show(await child.run('consoleFromChildEval')))
    await delay(500)
    record.set(`${label}.q6.childScript.parentHeard`, heard.since(mark, ['console:raw']))
    await child.kill()
    await delay(1000)
    record.set(`${label}.q6.afterChildKilled.windowAnswers`, describe(await within(5000, window.title())))
  } finally {
    await child.kill()
  }
}

async function launch(label: string, extraArgs: string[], devtoolsPort: number | undefined): Promise<void> {
  const launched = await within(90_000, electron.launch({ args: [join(here, 'main.cjs'), ...extraArgs], env: { ...process.env, PROBE_URL: `${site.base}/?raw=1` }, timeout: 80_000 }))
  record.set(`${label}.launch`, describe(launched, () => 'launched'))
  if (launched.state !== 'done') return
  const app = launched.value
  try {
    await measure(app, label, devtoolsPort)
  } catch (error) {
    record.set(`${label}.stopped`, `error: ${firstLine(error)}`)
  } finally {
    await within(20_000, app.close())
  }
}

await launch('default', [], undefined)
// If the app's own debugging port could not be read, name one, so the same questions are asked of it.
if (record.cells['default.q6.debuggingPort'] === 'not found') {
  const port = await freePort()
  await launch('namedPort', [`--remote-debugging-port=${port}`], port)
}
await site.close()
process.exit(0)

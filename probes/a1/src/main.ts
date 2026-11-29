// Probe A1: is there a place, apart from the page's own scripts, for Retest's guard on keys and its last check
// before a secret is typed, on Playwright's Chromium, Firefox and WebKit? `node src/main.ts [chromium] [firefox] [webkit]`
// runs every route on each engine named, prints a table, and writes results/<system>-<engine>.json.

import type { Browser, BrowserType } from 'playwright'
import type { CaseResult } from './cases.ts'
import type { GuardRoute } from './routes.ts'
import type { SecretLogResult } from './secret-log.ts'
import { randomBytes } from 'node:crypto'
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { chromium, firefox, webkit } from 'playwright'
import { runCases } from './cases.ts'
import { cdpRoute, contentRoute, initRoute, registerContentEngine } from './routes.ts'
import { debugSettings, measureSecretLogs, secretCases } from './secret-log.ts'
import { startSite } from './site.ts'

type EngineName = 'chromium' | 'firefox' | 'webkit'

type EngineReport = {
  system: string
  engine: EngineName
  playwright: string
  browserVersion: string
  node: string
  runUrl: string | null
  cases: CaseResult[]
  secretLogs: SecretLogResult[]
  failure: string | null
}

const engines: Record<EngineName, BrowserType> = { chromium, firefox, webkit }

function engineNames(values: string[]): EngineName[] {
  const known: EngineName[] = ['chromium', 'firefox', 'webkit']
  if (values.length === 0) return known
  return values.map((value) => {
    const found = known.find((name) => name === value)
    if (found === undefined) throw new Error(`Unknown engine ${value}. Name chromium, firefox or webkit.`)
    return found
  })
}

async function playwrightVersion(): Promise<string> {
  const manifest: unknown = JSON.parse(await readFile(new URL('../node_modules/playwright/package.json', import.meta.url), 'utf8'))
  const version: unknown = typeof manifest === 'object' && manifest !== null ? Reflect.get(manifest, 'version') : undefined
  return typeof version === 'string' ? version : 'unknown'
}

function runUrl(): string | null {
  const { GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: repository, GITHUB_RUN_ID: id } = process.env
  return server !== undefined && repository !== undefined && id !== undefined ? `${server}/${repository}/actions/runs/${id}` : null
}

const gradeMark: Record<string, string> = { holds: 'holds', limit: 'limit', fails: 'FAILS', error: 'error' }

function caseTable(report: EngineReport): string {
  const routes = [...new Set(report.cases.map((result) => result.route))]
  const names = [...new Set(report.cases.map((result) => result.name))]
  const rows = names.map((name) => {
    const cells = routes.map((route) => {
      const found = report.cases.find((result) => result.route === route && result.name === name)
      return found === undefined ? '' : (gradeMark[found.grade] ?? found.grade)
    })
    return `| ${name} | ${cells.join(' | ')} |`
  })
  return [`| case | ${routes.join(' | ')} |`, `| --- | ${routes.map(() => '---').join(' | ')} |`, ...rows].join('\n')
}

function secretTable(report: EngineReport): string {
  const header = `| call | ${debugSettings.map((debug) => (debug === '' ? 'no DEBUG' : `DEBUG=${debug}`)).join(' | ')} |`
  const rows = secretCases.map((name) => {
    const cells = debugSettings.map((debug) => {
      const found = report.secretLogs.find((result) => result.case === name && result.debug === debug)
      if (found === undefined) return ''
      const places = [found.inErrorMessage ? 'message' : '', found.inErrorStack ? 'stack' : '', found.inErrorProperties ? 'properties' : '', found.inDebugOutput ? 'debug' : ''].filter(Boolean)
      const outcome = found.failed ? 'failed' : 'passed'
      return `${outcome}; ${places.length === 0 ? 'value nowhere' : `value in ${places.join(', ')}`}`
    })
    return `| ${name} | ${cells.join(' | ')} |`
  })
  return [header, `| --- | ${debugSettings.map(() => '---').join(' | ')} |`, ...rows].join('\n')
}

function summary(report: EngineReport): string {
  return [
    `## ${report.engine} ${report.browserVersion} on ${report.system}, Playwright ${report.playwright}`,
    report.failure === null ? '' : `The engine stopped: ${report.failure}`,
    '',
    caseTable(report),
    '',
    secretTable(report),
    '',
    ...report.cases.map((result) => `- ${result.route} / ${result.name}: ${result.grade}, ${result.summary}`),
    '',
  ].join('\n')
}

async function probeEngine(name: EngineName, context: { site: Awaited<ReturnType<typeof startSite>>; version: string }): Promise<EngineReport> {
  const canary = `CANARY-a1-${randomBytes(6).toString('hex')}`
  const secret = `SECRET-a1-${randomBytes(6).toString('hex')}`
  const report: EngineReport = {
    system: `${process.platform}-${process.arch}`,
    engine: name,
    playwright: context.version,
    browserVersion: 'not launched',
    node: process.version,
    runUrl: runUrl(),
    cases: [],
    secretLogs: [],
    failure: null,
  }
  const browsers: Browser[] = []
  try {
    const browser = await engines[name].launch()
    browsers.push(browser)
    report.browserVersion = browser.version()
    const routes: { route: GuardRoute; browser: Browser }[] = [{ route: contentRoute, browser }]
    if (name === 'chromium') {
      // Chromium keeps a frame of another site in a process of its own. With site isolation off, every frame stays in the page's.
      const inProcess = await chromium.launch({ args: ['--disable-site-isolation-trials', '--disable-features=IsolateOrigins,site-per-process'] })
      browsers.push(inProcess)
      routes.push({ route: cdpRoute('cdp'), browser }, { route: cdpRoute('cdp-in-process'), browser: inProcess })
    }
    routes.push({ route: initRoute(), browser })
    for (const { route, browser: routeBrowser } of routes) {
      report.cases.push(...(await runCases({ browser: routeBrowser, route, site: context.site, canary })))
    }
  } catch (error) {
    report.failure = error instanceof Error ? error.message.split('\n')[0] ?? error.message : String(error)
  } finally {
    await Promise.all(browsers.map((browser) => browser.close().catch(() => undefined)))
  }
  report.secretLogs = await measureSecretLogs(name, secret)
  return report
}

const version = await playwrightVersion()
await registerContentEngine()
const site = await startSite()
await mkdir(new URL('../results/', import.meta.url), { recursive: true })
try {
  for (const name of engineNames(process.argv.slice(2))) {
    const report = await probeEngine(name, { site, version })
    const text = summary(report)
    process.stdout.write(`${text}\n`)
    await writeFile(new URL(`../results/${report.system}-${name}.json`, import.meta.url), `${JSON.stringify(report, null, 2)}\n`)
    await writeFile(new URL(`../results/${report.system}-${name}.md`, import.meta.url), `${text}\n`)
    const stepSummary = process.env['GITHUB_STEP_SUMMARY']
    if (stepSummary !== undefined) await appendFile(stepSummary, `${text}\n`)
  }
} finally {
  await site.close()
}

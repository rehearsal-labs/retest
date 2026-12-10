import type { PlaywrightLaunch } from '../driver/choice.ts'
import type { OwnedBrowser, OwnedPage } from '../driver/contract.ts'
import type { Control } from '../driver/playwright/tree.ts'
import type { LayoutLook } from '../protocol/layout.ts'
import type { Reporter } from '../reporters/reporter.ts'
import type { Watch } from './mutants.ts'
import type { PageAudit, ScoreResult } from './score.ts'
import type { VerifyOptions } from './verify.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sanitizeText, sanitizeUrl } from '../diagnostics/sanitize.ts'
import { errorMessage } from '../protocol/failures.ts'
import { crossesEdge, describeWidth, layoutLimits, scrollsSideways, wordsCutOff } from '../protocol/layout.ts'
import { locatorCheck } from '../protocol/locator-checks.ts'
import { defaultTimeouts } from '../protocol/timeouts.ts'
import { printable } from '../reporters/format.ts'
import { mutationKey } from './mutants.ts'
import { controlRoles, scorePage, scoreSuite } from './score.ts'
import { verifyWith } from './verify.ts'

// Counts what `retest score` grades (score.ts) on one page it opens, or on the pages a suite's tests end on: its controls
// as a look reads them, the layout checks' measures of them, toBeLoaded on each image, and what its code threw, logged
// and got a 5xx answer for as it loaded or as the test ran.

/** How a page is scored: how to start a browser and which one, the score `--min-score` asks for, and what stops it. */
export type ScoreUrlOptions = {
  readonly launch: (options: PlaywrightLaunch, timeoutMs: number) => Promise<OwnedBrowser>
  readonly program: Pick<PlaywrightLaunch, 'engine'> & { readonly executablePath?: string }
  readonly minScore?: number
  readonly signal: AbortSignal
}

// How long a loaded page may take to go quiet, so what it asks for as it starts is heard.
const settleMs = 2_000

// Page text and addresses as a score prints them: redacted, each address cut to its origin and path, and control
// characters escaped. Text is cleaned whole before it is cut, so no token is cut short of looking like one.
type Clean = { readonly text: (words: string) => string; readonly address: (url: string) => string }
const cleaning = (redact: (words: string) => string = (words) => words): Clean => ({ text: (words) => printable(sanitizeText(redact(words))), address: (url) => printable(sanitizeUrl(redact(url))) })

/** Scores the page at `url` in a headless browser of its own, with the address it scored after any redirect, or says why it could not. */
export async function scoreUrl(url: string, options: ScoreUrlOptions): Promise<{ readonly ok: true; readonly result: ScoreResult; readonly url: string } | { readonly ok: false; readonly message: string }> {
  const folder = await mkdtemp(join(tmpdir(), 'retest-score-'))
  try {
    const browser = await options.launch({ ...options.program, headless: true, logFile: join(folder, 'browser.log') }, defaultTimeouts.setup)
    try {
      const measured = await measure(await browser.newPage({}, defaultTimeouts.setup), url, options.signal)
      return measured.ok ? { ok: true, result: scorePage(measured.audit, options.minScore), url: measured.audit.url } : { ok: false, message: cleaning().text(measured.message) }
    } finally {
      await browser.close(defaultTimeouts.cleanup)
    }
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
}

/**
 * Scores test files: verify runs them with `reporters`, and the page each test ends on is graded as its body left it,
 * with what the page threw, logged and got a 5xx answer for while the test ran, once for each origin and path, and only
 * for a test that passed on a page whose driver reads its controls. Says why when a page could not be graded.
 */
export async function scoreFiles(options: VerifyOptions, reporters: readonly Reporter[], minScore?: number): Promise<{ readonly ok: true; readonly result: ScoreResult } | { readonly ok: false; readonly message: string }> {
  const audits = new Map<string, { readonly test: string; readonly audit: PageAudit }>()
  const failures: string[] = []
  let redact = (words: string): string => words
  const watch: Watch = async (pages, given) => {
    redact = given
    const clean = cleaning(given)
    const heard: { readonly page: ControlsPage; readonly heard: Heard }[] = []
    try {
      for (const page of pages.filter(readsControls)) heard.push({ page, heard: await hear(page, clean) })
    } catch (error) {
      failures.push(clean.text(errorMessage(error)))
    }
    return async (test, passed) => {
      for (const each of heard) {
        const url = URL.parse(each.page.address ?? '')
        const key = url === null ? '' : `${url.origin}${url.pathname}`
        try {
          if (passed && url !== null && !audits.has(key)) audits.set(key, { test, audit: await auditOf(each.page, clean, each.heard.lines, options.signal) })
        } catch (error) {
          failures.push(clean.text(errorMessage(error)))
        } finally {
          each.heard.stop()
        }
      }
    }
  }
  const verified = await verifyWith(options, reporters, watch)
  const [failure] = failures
  if (failure !== undefined) return { ok: false, message: failure }
  const passed = new Set(verified.tests.filter(({ baseline }) => baseline === 'passed' || baseline === 'warned').map(({ testId, variant }) => mutationKey(testId, variant)))
  const result = scoreSuite(verified.tests, [...audits.values()].filter(({ test }) => passed.has(test)).map(({ audit }) => audit), minScore, options.playwright === true)
  // Once every secret of the run is known, the text is redacted again.
  return { ok: true, result: { ...result, parts: result.parts.map((part) => ({ ...part, facts: redact(part.facts) })), fixes: result.fixes.map((fix) => ({ ...fix, where: redact(fix.where), what: redact(fix.what) })) } }
}

// A page whose driver reads its controls: the Playwright driver's, a browser's or an Electron window's.
type ControlsPage = OwnedPage & { readControls(roles: ReadonlySet<string>, timeoutMs: number, signal?: AbortSignal): Promise<Control[]> }
const readsControls = (page: OwnedPage): page is ControlsPage => 'readControls' in page && typeof page.readControls === 'function'

async function measure(page: OwnedPage, url: string, signal: AbortSignal): Promise<{ readonly ok: true; readonly audit: PageAudit } | { readonly ok: false; readonly message: string }> {
  if (!readsControls(page)) return { ok: false, message: "This browser's driver reads no controls of a page." }
  const clean = cleaning()
  const heard = await hear(page, clean)
  try {
    const opened = await page.execute({ kind: 'goto', url }, defaultTimeouts.navigation, signal)
    if (!opened.ok) return { ok: false, message: opened.failure.message }
    await page.executeAdded?.({ kind: 'observeLoadState', state: 'networkidle' }, settleMs, signal)
    const status = heard.status()
    if (status !== undefined && status >= 400) return { ok: false, message: `The page answered ${status}, so there is no page to grade.` }
    // A document with no body, or one with no text and no control in it, has nothing to grade.
    const body = await page.execute({ kind: 'observe', locator: { by: 'css', selector: 'body' }, facts: { empty: true } }, defaultTimeouts.action, signal)
    if (!body.ok || body.kind !== 'observe') throw new Error(body.ok ? 'The page answered a look at its body with another kind of answer.' : body.failure.message)
    if (body.observation.count === 0) return { ok: false, message: 'The page has no body, so there is no page to grade.' }
    const audit = await auditOf(page, clean, heard.lines, signal)
    if (body.observation.facts?.empty === true && audit.controls.length === 0) return { ok: false, message: 'The page has no text and no control, so there is no page to grade.' }
    return { ok: true, audit }
  } catch (error) {
    return { ok: false, message: errorMessage(error) }
  } finally {
    heard.stop()
  }
}

// What a page's code threw and logged, and each 5xx answer the network gave it, while it is heard, and the status of
// its main frame's document after any redirect. A test's own route that answered is not the network.
type Heard = { readonly lines: Pick<PageAudit, 'uncaught' | 'console' | 'serverErrors'>; readonly status: () => number | undefined; readonly stop: () => void }

async function hear(page: OwnedPage, clean: Clean): Promise<Heard> {
  const lines = { uncaught: [] as string[], console: [] as string[], serverErrors: [] as string[] }
  const requests = new Map<string, string>()
  const document: { key?: string; status?: number } = {}
  const collection = await page.collectDiagnostics?.({
    observe: (seen) => {
      if (seen.kind === 'runtime_error') lines.uncaught.push(firstLine(clean.text(seen.message)))
      else if (seen.kind === 'console' && seen.level === 'error' && (seen.origin === 'page' || seen.origin === 'worker')) lines.console.push(firstLine(clean.text(seen.text)))
      else if (seen.kind === 'request') requests.set(seen.key, `${seen.method} ${clean.address(seen.url)}`)
      if (seen.kind === 'request' && seen.resourceType === 'Document' && seen.frame === 'main') document.key = seen.key
      if (seen.kind === 'response' && seen.key === document.key) document.status = seen.status
      if (seen.kind === 'response' && seen.status >= 500 && seen.route === undefined) lines.serverErrors.push(`${requests.get(seen.key) ?? 'a request'} answered ${seen.status}`)
    },
    unreadable: () => undefined,
    lost: () => undefined,
  }, defaultTimeouts.setup)
  return { lines, status: () => document.status, stop: () => collection?.stop() }
}

// The page as it stands: its controls, the layout checks on them and its images, with what it was heard to say.
async function auditOf(page: ControlsPage, clean: Clean, heard: Heard['lines'], signal: AbortSignal): Promise<PageAudit> {
  const controls = (await page.readControls(new Set(controlRoles), defaultTimeouts.action, signal)).map((control) => ({ ...control, name: clean.text(control.name), tag: clean.text(control.tag), ...(control.place === undefined ? {} : { place: clean.text(control.place) }) }))
  const [first, ...rest] = controlRoles
  const look = await page.execute({ kind: 'observeLayout', locator: { by: 'role', role: first }, also: rest.map((role) => ({ by: 'role', role })), every: true, words: true }, defaultTimeouts.action, signal)
  if (!look.ok || look.kind !== 'observeLayout') throw new Error(look.ok ? 'The page answered a layout look with another kind of answer.' : look.failure.message)
  const shown = look.page?.url ?? page.address ?? ''
  return { url: clean.address(shown), controls, ...layoutOf(look.observation), broken: await brokenImages(page, shown, clean, signal), ...heard }
}

// The rules of toScrollHorizontally on the page, and of toOverflowViewport and toHaveClippedText on each shown control.
function layoutOf(look: LayoutLook): Pick<PageAudit, 'width' | 'sideways' | 'pastEdge' | 'clipped'> {
  const shown = look.targets.flatMap((target, index) => (target.elements ?? []).filter((element) => element.shown).map((element) => ({ element, role: controlRoles[index] ?? 'control' })))
  return {
    width: describeWidth(look),
    ...(scrollsSideways(look) ? { sideways: Math.round(look.documentWidth) } : {}),
    pastEdge: shown.filter(({ element }) => crossesEdge(element, look.edge)).map(({ role }) => role),
    clipped: shown.filter(({ element }) => typeof element.cut === 'number' && wordsCutOff(element.cut)).map(({ role }) => role),
  }
}

// Each of the first images a person could see that `.not.toBeLoaded()` passes on: broken, or with no address. A lazy one
// off screen is not, nor a hidden one. An image whose address is not its src, as in a srcset or a <picture>, says so.
async function brokenImages(page: OwnedPage, base: string, clean: Clean, signal: AbortSignal): Promise<string[]> {
  const notLoaded = locatorCheck({ matcher: 'toBeLoaded', not: true })
  const all = await page.execute({ kind: 'observe', locator: { by: 'css', selector: 'img' } }, defaultTimeouts.action, signal)
  if (!all.ok || all.kind !== 'observe') throw new Error(`Retest could not read the page's images: ${all.ok ? 'the page answered another kind of look' : all.failure.message}`)
  const broken: string[] = []
  for (let pick = 0; pick < Math.min(all.observation.count, layoutLimits.eachMost); pick++) {
    const read = await page.execute({ kind: 'observe', locator: { by: 'css', selector: 'img', pick }, facts: { image: true, attribute: 'src' } }, defaultTimeouts.action, signal)
    if (!read.ok || read.kind !== 'observe' || read.observation.visible !== true || !notLoaded.passes(read.observation)) continue
    const source = read.observation.facts?.attribute ?? ''
    const asked = read.observation.facts?.image?.kind === 'image' && read.observation.facts.image.asked
    broken.push(source !== '' ? clean.address(URL.parse(source, base)?.href ?? source) : asked ? 'an image from a srcset or a <picture>' : 'an image with no address')
  }
  return broken
}

const firstLine = (words: string): string => (words.split('\n')[0] ?? '').slice(0, 200)

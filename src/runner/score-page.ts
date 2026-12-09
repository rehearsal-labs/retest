import type { PlaywrightLaunch } from '../driver/choice.ts'
import type { OwnedBrowser, OwnedPage } from '../driver/contract.ts'
import type { Control } from '../driver/playwright/tree.ts'
import type { LayoutLook } from '../protocol/layout.ts'
import type { LocatorRecipe } from '../protocol/locator.ts'
import type { PageAudit, ScoreResult } from './score.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sanitizeText, sanitizeUrl } from '../diagnostics/sanitize.ts'
import { errorMessage } from '../protocol/failures.ts'
import { crossesEdge, layoutLimits, scrollsSideways, wordsCutOff } from '../protocol/layout.ts'
import { locatorCheck } from '../protocol/locator-checks.ts'
import { defaultTimeouts } from '../protocol/timeouts.ts'
import { printable } from '../reporters/format.ts'
import { Redactor } from './redactor.ts'
import { controlRoles, scorePage } from './score.ts'

// Opens one page and counts what `retest score` grades (score.ts): its controls as a look reads them, the layout checks'
// measures of them, toBeLoaded on each image, and what its code threw, logged and got a 5xx answer for as it loaded.

/** How a page is scored: how to start a browser and which one, the score `--min-score` asks for, and what stops it. */
export type ScoreUrlOptions = {
  readonly launch: (options: PlaywrightLaunch, timeoutMs: number) => Promise<OwnedBrowser>
  readonly program: Pick<PlaywrightLaunch, 'engine'> & { readonly executablePath?: string }
  readonly minScore?: number
  readonly signal: AbortSignal
}

// How long a loaded page may take to go quiet, so what it asks for as it starts is heard.
const settleMs = 2_000

/** Scores the page at `url` in a headless browser of its own, with every text redacted, or says why it did not open. */
export async function scoreUrl(url: string, options: ScoreUrlOptions): Promise<{ readonly ok: true; readonly result: ScoreResult } | { readonly ok: false; readonly message: string }> {
  const folder = await mkdtemp(join(tmpdir(), 'retest-score-'))
  const redactor = new Redactor()
  const clean = (text: string): string => printable(redactor.redact(sanitizeText(text)))
  try {
    const browser = await options.launch({ ...options.program, headless: true, logFile: join(folder, 'browser.log') }, defaultTimeouts.setup)
    try {
      const measured = await measure(await browser.newPage({}, defaultTimeouts.setup), url, options.signal)
      if (!measured.ok) return { ok: false, message: clean(measured.message) }
      const result = scorePage(measured.audit, options.minScore)
      return { ok: true, result: { ...result, parts: result.parts.map((part) => ({ ...part, facts: clean(part.facts) })), fixes: result.fixes.map((fix) => ({ ...fix, where: clean(fix.where), what: clean(fix.what) })) } }
    } finally {
      await browser.close(defaultTimeouts.cleanup)
    }
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
}

// A page whose driver reads its controls: the Playwright driver's.
const readsControls = (page: OwnedPage): page is OwnedPage & { readControls(roles: ReadonlySet<string>, timeoutMs: number): Promise<Control[]> } => 'readControls' in page && typeof page.readControls === 'function'

async function measure(page: OwnedPage, url: string, signal: AbortSignal): Promise<{ readonly ok: true; readonly audit: PageAudit } | { readonly ok: false; readonly message: string }> {
  if (!readsControls(page)) return { ok: false, message: "This browser's driver reads no controls of a page." }
  const heard = { uncaught: [] as string[], console: [] as string[], serverErrors: [] as string[] }
  const requests = new Map<string, string>()
  const collection = await page.collectDiagnostics?.({
    observe: (seen) => {
      if (seen.kind === 'runtime_error') heard.uncaught.push(firstLine(seen.message))
      else if (seen.kind === 'console' && seen.level === 'error' && (seen.origin === 'page' || seen.origin === 'worker')) heard.console.push(firstLine(seen.text))
      else if (seen.kind === 'request') requests.set(seen.key, `${seen.method} ${sanitizeUrl(seen.url).replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, '') || '/'}`)
      else if (seen.kind === 'response' && seen.status >= 500) heard.serverErrors.push(`${requests.get(seen.key) ?? 'a request'} answered ${seen.status}`)
    },
    unreadable: () => undefined,
    lost: () => undefined,
  }, defaultTimeouts.setup)
  try {
    const opened = await page.execute({ kind: 'goto', url }, defaultTimeouts.navigation, signal)
    if (!opened.ok) return { ok: false, message: opened.failure.message }
    await page.executeAdded?.({ kind: 'observeLoadState', state: 'networkidle' }, settleMs, signal)
    const controls = await page.readControls(new Set(controlRoles), defaultTimeouts.action)
    const [locator, ...also] = controlRoles.map((role): LocatorRecipe => ({ by: 'role', role }))
    const look = await page.execute({ kind: 'observeLayout', ...(locator === undefined ? {} : { locator }), also, every: true, words: true }, defaultTimeouts.action, signal)
    if (!look.ok || look.kind !== 'observeLayout') return { ok: false, message: look.ok ? 'The page answered a layout look with another kind of answer.' : look.failure.message }
    const address = (await page.readPage([], defaultTimeouts.action)).url ?? url
    return { ok: true, audit: { url: sanitizeUrl(address), controls, ...layoutOf(look.observation), broken: await brokenImages(page, address, signal), ...heard } }
  } catch (error) {
    return { ok: false, message: errorMessage(error) }
  } finally {
    collection?.stop()
  }
}

// The rules of toScrollHorizontally on the page, and of toOverflowViewport and toHaveClippedText on each shown control.
function layoutOf(look: LayoutLook): Pick<PageAudit, 'width' | 'sideways' | 'pastEdge' | 'clipped'> {
  const shown = look.targets.flatMap((target, index) => (target.elements ?? []).filter((element) => element.shown).map((element) => ({ element, role: controlRoles[index] ?? 'control' })))
  return {
    width: look.viewport.width,
    ...(scrollsSideways(look) ? { sideways: Math.round(look.documentWidth) } : {}),
    pastEdge: shown.filter(({ element }) => crossesEdge(element, look.edge)).map(({ role }) => role),
    clipped: shown.filter(({ element }) => typeof element.cut === 'number' && wordsCutOff(element.cut)).map(({ role }) => role),
  }
}

// Each of the first images that `.not.toBeLoaded()` passes on: broken, or with no address. A lazy one off screen is not.
async function brokenImages(page: OwnedPage, base: string, signal: AbortSignal): Promise<string[]> {
  const notLoaded = locatorCheck({ matcher: 'toBeLoaded', not: true })
  const all = await page.execute({ kind: 'observe', locator: { by: 'css', selector: 'img' } }, defaultTimeouts.action, signal)
  const broken: string[] = []
  for (let pick = 0; pick < (all.ok && all.kind === 'observe' ? Math.min(all.observation.count, layoutLimits.eachMost) : 0); pick++) {
    const read = await page.execute({ kind: 'observe', locator: { by: 'css', selector: 'img', pick }, facts: { image: true, attribute: 'src' } }, defaultTimeouts.action, signal)
    if (!read.ok || read.kind !== 'observe' || !notLoaded.passes(read.observation)) continue
    const source = read.observation.facts?.attribute ?? ''
    broken.push(source === '' ? 'an image with no address' : sanitizeUrl(URL.parse(source, base)?.href ?? source))
  }
  return broken
}

const firstLine = (text: string): string => (text.split('\n')[0] ?? '').slice(0, 200)

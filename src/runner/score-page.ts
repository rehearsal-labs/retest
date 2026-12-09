import type { PlaywrightLaunch } from '../driver/choice.ts'
import type { OwnedBrowser, OwnedPage } from '../driver/contract.ts'
import type { Control } from '../driver/playwright/tree.ts'
import type { LayoutLook } from '../protocol/layout.ts'
import type { PageAudit, ScoreResult } from './score.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sanitizeText, sanitizeUrl } from '../diagnostics/sanitize.ts'
import { errorMessage } from '../protocol/failures.ts'
import { crossesEdge, describeWidth, layoutLimits, scrollsSideways, wordsCutOff } from '../protocol/layout.ts'
import { locatorCheck } from '../protocol/locator-checks.ts'
import { defaultTimeouts } from '../protocol/timeouts.ts'
import { printable } from '../reporters/format.ts'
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

// Page text and addresses as a score prints them: each address cut to its origin and path, and control characters
// escaped. Text is cleaned whole before it is cut, so no token is cut short of looking like one.
const text = (words: string): string => printable(sanitizeText(words))
const address = (url: string): string => printable(sanitizeUrl(url))

/** Scores the page at `url` in a headless browser of its own, with the address it scored after any redirect, or says why it could not. */
export async function scoreUrl(url: string, options: ScoreUrlOptions): Promise<{ readonly ok: true; readonly result: ScoreResult; readonly url: string } | { readonly ok: false; readonly message: string }> {
  const folder = await mkdtemp(join(tmpdir(), 'retest-score-'))
  try {
    const browser = await options.launch({ ...options.program, headless: true, logFile: join(folder, 'browser.log') }, defaultTimeouts.setup)
    try {
      const measured = await measure(await browser.newPage({}, defaultTimeouts.setup), url, options.signal)
      return measured.ok ? { ok: true, result: scorePage(measured.audit, options.minScore), url: measured.audit.url } : { ok: false, message: text(measured.message) }
    } finally {
      await browser.close(defaultTimeouts.cleanup)
    }
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
}

// A page whose driver reads its controls: the Playwright driver's.
type ControlsPage = OwnedPage & { readControls(roles: ReadonlySet<string>, timeoutMs: number, signal?: AbortSignal): Promise<Control[]> }
const readsControls = (page: OwnedPage): page is ControlsPage => 'readControls' in page && typeof page.readControls === 'function'

async function measure(page: OwnedPage, url: string, signal: AbortSignal): Promise<{ readonly ok: true; readonly audit: PageAudit } | { readonly ok: false; readonly message: string }> {
  if (!readsControls(page)) return { ok: false, message: "This browser's driver reads no controls of a page." }
  const heard = { uncaught: [] as string[], console: [] as string[], serverErrors: [] as string[] }
  const requests = new Map<string, string>()
  // The main frame's document, and the status it was answered with, after any redirect.
  const document: { key?: string; status?: number } = {}
  const collection = await page.collectDiagnostics?.({
    observe: (seen) => {
      if (seen.kind === 'runtime_error') heard.uncaught.push(firstLine(text(seen.message)))
      else if (seen.kind === 'console' && seen.level === 'error' && (seen.origin === 'page' || seen.origin === 'worker')) heard.console.push(firstLine(text(seen.text)))
      else if (seen.kind === 'request') requests.set(seen.key, `${seen.method} ${address(seen.url)}`)
      if (seen.kind === 'request' && seen.resourceType === 'Document' && seen.frame === 'main') document.key = seen.key
      if (seen.kind === 'response' && seen.key === document.key) document.status = seen.status
      if (seen.kind === 'response' && seen.status >= 500) heard.serverErrors.push(`${requests.get(seen.key) ?? 'a request'} answered ${seen.status}`)
    },
    unreadable: () => undefined,
    lost: () => undefined,
  }, defaultTimeouts.setup)
  try {
    const opened = await page.execute({ kind: 'goto', url }, defaultTimeouts.navigation, signal)
    if (!opened.ok) return { ok: false, message: opened.failure.message }
    await page.executeAdded?.({ kind: 'observeLoadState', state: 'networkidle' }, settleMs, signal)
    if (document.status !== undefined && document.status >= 400) return { ok: false, message: `The page answered ${document.status}, so there is no page to grade.` }
    const controls = (await page.readControls(new Set(controlRoles), defaultTimeouts.action, signal)).map((control) => ({ ...control, name: text(control.name), tag: text(control.tag), ...(control.place === undefined ? {} : { place: text(control.place) }) }))
    const [first, ...rest] = controlRoles
    const look = await page.execute({ kind: 'observeLayout', locator: { by: 'role', role: first }, also: rest.map((role) => ({ by: 'role', role })), every: true, words: true }, defaultTimeouts.action, signal)
    if (!look.ok || look.kind !== 'observeLayout') return { ok: false, message: look.ok ? 'The page answered a layout look with another kind of answer.' : look.failure.message }
    const shown = look.page?.url ?? url
    return { ok: true, audit: { url: address(shown), controls, ...layoutOf(look.observation), broken: await brokenImages(page, shown, signal), ...heard } }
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
    width: describeWidth(look),
    ...(scrollsSideways(look) ? { sideways: Math.round(look.documentWidth) } : {}),
    pastEdge: shown.filter(({ element }) => crossesEdge(element, look.edge)).map(({ role }) => role),
    clipped: shown.filter(({ element }) => typeof element.cut === 'number' && wordsCutOff(element.cut)).map(({ role }) => role),
  }
}

// Each of the first images a person could see that `.not.toBeLoaded()` passes on: broken, or with no address. A lazy one
// off screen is not, nor a hidden one. An image whose address is not its src, as in a srcset or a <picture>, says so.
async function brokenImages(page: OwnedPage, base: string, signal: AbortSignal): Promise<string[]> {
  const notLoaded = locatorCheck({ matcher: 'toBeLoaded', not: true })
  const all = await page.execute({ kind: 'observe', locator: { by: 'css', selector: 'img' } }, defaultTimeouts.action, signal)
  if (!all.ok || all.kind !== 'observe') throw new Error(`Retest could not read the page's images: ${all.ok ? 'the page answered another kind of look' : all.failure.message}`)
  const broken: string[] = []
  for (let pick = 0; pick < Math.min(all.observation.count, layoutLimits.eachMost); pick++) {
    const read = await page.execute({ kind: 'observe', locator: { by: 'css', selector: 'img', pick }, facts: { image: true, attribute: 'src' } }, defaultTimeouts.action, signal)
    if (!read.ok || read.kind !== 'observe' || read.observation.visible !== true || !notLoaded.passes(read.observation)) continue
    const source = read.observation.facts?.attribute ?? ''
    const asked = read.observation.facts?.image?.kind === 'image' && read.observation.facts.image.asked
    broken.push(source !== '' ? address(URL.parse(source, base)?.href ?? source) : asked ? 'an image from a srcset or a <picture>' : 'an image with no address')
  }
  return broken
}

const firstLine = (words: string): string => (words.split('\n')[0] ?? '').slice(0, 200)

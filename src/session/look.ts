import type { OwnedPage } from '../driver/contract.ts'
import type { PageTree, TreeNode, TreeReading, TreeRequest } from '../driver/playwright/tree.ts'
import type { Failure } from '../protocol/failures.ts'
import type { LocatorRecipe } from '../protocol/locator.ts'
import type { Redactor } from '../runner/redactor.ts'

/** What a door hides a screen's text with: every value its holder knows, what a run kept learned among them. */
export type Hiding = Pick<Redactor, 'redact' | 'redactFailure'>
import type { ScreenWatch, WatchedRecords } from './screen-watch.ts'
import type { CallAnswer, KeptFrom, LookAnswer, LookArgs, LookTree, TreeLine } from './wire.ts'
import { sanitizeUrl } from '../diagnostics/sanitize.ts'
import { ariaRoles } from '../protocol/aria-role.ts'
import { withTestIdAttribute } from '../protocol/locator.ts'
import { printable } from '../reporters/format.ts'
import { recordCut } from '../runner/redactor.ts'
import { cut } from './answer-text.ts'
import { refusal } from './wire.ts'

// The look: one read of a session's open screen, for the door. The page's address and title, the page as a short
// tree of roles and names when its driver can give one, the dialogs Retest answered and the page's console errors and
// failed requests since the last look. It sends no input. The tree is the Playwright driver's (`readTree` in
// src/driver/playwright/tree.ts); a page whose driver reads none, as a stand-in browser of Retest's own tests, gets
// the look's records and the reason. Every text is redacted with every value the session knows as a secret.

/** The most elements of the page a look lists. */
export const treeLimit = 60

// The most lines a look lists of text and rows and the test ids under them, and the characters it shows of each.
const textLimit = 40
const textWidth = 120

/**
 * A session's screen as a look reads it: its id and app, its page, the redactor that knows every value it may type,
 * the budget a read of the page takes, the watch on its page, the run that kept it when a run did, and whether it was
 * looked at before.
 */
export type LookScreen = {
  readonly id: string
  readonly app: string
  readonly page: OwnedPage
  readonly redactor: Hiding
  readonly readWithinMs: number
  readonly watch: ScreenWatch
  readonly kept?: KeptFrom
  readonly looked: boolean
  /** The attribute a part named by its test id reads: the config's, when it names one other than data-testid (C-004). */
  readonly testIdAttribute?: string
}

/** Why a page has no tree, by the driver it runs on. */
export const noTreeReason = "This page's driver reads no tree of the page."

// A page whose driver reads its tree: the Playwright driver's.
type TreePage = OwnedPage & { readTree(request: TreeRequest, timeoutMs: number, signal?: AbortSignal): Promise<TreeReading> }

function hasTree(page: OwnedPage): page is TreePage {
  return 'readTree' in page && typeof page.readTree === 'function'
}

/**
 * Reads a session's screen once. A part `in` names that cannot be read, or a page that is gone, is the call's
 * failure; a tree its driver cannot give is said in the answer.
 *
 * @example await lookAt(screen, { in: 'region "Cookies"' }, signal)
 */
export async function lookAt(screen: LookScreen, args: LookArgs, signal: AbortSignal | undefined): Promise<CallAnswer> {
  const part = args.in === undefined ? undefined : readPart(args.in)
  if (part !== undefined && !part.ok) return { ok: false, failure: screen.redactor.redactFailure(part.failure) }
  // C-004: a part named by its test id reads the attribute the screen's config names, as the screen's lines do.
  const within = part === undefined || screen.testIdAttribute === undefined ? part?.recipe : withTestIdAttribute(part.recipe, screen.testIdAttribute)
  const redact = (text: string): string => printable(screen.redactor.redact(text))
  const read = await screen.page.execute({ kind: 'observePage' }, screen.readWithinMs, signal)
  if (!read.ok) return { ok: false, failure: screen.redactor.redactFailure(read.failure) }
  if (read.kind !== 'observePage') return { ok: false, failure: refusal('test_error', 'The page answered a look at the page with another kind of answer.', 'bad-answer') }
  const { url, title } = read.observation
  const tree = await treeOf(screen, within, signal)
  if (!tree.ok) return { ok: false, failure: screen.redactor.redactFailure(tree.failure) }
  const records = cleaned(screen.watch.take(), redact)
  const answer: LookAnswer = {
    session: screen.id,
    app: screen.app,
    ...(screen.kept === undefined ? {} : { kept: screen.kept }),
    address: url === null || url === '' ? null : redact(sanitizeUrl(url)),
    title: title === null || title === '' ? null : redact(title),
    ...(args.in === undefined ? {} : { within: redact(args.in) }),
    tree: cutTexts(redactTree(tree.tree, redact), (text) => cut(text, textWidth)),
    dialogs: [...records.dialogs],
    console: records.console,
    network: records.network,
    since: screen.looked ? 'look' : screen.kept === undefined ? 'opened' : 'kept',
  }
  return { ok: true, answer }
}

// The watch's records were cleaned as they came; they are cleaned again as they are handed out, so a value learned since is
// hidden too.
function cleaned({ dialogs, console: logged, network }: WatchedRecords, redact: (text: string) => string): WatchedRecords {
  return {
    dialogs: dialogs.map(redact),
    console: logged.state === 'captured' ? { ...logged, errors: logged.errors.map(({ text, place }) => ({ text: redact(text), ...(place === undefined ? {} : { place: redact(place) }) })) } : { ...logged, reason: redact(logged.reason) },
    network: network.state === 'captured' ? { ...network, failed: network.failed.map(({ failed, ...request }) => ({ ...request, path: redact(request.path), ...(failed === undefined ? {} : { failed: redact(failed) }) })) } : { ...network, reason: redact(network.reason) },
  }
}

// The tree of the page, or of the part `recipe` names; on a page whose driver reads none, why. A part that matches
// nothing or several elements is the look's failure, since the look was asked about it.
async function treeOf(screen: LookScreen, recipe: LocatorRecipe | undefined, signal: AbortSignal | undefined): Promise<{ readonly ok: true; readonly tree: LookTree } | { readonly ok: false; readonly failure: Failure }> {
  const { page } = screen
  if (!hasTree(page)) return { ok: true, tree: { state: 'not-read', reason: noTreeReason } }
  const read = await page.readTree({ ...(recipe === undefined ? {} : { within: recipe }), limit: treeLimit, texts: textLimit, ...(screen.testIdAttribute === undefined ? {} : { testIdAttribute: screen.testIdAttribute }) }, screen.readWithinMs, signal)
  if (read.ok) return { ok: true, tree: treeLines(read.tree) }
  if (recipe !== undefined && (read.failure.class === 'not_found' || read.failure.class === 'ambiguous' || read.failure.class === 'usage')) return read
  if (read.failure.class === 'session_lost' || read.failure.class === 'interrupted') return read
  return { ok: true, tree: { state: 'not-read', reason: read.failure.message } }
}

/**
 * The whole page's tree, as a look reads it, with every text redacted, or why it was not read. Never throws. A text is
 * cut after redaction to its first 200 characters and the cut mark, whose end `Redactor.redactCut` hides later.
 *
 * @example await pageTree(page, (text) => redactor.redact(text), 1000) // { state: 'read', lines: [...], left: 0 }
 */
export async function pageTree(page: OwnedPage, redact: (text: string) => string, timeoutMs: number, testIdAttribute?: string): Promise<LookTree> {
  if (!hasTree(page)) return { state: 'not-read', reason: noTreeReason }
  const read = await page.readTree({ limit: treeLimit, texts: textLimit, ...(testIdAttribute === undefined ? {} : { testIdAttribute }) }, timeoutMs)
  const tree = redactTree(read.ok ? treeLines(read.tree) : { state: 'not-read', reason: read.failure.message }, redact)
  return cutTexts(tree, (text) => cut(text, recordCut + 1))
}

function treeLines(tree: PageTree): LookTree {
  return { state: 'read', lines: tree.nodes.map(lineOf), left: tree.left }
}

function lineOf(node: TreeNode): TreeLine {
  return {
    role: node.role,
    name: node.name,
    depth: node.depth,
    ...(node.value === undefined ? {} : { value: node.value }),
    states: [...node.states],
  }
}

/** A tree with every text passed through `redact`; the text lines under a text or a row it changed keep only their states. */
export function redactTree(tree: LookTree, redact: (text: string) => string): LookTree {
  if (tree.state === 'not-read') return { state: 'not-read', reason: redact(tree.reason) }
  let changed = Infinity
  const lines = tree.lines.map(({ value, ...line }) => {
    if (line.depth <= changed) changed = Infinity
    if (line.depth > changed && line.role === 'text') return { ...line, name: '', states: line.states.map(redact) }
    const hidden = { ...line, name: redact(line.name), states: line.states.map(redact), ...(value === undefined ? {} : { value: redact(value) }) }
    if ((line.role === 'text' || line.role === 'row') && hidden.name !== line.name) changed = line.depth
    return hidden
  })
  return { ...tree, lines }
}

// A redacted tree with each text and row cut by `cutText`, after redaction, so no cut splits a known secret.
function cutTexts(tree: LookTree, cutText: (text: string) => string): LookTree {
  if (tree.state === 'not-read') return tree
  return { ...tree, lines: tree.lines.map((line) => (line.role === 'text' || line.role === 'row' ? { ...line, name: cutText(line.name) } : line)) }
}

// The kinds a part is named by, besides a role: as the short trace writes a locator.
const partKinds = ['testId', 'label', 'text', 'placeholder', 'css'] as const

/**
 * One part of the page as a look names it, read into a locator: a role and its name, as a line of the look writes them,
 * such as `region "Cookies"` or `navigation`; or `testId`, `label`, `text`, `placeholder` or `css` and a quoted text,
 * as the short trace writes a locator. A name is matched whole, as every Retest locator matches it (R9).
 *
 * @example readPart('region "Cookies"') // { ok: true, recipe: { by: 'role', role: 'region', name: 'Cookies' } }
 */
export function readPart(text: string): { readonly ok: true; readonly recipe: LocatorRecipe } | { readonly ok: false; readonly failure: Failure } {
  const match = /^\s*([A-Za-z]+)(?:\s+("(?:[^"\\]|\\.)*"))?\s*$/.exec(text)
  const kind = match?.[1]
  const quoted = match?.[2]
  const words = quoted === undefined ? undefined : readQuoted(quoted)
  if (kind === undefined || words === null) return { ok: false, failure: badPart(text) }
  const role = ariaRoles.find((each) => each === kind)
  if (role !== undefined) return { ok: true, recipe: words === undefined ? { by: 'role', role } : { by: 'role', role, name: words } }
  const named = partKinds.find((each) => each === kind)
  if (named === undefined || words === undefined) return { ok: false, failure: badPart(text) }
  switch (named) {
    case 'testId':
      return { ok: true, recipe: { by: 'testId', value: words } }
    case 'css':
      return { ok: true, recipe: { by: 'css', selector: words } }
    case 'label':
      return { ok: true, recipe: { by: 'label', text: words } }
    case 'text':
      return { ok: true, recipe: { by: 'text', text: words } }
    case 'placeholder':
      return { ok: true, recipe: { by: 'placeholder', text: words } }
  }
}

// A quoted text as JSON reads it, or null when it is not one.
function readQuoted(quoted: string): string | null {
  try {
    const value: unknown = JSON.parse(quoted)
    return typeof value === 'string' ? value : null
  } catch {
    return null
  }
}

function badPart(text: string): Failure {
  const message = `A look's part is named as a line of the look names it, such as region "Cookies", or as testId "notice"; ${JSON.stringify(text)} is not one.`
  return refusal('usage', message, 'bad-part')
}

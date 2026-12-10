import type { Control } from '../driver/playwright/tree.ts'
import type { AriaRole } from '../protocol/aria-role.ts'
import type { VerifyMutant, VerifyTest } from '../protocol/verify.ts'
import { formatLine } from '../protocol/location.ts'
import { listWords } from '../shared/list-words.ts'

// `retest score`: how testable a page is, or how honest a suite's tests are and how testable the pages they end on are,
// from 0 to 100, as a pure function of what score-page.ts counted and verify found, so every point traces to a counted
// fact and each lost point belongs to one fix line.

/** One part of a score: its points out of `max`, and the fact they come from. */
export type ScorePart = { id: 'naming' | 'unique' | 'layout' | 'runtime' | 'strict' | 'kill-rate'; points: number; max: number; facts: string }

/** A change that wins back `points`: where to make it, and what to change. */
type ScoreFix = { points: number; where: string; what: string }

export type ScoreResult = { mode: 'url' | 'suite'; score: number; parts: ScorePart[]; pages: number; fixes: ScoreFix[]; exitCode: 0 | 1 | 2 }

// What one page showed: the viewport's width in words and the document's width when it scrolls sideways, the roles of the controls past the right edge and
// of those with words cut off, each image that did not load, and a line for each error, console error and 5xx answer.
export type PageAudit = {
  readonly url: string
  readonly width: string
  readonly sideways?: number
  readonly controls: readonly Control[]
  readonly pastEdge: readonly string[]
  readonly clipped: readonly string[]
  readonly broken: readonly string[]
  readonly uncaught: readonly string[]
  readonly console: readonly string[]
  readonly serverErrors: readonly string[]
}

/** The roles a score counts as controls. */
export const controlRoles: readonly [AriaRole, ...AriaRole[]] = ['button', 'link', 'textbox', 'searchbox', 'combobox', 'checkbox', 'radio', 'switch', 'tab', 'menuitem']

// A problem a part found: where, what to change, and the share of the part's points it costs, from 0 to 1.
type Problem = { readonly share: number; readonly where: string; readonly what: string; readonly mergeKey?: string }
type Measured = { readonly id: ScorePart['id']; readonly max: number; readonly problems: readonly Problem[]; readonly facts: string }
type GradedFix = ScoreFix & { readonly mergeKey?: string }
type Graded = { readonly part: ScorePart; readonly fixes: readonly GradedFix[] }

/** One page's score, its five fix lines with the most points, and exit code 1 when it is below `minScore`. */
export function scorePage(audit: PageAudit, minScore?: number): ScoreResult {
  return scored('url', appParts([audit], 1), 1, minScore)
}

/**
 * A suite's score: how honest its tests are, from verify's result, and the four app parts measured on each page a
 * passing test ended on, averaged over the pages and worth 0.4 of their points in a page's score. With no page to grade,
 * as when every test ends on a phone or a Mac app, the two honesty parts alone make the 100, still 25 to 35.
 */
export function scoreSuite(tests: readonly VerifyTest[], pages: readonly PageAudit[], minScore?: number, playwright = false): ScoreResult {
  const graded = pages.length > 0
  return scored('suite', [strict(tests, graded ? 25 : 42, playwright), killRate(tests, graded ? 35 : 58, playwright), ...(graded ? appParts(pages, 0.4) : [])], pages.length, minScore)
}

function scored(mode: ScoreResult['mode'], measured: readonly Measured[], pages: number, minScore: number | undefined): ScoreResult {
  const graded = measured.map(grade)
  const score = sum(graded.map(({ part }) => part.points))
  const fixes = mergeFixes(graded.flatMap((each) => each.fixes)).toSorted((one, other) => other.points - one.points)
  return { mode, score, parts: graded.map(({ part }) => part), pages, fixes: mode === 'url' ? fixes.slice(0, 5) : fixes, exitCode: minScore !== undefined && score < minScore ? 1 : 0 }
}

// A test that failed its baseline loses points in both strict and kill-rate; combine them into one fix line.
function mergeFixes(fixes: readonly GradedFix[]): ScoreFix[] {
  const merged: ScoreFix[] = []
  const byKey = new Map<string, ScoreFix>()
  for (const { points, where, what, mergeKey } of fixes) {
    const existing = mergeKey === undefined ? undefined : byKey.get(mergeKey)
    if (existing !== undefined) {
      existing.points += points
      continue
    }
    const item: ScoreFix = { points, where, what }
    merged.push(item)
    if (mergeKey !== undefined) byKey.set(mergeKey, item)
  }
  return merged
}

function appParts(pages: readonly PageAudit[], scale: number): Measured[] {
  return [naming(pages, Math.round(35 * scale)), unique(pages, Math.round(25 * scale)), layout(pages, Math.round(20 * scale)), runtime(pages, Math.round(20 * scale))]
}

function naming(pages: readonly PageAudit[], max: number): Measured {
  const unnamed = pages.map(({ controls }) => controls.filter((control) => control.name.trim() === '' && control.testId === null))
  const byTestId = sum(pages.map(({ controls }) => controls.filter((control) => control.name.trim() === '' && control.testId !== null).length))
  const problems = pages.flatMap(({ url, controls }, page) => [...Map.groupBy(unnamed[page] ?? [], (control) => control.role)].map(([role, each]) => ({ share: each.length / controls.length / pages.length, where: url, what: `${counted(each.length, role)} ${each.length === 1 ? 'has' : 'have'} no name: ${listWords(each.slice(0, 3).map(({ tag }) => shortTag(tag)), 'and')}. Give ${each.length === 1 ? 'it' : 'each'} a name people can read or hear: its text, a label or an aria-label. A data-testid only helps a test find ${each.length === 1 ? 'it' : 'them'}.` })))
  const total = sum(pages.map(({ controls }) => controls.length))
  const note = byTestId === 0 ? '' : ` (${byTestId} by test id)`
  return { id: 'naming', max, problems, facts: total === 0 ? '0 controls' : `${total - sum(unnamed.map((each) => each.length))} of ${counted(total, 'control')} named${note}` }
}

function unique(pages: readonly PageAudit[], max: number): Measured {
  const named = pages.map(({ controls }) => controls.filter((control) => control.name.trim() !== ''))
  const shared = named.map((controls) => [...Map.groupBy(controls, (control) => `${control.role} ${JSON.stringify(control.name.trim())}`).values()].filter((each) => each.length > 1))
  const problems = pages.flatMap(({ url }, page) => (shared[page] ?? []).map((each) => ({ share: each.length / (named[page]?.length ?? 1) / pages.length, where: url, what: `${counted(each.length, each[0]?.role ?? 'control')} are named ${JSON.stringify(short(each[0]?.name.trim() ?? ''))}${places(each)}. Give each a name of its own, such as an aria-label that names its item.` })))
  const total = sum(named.map((each) => each.length))
  return { id: 'unique', max, problems, facts: total === 0 ? '0 named controls' : `${total - sum(shared.flat().map((each) => each.length))} of ${counted(total, 'named control')} unique` }
}

function layout(pages: readonly PageAudit[], max: number): Measured {
  const checks = pages.flatMap(({ url, width, sideways, pastEdge, clipped, broken }) => [
    sideways === undefined ? undefined : { fact: `scrolls sideways ${width}`, what: `The page is ${sideways} pixels wide, so it scrolls sideways ${width}. Find what runs past the right edge and let it wrap or shrink.` },
    pastEdge.length === 0 ? undefined : { fact: `${counted(pastEdge.length, 'control')} past the right edge`, what: `${roles(pastEdge)} ${pastEdge.length === 1 ? 'ends' : 'end'} past the right edge ${width}. Let ${pastEdge.length === 1 ? 'it' : 'them'} wrap or shrink to fit.` },
    clipped.length === 0 ? undefined : { fact: `${counted(clipped.length, 'control')} with words cut off`, what: `A container cuts off the words of ${roles(clipped)}. Let the text wrap, or shorten it with an ellipsis.` },
    broken.length === 0 ? undefined : { fact: counted(broken.length, 'broken image'), what: `${counted(broken.length, 'image')} did not load: ${listWords(broken.slice(0, 3), 'and')}. Fix each address.` },
  ].flatMap((check) => (check === undefined ? [] : [{ ...check, share: 1 / 4 / pages.length, where: url }])))
  return { id: 'layout', max, problems: checks, facts: checks.length === 0 ? `${4 * pages.length} of ${4 * pages.length} checks clean` : listWords([...new Set(checks.map(({ fact }) => fact))], 'and') }
}

function runtime(pages: readonly PageAudit[], max: number): Measured {
  const checks = [['uncaught', 'uncaught error', 'Fix the code that throws it'], ['console', 'console error', 'Fix what logs it'], ['serverErrors', 'answer with a 5xx status', "Fix the server's answer"]] as const
  const problems = pages.flatMap((page) => checks.flatMap(([kind, noun, fix]) => (page[kind].length === 0 ? [] : [{ share: 1 / 3 / pages.length, where: page.url, what: `The page had ${counted(page[kind].length, noun)}, first: ${page[kind][0]}. ${fix}.` }])))
  return { id: 'runtime', max, problems, facts: checks.map(([kind, noun]) => counted(sum(pages.map((page) => page[kind].length)), noun)).join(', ') }
}

const isFailed = (test: VerifyTest): boolean => test.baseline === 'failed' || test.baseline === 'error'
const failedKey = (test: VerifyTest): string => `failed:${test.testId}\0${test.variant ?? ''}`

function failedLine(test: VerifyTest, where: string, flag: string): string {
  return test.baseline === 'error'
    ? `The test ended in an error on its baseline run, so no mutant could run. Run it with retest run${flag} ${where} to see why, and fix it.`
    : `The test failed its baseline run, so no mutant could run. Run it with retest run${flag} ${where} to see why, and fix it.`
}

// Tests that passed cleanly, with no rule's warning, no stale_check and no raw access, over the tests verify reported.
function strict(tests: readonly VerifyTest[], max: number, playwright: boolean): Measured {
  const flag = playwright ? ' --playwright' : ''
  const loose = tests.filter((test) => isFailed(test) || test.warning !== undefined || test.raw === true)
  const failed = tests.filter(isFailed).length
  const problems: Problem[] = loose.map((test) => {
    const where = formatLine(test.location)
    const what = [
      ...(isFailed(test) ? [failedLine(test, where, flag)] : []),
      ...(test.warning === undefined ? [] : [`The test passed with the warning ${test.warning}. Run it with retest run${flag} to read why, and fix it.`]),
      ...(test.raw === true ? ['The test uses { raw: true }, so no rule checks its steps. Write them with the test API.'] : []),
    ].join(' ')
    return { share: 1 / tests.length, where, what, ...(isFailed(test) ? { mergeKey: failedKey(test) } : {}) }
  })
  return { id: 'strict', max, problems, facts: tests.length === 0 ? '0 tests' : `${tests.length - loose.length} of ${counted(tests.length, 'test')} strict${failed === 0 ? '' : `, ${failed} failed`}` }
}

// Killed mutants over the mutants that acted, scaled by the share of tests that did not fail their baseline run so
// failing suites cannot keep a high kill rate. One that was not applicable or ended in an error, or any outcome the
// score does not know, proves nothing: it is no part of the rate, and an error is a fix line of no points.
function killRate(tests: readonly VerifyTest[], max: number, playwright: boolean): Measured {
  const flag = playwright ? ' --playwright' : ''
  const failedTests = tests.filter(isFailed)
  const passShare = tests.length === 0 ? 1 : (tests.length - failedTests.length) / tests.length
  const failedProblems: Problem[] = failedTests.map((test) => {
    const where = formatLine(test.location)
    return { share: 1 / tests.length, where, what: failedLine(test, where, flag), mergeKey: failedKey(test) }
  })
  const mutants = tests.flatMap((test) => test.mutants.map((mutant) => ({ where: formatLine(test.location), mutant })))
  const acted = mutants.filter(({ mutant }) => mutant.outcome === 'killed' || mutant.outcome === 'survived')
  const survivors = acted.filter(({ mutant }) => mutant.outcome === 'survived').map(({ where, mutant }) => ({ share: passShare / acted.length, where, what: survivedLine(mutant) }))
  const notes = mutants.filter(({ mutant }) => !['killed', 'survived', 'not_applicable'].includes(mutant.outcome)).map(({ where, mutant }) => ({ share: 0, where, what: `The ${mutant.name} mutant ended in an error, so it proved nothing. Run retest verify${flag} ${where} to read why.` }))
  const ended = notes.length === 0 ? '' : `, ${notes.length} ended in an error`
  const failedFact = failedTests.length === 0 ? '' : `, ${counted(failedTests.length, 'test')} failed`
  if (acted.length === 0) {
    const noActed: Problem[] = passShare === 0 ? [] : [{ share: passShare, where: 'the suite', what: 'No mutant could act, since no test sends a write request or checks the page after an input step. Add a test that saves something and checks it.' }]
    const reason = failedTests.length > 0 && failedTests.length === tests.length ? `${counted(failedTests.length, 'test')} failed` : `no mutant acted${failedFact}`
    return { id: 'kill-rate', max, problems: [...failedProblems, ...noActed, ...notes], facts: `nothing could be proven: ${reason}${ended}` }
  }
  return { id: 'kill-rate', max, problems: [...survivors, ...failedProblems, ...notes], facts: `${acted.length - survivors.length} of ${counted(acted.length, 'mutant')} killed${failedFact}${ended}` }
}

function survivedLine({ name, subject, message = 'check what the server kept, such as the record after a reload' }: VerifyMutant): string {
  if (name === 'network-fail') return `The test still passes when ${subject} answers 500. ${message.charAt(0).toUpperCase()}${message.slice(1)}.`
  return `The test still passes when ${subject} sends nothing. Check what this step changes, not what was on screen before it.`
}

// A part's points: the share of what it counted that is clean, rounded, and all of them when it counted nothing. Its
// lost points go to its problems by their shares, the largest remainders first, so the fix lines add up to them exactly.
// A problem with no share is a note: a fix line of no points.
function grade({ id, max, problems, facts }: Measured): Graded {
  const lost = sum(problems.map(({ share }) => share))
  const points = Math.round(max * (1 - lost) + 1e-9)
  const exact = problems.map(({ share }) => (lost === 0 ? 0 : ((max - points) * share) / lost))
  const left = max - points - sum(exact.map((each) => Math.floor(each)))
  const extra = new Set(exact.map((each, index) => ({ index, rest: each - Math.floor(each) })).toSorted((one, other) => other.rest - one.rest).slice(0, left).map(({ index }) => index))
  const fixes = problems.flatMap(({ share, where, what, mergeKey }, index) => {
    const won = Math.floor(exact[index] ?? 0) + (extra.has(index) ? 1 : 0)
    return won > 0 || share === 0 ? [{ points: won, where, what, ...(mergeKey === undefined ? {} : { mergeKey }) }] : []
  })
  return { part: { id, points, max, facts }, fixes }
}

const sum = (values: readonly number[]): number => values.reduce((total, each) => total + each, 0)

// How each role is counted in words; any other noun takes an s.
const nouns: Readonly<Record<string, readonly [string, string]>> = { textbox: ['text field', 'text fields'], searchbox: ['search field', 'search fields'], combobox: ['combo box', 'combo boxes'], checkbox: ['checkbox', 'checkboxes'], radio: ['radio button', 'radio buttons'], switch: ['switch', 'switches'], menuitem: ['menu item', 'menu items'], 'answer with a 5xx status': ['answer with a 5xx status', 'answers with a 5xx status'] }

function counted(amount: number, noun: string): string {
  const [one, many] = nouns[noun] ?? [noun, `${noun}s`]
  return `${amount} ${amount === 1 ? one : many}`
}

// Where each of the first three controls is, when the tree gives a landmark or a heading for any.
function places(controls: readonly Control[]): string {
  const known = controls.slice(0, 3).flatMap(({ place }) => (place === undefined ? [] : [place]))
  if (known.length === 0) return ''
  const grouped = [...Map.groupBy(known, (place) => place)].map(([place, each]) => {
    if (each.length === 1) return place
    if (each.length === known.length && known.length === controls.length) return `${each.length === 2 ? 'both' : `all ${each.length}`} ${place}`
    return `${each.length} ${place}`
  })
  return `, ${listWords(grouped, 'and')}`
}

// A page's text cut to a length a fix line can hold, once it is clean.
const short = (text: string): string => (text.length > 60 ? `${text.slice(0, 59)}…` : text)

// An HTML opening tag cut cleanly so truncated class lists still end with `>`.
function shortTag(tag: string): string {
  if (tag.length <= 60) return tag
  if (!tag.startsWith('<') || !tag.endsWith('>')) return short(tag)
  const slice = tag.slice(0, 57)
  const openQuote = (slice.match(/"/g)?.length ?? 0) % 2 === 1
  return openQuote ? `${slice}…">` : `${slice}…>`
}

function roles(list: readonly string[]): string {
  return listWords([...Map.groupBy(list, (role) => role)].map(([role, each]) => counted(each.length, role)), 'and')
}

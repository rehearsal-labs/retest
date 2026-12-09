import type { Control } from '../driver/playwright/tree.ts'
import type { AriaRole } from '../protocol/aria-role.ts'
import { listWords } from '../shared/list-words.ts'

// `retest score`: how testable a page is, from 0 to 100, as a pure function of what score-page.ts counted on it, so
// every point traces to a counted fact and each lost point belongs to one fix line.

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
export const controlRoles: readonly [AriaRole, ...AriaRole[]] = ['button', 'link', 'textbox', 'combobox', 'checkbox', 'radio', 'switch', 'tab', 'menuitem']

// A problem a part found, and how much of the part's lost points it holds.
type Problem = { readonly weight: number; readonly what: string }
type Graded = { readonly part: ScorePart; readonly fixes: readonly ScoreFix[] }

/** One page's score, its five fix lines with the most points, and exit code 1 when it is below `minScore`. */
export function scorePage(audit: PageAudit, minScore?: number): ScoreResult {
  const graded = [naming(audit), unique(audit), layout(audit), runtime(audit)]
  const score = graded.reduce((sum, { part }) => sum + part.points, 0)
  const fixes = graded.flatMap((each) => each.fixes).toSorted((one, other) => other.points - one.points)
  return { mode: 'url', score, parts: graded.map(({ part }) => part), pages: 1, fixes: fixes.slice(0, 5), exitCode: minScore !== undefined && score < minScore ? 1 : 0 }
}

function naming({ url, controls }: PageAudit): Graded {
  const unnamed = controls.filter((control) => control.name.trim() === '' && control.testId === null)
  const problems = [...Map.groupBy(unnamed, (control) => control.role)].map(([role, each]) => ({ weight: each.length, what: `${counted(each.length, role)} ${each.length === 1 ? 'has' : 'have'} no name: ${listWords(each.slice(0, 3).map(({ tag }) => short(tag)), 'and')}. Add an aria-label, a label or a data-testid.` }))
  const facts = controls.length === 0 ? '0 controls' : `${controls.length - unnamed.length} of ${counted(controls.length, 'control')} named`
  return grade({ max: 35, total: controls.length, problems, facts, where: url, id: 'naming' })
}

function unique({ url, controls }: PageAudit): Graded {
  const named = controls.filter((control) => control.name.trim() !== '')
  const shared = [...Map.groupBy(named, (control) => `${control.role} ${JSON.stringify(control.name.trim())}`).values()].filter((each) => each.length > 1)
  const problems = shared.map((each) => ({ weight: each.length, what: `${counted(each.length, each[0]?.role ?? 'control')} are named ${JSON.stringify(short(each[0]?.name.trim() ?? ''))}${places(each)}. Give each a name of its own, such as an aria-label that names its item.` }))
  const alike = shared.reduce((sum, each) => sum + each.length, 0)
  const facts = named.length === 0 ? '0 named controls' : `${named.length - alike} of ${counted(named.length, 'named control')} unique`
  return grade({ max: 25, total: named.length, problems, facts, where: url, id: 'unique' })
}

function layout({ url, width, sideways, pastEdge, clipped, broken }: PageAudit): Graded {
  const checks = [
    sideways === undefined ? undefined : { fact: `scrolls sideways ${width}`, what: `The page is ${sideways} pixels wide, so it scrolls sideways ${width}. Find what runs past the right edge and let it wrap or shrink.` },
    pastEdge.length === 0 ? undefined : { fact: `${counted(pastEdge.length, 'control')} past the right edge`, what: `${roles(pastEdge)} ${pastEdge.length === 1 ? 'ends' : 'end'} past the right edge ${width}. Let ${pastEdge.length === 1 ? 'it' : 'them'} wrap or shrink to fit.` },
    clipped.length === 0 ? undefined : { fact: `${counted(clipped.length, 'control')} with words cut off`, what: `A container cuts off the words of ${roles(clipped)}. Let the text wrap, or shorten it with an ellipsis.` },
    broken.length === 0 ? undefined : { fact: counted(broken.length, 'broken image'), what: `${counted(broken.length, 'image')} did not load: ${listWords(broken.slice(0, 3), 'and')}. Fix each address.` },
  ].filter((check) => check !== undefined)
  const facts = checks.length === 0 ? '4 of 4 checks clean' : listWords(checks.map(({ fact }) => fact), 'and')
  return grade({ max: 20, total: 4, problems: checks.map(({ what }) => ({ weight: 1, what })), facts, where: url, id: 'layout' })
}

function runtime({ url, uncaught, console, serverErrors }: PageAudit): Graded {
  const checks = [[uncaught, 'uncaught error', 'Fix the code that throws it'], [console, 'console error', 'Fix what logs it'], [serverErrors, 'answer with a 5xx status', "Fix the server's answer"]] as const
  const problems = checks.flatMap(([heard, noun, fix]) => (heard.length === 0 ? [] : [{ weight: 1, what: `The page had ${counted(heard.length, noun)}, first: ${heard[0]}. ${fix}.` }]))
  const facts = checks.map(([heard, noun]) => counted(heard.length, noun)).join(', ')
  return grade({ max: 20, total: 3, problems, facts, where: url, id: 'runtime' })
}

// A part's points: the share of what it counted that is clean, rounded, and full points when it counted nothing. Its lost
// points go to its problems by their weight, the largest remainders first, so the fix lines add up to them exactly.
function grade({ id, max, total, problems, facts, where }: { id: ScorePart['id']; max: number; total: number; problems: readonly Problem[]; facts: string; where: string }): Graded {
  const weight = problems.reduce((sum, problem) => sum + problem.weight, 0)
  const points = total === 0 ? max : Math.round((max * (total - weight)) / total)
  const exact = problems.map((problem) => ((max - points) * problem.weight) / weight)
  const left = max - points - exact.reduce((sum, each) => sum + Math.floor(each), 0)
  const extra = new Set(exact.map((each, index) => ({ index, rest: each - Math.floor(each) })).toSorted((one, other) => other.rest - one.rest).slice(0, left).map(({ index }) => index))
  const fixes = problems.map((problem, index) => ({ points: Math.floor(exact[index] ?? 0) + (extra.has(index) ? 1 : 0), where, what: problem.what }))
  return { part: { id, points, max, facts }, fixes: fixes.filter((fix) => fix.points > 0) }
}

// How each role is counted in words; any other noun takes an s.
const nouns: Readonly<Record<string, readonly [string, string]>> = { textbox: ['text field', 'text fields'], combobox: ['combo box', 'combo boxes'], checkbox: ['checkbox', 'checkboxes'], radio: ['radio button', 'radio buttons'], switch: ['switch', 'switches'], menuitem: ['menu item', 'menu items'], 'answer with a 5xx status': ['answer with a 5xx status', 'answers with a 5xx status'] }

function counted(amount: number, noun: string): string {
  const [one, many] = nouns[noun] ?? [noun, `${noun}s`]
  return `${amount} ${amount === 1 ? one : many}`
}

// Where each of the first three controls is, when the tree gives a landmark or a heading for any.
function places(controls: readonly Control[]): string {
  const known = controls.slice(0, 3).flatMap(({ place }) => (place === undefined ? [] : [place]))
  return known.length === 0 ? '' : `, ${listWords(known, 'and')}`
}

// A page's text cut to a length a fix line can hold, once it is clean.
const short = (text: string): string => (text.length > 60 ? `${text.slice(0, 59)}…` : text)

function roles(list: readonly string[]): string {
  return listWords([...Map.groupBy(list, (role) => role)].map(([role, each]) => counted(each.length, role)), 'and')
}

import type { ExitCode } from '../../protocol/events.ts'
import type { RunResult } from '../../protocol/result.ts'
import type { ScorePart, ScoreResult } from '../../runner/score.ts'
import type { CliDependencies, Command } from '../command.ts'
import type { RunPlan } from './run.ts'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { sanitizeUrl } from '../../diagnostics/sanitize.ts'
import { plural, printable } from '../../reporters/format.ts'
import { interruptedExitCode } from '../../runner/outcome.ts'
import { flag, parseArguments, value } from '../arguments.ts'
import { CliError, UsageError } from '../errors.ts'
import { selectionOptions } from '../selection.ts'
import { browserChoice, endProjectHolder, planRun, runPlanOptions } from './run.ts'

// `retest score <url>`: how testable one page is, in a browser of its own and with no config. `retest score [files...]`:
// how honest a suite's tests are, by retest verify, and how testable the pages they end on are. Each from 0 to 100.

const pageOptions = {
  browser: value({ placeholder: '<name|path>', description: 'The browser to open a page in: chromium, firefox, webkit,\nor the Chromium or Chrome at a path. Default: chromium.\nWith test files, as retest run takes it' }),
  'min-score': value({ placeholder: '<n>', description: 'Exit 1 when the score is below <n>, from 0 to 100' }),
  json: flag('Print the result as one JSON document'),
  agent: flag('Print the card for coding agents, with the next step'),
}

const options = { ...runPlanOptions, ...selectionOptions, ...pageOptions }

const labels: Readonly<Record<ScorePart['id'], string>> = { naming: 'Named controls', unique: 'Unique names', layout: 'Layout', runtime: 'Runtime errors', strict: 'Strict tests', 'kill-rate': 'Mutants killed' }

export const scoreCommand: Command = {
  name: 'score',
  usage: '<url|files...> [options]',
  summary: 'Grade how testable a page is, or how honest a suite is, from 0 to 100',
  description: [
    'Opens the page at <url> in a headless browser and grades how testable it is, from 0 to 100. It reads no config.',
    'Controls with a name or a data-testid give 35 points, and controls with a unique role and name give 25.',
    'The layout checks give 20, and a load with no uncaught error, console error or 5xx answer gives 20.',
    'Given test files instead, it runs retest verify on them, with the files, config and selection retest run takes.',
    'Strict tests give 25 points and killed mutants 35. The pages the passing tests end on give the four parts above, at 0.4 of their points.',
    'App testability is graded on browser pages and Electron windows only. With none, as when every test ends on a phone or a Mac app, strict tests give 42 and killed mutants 58.',
    'Fix next ranks the fixes with the most points (up to five for one page).',
  ].join('\n'),
  options,
  notes: 'Exit codes: 0 graded, 1 the score is below --min-score, 2 the command line is wrong, the run failed or a page could not be graded, 130 interrupted.',
  async run(args, dependencies) {
    const parsed = parseArguments(options, args)
    const urls = parsed.positionals.filter((each) => /^https?:$/.test(URL.parse(each)?.protocol ?? ''))
    if (urls.length > 0 && urls.length < parsed.positionals.length) throw new UsageError('retest score grades a page or test files, not both, so give it an address or files.')
    if (urls.length > 1) throw new UsageError(`retest score grades one page, and received ${urls.length} addresses.`)
    if (parsed.flag('json') && parsed.flag('agent')) throw new UsageError('Use --json or --agent, not both.')
    const minimum = parsed.value('min-score')
    if (minimum !== undefined && (!/^\d+$/.test(minimum) || Number(minimum) > 100)) throw new UsageError(`--min-score takes a whole number from 0 to 100, and received ${minimum}.`)
    const minScore = minimum === undefined ? undefined : Number(minimum)
    const [url] = urls
    const shown = { json: parsed.flag('json'), agent: parsed.flag('agent') }
    if (url === undefined) {
      if (parsed.positionals.length === 1 && looksLikeAddressWithoutScheme(parsed.positionals[0] ?? '', dependencies.cwd)) {
        throw new UsageError(`Include http:// or https:// in the address, such as http://${parsed.positionals[0]}.`)
      }
      return scoreTests(await planRun(parsed, dependencies), minScore, shown, dependencies)
    }
    // A page takes only its own options.
    parseArguments(pageOptions, args)
    const browser = browserChoice(parsed.value('browser') ?? 'chromium', dependencies.cwd)
    const program = 'browserName' in browser ? { engine: browser.browserName } : { engine: 'chromium' as const, executablePath: browser.browserPath }
    const { scoreUrl } = await import('../../runner/score-page.ts')
    const scored = await scoreUrl(url, { launch: dependencies.launchBrowser, program, signal: dependencies.signal, ...(minScore === undefined ? {} : { minScore }) })
    if (dependencies.signal.aborted) return interruptedExitCode(dependencies.signal)
    if (!scored.ok) throw new CliError(`Retest could not score ${printable(sanitizeUrl(url))}: ${scored.message}`)
    dependencies.stdout.write(shown.json ? `${JSON.stringify(scored.result)}\n` : card(scored.result, shown.agent, { url: scored.url, minScore }))
    return scored.result.exitCode
  },
}

// Test files: verify runs them as `run` plans them, then the tests and the pages they end on are graded.
async function scoreTests(plan: RunPlan, minScore: number | undefined, shown: { json: boolean; agent: boolean }, dependencies: CliDependencies): Promise<ExitCode> {
  if (plan.options.apps.kind === 'config') await endProjectHolder(plan.options.apps.config.file, dependencies)
  let baseline: RunResult | undefined
  const keep = { name: 'score', onEvent: () => undefined, onRunEnd: (result: RunResult) => void (baseline = result) }
  const { scoreFiles } = await import('../../runner/score-page.ts')
  const scored = await scoreFiles(plan.options, [keep], minScore)
  if (dependencies.signal.aborted) return interruptedExitCode(dependencies.signal)
  const errors = scoreErrors(baseline)
  if (errors.length > 0) {
    for (const message of errors) dependencies.stderr.write(`error: Retest could not score the tests: ${message}\n`)
    return 2
  }
  if (!scored.ok) throw new CliError(`Retest could not score a page the tests ended on: ${scored.message}`)
  dependencies.stdout.write(shown.json ? `${JSON.stringify(scored.result)}\n` : card(scored.result, shown.agent, { minScore }))
  return scored.result.exitCode
}

/** Unique baseline and file-collection failures that prevent scoring a suite. */
export function scoreErrors(baseline: RunResult | undefined): string[] {
  const own = [baseline?.failure, ...(baseline?.files.map((file) => (file.collection === 'failed' ? file.failure : undefined)) ?? [])]
  return [...new Set(own.flatMap((each) => (each === undefined || each.class === 'no_assertions' ? [] : [each.message])))]
}

/**
 * The card: the score, a line for each part with its points and one fact, under its group in a suite's card, then the
 * fix lines, ranked. A suite's card with no page graded says so where its app parts would be. The agent's card ends with
 * the next step, and a score below --min-score says so last.
 */
export function card(result: ScoreResult, agent: boolean, { url, minScore }: { url?: string; minScore?: number | undefined } = {}): string {
  const honesty = result.parts.filter(({ id }) => id === 'strict' || id === 'kill-rate').reduce((sum, { points }) => sum + points, 0)
  const ungraded = result.mode === 'suite' && result.pages === 0
  const title = result.mode === 'url' ? `for ${url ?? ''}` : ungraded ? '(test honesty alone)' : `(test honesty ${honesty}/60, app testability ${result.score - honesty}/40)`
  const width = Math.max(...result.parts.map(({ id }) => labels[id].length)) + 2
  const groups: Partial<Record<ScorePart['id'], string>> = result.mode === 'url' ? {} : { strict: 'Test honesty', naming: `App testability (${plural(result.pages, 'page')})` }
  const parts = result.parts.flatMap(({ id, points, max, facts }) => [...(groups[id] === undefined ? [] : ['', groups[id]]), `  ${labels[id].padEnd(width)}${`${points}/${max}`.padEnd(7)}${facts}`])
  const fixes = result.fixes.length === 0
    ? ['  Nothing: every part has full points.']
    : result.fixes.map(({ points, where, what }, index) => `  ${index + 1}. (+${points} ${points === 1 ? 'pt' : 'pts'}) ${result.mode === 'url' ? what : `${where}: ${what}`}`)
  const next = agent && result.fixes.length > 0 ? ['', 'Fix the first line, then run the same retest score command again.'] : []
  const below = minScore !== undefined && result.score < minScore ? ['', `${result.score} is below --min-score ${minScore}.`] : []
  const notGraded = ungraded ? ['', 'App testability was not graded: Retest reads the controls of browser pages and Electron windows only, and no test that passed ended on one.'] : []
  return [`retest score: ${result.score} / 100 ${title}`, ...(result.mode === 'url' ? [''] : []), ...parts, ...notGraded, '', 'Fix next:', ...fixes, ...next, ...below, ''].join('\n')
}

const codeExtension = /\.(?:retest\.|spec\.|test\.)?[cm]?[jt]sx?(?::\d+(?:#\d+)?)?$/i
const bareAddress = /^(?:localhost(?::\d+)?|\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?|[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?)(?:\/.*)?$/i

function looksLikeAddressWithoutScheme(given: string, cwd: string): boolean {
  if (given === '' || codeExtension.test(given) || !bareAddress.test(given)) return false
  return !existsSync(resolve(cwd, given))
}

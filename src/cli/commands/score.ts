import type { ScorePart, ScoreResult } from '../../runner/score.ts'
import type { Command } from '../command.ts'
import { resolve } from 'node:path'
import { sanitizeUrl } from '../../diagnostics/sanitize.ts'
import { printable } from '../../reporters/format.ts'
import { interruptedExitCode } from '../../runner/outcome.ts'
import { flag, parseArguments, value } from '../arguments.ts'
import { CliError, UsageError } from '../errors.ts'

// `retest score <url>`: how testable one page is, from 0 to 100, in a browser of its own and with no config.

const options = {
  browser: value({ placeholder: '<name>', description: 'The browser to open the page in: chromium, firefox, webkit, or a path.\nDefault: chromium' }),
  'min-score': value({ placeholder: '<n>', description: 'Exit 1 when the score is below <n>, from 0 to 100' }),
  json: flag('Print the result as one JSON document'),
  agent: flag('Print the card for coding agents, with the next step'),
}

const labels: Readonly<Record<ScorePart['id'], string>> = { naming: 'Named controls', unique: 'Unique names', layout: 'Layout', runtime: 'Runtime errors', strict: 'Strict tests', 'kill-rate': 'Mutants killed' }

export const scoreCommand: Command = {
  name: 'score',
  usage: '<url> [options]',
  summary: 'Grade how testable a page is, from 0 to 100',
  description: [
    'Opens the page at <url> in a headless browser, reads no config, and grades how testable it is, from 0 to 100:',
    'controls with a name or a data-testid (35), controls whose role and name are unique (25), the layout checks (20),',
    'and no uncaught error, console error or 5xx answer as it loads (20). Every lost point is on a line of "Fix next".',
  ].join('\n'),
  options,
  notes: 'Exit codes: 0 the page was graded, 1 its score is below --min-score, 2 the command line is wrong or the page did not open, 130 interrupted.',
  async run(args, dependencies) {
    const parsed = parseArguments(options, args)
    const [url, ...rest] = parsed.positionals
    if (url === undefined || !/^https?:$/.test(URL.parse(url)?.protocol ?? '')) throw new UsageError('retest score takes the address of a page, such as retest score http://localhost:3000, and scoring test files is not built yet.')
    if (rest.length > 0) throw new UsageError(`retest score grades one page, and received ${parsed.positionals.length} arguments.`)
    if (parsed.flag('json') && parsed.flag('agent')) throw new UsageError('Use --json or --agent, not both.')
    const minimum = parsed.value('min-score')
    if (minimum !== undefined && (!/^\d+$/.test(minimum) || Number(minimum) > 100)) throw new UsageError(`--min-score takes a whole number from 0 to 100, and received ${minimum}.`)
    // As retest run --browser reads it: an engine's name, or the path of a Chromium.
    const browser = parsed.value('browser') ?? 'chromium'
    const engine = (['chromium', 'firefox', 'webkit'] as const).find((name) => name === browser)
    const program = engine === undefined ? { engine: 'chromium' as const, executablePath: resolve(dependencies.cwd, browser) } : { engine }
    const { scoreUrl } = await import('../../runner/score-page.ts')
    const scored = await scoreUrl(url, { launch: dependencies.launchBrowser, program, signal: dependencies.signal, ...(minimum === undefined ? {} : { minScore: Number(minimum) }) })
    if (dependencies.signal.aborted) return interruptedExitCode(dependencies.signal)
    if (!scored.ok) throw new CliError(`Retest could not score ${printable(sanitizeUrl(url))}: ${scored.message}`)
    dependencies.stdout.write(parsed.flag('json') ? `${JSON.stringify(scored.result)}\n` : card(scored.result, printable(sanitizeUrl(url)), parsed.flag('agent')))
    return scored.result.exitCode
  },
}

// The card: the score, a line for each part with its points and one fact, then the fix lines, ranked. The agent's card
// ends with the next step.
function card(result: ScoreResult, url: string, agent: boolean): string {
  const width = Math.max(...result.parts.map(({ id }) => labels[id].length)) + 2
  const parts = result.parts.map(({ id, points, max, facts }) => `  ${labels[id].padEnd(width)}${`${points}/${max}`.padEnd(7)}${facts}`)
  const fixes = result.fixes.length === 0 ? ['  Nothing: every part has full points.'] : result.fixes.map(({ points, where, what }, index) => `  ${index + 1}. (+${points} pts) ${where}: ${what}`)
  const next = agent && result.fixes.length > 0 ? ['', `Fix the first line, then run retest score ${url} again.`] : []
  return [`retest score: ${result.score} / 100 for ${url}`, '', ...parts, '', 'Fix next:', ...fixes, ...next, ''].join('\n')
}

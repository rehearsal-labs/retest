import type { LoadedConfig } from '../config/loaded.ts'
import type { RetestEvent } from '../protocol/events.ts'
import type { Failure } from '../protocol/failures.ts'
import type { RunResult } from '../protocol/result.ts'
import type { Variant } from '../protocol/variant.ts'
import type { Reporter } from '../reporters/reporter.ts'
import type { FileLine, ResolvedSecret, RunOptions, Selection } from '../runner/contract.ts'
import type { KeepPages, KeptRun } from '../runner/held-page.ts'
import type { SessionBudget } from '../runner/sessions.ts'
import type { CallAnswer, RunArgs, TraceAnswer, TraceArgs } from './wire.ts'
import { resolve } from 'node:path'
import { parseTargets } from '../cli/app-pairs.ts'
import { isContinuousIntegration, onlyInContinuousIntegration } from '../cli/continuous-integration.ts'
import { CliError } from '../cli/errors.ts'
import { readFileArguments } from '../cli/test-files.ts'
import { formatLine } from '../protocol/location.ts'
import { defaultRunFolder } from '../protocol/run-folder.ts'
import { defaultTimeouts, mergeTimeouts } from '../protocol/timeouts.ts'
import { variantPairs } from '../protocol/variant.ts'
import { createAgentReporter } from '../reporters/agent.ts'
import { keepOffer } from '../reporters/keep-offer.ts'
import { recordEvents } from '../reporters/run-record.ts'
import { runTargets } from '../reporters/targets.ts'
import { shortTrace } from '../reporters/trace.ts'
import { readRunFolder, RunFolderReadError } from '../store/read-run-folder.ts'
import { refusal } from './wire.ts'

// The run call in the session holder: from its arguments to the run `retest run` would make of the same test, in the
// holder's own project, with the config and secrets the holder read and its session budget; the runner that runs it;
// and the short trace of a run folder, which the trace call reads again. The holder keeps the screen; this file decides
// nothing about it.

/** What a run of one test asks of the runner: the run's options, whether to keep a page, and the reporters. */
export type RunTestRequest = { readonly options: RunOptions; readonly keep: KeepPages | undefined; readonly reporters: readonly Reporter[] }

/** Runs one test as `retest run` runs it, and hands back the page it kept, or why it kept none. */
export type RunTest = (request: RunTestRequest) => Promise<KeptRun>

/** Why a run that was not asked to keep its screen kept none. */
export const notAskedToKeep = 'The run was not asked to keep its screen.'

/**
 * Runs one test through Retest's own runner, `runFiles`, with every rule a run has.
 *
 * @example const kept = await runWithRunner({ options, keep: 'on-failure', reporters: [] })
 */
export const runWithRunner: RunTest = async ({ options, keep, reporters }) => {
  const { runFiles } = await import('../runner/run.ts')
  if (keep !== undefined) return runFiles({ ...options, keep }, reporters)
  return { result: await runFiles(options, reporters), notHeld: notAskedToKeep }
}

/**
 * What a run in the session holder is made from: the holder's project, the config it read and the secrets it resolved
 * from its own environment, its session budget, and that environment.
 */
export type HeldRunSource = {
  readonly project: string
  readonly config: LoadedConfig
  readonly secrets: ReadonlyMap<string, ResolvedSecret>
  readonly budget: SessionBudget
  readonly owner: string
  readonly env: Readonly<Record<string, string | undefined>>
}

/** A run's options and the run folder as its report names it, relative to the project; or why the call cannot run. */
export type PlannedRun = { readonly ok: true; readonly options: RunOptions; readonly shownFolder: string } | { readonly ok: false; readonly failure: Failure }

/**
 * The run `retest run <file>[:line]` makes in the project's folder, for a run call: the file checked as the command line
 * checks it, the test on its line and the targets it names, the config's budgets, the run folder `.retest/runs/<time>`,
 * `test.only` refused when CI is set, and the run's sessions drawn from the holder's budget.
 *
 * @example planHeldRun({ file: 'tests/checkout.retest.ts', line: 3, keep: 'on-failure' }, source, new Date(), signal)
 */
export function planHeldRun(args: RunArgs, source: HeldRunSource, now: Date, signal: AbortSignal): PlannedRun {
  const where = args.line === undefined ? args.file : formatLine({ file: args.file, line: args.line, row: args.row })
  let scope: { files: string[]; locations: FileLine[] }
  let targets: Variant | undefined
  try {
    scope = readFileArguments(source.project, [where])
    targets = args.targets === undefined || args.targets.length === 0 ? undefined : parseTargets(args.targets, source.config)
  } catch (error) {
    if (error instanceof CliError) return { ok: false, failure: refusal('usage', error.message, 'bad-run') }
    throw error
  }
  const selection: Selection = { ...(scope.locations.length === 0 ? {} : { locations: scope.locations }), ...(targets === undefined ? {} : { targets }) }
  const forbidOnly = isContinuousIntegration(source.env) ? onlyInContinuousIntegration : undefined
  const shownFolder = defaultRunFolder(now)
  const options: RunOptions = {
    files: scope.files,
    rootDir: source.project,
    apps: { kind: 'config', config: source.config, secrets: source.secrets },
    timeouts: mergeTimeouts(defaultTimeouts, source.config.timeouts ?? {}),
    commandLineTimeouts: {},
    outputDir: resolve(source.project, shownFolder),
    headless: true,
    ...(args.strict === undefined ? {} : { strict: args.strict }),
    ...(Object.keys(selection).length === 0 ? {} : { selection }),
    ...(forbidOnly === undefined ? {} : { forbidOnly }),
    sessions: { owner: source.owner, budget: source.budget },
    signal,
  }
  return { ok: true, options, shownFolder }
}

/** A reporter that prints the agent report into text, and keeps every event for the short trace. */
export type TraceReporter = { readonly reporter: Reporter; readonly report: () => string; readonly events: readonly RetestEvent[] }

/**
 * The agent report of a run, as `retest run --reporter agent` prints it, kept as text, with the run's events beside it.
 * It is the run's one reporter, under the agent reporter's own name, so the run records what a run with that report
 * records.
 *
 * @example const traced = traceReporter('.retest/runs/2026-11-29T10-00-00.000Z')
 */
export function traceReporter(shownFolder: string): TraceReporter {
  let text = ''
  const events: RetestEvent[] = []
  const agent = createAgentReporter({ stdout: { write: (written: string) => (text += written) }, runFolder: shownFolder })
  const reporter: Reporter = {
    name: agent.name,
    onEvent: (event) => {
      events.push(event)
      return agent.onEvent(event)
    },
    onRunEnd: (result, context) => {
      // An event kept from before a value was learned, as a secret's function is read only at its first fill, is
      // redacted again as the run ends, so the trace holds what the run's own events now hold.
      const redact = context?.redactEvent
      if (redact !== undefined) for (const [index, event] of events.entries()) events[index] = redact(event)
      return agent.onRunEnd(result, context)
    },
  }
  return { reporter, report: () => text, events }
}

/**
 * The run call that runs the first test that did not pass in a run that kept no screen again, and keeps its screen, when
 * `keep` can keep that test's; `retest run` decides the same for the command it prints. The call names the test's line
 * and row, the targets that pick out its variant, and the `strict` the call that ran it gave.
 *
 * @example keepRunCall(result, events, { file: 'tests/checkout.retest.ts' }) // { file: 'tests/checkout.retest.ts', line: 3, keep: 'on-failure' }
 */
export function keepRunCall(result: RunResult, events: readonly RetestEvent[], args: RunArgs): RunArgs | undefined {
  const record = recordEvents(events)
  const offer = keepOffer(result, record, runTargets(record, result))
  if (offer === undefined) return undefined
  const targets = variantPairs(offer.targets)
  return {
    file: offer.file,
    line: offer.line,
    ...(offer.row === undefined ? {} : { row: offer.row }),
    ...(targets.length === 0 ? {} : { targets }),
    ...(args.strict === undefined ? {} : { strict: args.strict }),
    keep: 'on-failure',
  }
}

/**
 * The trace call's answer for a run folder: the folder read as `retest inspect` reads it, the short trace of its first
 * test that did not pass, and the screen `kept` names, the session that holds it now, when one does.
 *
 * @example traceOfFolder({ run: '.retest/runs/latest' }, '/work/shop', undefined)
 */
export function traceOfFolder(args: TraceArgs, project: string, kept: (runFolder: string) => string | undefined): CallAnswer {
  const runFolder = resolve(project, args.run)
  let folder: ReturnType<typeof readRunFolder>
  try {
    folder = readRunFolder(runFolder, args.run)
  } catch (error) {
    if (error instanceof RunFolderReadError) return { ok: false, failure: refusal('usage', error.message, 'no-run', { run: args.run }) }
    throw error
  }
  const trace = shortTrace({ result: folder.result, events: folder.events, runFolder }) ?? null
  const session = kept(runFolder)
  const reason = trace === null ? 'No test of the run failed.' : 'No session holds its screen now.'
  const answer: TraceAnswer = {
    runFolder,
    exitCode: folder.result.exitCode,
    trace,
    screen: session === undefined ? { kind: 'not-kept', reason } : { kind: 'kept', session },
    ...(folder.result.failure === undefined ? {} : { failure: folder.result.failure.message }),
  }
  return { ok: true, answer }
}

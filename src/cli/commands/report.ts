import type { ExitCode } from '../../protocol/events.ts'
import type { Reporter } from '../../reporters/reporter.ts'
import type { MergedRun, ShareFolder } from '../../store/merge-runs.ts'
import type { RunFolder } from '../../store/read-run-folder.ts'
import type { CliDependencies, Command } from '../command.ts'
import { join, resolve } from 'node:path'
import { errorMessage } from '../../protocol/failures.ts'
import { defaultRunFolder } from '../../protocol/run-folder.ts'
import { reportPath, writeReport } from '../../reporters/html/write-report.ts'
import { parseArguments, value } from '../arguments.ts'
import { CliError, UsageError } from '../errors.ts'
import { shouldUseColor, terminalMarks } from '../terminal.ts'

const options = { output: value({ placeholder: '<dir>', description: 'With merge: folder for the merged report. Default: .retest/runs/<time>' }) }

export const reportCommand: Command = {
  name: 'report',
  usage: '<run-folder>',
  summary: 'Write an HTML report of a run folder',
  description: [
    `Writes ${reportPath} into the run folder from its events and result. It never runs a test or opens a browser.`,
    'A run that stopped early has no result.json; its result is rebuilt from events.jsonl and the report says it is incomplete.',
    `The report is one file that needs no server and loads nothing from the network. It replaces an earlier ${reportPath}.`,
    'Use report merge <folder>... to merge sharded runs into one summary and HTML report.',
  ].join('\n'),
  options,
  notes: 'Exit codes: 0 done, 1 a merged run has a failed test, 2 a folder or share is missing or unreadable.',
  async run(args, dependencies) {
    const parsed = parseArguments(options, args)
    const [shown, ...extra] = parsed.positionals
    if (shown === 'merge') return mergeCommand(extra, parsed.value('output'), dependencies)
    if (parsed.value('output') !== undefined) throw new UsageError('--output goes with report merge only.')
    if (shown === undefined) throw new UsageError('Name the run folder to report on, such as .retest/runs/<time>.')
    if (extra.length > 0) throw new UsageError(`report reads one run folder, received ${parsed.positionals.length}.`)
    const directory = resolve(dependencies.cwd, shown)
    const folder = await readFolder(directory, shown)
    for (const warning of folder.warnings) dependencies.stderr.write(`warning: ${warning}\n`)
    // The report's builder loads only when report runs, not with every other command.
    const { buildReport } = await import('../../reporters/html/build-report.ts')
    const report = await buildReport({ directory, shown, source: folder.source, result: folder.result, events: folder.events, warnings: folder.warnings })
    try {
      writeReport(directory, report)
    } catch (error) {
      throw new CliError(`Retest could not write ${join(shown, reportPath)}: ${errorMessage(error)}`, { cause: error })
    }
    dependencies.stdout.write(`${join(shown, reportPath)}\n`)
    return 0
  },
}

// A folder that is not a run folder is an expected failure, told as the store tells it.
async function readFolder(directory: string, shown: string): Promise<RunFolder> {
  const { readRunFolder, RunFolderReadError } = await import('../../store/read-run-folder.ts')
  try {
    return readRunFolder(directory, shown)
  } catch (error) {
    if (error instanceof RunFolderReadError) throw new CliError(error.message, { cause: error })
    throw error
  }
}

async function mergeCommand(folders: readonly string[], outputOption: string | undefined, dependencies: CliDependencies): Promise<ExitCode> {
  if (folders.length === 0) throw new UsageError('Name the run folders to merge, such as retest report merge runs/shard-1 runs/shard-2.')
  const shares: ShareFolder[] = []
  for (const shown of folders) shares.push({ shown, directory: resolve(dependencies.cwd, shown), folder: await readFolder(resolve(dependencies.cwd, shown), shown) })
  const [{ mergeRuns, writeMergedRun }, { RunFolderReadError }, { RunFolderError, RunStore }] = await Promise.all([import('../../store/merge-runs.ts'), import('../../store/rebuild-result.ts'), import('../../store/run-store.ts')])
  const shown = outputOption ?? defaultRunFolder(new Date()), directory = resolve(dependencies.cwd, shown)
  let merged: MergedRun
  try {
    merged = mergeRuns(shares)
    for (const warning of merged.warnings) dependencies.stderr.write(`warning: ${warning}\n`)
    const store = RunStore.create(directory)
    try { writeMergedRun(store, merged, shares) } finally { store.close() }
  } catch (error) {
    if (error instanceof RunFolderReadError || error instanceof RunFolderError) throw new CliError(error.message, { cause: error })
    throw error
  }
  await deliverMergedReport(merged, { directory, shown }, dependencies)
  return merged.result.exitCode
}

// One place where a merged run hands its events and result to reporters; new reporters (such as JUnit) join `reporters`.
async function deliverMergedReport(merged: MergedRun, target: { directory: string; shown: string }, dependencies: CliDependencies): Promise<void> {
  const [{ createHumanReporter }, { buildReport }] = await Promise.all([import('../../reporters/human.ts'), import('../../reporters/html/build-report.ts')])
  const reporters: Reporter[] = [
    createHumanReporter({ stdout: dependencies.stdout, stderr: dependencies.stderr, color: shouldUseColor(dependencies.stdout, dependencies.env), marks: terminalMarks(dependencies.stdout, dependencies.env), runFolder: target.shown }),
    { name: 'html', onEvent: () => undefined, async onRunEnd(result) {
      const html = await buildReport({ directory: target.directory, shown: target.shown, source: merged.source, result, events: merged.events, warnings: merged.warnings })
      try { writeReport(target.directory, html) } catch (error) { throw new CliError(`Retest could not write ${join(target.shown, reportPath)}: ${errorMessage(error)}`, { cause: error }) }
      dependencies.stdout.write(`  Report  ${join(target.shown, reportPath)}\n\n`)
    } },
  ]
  for (const event of merged.events) for (const reporter of reporters) await reporter.onEvent(event)
  for (const reporter of reporters) await reporter.onRunEnd(merged.result)
}

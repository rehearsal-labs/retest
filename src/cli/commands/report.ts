import type { ExitCode } from '../../protocol/events.ts'
import type { RunFolder } from '../../store/read-run-folder.ts'
import type { CliDependencies, Command } from '../command.ts'
import { join, resolve } from 'node:path'
import { errorMessage } from '../../protocol/failures.ts'
import { defaultRunFolder } from '../../protocol/run-folder.ts'
import { reportPath, writeReport } from '../../reporters/html/write-report.ts'
import { parseArguments, value } from '../arguments.ts'
import { CliError, UsageError } from '../errors.ts'
import { shouldUseColor, terminalMarks } from '../terminal.ts'

const options = { output: value({ placeholder: '<dir>', description: 'With merge: new run folder for merged events, result, artifacts and report. Default: .retest/runs/<time>' }) }

export const reportCommand: Command = {
  name: 'report',
  usage: '<run-folder>',
  summary: 'Write an HTML report of a run folder',
  description: [
    `Writes ${reportPath} into the run folder from its events and result. It never runs a test or opens a browser.`,
    'A run that stopped early has no result.json; its result is rebuilt from events.jsonl and the report says it is incomplete.',
    `The report is one file that needs no server and loads nothing from the network. It replaces an earlier ${reportPath}.`,
    "Use report merge <folder>... to merge every share's run folder into one. It writes a summary and an HTML report.",
  ].join('\n'),
  options,
  notes:
    'Exit codes for one folder: 0 the report was written, 2 the folder cannot be read or the report cannot be written.\n' +
    'Exit codes for report merge: 0 every test passed, 1 a test failed its checks, 2 a share could not be read, is missing or mismatched, or the merged run could not check everything, 130 a share was interrupted, 143 a share was stopped by SIGTERM.',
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
    if (error instanceof RunFolderReadError) throw new CliError(error.message.includes(shown) ? error.message : `${shown}: ${error.message}`, { cause: error })
    throw error
  }
}

async function mergeCommand(folders: readonly string[], outputOption: string | undefined, dependencies: CliDependencies): Promise<ExitCode> {
  if (folders.length === 0) throw new UsageError('Name the run folders to merge, such as retest report merge runs/share-1 runs/share-2.')
  const shares = await Promise.all(folders.map(async (shown) => {
    const directory = resolve(dependencies.cwd, shown)
    return { shown, directory, folder: await readFolder(directory, shown) }
  }))
  const [{ mergeRuns, writeMergedRun }, { RunFolderReadError }, { RunFolderError, RunStore }, { createHumanReporter }, { buildReport }] = await Promise.all([
    import('../../store/merge-runs.ts'), import('../../store/read-run-folder.ts'), import('../../store/run-store.ts'), import('../../reporters/human.ts'), import('../../reporters/html/build-report.ts'),
  ])
  const shown = outputOption ?? defaultRunFolder(new Date())
  const directory = resolve(dependencies.cwd, shown)
  try {
    const merged = mergeRuns(shares)
    for (const warning of merged.warnings) dependencies.stderr.write(`warning: ${warning}\n`)
    const store = RunStore.create(directory)
    try { writeMergedRun(store, merged) } finally { store.close() }
    const human = createHumanReporter({ stdout: dependencies.stdout, stderr: dependencies.stderr, color: shouldUseColor(dependencies.stdout, dependencies.env), marks: terminalMarks(dependencies.stdout, dependencies.env), runFolder: shown, merged: true })
    // The merge started no server, so it prints no server's start line.
    for (const event of merged.events) if (event.type !== 'app.started' && event.type !== 'app.reused') human.onEvent(event)
    human.onRunEnd(merged.result)
    const html = await buildReport({ directory, shown, source: merged.source, result: merged.result, events: merged.events, warnings: merged.warnings })
    try { writeReport(directory, html) } catch (error) { throw new CliError(`Retest could not write ${join(shown, reportPath)}: ${errorMessage(error)}`, { cause: error }) }
    dependencies.stdout.write(`  Report  ${join(shown, reportPath)}\n\n`)
    return merged.result.exitCode
  } catch (error) {
    if (error instanceof RunFolderReadError || error instanceof RunFolderError) throw new CliError(error.message, { cause: error })
    throw error
  }
}

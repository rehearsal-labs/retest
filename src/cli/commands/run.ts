import type { LoadedConfig } from '../../config/loaded.ts'
import type { RecordingSettings } from '../../config/read-recording.ts'
import type { RecordingConfig } from '../../config/types.ts'
import type { ExitCode } from '../../protocol/events.ts'
import type { RunResult } from '../../protocol/result.ts'
import type { Reporter } from '../../reporters/reporter.ts'
import type { ChildOutput, RunApps, RunOptions, SingleBrowserName } from '../../runner/contract.ts'
import type { SessionCall } from '../../session/wire.ts'
import { defaultBrowsers, defaultWorkers } from '../../runner/workers.ts'
import type { CliDependencies, Command } from '../command.ts'
import type { ConnectSession } from './session.ts'
import { readdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { maxRetries } from '../../protocol/retries.ts'
import { defaultRunFolder } from '../../protocol/run-folder.ts'
import { defaultTimeouts, formatTimeouts, mergeTimeouts, parseTimeouts, type Timeouts } from '../../protocol/timeouts.ts'
import { retestCommand } from '../../reporters/commands.ts'
import { createStyle } from '../../reporters/style.ts'
import { interruptedExitCode } from '../../runner/outcome.ts'
import { checkShard, parseCount } from '../../runner/schedule.ts'
import { resolveSecrets } from '../../runner/secrets.ts'
import { answerText } from '../../session/answer-text.ts'
import { listWords } from '../../shared/list-words.ts'
import { relativePosixPath } from '../../shared/posix-path.ts'
import { isCodingAgent } from '../agent-detection.ts'
import { readTargetPairs } from '../app-pairs.ts'
import { flag, list, parseArguments, value, type FlagOption, type ListOption, type ParsedArguments, type ValueOption } from '../arguments.ts'
import { configBaseUrls, singleBaseUrl } from '../base-urls.ts'
import { defaultConfigFile, findConfig, missingConfig } from '../config-file.ts'
import { gitHubStepSummary, gitHubWorkspace, isContinuousIntegration, isGitHubActions, onlyInContinuousIntegration } from '../continuous-integration.ts'
import { CliError, UsageError } from '../errors.ts'
import { statIfPresent } from '../file-system.ts'
import { readTestScope, selectionArguments, selectionOptions } from '../selection.ts'
import { shouldUseColor, terminalMarks } from '../terminal.ts'
import { readFileArguments } from '../test-files.ts'
import { watchRun } from '../watch.ts'
import { configFile } from './session.ts'

const reporterNames = ['human', 'jsonl', 'agent', 'html', 'junit'] as const
const recordModes = ['off', 'on', 'on-failure'] as const
type ReporterName = (typeof reporterNames)[number]

const timeoutList = formatTimeouts(defaultTimeouts)

const options = {
  config: value({ placeholder: '<path>', description: `Config file. Default: ${defaultConfigFile}` }),
  browser: value({
    placeholder: '<name|path>',
    description: 'Run without a config, in chromium, firefox or webkit,\nor in the Chromium or Chrome at a path. Not allowed when a config exists',
  }),
  'base-url': list({
    placeholder: '<url>',
    description: 'Address relative page.goto paths resolve against.\nWith a config, app=url sets one app. Repeat for other apps',
  }),
  ...selectionOptions,
  reporter: value({
    placeholder: '<name>',
    description: `Terminal output: ${listWords(reporterNames)}. jsonl prints only event lines.\nhtml prints the human report and writes report.html in the run folder.\njunit prints the human report and writes junit.xml in the run folder`,
    choices: reporterNames,
  }),
  output: value({ placeholder: '<dir>', description: 'New folder for the run. Default: .retest/runs/<time>' }),
  timeouts: value({
    placeholder: '<list>',
    description: `Timeouts in milliseconds, such as action=500,test=3000.\nDefaults: ${timeoutList}`,
  }),
  workers: value({
    placeholder: '<n>',
    description: `How many test files run at once, each in its own process.\nDefault: half the cores, ${defaultWorkers()} here`,
  }),
  browsers: value({
    placeholder: '<n>',
    description: `How many browsers each target's tests are spread over, each worker keeping to one.\nDefault: one for each worker, ${defaultBrowsers(defaultWorkers())} here`,
  }),
  retries: value({
    placeholder: '<n>',
    description: `How many times a test that failed or ended in an error runs again,\nfrom 0 to ${maxRetries}. A test that passes on a retry is unsteady, never passed.\nNo retry runs after a time limit, a crashed process or a lost app server.\nDefault: the config's retries, or 0`,
  }),
  shard: value({ placeholder: '<i/n>', description: 'Run one share of the test files, such as 1/3.\nAn empty share exits 0 when other shares have tests' }),
  'repeat-each': value({ placeholder: '<n>', description: 'Run each chosen test n times.\nEvery repeat is its own result' }),
  playwright: flag('Run Playwright test files: @playwright/test resolves to Retest,\nas far as its compatibility goes. With no files, every .spec file under this folder'),
  'allow-only': flag('Run the tests marked only even when CI is set, which otherwise refuses them'),
  'update-screenshots': flag('Write every screenshot baseline the run compares against\nfrom the picture it took, and pass those checks'),
  'update-snapshots': flag('Write every ARIA baseline the run compares against\nfrom the tree it read, and pass those checks'),
  strict: flag('Fail the run on a rule\'s warning, even when the config says strict: false.\nA run is strict by default'),
  'no-strict': flag('Let a test with a rule\'s warning pass the run with exit 0'),
  headed: flag('Show every browser window'),
  agent: flag('Print the short report for coding agents'),
  'no-agent': flag('Print the report for people, even when a coding agent is detected'),
  keep: flag('Run one test, and keep its screen open as a session when it fails.\nPrints the short trace of a failure. Goes with --config, --target,\n--strict and --no-strict only'),
  record: value({
    placeholder: '<when>',
    description: `Record each test's app as video: ${listWords(recordModes)}.\nReplaces the config's record and keep. Refuses off when required is true`,
    choices: recordModes,
  }),
  watch: flag('Run the chosen tests, then watch for changes and run again.\nPress q or Ctrl+C to stop'),
}

/** The options `verify` takes as `run` takes them. */
export const runPlanOptions: { config: ValueOption; browser: ValueOption; 'base-url': ListOption; timeouts: ValueOption; output: ValueOption; playwright: FlagOption; agent: FlagOption; 'no-agent': FlagOption } = {
  config: options.config,
  browser: options.browser,
  'base-url': options['base-url'],
  timeouts: options.timeouts,
  output: options.output,
  playwright: options.playwright,
  agent: options.agent,
  'no-agent': options['no-agent'],
}

export const runCommand: Command = {
  name: 'run',
  usage: '[files...] [options]',
  summary: 'Run the tests in each file',
  description: [
    `Runs the tests with the apps and browsers in ${defaultConfigFile}, up to --workers files at once.`,
    'With no files, it runs every .retest.ts file under this folder. Add :line to a file to run the test on that line.',
    'Add #row after the line to run one row of a test.for, counted from 1, such as a.retest.ts:12#2.',
    'Without a config, --browser runs the named files in one browser: chromium, firefox, webkit, or a path.',
    'The run folder keeps events.jsonl, result.json, logs and screenshots.',
    'When a coding agent is detected, the short agent report is printed unless you pick --reporter or --no-agent.',
    'test.only keeps only the tests it marks, and the report warns. When CI is set, a run with test.only fails before any test runs, unless --allow-only is given.',
    'When GITHUB_ACTIONS is set, Retest prints a GitHub error annotation for each failed check. When GITHUB_STEP_SUMMARY is set, Retest adds a summary table to that file.',
    'With --keep it runs one test in the session holder. When the test fails, it prints the short trace and keeps the screen open for retest session.',
  ].join('\n'),
  options,
  notes: [
    'Exit codes: 0 every test passed or was unsteady, 1 a test failed its checks, 2 the run could not check everything, 130 interrupted, 143 stopped by SIGTERM.',
    'A test that passed with a rule\'s warning fails the run with exit 2. A test that checked nothing on the page gets such a warning. --no-strict, or strict: false in the config, lets such a run exit 0. The warnings are still printed. A test with raw Playwright access runs too, and its pass is listed as passed with raw access. An advisory AI check\'s warning never stops a run.',
  ].join('\n'),
  async run(args, dependencies) {
    const parsed = parseArguments(options, args)
    if (parsed.flag('keep')) return runKept(args, dependencies, connectClient)
    const plan = await planRun(parsed, dependencies)
    if (plan.options.apps.kind === 'config') await endProjectHolder(plan.options.apps.config.file, dependencies)
    const execute = async (current: RunPlan): Promise<ExitCode> => {
      const { reporters, onOutput } = await createReporters(current, dependencies)
      const [primary, ...extra] = reporters
      const watched = watchRunEnd(primary)
      const runOptions = { ...current.options, ...(onOutput === undefined ? {} : { onOutput }) }
      const result = await dependencies.runFiles(runOptions, [watched.reporter, ...extra])
      const unseen = result.failure
      if (unseen !== undefined && !isDeepStrictEqual(unseen, watched.shown()?.failure)) {
        const label = createStyle(shouldUseColor(dependencies.stderr, dependencies.env)).red('error')
        dependencies.stderr.write(`${label}: ${unseen.message}\n`)
      }
      return dependencies.signal.aborted ? interruptedExitCode(dependencies.signal) : result.exitCode
    }
    return parsed.flag('watch') ? watchRun({ plan, dependencies, execute }) : execute(plan)
  },
}

type WatchedReporter = { reporter: Reporter; shown: () => RunResult | undefined }

// A failure after the reporter's last call, such as a result.json that could not be written, or a
// reporter that broke, would otherwise end the run without a word.
function watchRunEnd(reporter: Reporter): WatchedReporter {
  let shown: RunResult | undefined
  return {
    reporter: {
      name: reporter.name,
      onEvent: (event) => reporter.onEvent(event),
      onRunEnd: (result, context) => {
        shown = result
        return reporter.onRunEnd(result, context)
      },
    },
    shown: () => shown,
  }
}

export type RunPlan = { options: RunOptions; reporter: ReporterName; runFolder: string }
type Parsed = ParsedArguments<typeof options>

// Every check happens here, before the runner starts, so a bad command line never begins a run.
/** A command line as `planRun` reads it: `run`'s, or `verify`'s, whose options `run` alone has read as not given. */
type PlanArguments = { positionals: string[]; given: string[]; value(name: string): string | undefined; list(name: string): string[]; flag(name: string): boolean }

/** Plans a run from its command line, for `run` and `verify`. */
export async function planRun(parsed: PlanArguments, dependencies: CliDependencies): Promise<RunPlan> {
  const { cwd } = dependencies
  const mode = await chooseMode(parsed, dependencies)
  const config = mode.kind === 'config' ? mode.config : undefined
  const playwright = parsed.flag('playwright')
  const scope = readTestScope({ cwd, positionals: parsed.positionals, config, flags: selectionArguments(parsed), playwright })
  const commandLineTimeouts = readTimeouts(parsed.value('timeouts'))
  const reporter = chooseReporter({
    reporter: parsed.value('reporter'),
    agent: parsed.flag('agent'),
    noAgent: parsed.flag('no-agent'),
    detected: isCodingAgent(dependencies.env),
  })
  const workers = readCount('--workers', parsed.value('workers'))
  const browsers = readCount('--browsers', parsed.value('browsers'))
  const retries = readCount('--retries', parsed.value('retries'), 0, maxRetries)
  const shardValue = parsed.value('shard') === undefined ? undefined : checkShard(parsed.value('shard') ?? '', '--shard')
  if (typeof shardValue === 'string') throw new UsageError(shardValue)
  const repeatEach = readCount('--repeat-each', parsed.value('repeat-each'))
  const forbidOnly = isContinuousIntegration(dependencies.env) && !parsed.flag('allow-only') ? onlyInContinuousIntegration : undefined
  if (parsed.flag('watch') && parsed.value('output') !== undefined) throw new UsageError('--watch runs more than once, so it cannot go with --output.')
  if (parsed.flag('watch') && parsed.flag('update-screenshots')) throw new UsageError('--watch runs more than once, so it cannot go with --update-screenshots.')
  if (parsed.flag('watch') && parsed.flag('update-snapshots')) throw new UsageError('--watch runs more than once, so it cannot go with --update-snapshots.')
  refuseBaselineUpdate(parsed, dependencies.env)
  const recording = recordingOverride(parsed.value('record'), config?.recording)
  const runFolder = parsed.value('output') ?? defaultRunFolder(new Date())
  const outputDir = resolve(cwd, runFolder)
  checkRunFolder(runFolder, outputDir)
  const apps = mode.kind === 'config' ? configApps(parsed, mode.config, dependencies) : browserApps(parsed, mode.browser, cwd)
  const runOptions: RunOptions = {
    files: scope.files,
    rootDir: cwd,
    apps,
    timeouts: mergeTimeouts(defaultTimeouts, config?.timeouts ?? {}, commandLineTimeouts),
    commandLineTimeouts,
    outputDir,
    headless: !parsed.flag('headed'),
    ...(scope.selection === undefined ? {} : { selection: scope.selection }),
    ...(workers === undefined ? {} : { workers }),
    ...(browsers === undefined ? {} : { browsers }),
    ...(shardValue === undefined ? {} : { shard: shardValue }),
    ...(repeatEach === undefined ? {} : { repeatEach }),
    ...(playwright ? { playwright: true as const } : {}),
    ...(forbidOnly === undefined ? {} : { forbidOnly }),
    ...(parsed.flag('update-screenshots') ? { updateScreenshots: true as const } : {}),
    ...(parsed.flag('update-snapshots') ? { updateSnapshots: true as const } : {}),
    ...strictOption(parsed),
    ...(retries === undefined ? {} : { retries }),
    ...(recording === undefined ? {} : { recording }),
    signal: dependencies.signal,
  }
  return { options: runOptions, reporter, runFolder }
}

// --strict changes nothing unless the config says strict: false; --no-strict lets a warned test pass the run.
function strictOption(parsed: Parsed): { strict?: boolean } {
  if (parsed.flag('strict') && parsed.flag('no-strict')) throw new UsageError('Use --strict or --no-strict, not both.')
  if (parsed.flag('strict')) return { strict: true }
  return parsed.flag('no-strict') ? { strict: false } : {}
}

// Coding agents and CI must not overwrite snapshot or screenshot baselines to make a run pass.
function refuseBaselineUpdate(parsed: PlanArguments, env: CliDependencies['env']): void {
  const flags = (['update-screenshots', 'update-snapshots'] as const).filter((name) => parsed.flag(name))
  if (flags.length === 0) return
  const who = isCodingAgent(env) || parsed.flag('agent') ? 'a coding agent' : isContinuousIntegration(env) ? 'CI' : undefined
  if (who === undefined) return
  const named = listWords(flags.map((name) => `--${name}`), 'and')
  throw new UsageError(`${named} cannot run from ${who}: baselines must not be overwritten to make a run pass. A person must run it locally in a terminal.`)
}

function readCount(flagName: string, value: string | undefined, least?: number, most?: number): number | undefined {
  if (value === undefined) return undefined
  const parsed = parseCount(value, flagName, least, most)
  if (typeof parsed === 'string') throw new UsageError(parsed)
  return parsed
}

function recordingOverride(mode: string | undefined, configured: RecordingSettings | undefined): RecordingConfig | undefined {
  if (mode === undefined) return undefined
  if (mode === 'off') {
    if (configured?.required === true) throw new UsageError('--record off cannot go with recording.required: true in the config. Remove --record off, or set recording.required to false.')
    return { record: false }
  }
  const apps = configured === undefined || configured.apps.size === 0 ? {} : { apps: Object.fromEntries(configured.apps) }
  const kept = configured === undefined ? {} : { fps: configured.fps, size: configured.size, required: configured.required, ...apps }
  return { ...kept, record: true, keep: mode === 'on-failure' ? 'failures' : 'all' }
}

type Mode = { kind: 'browser'; browser: string } | { kind: 'config'; config: LoadedConfig }

// A config and --browser are two ways to say what to run in, so only one may be given.
async function chooseMode(parsed: Parsed, dependencies: CliDependencies): Promise<Mode> {
  const given = parsed.value('config')
  const browser = parsed.value('browser')
  if (browser === undefined) {
    const config = await findConfig({ cwd: dependencies.cwd, given }, dependencies)
    if (config !== undefined) return { kind: 'config', config }
    throw new UsageError(
      `No ${defaultConfigFile} here. Run ${retestCommand} init to write one, or pass --browser chromium, firefox, webkit or a path to run without a config.`,
    )
  }
  if (given !== undefined) throw new UsageError('--browser runs without a config, so it cannot go with --config.')
  if (statIfPresent(resolve(dependencies.cwd, defaultConfigFile)) !== undefined) {
    throw new UsageError(`--browser runs without a config, but ${defaultConfigFile} is here. Leave out --browser to use its targets.`)
  }
  return { kind: 'browser', browser }
}

function browserApps(parsed: Parsed, browser: string, cwd: string): RunApps {
  const baseUrl = singleBaseUrl(parsed.list('base-url'))
  return { kind: 'browser', ...browserChoice(browser, cwd), ...(baseUrl === undefined ? {} : { baseUrl }) }
}

/**
 * A --browser value: chromium, firefox and webkit name an engine; anything else is a Chromium's path, so a
 * program named chromium in this folder is written ./chromium.
 */
export function browserChoice(browser: string, cwd: string): { browserName: SingleBrowserName } | { browserPath: string } {
  const engine = singleBrowserNames.find((name) => name === browser)
  return engine === undefined ? { browserPath: resolve(cwd, browser) } : { browserName: engine }
}

const singleBrowserNames: readonly SingleBrowserName[] = ['chromium', 'firefox', 'webkit']

function configApps(parsed: Parsed, config: LoadedConfig, dependencies: CliDependencies): RunApps {
  const baseUrls = configBaseUrls(parsed.list('base-url'), config)
  const secrets = resolveSecrets(config, dependencies.env)
  if (!secrets.ok) throw new CliError(secrets.failure.message)
  return { kind: 'config', config, ...(baseUrls === undefined ? {} : { baseUrls }), secrets: secrets.secrets }
}

function readTimeouts(text: string | undefined): Partial<Timeouts> {
  if (text === undefined) return {}
  const parsed = parseTimeouts(text)
  if (!parsed.ok) throw new UsageError(`--timeouts: ${parsed.failure.message}`)
  return parsed.value
}

type ReporterChoice = { reporter: string | undefined; agent: boolean; noAgent: boolean; detected: boolean }

function chooseReporter(choice: ReporterChoice): ReporterName {
  if (choice.agent && choice.noAgent) throw new UsageError('Use --agent or --no-agent, not both.')
  const named = reporterNames.find((name) => name === choice.reporter)
  if (named !== undefined && named !== 'agent' && choice.agent) {
    throw new UsageError(`--agent prints the agent report, so it cannot go with --reporter ${named}.`)
  }
  if (named === 'agent' && choice.noAgent) {
    throw new UsageError('--no-agent turns the agent report off, so it cannot go with --reporter agent.')
  }
  if (named !== undefined) return named
  if (choice.agent) return 'agent'
  return choice.detected && !choice.noAgent ? 'agent' : 'human'
}

// The runner guards this too, but stopping before any work is clearer.
function checkRunFolder(runFolder: string, outputDir: string): void {
  const stats = statIfPresent(outputDir)
  if (stats === undefined) return
  if (!stats.isDirectory()) throw new CliError(`${runFolder} is a file. Choose a new folder with --output.`)
  if (readdirSync(outputDir).length > 0) {
    throw new CliError(
      `${runFolder} already holds files. Retest never writes over a run; choose a new folder with --output.`,
    )
  }
}

type ChosenReporters = { reporters: [Reporter, ...Reporter[]]; onOutput?: (output: ChildOutput) => void }

// Only the reporters the run uses are loaded. This run keeps no screen, so the agent report can say how to keep one.
async function createReporters(plan: RunPlan, dependencies: CliDependencies): Promise<ChosenReporters> {
  const { reporter: name, runFolder } = plan
  const { stdout, stderr, env } = dependencies
  const strict = plan.options.strict ?? !(plan.options.apps.kind === 'config' && plan.options.apps.config.strict === false)
  const annotate = isGitHubActions(env) && name !== 'jsonl'
  const summaryFile = gitHubStepSummary(env)
  const extra = annotate || summaryFile !== undefined
    ? [(await import('../../reporters/github.ts')).createGitHubReporter({ stdout, annotate, summaryFile, workspace: gitHubWorkspace(env), runFolder, strict })]
    : []
  if (name === 'jsonl') return { reporters: [(await import('../../reporters/jsonl.ts')).createJsonlReporter({ stdout }), ...extra] }
  if (name === 'agent') return { reporters: [(await import('../../reporters/agent.ts')).createAgentReporter({ stdout, runFolder, plain: { strict: plan.options.strict } }), ...extra] }
  const { createHumanReporter } = await import('../../reporters/human.ts')
  const human = createHumanReporter({ stdout, stderr, color: shouldUseColor(stdout, env), marks: terminalMarks(stdout, env), runFolder })
  const directory = resolve(dependencies.cwd, runFolder)
  let primary: Reporter = human
  if (name === 'html') primary = (await import('../../reporters/html/reporter.ts')).createHtmlReporter({ terminal: human, stdout, runFolder, directory })
  if (name === 'junit') primary = (await import('../../reporters/junit.ts')).createJunitReporter({ terminal: human, stdout, runFolder, directory, strict })
  return { reporters: [primary, ...extra], onOutput: (output) => human.onOutput(output) }
}

// `retest run <file>[:line] --keep`: one call to the session holder, which runs the test with every rule a run has and
// keeps the screen of a test that fails. The command reads its arguments, makes the call, prints the answer, and exits
// with the run's own code. Everything else is the holder's.

// A plain run never reuses an app server a session holds: the project's session holder, when one runs, ends first, and
// the client says so to a later call naming one of its sessions. The client loads only for a run of a config.
export async function endProjectHolder(config: string, dependencies: CliDependencies): Promise<void> {
  const { SessionClient } = await import('../../session/client.ts')
  const ended = await new SessionClient({ config, env: dependencies.env, signal: dependencies.signal }).endForRun()
  if (!ended.ok) throw new CliError(ended.failure.message)
}

// The client loads only when a run keeps its screen.
const connectClient: ConnectSession = async (clientOptions) => new (await import('../../session/client.ts')).SessionClient(clientOptions)

// What a run that keeps its screen goes with: it runs one test, in the session holder, as the holder prints it. Every
// other option of `run` is refused by name, so an option added to `run` later is never dropped in silence.
// Typed by `run`'s own options, so an option renamed there is named here too.
const withKeep: readonly (keyof typeof options)[] = ['keep', 'config', 'target', 'strict', 'no-strict']

/**
 * Runs `retest run <file>[:line] --keep` through `connect`: the run call for its arguments, its answer printed, and the
 * run's own exit code.
 *
 * @example await runKept(['tests/checkout.retest.ts:3', '--keep'], dependencies, connect)
 */
export async function runKept(args: readonly string[], dependencies: CliDependencies, connect: ConnectSession): Promise<ExitCode> {
  const parsed = parseArguments(options, args)
  if (!parsed.flag('keep')) throw new UsageError('A run through the session holder keeps its screen: add --keep.')
  const given = parsed.value('config')
  if (given === undefined && statIfPresent(resolve(dependencies.cwd, defaultConfigFile)) === undefined) throw missingConfig('--keep runs a test of the config.')
  const config = configFile(given, dependencies)
  const call = keptRunCall(parsed, dependencies.cwd, dirname(config))
  const client = await connect({ config, env: dependencies.env, signal: dependencies.signal })
  const answer = await client.call(call)
  if (dependencies.signal.aborted) return interruptedExitCode(dependencies.signal)
  const shown = answerText(call, answer, Date.now())
  if (!shown.ok) throw new CliError(shown.text)
  if (shown.exitCode === undefined) throw new CliError('The session holder answered the run without its exit code.')
  dependencies.stdout.write(`${shown.text}\n`)
  return shown.exitCode
}

// The run call `--keep` makes: the one file named, as a path from the config's folder, the line and row after it, the
// targets `--target` names, and `--strict` or `--no-strict`. Nothing else goes with it.
function keptRunCall(parsed: Parsed, cwd: string, project: string): SessionCall {
  const given = parsed.given.filter((name) => !withKeep.some((allowed) => allowed === name))
  if (given.length > 0) {
    const allowed = listWords(withKeep.filter((name) => name !== 'keep').map((name) => `--${name}`), 'and')
    throw new UsageError(`--keep runs one test in the session holder, and goes only with ${allowed}, so it cannot go with ${listWords(given.map((name) => `--${name}`))}.`)
  }
  const [where, ...more] = parsed.positionals
  if (where === undefined || more.length > 0) throw new UsageError('--keep runs one test. Name its file and the line its test( starts on, such as tests/checkout.retest.ts:3.')
  const named = readFileArguments(cwd, [where])
  const [file] = named.files
  if (file === undefined || named.files.length > 1) throw new UsageError('--keep runs one test. Name its file and the line its test( starts on, such as tests/checkout.retest.ts:3.')
  const [place] = named.locations
  const targets = parsed.list('target')
  // Each is read as an app=name pair here; the holder checks the pairs against the config it reads.
  readTargetPairs(targets)
  return {
    call: 'run',
    args: {
      file: relativePosixPath(project, resolve(cwd, file)),
      ...(place === undefined ? {} : { line: place.line, ...(place.row === undefined ? {} : { row: place.row }) }),
      ...(targets.length === 0 ? {} : { targets }),
      ...strictOption(parsed),
      keep: 'on-failure',
    },
  }
}


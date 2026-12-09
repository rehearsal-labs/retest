import type { BrowserName } from '../../config/types.ts'
import type { ExitCode } from '../../protocol/events.ts'
import type { CliDependencies, Command } from '../command.ts'
import type { AnswerDefaults, AnswerFlags } from '../init/answers.ts'
import type { InstallEnd } from '../init/package-install.ts'
import type { InstallCommand, PackageManager } from '../init/package-manager.ts'
import type { FileChange, PackageJson } from '../init/project-files.ts'
import type { InitReport } from '../init/report.ts'
import type { SkillFile } from '../init/skill.ts'
import type { InitAnswers } from '../init/templates.ts'
import { join } from 'node:path'
import { browserNames } from '../../config/types.ts'
import { createStyle } from '../../reporters/style.ts'
import { interruptedExitCode } from '../../runner/outcome.ts'
import { listWords } from '../../shared/list-words.ts'
import { findTestFiles } from '../../shared/test-files.ts'
import { isCodingAgent, runningAgents } from '../agent-detection.ts'
import { flag, parseArguments, value, type ParsedArguments } from '../arguments.ts'
import { defaultConfigFile } from '../config-file.ts'
import { UsageError } from '../errors.ts'
import { statIfPresent } from '../file-system.ts'
import { chooseAgents, chooseInstall, gatherAnswers, readAgents, readApp } from '../init/answers.ts'
import { agentFiles, detectAgents, setUpMcp } from '../init/mcp.ts'
import { detectPackageManager, installCommand } from '../init/package-manager.ts'
import { createFile, ignoreRunFolders, missingPackages, readPackageJson, updatePackageJson } from '../init/project-files.ts'
import { renderChanges, renderInitReport } from '../init/report.ts'
import { agentsSkillFolder, claudeSkillFolder, installSkill, readSkill, skillDestinations } from '../init/skill.ts'
import { configSource, exampleTestFile, exampleTestSource, packageName, projectPackages, testTsconfigFile, testTsconfigSource, workflowFile, workflowSource } from '../init/templates.ts'
import { shouldUseColor } from '../terminal.ts'

const options = {
  app: value({ placeholder: '<name=url>', description: 'The app the tests open, such as web=http://localhost:3000' }),
  start: value({ placeholder: '<command>', description: 'The command that starts the app, such as "npm run dev"' }),
  browser: value({ placeholder: '<name>', description: `The browser: ${listWords(browserNames)}`, choices: browserNames }),
  ci: value({ placeholder: '<name>', description: 'Also write a workflow for this CI. The one there is: github', choices: ['github'] }),
  install: flag("Run the package manager's install without asking"),
  'no-install': flag('Leave the install to you, and print its command'),
  'no-skill': flag('Leave out the skill that teaches coding agents Retest'),
  mcp: value({ placeholder: '<names>', description: 'Set up the MCP server for these agents: claude, codex, grok-build, antigravity' }),
  'no-mcp': flag('Set up the MCP server for no coding agent'),
  yes: flag('Ask nothing, and take the default for each question without a flag'),
}

export const initCommand: Command = {
  name: 'init',
  usage: '[options]',
  summary: 'Set up a project: a config, an example test, a tsconfig and the packages',
  description: [
    `Writes ${defaultConfigFile}, ${exampleTestFile} and ${testTsconfigFile}, adds the test:e2e and typecheck:e2e`,
    'scripts to package.json, and adds .retest/ to .gitignore. A file that is already there is left as is.',
    `It adds ${packageName}, typescript and @types/node to devDependencies when package.json does not list them,`,
    "creating package.json when there is none, and then runs the package manager's install, such as npm install.",
    `It writes the skill that teaches coding agents Retest to ${agentsSkillFolder}, which Codex, Grok Build and`,
    `Antigravity CLI read, and to ${claudeSkillFolder}, which Claude Code reads. A skill already there is brought up to date.`,
    `It adds the retest mcp server to the file each agent you pick reads: ${listWords(Object.values(agentFiles).map((agent) => `${agent.file} for ${agent.label}`), 'and')}.`,
    'Other servers in the file stay. Run by a coding agent, it sets up that agent only.',
    'It asks questions only at a terminal where no coding agent is detected; each question has a flag.',
  ].join('\n'),
  options,
  notes: 'Exit codes: 0 the files are in place, 2 a flag or a file is wrong, a question had no answer or the install failed, 130 interrupted, 143 stopped by SIGTERM.',
  async run(args, dependencies) {
    const parsed = parseArguments(options, args)
    const flags = answerFlags(parsed)
    const installFlag = readInstallFlag(parsed)
    const mcpFlag = readAgents(parsed.value('mcp'), parsed.flag('no-mcp'))
    // The skill is read before anything is written, so a package that lost it stops init with the project unchanged.
    const skill = parsed.flag('no-skill') ? [] : readSkill()
    const { cwd, stdout } = dependencies
    const style = createStyle(shouldUseColor(stdout, dependencies.env))
    const packageJson = readPackageJson(cwd)
    const manager = detectPackageManager({ folder: cwd, declared: stringField(packageJson, 'packageManager'), userAgent: dependencies.env['npm_config_user_agent'] })
    const command = installCommand(manager, process.platform)
    const packages = missingPackages(packageJson, projectPackages(dependencies.version))
    const added = Object.keys(packages)
    const configExists = statIfPresent(join(cwd, defaultConfigFile)) !== undefined
    const interactive = dependencies.prompt.isTTY && stdout.isTTY && !isCodingAgent(dependencies.env) && !flags.yes
    stdout.write(`\n  ${style.bold(`Retest ${dependencies.version}`)}\n\n`)
    const answers = configExists ? undefined : await askAnswers(flags, { packageJson, manager, dependencies, interactive })
    if (!configExists && answers === undefined) return stopped(dependencies)
    const running = isCodingAgent(dependencies.env) ? runningAgents(dependencies.env) : undefined
    const agents = await chooseAgents({ flag: mcpFlag, running, detected: detectAgents(cwd, dependencies.env), yes: flags.yes, prompt: dependencies.prompt, interactive })
    if (agents === undefined) return stopped(dependencies)
    // The install is asked about only when init adds a package; --install runs it even when it adds none.
    const installing = added.length === 0 ? installFlag === true : await chooseInstall({ flag: installFlag, yes: flags.yes, command: command.text, packages: added, prompt: dependencies.prompt, interactive })
    if (installing === undefined) return stopped(dependencies)
    if (interactive && (!configExists || mcpFlag === undefined || (added.length > 0 && installFlag === undefined))) stdout.write('\n')
    const config: FileChange =
      answers === undefined ? { path: defaultConfigFile, change: 'left as is' } : createFile(cwd, defaultConfigFile, configSource(answers))
    const written = [config, createFile(cwd, exampleTestFile, exampleTestSource), createFile(cwd, testTsconfigFile, testTsconfigSource(projectTsconfig(cwd)))]
    const packageChanges = updatePackageJson(cwd, packageJson, packages)
    // A config that is there is read only for a workflow or an MCP entry, which name the variables of its secrets, and
    // after the install, since it imports the packages the install brings.
    const needsFacts = configExists && (agents.length > 0 || parsed.value('ci') === 'github')
    const ended = installing && needsFacts ? await startInstall(command, dependencies, '') : undefined
    if (ended !== undefined) stdout.write('\n')
    const facts = needsFacts ? await configFacts(cwd, dependencies) : undefined
    const mcp = setUpMcp(cwd, agents, { manager, secrets: facts?.variables ?? [], platform: process.platform, env: dependencies.env })
    const changes = [
      ...written,
      ...(parsed.value('ci') === 'github'
        ? [workflowChange(createFile(cwd, workflowFile, workflow(cwd, answers?.browser, facts)), manager)]
        : []),
      ...packageChanges,
      ignoreRunFolders(cwd),
      ...skillChanges(cwd, skill),
      ...mcp.map((setup) => setup.change),
    ]
    stdout.write(renderChanges(changes, style))
    for (const { byHand } of mcp) if (byHand !== undefined) stdout.write(`\n${byHand}`)
    if (needsFacts && facts?.variables === undefined) stdout.write(`\n  ${defaultConfigFile} did not load, so init named none of its secrets. Once it loads, run ${manager.exec} retest init again.\n`)
    const report: Omit<InitReport, 'install'> = { changes, unused: configExists ? unusedFlags(flags) : [], answers, packageJson, manager, style, testFiles: findTestFiles(cwd) }
    if (installing) return install({ report, command, dependencies, ended })
    stdout.write(renderInitReport({ ...report, install: { state: added.length === 0 ? 'not needed' : 'to do', command } }))
    return 0
  },
}

// The project's own tsconfig, as the tests' tsconfig extends it from the test folder.
function projectTsconfig(cwd: string): string | undefined {
  return statIfPresent(join(cwd, 'tsconfig.json'))?.isFile() === true ? '../tsconfig.json' : undefined
}

type AskContext = { packageJson: PackageJson | undefined; manager: PackageManager; dependencies: CliDependencies; interactive: boolean }

async function askAnswers(flags: AnswerFlags, context: AskContext): Promise<InitAnswers | undefined> {
  const { dependencies } = context
  const start = startCommand(context.packageJson, context.manager)
  const defaults: AnswerDefaults = {
    url: 'http://localhost:3000',
    ...(start === undefined ? {} : { start }),
    browser: flags.browser ?? 'chrome',
  }
  return gatherAnswers({ flags, defaults, prompt: dependencies.prompt, interactive: context.interactive })
}

type InstallStep = { report: Omit<InitReport, 'install'>; command: InstallCommand; dependencies: CliDependencies; ended: InstallEnd | undefined }

// The package manager writes to the terminal itself, between the files and the next steps, or before the files when
// init reads a config that is there. The files stay whatever becomes of it, and a failure names the command to run.
async function install({ report, command, dependencies, ended }: InstallStep): Promise<ExitCode> {
  const { stdout, stderr, signal } = dependencies
  const end = ended ?? (await startInstall(command, dependencies))
  if (signal.aborted) {
    stderr.write(`Stopped during ${command.text}. The files are written; run ${command.text} to install the packages.\n`)
    return interruptedExitCode(signal)
  }
  const problem = installProblem(end)
  stdout.write(renderInitReport({ ...report, install: { state: problem === undefined ? 'installed' : 'to do', command } }))
  if (problem === undefined) return 0
  stderr.write(`${command.text} ${problem}. The files are written; run ${command.text} yourself to install the packages.\n`)
  return 2
}

function startInstall(command: InstallCommand, dependencies: CliDependencies, before = '\n'): Promise<InstallEnd> {
  dependencies.stdout.write(`${before}  Running ${command.text}\n`)
  return dependencies.runInstall({ command, cwd: dependencies.cwd, signal: dependencies.signal })
}

function installProblem(end: InstallEnd): string | undefined {
  if (end.kind === 'not started') return `could not start: ${end.problem}`
  if (end.kind === 'signalled') return `was ended by ${end.signal}`
  return end.code === 0 ? undefined : `failed with exit code ${end.code}`
}

function stopped(dependencies: CliDependencies): 2 | 130 | 143 {
  const { stderr, signal } = dependencies
  if (signal.aborted) {
    stderr.write('Stopped. Nothing was written.\n')
    return interruptedExitCode(signal)
  }
  stderr.write('A question had no answer, so nothing was written.\n')
  return 2
}


function startCommand(packageJson: PackageJson | undefined, manager: PackageManager): string | undefined {
  const scripts = packageJson?.data['scripts']
  const has = (name: string): boolean => typeof scripts === 'object' && scripts !== null && Object.hasOwn(scripts, name)
  const script = ['dev', 'start'].find(has)
  return script === undefined ? undefined : `${manager.runScript} ${script}`
}

// One line for each place the skill goes. With --no-skill there are no files, and no line.
function skillChanges(cwd: string, skill: readonly SkillFile[]): FileChange[] {
  if (skill.length === 0) return []
  return skillDestinations.map((destination) => installSkill(cwd, destination, skill))
}

function workflowChange(change: FileChange, manager: PackageManager): FileChange {
  if (change.change !== 'created' || manager.name === 'npm') return change
  return { ...change, detail: `uses npm; change its install step for ${manager.name}` }
}

// The workflow installs the browser init chose, or those the targets of a config it left as it was run, and names the
// variables of that config's env() secrets.
function workflow(cwd: string, chosen: BrowserName | undefined, facts: ConfigFacts | undefined): string {
  if (facts === undefined || statIfPresent(join(cwd, workflowFile)) !== undefined) return workflowSource(chosen === undefined ? [] : [chosen])
  return workflowSource(facts.browsers, facts.variables)
}

/** The browsers a config's targets run, and the variables its env() secrets and judges' credentials read, if it loads. */
type ConfigFacts = { browsers: BrowserName[]; variables: string[] | undefined }

async function configFacts(cwd: string, dependencies: CliDependencies): Promise<ConfigFacts> {
  try {
    const loaded = await dependencies.loadConfig(join(cwd, defaultConfigFile))
    if (!loaded.ok) return { browsers: [], variables: undefined }
    const judged = [...(loaded.config.evaluation?.judges.values() ?? [])].flatMap((judge) => [...judge.credentials.values()])
    const sources = [...[...loaded.config.secrets.values()].map((secret) => secret.source), ...judged]
    const targets = [...loaded.config.apps.values()].flatMap((app) => [...app.targets.values()])
    const browsers = browserNames.filter((name) => targets.some((target) => 'browser' in target && target.browser === name))
    return { browsers, variables: [...new Set(sources.flatMap((source) => ('env' in source ? [source.env] : [])))] }
  } catch {
    return { browsers: [], variables: undefined }
  }
}

function unusedFlags(flags: AnswerFlags): string[] {
  return [
    ...(flags.app === undefined ? [] : ['--app']),
    ...(flags.start === undefined ? [] : ['--start']),
    ...(flags.browser === undefined ? [] : ['--browser']),
  ]
}

function stringField(packageJson: PackageJson | undefined, field: string): string | undefined {
  const found = packageJson?.data[field]
  return typeof found === 'string' ? found : undefined
}

function answerFlags(parsed: ParsedArguments<typeof options>): AnswerFlags {
  const text = parsed.value('app')
  const app = text === undefined ? undefined : readApp(text)
  const start = parsed.value('start')
  const browser = browserNames.find((name) => name === parsed.value('browser'))
  return {
    ...(app === undefined ? {} : { app }),
    ...(start === undefined ? {} : { start }),
    ...(browser === undefined ? {} : { browser }),
    yes: parsed.flag('yes'),
  }
}

// --install answers the install question yes, --no-install no, and neither leaves it to be asked.
function readInstallFlag(parsed: ParsedArguments<typeof options>): boolean | undefined {
  const install = parsed.flag('install')
  const skip = parsed.flag('no-install')
  if (install && skip) throw new UsageError('--install and --no-install answer the same question. Give one of them.')
  if (install) return true
  return skip ? false : undefined
}

import type { BrowserName } from '../../config/types.ts'
import type { CodingAgent } from '../agent-detection.ts'
import type { Prompt } from '../prompt.ts'
import type { InitAnswers } from './templates.ts'
import { browserNames } from '../../config/types.ts'
import { isWebUrl } from '../../protocol/url.ts'
import { listWords } from '../../shared/list-words.ts'
import { codingAgents } from '../agent-detection.ts'
import { splitPair } from '../app-pairs.ts'
import { UsageError } from '../errors.ts'
import { suggest } from '../suggest.ts'
import { agentFiles } from './mcp.ts'

/** An app and the address the tests open. */
export type AppAddress = { app: string; url: string }

/** The answers the command line gave. Each question has one. */
export type AnswerFlags = { app?: AppAddress; start?: string; browser?: BrowserName; yes: boolean }

/** What each question offers when nothing is typed. */
export type AnswerDefaults = { url: string; start?: string; browser: BrowserName }

export type AnswerContext = { flags: AnswerFlags; defaults: AnswerDefaults; prompt: Prompt; interactive: boolean }

/**
 * What the install question needs: the answer `--install` (true) or `--no-install` (false) gave, if either, `--yes`,
 * the install command and the packages it installs.
 */
export type InstallContext = { flag: boolean | undefined; yes: boolean; command: string; packages: readonly string[]; prompt: Prompt; interactive: boolean }

/** What the MCP question needs: the flags' list, the agents running `init` when one is, and the agents found. */
export type AgentContext = { flag: CodingAgent[] | undefined; running: CodingAgent[] | undefined; detected: readonly CodingAgent[]; yes: boolean; prompt: Prompt; interactive: boolean }

const defaultAppName = 'web'
const noStart = 'none'
const urlExample = 'http://localhost:3000'

/**
 * The answers, from the flags and then from questions. Questions are asked only when `interactive`; otherwise
 * `--app` or `--yes` must be given, and a question without a flag takes its default only with `--yes`. Undefined
 * when the person stops answering.
 *
 * @example await gatherAnswers({ flags, defaults, prompt, interactive: false })
 */
export async function gatherAnswers(context: AnswerContext): Promise<InitAnswers | undefined> {
  const { flags, defaults } = context
  const given = flags.app
  if (!context.interactive) {
    if (given === undefined && !flags.yes) {
      throw new UsageError(
        `init asks questions only at a terminal. Pass --app web=${urlExample}, with --start, --browser and --install if you need them, or --yes to take the defaults.`,
      )
    }
    const start = flags.start ?? (flags.yes ? defaults.start : undefined)
    return answers(given ?? { app: defaultAppName, url: defaults.url }, start, flags.browser ?? defaults.browser)
  }
  const app = given ?? (await askApp(context))
  if (app === undefined) return undefined
  const start = flags.start ?? (await askStart(context))
  if (start === undefined) return undefined
  const browser = flags.browser ?? (await askBrowser(context))
  if (browser === undefined) return undefined
  return answers(app, start === noStart ? undefined : start, browser)
}

/**
 * Whether to run the install: as `--install` or `--no-install` says, else as the person answers at a terminal, yes by
 * default, else yes only with `--yes`, as every question without a flag takes its default only with `--yes`. Undefined
 * when the person stops answering.
 *
 * @example await chooseInstall({ flag: undefined, yes: true, command: 'npm install', packages, prompt, interactive: false }) // true
 */
export async function chooseInstall(context: InstallContext): Promise<boolean | undefined> {
  if (context.flag !== undefined) return context.flag
  if (!context.interactive) return context.yes
  return ask<boolean>(context.prompt, `Install ${listWords(context.packages, 'and')} with ${context.command}? (yes)`, (answer) => {
    const word = answer.toLowerCase()
    if (word === '' || word === 'y' || word === 'yes') return accept(true)
    if (word === 'n' || word === 'no') return accept(false)
    return reject('Answer yes or no.')
  })
}

/**
 * The agents to set the MCP server up for: the flag's, else those running `init`, else at a terminal the person's pick
 * from a list with `detected` ticked, else `detected` with `--yes`. Undefined when the person stops answering.
 *
 * @example await chooseAgents({ flag: undefined, running: ['codex'], detected: [], yes: false, prompt, interactive: false }) // ['codex']
 */
export async function chooseAgents(context: AgentContext): Promise<CodingAgent[] | undefined> {
  const { detected } = context
  if (context.flag !== undefined) return context.flag
  if (context.running !== undefined) return context.running
  if (!context.interactive) return context.yes ? [...detected] : []
  const rows = codingAgents.map((agent) => `    [${detected.includes(agent) ? 'x' : ' '}] ${agent.padEnd(13)}${agentFiles[agent].label}`)
  const question = `Set up the Retest MCP server for which coding agents?\n${rows.join('\n')}\n  Names with commas, or none (${detected.length === 0 ? 'none' : detected.join(', ')})`
  return ask(context.prompt, question, (answer) => {
    if (answer === '') return accept([...detected])
    if (answer.toLowerCase() === 'none') return accept([])
    const agents = agentNames(answer)
    return agents.ok ? agents : reject(`Name ${listWords(codingAgents)}, with commas between, or answer none.${agents.problem}`)
  })
}

/** `--mcp` names the agents, `--no-mcp` none, and neither leaves them to be asked. @example readAgents('claude,codex', false) */
export function readAgents(text: string | undefined, none: boolean): CodingAgent[] | undefined {
  if (text !== undefined && none) throw new UsageError('--mcp and --no-mcp answer the same question. Give one of them.')
  const agents = text === undefined ? accept(none ? [] : undefined) : agentNames(text)
  if (agents.ok) return agents.value
  throw new UsageError(`--mcp takes ${listWords(codingAgents)}, with commas between, received ${JSON.stringify(text)}.${agents.problem}`)
}

function agentNames(text: string): Reading<CodingAgent[]> {
  const names = text.toLowerCase().split(/[\s,]+/).filter((name) => name !== '')
  const unknown = names.find((name) => !codingAgents.some((agent) => agent === name))
  if (unknown === undefined && names.length > 0) return accept(codingAgents.filter((agent) => names.includes(agent)))
  const guess = unknown === undefined ? undefined : suggest(unknown, codingAgents)
  return reject(guess === undefined ? '' : ` Did you mean ${guess}?`)
}

/**
 * `--app name=url`, or an address alone for an app named web.
 *
 * @example readApp('admin=http://localhost:4000') // { app: 'admin', url: 'http://localhost:4000' }
 */
export function readApp(text: string): AppAddress {
  const app = appAddress(text)
  if (app !== undefined) return app
  throw new UsageError(`--app takes name=url with a full http or https address, such as web=${urlExample}, received ${JSON.stringify(text)}.`)
}

function appAddress(text: string): AppAddress | undefined {
  const pair = splitPair(text)
  const url = pair?.value ?? text
  return isWebUrl(URL.parse(url)) ? { app: pair?.app ?? defaultAppName, url } : undefined
}

function answers(app: AppAddress, start: string | undefined, browser: BrowserName): InitAnswers {
  return { ...app, ...(start === undefined ? {} : { start }), browser }
}

async function askApp(context: AnswerContext): Promise<AppAddress | undefined> {
  return ask(context.prompt, `What should the tests open? (${context.defaults.url})`, (answer) => {
    const app = appAddress(answer === '' ? context.defaults.url : answer)
    return app === undefined ? reject(`Write a full http or https address, such as ${urlExample}.`) : accept(app)
  })
}

async function askStart(context: AnswerContext): Promise<string | undefined> {
  const offered = context.defaults.start === undefined ? noStart : `${context.defaults.start}, or ${noStart}`
  return ask(context.prompt, `How do you start the app? (${offered})`, (answer) => accept(answer === '' ? (context.defaults.start ?? noStart) : answer))
}

async function askBrowser(context: AnswerContext): Promise<BrowserName | undefined> {
  const { browser } = context.defaults
  return ask(context.prompt, `Which browser: ${listWords(browserNames)}? (${browser})`, (answer) => {
    const name = answer === '' ? browser : answer.toLowerCase()
    const known = browserNames.find((candidate) => candidate === name)
    if (known !== undefined) return accept(known)
    const guess = suggest(name, browserNames)
    return reject(`Answer ${listWords(browserNames)}.${guess === undefined ? '' : ` Did you mean ${guess}?`}`)
  })
}

type Reading<T> = { ok: true; value: T } | { ok: false; problem: string }

function accept<T>(value: T): Reading<T> {
  return { ok: true, value }
}

function reject<T>(problem: string): Reading<T> {
  return { ok: false, problem }
}

// An answer that does not fit is explained, and the question is asked again.
async function ask<T>(prompt: Prompt, question: string, read: (answer: string) => Reading<T>): Promise<T | undefined> {
  let problem = ''
  for (;;) {
    const answer = await prompt.ask(`${problem}  ${question} › `)
    if (answer === undefined) return undefined
    const reading = read(answer.trim())
    if (reading.ok) return reading.value
    problem = `  ${reading.problem}\n`
  }
}

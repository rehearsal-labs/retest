import type { Command } from '../command.ts'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { errorMessage } from '../../protocol/failures.ts'
import { listWords } from '../../shared/list-words.ts'
import { parseArguments } from '../arguments.ts'
import { CliError, UsageError } from '../errors.ts'
import { readTopic, topicNames } from '../init/skill.ts'
import { suggest } from '../suggest.ts'

const packageRoot: string = fileURLToPath(new URL('../../../', import.meta.url))

const docPages: Readonly<Record<string, string>> = {
  'docs/start': 'Get started',
  'docs/write': 'Write tests',
  'docs/run': 'Run tests',
  'docs/verify': 'Verify tests',
  'docs/score': 'Score a page',
  'docs/fix': 'Fix failures',
  'docs/ci': 'CI and containers',
  'docs/rules': 'Trust rules',
  'docs/from-playwright': 'From Playwright',
  'docs/phones-and-desktop': 'Phones and desktop',
  'docs/coding-agents': 'Coding agents',
  'docs/reference/README': 'Reference',
  'docs/reference/cli': 'CLI reference',
  'docs/reference/config': 'Configuration reference',
  'docs/reference/test-api': 'Test API reference',
  'docs/reference/matchers': 'Matchers reference',
  'docs/reference/artifacts-and-events': 'Artifacts and events reference',
  'docs/reference/host-api': 'Host API reference',
  'docs/reference/support-matrix': 'Support matrix',
}

export const guideCommand: Command = {
  name: 'guide',
  usage: '[topic]',
  summary: 'Print a skill topic or a documentation page',
  description: [
    'With no topic, prints what the skill is for and its topics, one line each.',
    'Name a skill topic to print it, such as retest guide fix.',
    'Run retest guide docs to list the documentation pages, or name a page such as retest guide docs/start.',
  ].join('\n'),
  options: {},
  notes: 'Exit codes: 0 the text is printed, 2 the topic is unknown or the file cannot be read.',
  async run(args, dependencies) {
    const { positionals } = parseArguments({}, args)
    if (positionals.length > 1) throw new UsageError('guide takes one topic at most.')
    const [topic] = positionals
    if (topic === undefined) {
      dependencies.stdout.write(readTopic(undefined))
      return 0
    }
    const topics = topicNames()
    if (topics.includes(topic)) {
      dependencies.stdout.write(readTopic(topic))
      return 0
    }
    if (topic === 'docs') {
      const lines = ['# Documentation pages', '', ...Object.entries(docPages).map(([name, title]) => `- ${name}: ${title}`)]
      dependencies.stdout.write(`${lines.join('\n')}\n`)
      return 0
    }
    if (Object.hasOwn(docPages, topic)) {
      dependencies.stdout.write(readDocPage(topic))
      return 0
    }
    throw unknownTopic(topic, topics)
  },
}

function readDocPage(name: string): string {
  const path = `${join(packageRoot, ...name.split('/'))}.md`
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    throw new CliError(`Retest's documentation page ${name} could not be read from ${path}: ${errorMessage(error)}. Install Retest again.`)
  }
}

function unknownTopic(topic: string, topics: readonly string[]): UsageError {
  const guess = suggest(topic, [...topics, 'docs', ...Object.keys(docPages)])
  const hint = guess === undefined ? ` The topics are ${listWords(topics, 'and')}.` : ` Did you mean ${guess}?`
  return new UsageError(`Unknown topic ${topic}.${hint}`)
}

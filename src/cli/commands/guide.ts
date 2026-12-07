import type { Command } from '../command.ts'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { listWords } from '../../shared/list-words.ts'
import { parseArguments } from '../arguments.ts'
import { CliError, UsageError } from '../errors.ts'
import { readTopic, topicNames } from '../init/skill.ts'
import { suggest } from '../suggest.ts'

const docsFolder: string = fileURLToPath(new URL('../../../docs/', import.meta.url))

export const guideCommand: Command = {
  name: 'guide',
  usage: '[topic]',
  summary: 'Print a topic of the skill that teaches coding agents Retest',
  description: [
    'With no topic, prints what the skill is for and its topics, one line each.',
    'Name a skill topic to print it, such as retest guide fix.',
    'Run retest guide docs to list the documentation pages, or name a page such as retest guide start or retest guide docs/write.',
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
    const pages = docPages(docsFolder)
    if (topic === 'docs') {
      if (pages.size === 0) throw new CliError(`Retest's documentation pages could not be read from ${docsFolder}.`)
      dependencies.stdout.write(formatDocIndex(pages, topics))
      return 0
    }
    const pagePath = resolveDocPage(topic, pages)
    if (pagePath !== undefined) {
      dependencies.stdout.write(readFileSync(pagePath, 'utf8'))
      return 0
    }
    throw unknownTopic(topic, topics, [...pages.keys()])
  },
}

function docPages(root: string): Map<string, string> {
  const pages = new Map<string, string>()
  if (!existsSync(root)) return pages
  const walk = (directory: string, prefix: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(directory, entry.name)
      if (entry.isDirectory()) walk(full, prefix === '' ? entry.name : `${prefix}/${entry.name}`)
      else if (entry.isFile() && entry.name.endsWith('.md')) {
        const stem = entry.name.slice(0, -'.md'.length)
        const name = prefix === '' ? stem : `${prefix}/${stem}`
        pages.set(name, full)
      }
    }
  }
  walk(root, '')
  return pages
}

function resolveDocPage(topic: string, pages: ReadonlyMap<string, string>): string | undefined {
  const stripped = topic.replace(/^docs\//, '').replace(/\.md$/, '')
  return pages.get(stripped)
}

function formatDocIndex(pages: ReadonlyMap<string, string>, skillTopics: readonly string[]): string {
  const lines = ['# Documentation pages', '']
  for (const [name, fullPath] of pages) {
    const command = skillTopics.includes(name) ? `docs/${name}` : name
    const heading = /^# (.+)$/m.exec(readFileSync(fullPath, 'utf8'))?.[1] ?? name
    lines.push(`- ${command}: ${heading}`)
  }
  return `${lines.join('\n')}\n`
}

function unknownTopic(topic: string, topics: readonly string[], docs: readonly string[]): UsageError {
  const guess = suggest(topic, [...topics, ...docs])
  const hint = guess === undefined ? ` The topics are ${listWords(topics, 'and')}.` : ` Did you mean ${guess}?`
  return new UsageError(`Unknown topic ${topic}.${hint}`)
}

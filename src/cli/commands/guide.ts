import type { Command } from '../command.ts'
import { listWords } from '../../shared/list-words.ts'
import { parseArguments } from '../arguments.ts'
import { UsageError } from '../errors.ts'
import { readTopic, topicNames } from '../init/skill.ts'
import { suggest } from '../suggest.ts'

export const guideCommand: Command = {
  name: 'guide',
  usage: '[topic]',
  summary: 'Print a topic of the skill that teaches coding agents Retest',
  description: [
    'With no topic, prints what the skill is for and its topics, one line each.',
    'Name a topic to print it, such as retest guide fix.',
    'The text is the skill that retest init writes into a project for coding agents.',
  ].join('\n'),
  options: {},
  notes: 'Exit codes: 0 the text is printed, 2 the topic is unknown or the skill cannot be read.',
  async run(args, dependencies) {
    const { positionals } = parseArguments({}, args)
    if (positionals.length > 1) throw new UsageError('guide takes one topic at most.')
    const [topic] = positionals
    if (topic !== undefined) {
      const topics = topicNames()
      if (!topics.includes(topic)) throw unknownTopic(topic, topics)
    }
    dependencies.stdout.write(readTopic(topic))
    return 0
  },
}

function unknownTopic(topic: string, topics: readonly string[]): UsageError {
  const guess = suggest(topic, topics)
  const hint = guess === undefined ? ` The topics are ${listWords(topics, 'and')}.` : ` Did you mean ${guess}?`
  return new UsageError(`Unknown topic ${topic}.${hint}`)
}

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { CliError } from '../../src/cli/errors.ts'
import { readSkill, readTopic, skillFolder, topicNames } from '../../src/cli/init/skill.ts'
import { fakeCli } from './cli-fixtures.ts'
import { temporaryFolder } from './reporters-fixtures.ts'

async function call(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const fake = fakeCli({ cwd: temporaryFolder() })
  const code = await fake.cli(args)
  return { code, stdout: fake.stdout.text, stderr: fake.stderr.text }
}

function skillText(path: string): string {
  return readFileSync(join(skillFolder, ...path.split('/')), 'utf8')
}

describe('retest guide', () => {
  test('with no topic, prints SKILL.md without its front matter: what the skill is for, then each topic on one line', async () => {
    const { code, stdout, stderr } = await call(['guide'])
    assert.equal(code, 0, stderr)
    assert.equal(stderr, '')
    assert.match(stdout, /^# Retest\n/)
    assert.ok(skillText('SKILL.md').endsWith(stdout), 'the rest of SKILL.md, as it is')
    assert.doesNotMatch(stdout, /^---$|^name: |^description: /m)
    assert.match(stdout, /Never change a check to get green\./)
    for (const topic of topicNames()) {
      assert.match(stdout, new RegExp(`^- \\[${topic}\\]\\(references/${topic}\\.md\\): \\S.*$`, 'm'), topic)
    }
  })

  test('prints each topic exactly as its file holds it', async () => {
    assert.deepEqual(topicNames(), ['fix', 'playwright', 'refused', 'rules', 'shape', 'write'])
    for (const topic of topicNames()) {
      const { code, stdout, stderr } = await call(['guide', topic])
      assert.equal(code, 0, `${topic}: ${stderr}`)
      assert.equal(stdout, skillText(`references/${topic}.md`), topic)
    }
    assert.match((await call(['guide', 'rules'])).stdout, /^# The nine rules\n/)
  })

  test('an unknown topic fails, with the topic it is close to or else every topic', async () => {
    const close = await call(['guide', 'rlues'])
    assert.equal(close.code, 2)
    assert.equal(close.stdout, '')
    assert.equal(close.stderr, 'error: Unknown topic rlues. Did you mean rules?\nSee retest help guide.\n')
    const far = await call(['guide', 'deploy'])
    assert.equal(far.code, 2)
    assert.equal(far.stderr, 'error: Unknown topic deploy. The topics are fix, playwright, refused, rules, shape and write.\nSee retest help guide.\n')
  })

  test('takes one topic at most, and no options', async () => {
    const two = await call(['guide', 'fix', 'rules'])
    assert.equal(two.code, 2)
    assert.equal(two.stderr, 'error: guide takes one topic at most.\nSee retest help guide.\n')
    const option = await call(['guide', '--json'])
    assert.equal(option.code, 2)
    assert.match(option.stderr, /^error: Unknown option --json\./)
  })

  test('is in the list of commands, which points coding agents to it', async () => {
    const { stdout } = await call(['--help'])
    assert.match(stdout, /\n {2}guide \[topic\] {13}Print a topic of the skill that teaches coding agents Retest\n/)
    assert.match(stdout, /\nCoding agents learn to fix and write tests with retest guide\.\n/)
  })
})

describe('reading the skill', () => {
  test('a skill folder that is not there is named, with what to do', () => {
    const missing = join(temporaryFolder(), 'skill')
    for (const read of [() => topicNames(missing), () => readSkill(missing), () => readTopic(undefined, missing)]) {
      assert.throws(read, (error: unknown) => error instanceof CliError && error.message.startsWith(`Retest's skill could not be read from ${missing}: `) && error.message.endsWith('. Install Retest again.'))
    }
  })

  test('the files init copies are SKILL.md and the topics, and nothing else in the folder', () => {
    assert.deepEqual(
      readSkill().map((file) => file.path),
      ['SKILL.md', ...topicNames().map((topic) => `references/${topic}.md`)],
    )
  })
})

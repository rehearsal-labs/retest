import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { describe, test } from 'node:test'
import { commands } from '../../src/cli/cli.ts'
import { readTextIfPresent } from '../../src/cli/file-system.ts'
import { readSkill, skillDestinations, skillFolder, topicNames } from '../../src/cli/init/skill.ts'
import { isPlainObject } from '../../src/protocol/schema.ts'

// A screen, as a terminal shows one: a line longer than the width takes a row for every width it fills.
const screenRows = 50
const screenColumns = 100

const skill = readSkill()
const entry = skill.find((file) => file.path === 'SKILL.md')?.text ?? ''

/** A command line the skill tells a reader to type: `retest`, then its words, a quoted line staying one word. */
type Usage = { file: string; words: string[] }

// The lines of a text that are code: every line of a fenced block, every line indented four spaces or more, and each
// code span of any other line.
function codeOf(text: string): string[] {
  const code: string[] = []
  let fenced = false
  for (const line of text.split(/\r?\n/)) {
    if (line.trimStart().startsWith('```')) {
      fenced = !fenced
      continue
    }
    if (fenced || /^ {4,}\S/.test(line)) code.push(line)
    else code.push(...[...line.matchAll(/`([^`]+)`/g)].map((match) => match[1] ?? ''))
  }
  return code
}

function usagesIn(file: string, text: string): Usage[] {
  return codeOf(text).flatMap((line) =>
    [...line.matchAll(/(?:^|\s)retest\s+(.+)$/g)].map((match) => ({ file, words: (match[1] ?? '').match(/"[^"]*"|\S+/g) ?? [] })),
  )
}

// The text outside code, where the writing rules apply.
function proseOf(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, '')
    .replace(/`[^`]*`/g, '')
    .split(/\r?\n/)
    .filter((line) => !/^ {4,}\S/.test(line))
    .join('\n')
}

// The commands the skill may name before they are built: the list items of STATUS.md's Commands section, each
// opening with its command. Without the file the list is empty.
function pendingCommands(): string[] {
  const status = readTextIfPresent(join(skillFolder, 'STATUS.md')) ?? ''
  const section = /^## Commands\r?\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(status)?.[1] ?? ''
  return [...section.matchAll(/^- `(retest [^`]+)`/gm)].map((match) => match[1] ?? '')
}

// The subcommands a command's usage names first, as `<open|close|list>`; none for a command without them.
function subcommandsOf(command: { readonly usage: string }): string[] {
  return /^<([a-z|-]+)>/.exec(command.usage)?.[1]?.split('|') ?? []
}

describe('the skill', () => {
  test('SKILL.md opens with the front matter every tool reads: a name that matches its folder, and a description', () => {
    const front = /^---\r?\nname: (?<name>.+)\r?\ndescription: (?<description>.+)\r?\n---\r?\n/.exec(entry)
    assert.ok(front?.groups !== undefined, 'name and description, and nothing else, between the two --- lines')
    const { name = '', description = '' } = front.groups
    assert.match(name, /^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'lowercase letters, digits and single hyphens')
    assert.ok(name.length <= 64, 'a name of 64 characters at most')
    for (const destination of skillDestinations) assert.equal(basename(destination), name, `${destination} is named after the skill`)
    assert.ok(description.length > 0 && description.length <= 1024, 'a description of 1 to 1024 characters')
    assert.doesNotMatch(description, /^[>|'"[{&*!%@`]|: | #/, 'a plain one-line value, read the same by every YAML reader')
  })

  test("SKILL.md's list names every topic once, in the line that links its file", () => {
    const listed = [...entry.matchAll(/^- \[(?<name>[a-z-]+)\]\(references\/(?<file>[a-z-]+)\.md\): (?<line>.+)$/gm)]
    assert.deepEqual(listed.map((match) => match.groups?.['name']).sort(), topicNames())
    for (const match of listed) assert.equal(match.groups?.['file'], match.groups?.['name'])
  })

  test('says the rule that must be in it: never change a check to get green; stop and report instead', () => {
    for (const path of ['SKILL.md', 'references/fix.md']) {
      const text = skill.find((file) => file.path === path)?.text ?? ''
      assert.match(text, /Never change a check to get green\./, path)
      assert.match(text, /stop and report instead/, path)
    }
  })

  test('the rules topic has the nine rules, R1 to R9, each with what Retest says and what to do instead', () => {
    const rules = skill.find((file) => file.path === 'references/rules.md')?.text ?? ''
    const ids = ['secret-stays-out', 'must-check', 'no-model-decides', 'unfinished-is-not-a-pass', 'failure-is-final', 'runner-judges', 'real-input', 'nothing-unasked', 'whole-text']
    const blocks = rules.split(/\n(?=\*\*R\d )/).slice(1)
    assert.deepEqual(blocks.map((block) => /^\*\*(R\d) ([a-z-]+)\.\*\*/.exec(block)?.slice(1, 3).join(' ')), ids.map((id, index) => `R${index + 1} ${id}`))
    for (const block of blocks) {
      assert.match(block, /\n- Retest says: \S/, block)
      assert.match(block, /\n- Instead: \S/, block)
    }
    assert.match(rules, /There are no checks in this test\./)
    assert.match(rules, /Nothing in this test checked the page\./)
  })

  test('each file fits on one screen', () => {
    for (const file of skill) {
      const rows = file.text.replace(/\r?\n$/, '').split(/\r?\n/).reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / screenColumns)), 0)
      assert.ok(rows <= screenRows, `${file.path} takes ${rows} rows of ${screenColumns} columns, more than ${screenRows}`)
    }
  })

  test('is written in plain sentences: no em dash, no exclamation mark, no line ending in spaces', () => {
    for (const file of skill) {
      assert.doesNotMatch(file.text, /[–—]/, `${file.path} has a dash`)
      assert.doesNotMatch(proseOf(file.text), /!/, `${file.path} has an exclamation mark`)
      assert.doesNotMatch(file.text, /[ \t]+\r?$/m, `${file.path} has a line ending in spaces`)
      assert.ok(file.text.endsWith('\n'), `${file.path} ends with a line break`)
    }
  })

  test('every command it names is in the command table, or listed in STATUS.md as not built yet', () => {
    const pending = pendingCommands()
    const usages = skill.flatMap((file) => usagesIn(file.path, file.text))
    assert.ok(usages.length >= 10, `the skill names its commands: ${usages.length} found`)
    for (const { file, words } of usages) {
      const [name = '', second = ''] = words
      const written = `retest ${words.join(' ')} in ${file}`
      const command = commands.find((candidate) => candidate.name === name)
      if (command === undefined) {
        const subcommand = /^[a-z][\w-]*$/.test(second) ? ` ${second}` : ''
        assert.ok(pending.includes(`retest ${name}${subcommand}`) || pending.includes(`retest ${name}`), `${written}: no command ${name}, and STATUS.md does not list it`)
        continue
      }
      const subcommands = subcommandsOf(command)
      if (subcommands.length > 0 && /^[a-z][\w-]*$/.test(second)) assert.ok(subcommands.includes(second) || pending.includes(`retest ${name} ${second}`), `${written}: ${name} has no ${second}, and STATUS.md does not list it`)
      for (const option of words.filter((word) => word.startsWith('--')).map((word) => word.slice(2))) {
        assert.ok(Object.hasOwn(command.options, option) || pending.includes(`retest ${name} --${option}`), `${written}: ${name} has no --${option}, and STATUS.md does not list it`)
      }
      if (name === 'guide' && second !== '' && !second.startsWith('<')) assert.ok(topicNames().includes(second), `${written}: there is no topic ${second}`)
    }
  })

  test("STATUS.md lists only what the command table does not have, so it is taken off once it is built", () => {
    for (const listed of pendingCommands()) {
      const [, name = '', rest = ''] = /^retest (\S+)(?: (.+))?$/.exec(listed) ?? []
      const command = commands.find((candidate) => candidate.name === name)
      if (command === undefined) continue
      const [word = ''] = rest.split(' ')
      if (!rest.startsWith('--') && subcommandsOf(command).length > 0) {
        assert.ok(!subcommandsOf(command).includes(word), `STATUS.md lists ${listed}, and ${name} has ${word}`)
        continue
      }
      assert.ok(rest.startsWith('--'), `STATUS.md lists ${listed}, and the command table has ${name}`)
      assert.ok(!Object.hasOwn(command.options, rest.slice(2)), `STATUS.md lists ${listed}, and ${name} has ${rest}`)
    }
  })

  test('the package ships SKILL.md and the topics, and leaves STATUS.md out', () => {
    const manifest: unknown = JSON.parse(readFileSync(join(skillFolder, '..', 'package.json'), 'utf8'))
    assert.ok(isPlainObject(manifest))
    const files: unknown = manifest['files']
    assert.ok(Array.isArray(files))
    const skillFiles = files.filter((shipped: unknown) => typeof shipped === 'string' && shipped.startsWith('skill/'))
    assert.deepEqual(skillFiles, ['skill/SKILL.md', 'skill/references/*.md'])
  })
})

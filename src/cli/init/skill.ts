import type { FileChange } from './project-files.ts'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { errorMessage } from '../../protocol/failures.ts'
import { CliError } from '../errors.ts'
import { readTextIfPresent } from '../file-system.ts'

/** One file of the skill: its path inside the skill, written with `/`, and its text. */
export type SkillFile = { path: string; text: string }

/**
 * The skill's folder in the package, `skill/` beside `src/` and `dist/`. This file sits three folders below the
 * package's root both as source and as built code, so one path serves both.
 */
export const skillFolder: string = fileURLToPath(new URL('../../../skill/', import.meta.url))

/** The file a coding agent reads first. Its list of topics is what `retest guide` prints with no topic. */
export const skillEntry = 'SKILL.md'

const topicFolder = 'references'

/** Where Codex and Cursor read a project's skills. The folder's name is the skill's `name`, as the Agent Skills format asks. */
export const agentsSkillFolder = '.agents/skills/retest'

/** Where Claude Code reads a project's skills. It does not read `.agents/skills`. */
export const claudeSkillFolder = '.claude/skills/retest'

/** Every place `init` puts the skill in a project. */
export const skillDestinations: readonly string[] = [agentsSkillFolder, claudeSkillFolder]

/**
 * The names of the skill's topics, from its `references` folder, in name order.
 *
 * @example topicNames() // ['fix', 'playwright', 'refused', 'rules', 'shape', 'write']
 */
export function topicNames(folder: string = skillFolder): string[] {
  let entries: string[]
  try {
    entries = readdirSync(join(folder, topicFolder))
  } catch (error) {
    throw missingSkill(folder, error)
  }
  return entries.filter((name) => name.endsWith('.md')).map((name) => name.slice(0, -'.md'.length)).sort()
}

/**
 * The files `init` copies: SKILL.md, then each topic. Nothing else in the skill's folder is copied.
 *
 * @example readSkill().map((file) => file.path) // ['SKILL.md', 'references/fix.md', ...]
 */
export function readSkill(folder: string = skillFolder): SkillFile[] {
  const paths = [skillEntry, ...topicNames(folder).map((name) => `${topicFolder}/${name}.md`)]
  return paths.map((path) => ({ path, text: readSkillText(folder, path) }))
}

/**
 * The text `retest guide` prints: one topic, or with no topic SKILL.md without its front matter, which holds the
 * overview and the list of topics.
 *
 * @example readTopic('fix') // '# Fix a red test\n...'
 */
export function readTopic(topic: string | undefined, folder: string = skillFolder): string {
  if (topic !== undefined) return readSkillText(folder, `${topicFolder}/${topic}.md`)
  return readSkillText(folder, skillEntry).replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n(?:\r?\n)*/, '')
}

/**
 * Writes the skill's files under `destination` in a project, and says what it did: created when none of them was
 * there, updated when any was missing or different, and left as is when every one already holds this version's text.
 * Files in that folder that are not the skill's are left alone.
 *
 * @example installSkill('/work', '.claude/skills/retest', readSkill()) // { path: '.claude/skills/retest/', change: 'created' }
 */
export function installSkill(root: string, destination: string, files: readonly SkillFile[]): FileChange {
  let found = 0
  let written = 0
  for (const file of files) {
    const absolute = join(root, ...destination.split('/'), ...file.path.split('/'))
    const existing = readTextIfPresent(absolute)
    if (existing !== undefined) found++
    if (existing === file.text) continue
    try {
      mkdirSync(dirname(absolute), { recursive: true })
      writeFileSync(absolute, file.text)
    } catch (error) {
      throw new CliError(`${destination}/${file.path} could not be written: ${errorMessage(error)}`)
    }
    written++
  }
  const path = `${destination}/`
  if (written === 0) return { path, change: 'left as is' }
  return { path, change: found === 0 ? 'created' : 'updated' }
}

function readSkillText(folder: string, path: string): string {
  try {
    return readFileSync(join(folder, ...path.split('/')), 'utf8')
  } catch (error) {
    throw missingSkill(folder, error)
  }
}

function missingSkill(folder: string, error: unknown): CliError {
  return new CliError(`Retest's skill could not be read from ${folder}: ${errorMessage(error)}. Install Retest again.`)
}

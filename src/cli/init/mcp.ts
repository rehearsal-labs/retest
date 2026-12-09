import type { CodingAgent } from '../agent-detection.ts'
import type { Environment } from '../terminal.ts'
import type { PackageManager } from './package-manager.ts'
import type { FileChange } from './project-files.ts'
import { existsSync, lstatSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, delimiter, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { hostVariable, programFileName } from '../../media/host.ts'
import { isPlainObject } from '../../protocol/schema.ts'
import { codingAgents } from '../agent-detection.ts'
import { readTextIfPresent } from '../file-system.ts'

/** Each agent's name, the file in a project it reads MCP servers from, and the command it installs. */
export const agentFiles: Readonly<Record<CodingAgent, { label: string; file: string; command: string }>> = {
  claude: { label: 'Claude Code', file: '.mcp.json', command: 'claude' },
  codex: { label: 'Codex', file: '.codex/config.toml', command: 'codex' },
  'grok-build': { label: 'Grok Build', file: '.cursor/mcp.json', command: 'grok' },
  antigravity: { label: 'Antigravity CLI', file: '.agents/mcp_config.json', command: 'agy' },
}

/** How the project runs a package's binary, the variables the config's secrets read, and where `init` runs. */
export type McpServer = { manager: PackageManager; secrets: readonly string[]; platform: NodeJS.Platform; env: Environment }

/** What `init` did to one agent's file, and the lines to add by hand when it could not change the file safely. */
export type McpSetup = { change: FileChange; byHand?: string }

// How each JSON file names a variable of the agent's environment. Antigravity CLI gives the server its own
// environment and expands no such name, so its entry names none.
const references: Readonly<Record<Exclude<CodingAgent, 'codex'>, ((name: string) => string) | undefined>> = {
  claude: (name) => (name === 'TMPDIR' ? '${TMPDIR:-/tmp}' : `\${${name}}`),
  'grok-build': (name) => `\${env:${name}}`,
  antigravity: undefined,
}

/** The agents whose command is on PATH or whose MCP file is in `root`. @example detectAgents(cwd, env) // ['claude'] */
export function detectAgents(root: string, env: Environment): CodingAgent[] {
  const folders = (hostVariable(env, 'PATH') ?? '').split(delimiter).filter((folder) => isAbsolute(folder))
  return codingAgents.filter((agent) => existsSync(join(root, agentFiles[agent].file)) || folders.some((folder) => existsSync(join(folder, programFileName(agentFiles[agent].command)))))
}

/**
 * Adds the retest server to each agent's file in `root`. Other servers and settings stay, and a file whose entry is
 * already right is left byte for byte. @example setUpMcp(cwd, ['claude'], { manager, secrets, platform: 'darwin' })
 */
export function setUpMcp(root: string, agents: readonly CodingAgent[], server: McpServer): McpSetup[] {
  const [command = 'npx', ...rest] = server.manager.exec.split(' ')
  const launch = { command, args: [...rest, 'retest', 'mcp'] }
  // The config's secrets, PATH and the temporary folder, so the server reaches the session holder a terminal reaches.
  const variables = [...new Set([...server.secrets, 'PATH', ...(server.platform === 'win32' ? ['TEMP', 'TMP'] : ['TMPDIR'])])]
  // Grok Build's docs give its Cursor file no default for a variable, so a TMPDIR unset here is left out of its entry.
  const grok = hostVariable(server.env, 'TMPDIR') === undefined ? variables.filter((name) => name !== 'TMPDIR') : variables
  return agents.map((agent) => (agent === 'codex' ? codexSetup(root, launch, variables) : jsonSetup(root, agent, launch, agent === 'grok-build' ? grok : variables)))
}

function jsonSetup(root: string, agent: Exclude<CodingAgent, 'codex'>, launch: { command: string; args: string[] }, variables: readonly string[]): McpSetup {
  const { file, label } = agentFiles[agent]
  const reference = references[agent]
  const env = reference === undefined ? undefined : Object.fromEntries(variables.map((name) => [name, reference(name)]))
  // Antigravity CLI ends a tool call after 180 seconds unless told otherwise, and a run can take minutes.
  const entry = env === undefined ? { ...launch, timeoutSeconds: 600 } : { type: 'stdio', ...launch, env }
  if (linksOut(root, file)) return byHand(file, `${file} is behind a link that leads outside the project, so init left it as is. Add the retest server yourself:`, JSON.stringify({ mcpServers: { retest: entry } }, null, 2))
  const text = readTextIfPresent(join(root, file))
  const parsed = ((): unknown => { try { return JSON.parse(text ?? '{}') } catch { return undefined } })()
  const data = isPlainObject(parsed) ? parsed : undefined
  const servers = data?.['mcpServers'] ?? {}
  if (data === undefined || !isPlainObject(servers)) {
    return byHand(file, `${file} is not a JSON object of mcpServers, so init left it as is. Add the retest server yourself:`, JSON.stringify({ mcpServers: { retest: entry } }, null, 2))
  }
  const found = isPlainObject(servers['retest']) ? servers['retest'] : {}
  // The person's own variables, values and timeout stay, and the ones the server needs are added after them.
  const kept = isPlainObject(found['env']) ? found['env'] : {}
  const added = Object.entries(env ?? {}).filter(([name]) => !Object.hasOwn(kept, name))
  const timeout = Object.hasOwn(found, 'timeoutSeconds') ? { timeoutSeconds: found['timeoutSeconds'] } : {}
  const next = { ...found, ...entry, ...timeout, ...(env === undefined ? {} : { env: { ...kept, ...Object.fromEntries(added) } }) }
  if (JSON.stringify(found) === JSON.stringify(next)) return changed(file, 'left as is', label)
  mkdirSync(dirname(join(root, file)), { recursive: true })
  writeFileSync(join(root, file), `${JSON.stringify({ ...data, mcpServers: { ...servers, retest: next } }, null, /^\{\r?\n([ \t]+)/.exec(text ?? '')?.[1] ?? 2)}\n`)
  return changed(file, text === undefined ? 'created' : 'updated', label)
}

// Without a TOML parser, init adds the table to a file that has none, and checks one that is there line by line.
function codexSetup(root: string, launch: { command: string; args: string[] }, variables: readonly string[]): McpSetup {
  const { file } = agentFiles.codex
  const list = (items: readonly string[]): string => `[${items.map((item) => JSON.stringify(item)).join(', ')}]`
  // Codex ends a tool call after 60 seconds unless told otherwise, and a run can take minutes.
  const lines = [`command = ${JSON.stringify(launch.command)}`, `args = ${list(launch.args)}`, `env_vars = ${list(variables)}`, 'tool_timeout_sec = 600']
  const table = `[mcp_servers.retest]\n${lines.join('\n')}`
  if (linksOut(root, file)) return byHand(file, `${file} is behind a link that leads outside the project, so init left it as is. Add these lines to it yourself:`, table)
  const text = readTextIfPresent(join(root, file))
  const rows = (text ?? '').split('\n').map((line) => line.trim())
  const start = rows.findIndex((row) => /^\[\s*(?:mcp_servers|"mcp_servers"|'mcp_servers')\s*\.\s*(?:retest|"retest"|'retest')\s*\]\s*(?:#.*)?$/.test(row))
  const end = rows.findIndex((row, index) => index > start && row.startsWith('['))
  const own = start === -1 ? [] : rows.slice(start + 1, end === -1 ? undefined : end)
  // A table is right with each line, and with any timeout the person set.
  const right = lines.every((line) => own.includes(line) || (line.startsWith('tool_') && own.some((row) => /^tool_timeout_sec\s*=/.test(row))))
  const label = 'Codex, once you trust the project'
  if (start !== -1 && right) return changed(file, 'left as is', label)
  if (start !== -1) return byHand(file, `${file} has a retest table that init does not change. Check that it holds these lines:`, table)
  if (rows.some((row) => /^(?:\[\s*(?:mcp_servers|"mcp_servers"|'mcp_servers')\s*\]|(?:mcp_servers|"mcp_servers"|'mcp_servers')\s*[=.])/.test(row))) {
    return byHand(file, `${file} sets its MCP servers in a form init does not edit. Add these lines to it yourself:`, table)
  }
  mkdirSync(dirname(join(root, file)), { recursive: true })
  writeFileSync(join(root, file), `${text ?? ''}${text === undefined || text === '' || text.endsWith('\n') ? '' : '\n'}${(text ?? '').trim() === '' ? '' : '\n'}${table}\n`)
  return changed(file, text === undefined ? 'created' : 'updated', label)
}

// Whether a file of the project, or a folder on its way, is a link that leads outside the project or to nothing.
function linksOut(root: string, file: string): boolean {
  const real = (path: string): string | undefined => {
    try {
      if (lstatSync(path, { throwIfNoEntry: false }) !== undefined) return realpathSync(path)
    } catch {
      return undefined
    }
    const parent = dirname(path)
    const folder = parent === path ? undefined : real(parent)
    return folder === undefined ? undefined : join(folder, basename(path))
  }
  try {
    const place = real(join(root, file))
    const inside = place === undefined ? undefined : relative(realpathSync(root), place)
    return inside === undefined || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)
  } catch {
    return true
  }
}

function changed(path: string, change: FileChange['change'], label: string): McpSetup {
  return { change: { path, change, detail: `retest server for ${label}` } }
}

function byHand(path: string, message: string, lines: string): McpSetup {
  const indented = lines.split('\n').map((line) => `    ${line}`).join('\n')
  return { change: { path, change: 'left as is', detail: 'set the retest server by hand, below' }, byHand: `  ${message}\n${indented}\n` }
}

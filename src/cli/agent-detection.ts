import type { Environment } from './terminal.ts'
import { isEnabled } from './continuous-integration.ts'

/** The coding agents `init` sets the Retest MCP server up for, in the order it names them. */
export const codingAgents = ['claude', 'codex', 'grok-build', 'antigravity'] as const
export type CodingAgent = (typeof codingAgents)[number]

/**
 * Variables that coding agents set in the shells they run commands in. `CLAUDECODE` is set by Claude
 * Code, `CODEX_THREAD_ID` and `CODEX_SANDBOX` by Codex, `CURSOR_AGENT` by Grok Build (formerly Cursor),
 * `ANTIGRAVITY_AGENT` by Antigravity CLI, `GEMINI_CLI` by Gemini CLI, and `AGENT` and `AI_AGENT` are the
 * generic names any agent may set.
 */
export const agentVariables: readonly string[] = [
  'CLAUDECODE',
  'CODEX_THREAD_ID',
  'CODEX_SANDBOX',
  'CURSOR_AGENT',
  'ANTIGRAVITY_AGENT',
  'GEMINI_CLI',
  'AGENT',
  'AI_AGENT',
]

const agentsByVariable: Readonly<Record<string, CodingAgent>> = { CLAUDECODE: 'claude', CODEX_THREAD_ID: 'codex', CODEX_SANDBOX: 'codex', CURSOR_AGENT: 'grok-build', ANTIGRAVITY_AGENT: 'antigravity' }

/**
 * Whether a coding agent is running Retest, going by its environment.
 *
 * @example isCodingAgent({ CLAUDECODE: '1' }) // true
 */
export function isCodingAgent(env: Environment): boolean {
  return agentVariables.some((name) => isEnabled(env[name]))
}

/** The agents of `codingAgents` running Retest. @example runningAgents({ CODEX_SANDBOX: 'seatbelt' }) // ['codex'] */
export function runningAgents(env: Environment): CodingAgent[] {
  return codingAgents.filter((agent) => Object.entries(agentsByVariable).some(([name, named]) => named === agent && isEnabled(env[name])))
}

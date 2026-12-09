import type { Environment } from './terminal.ts'

const offValues = new Set(['', '0', 'false'])
export const isEnabled = (value: string | undefined): boolean => value !== undefined && !offValues.has(value.trim().toLowerCase())
const nonEmpty = (value: string | undefined): string | undefined => value?.trim() || undefined

/**
 * Whether Retest runs in continuous integration, going by the `CI` variable that most CI services set, GitHub
 * Actions and GitLab CI among them. `0` and `false` mean it is not, as they do for a coding agent's variables.
 *
 * @example isContinuousIntegration({ CI: 'true' }) // true
 */
export function isContinuousIntegration(env: Environment): boolean {
  return isEnabled(env['CI'])
}

/** Whether Retest runs inside GitHub Actions, going by `GITHUB_ACTIONS`. */
export const isGitHubActions = (env: Environment): boolean => isEnabled(env['GITHUB_ACTIONS'])

/** The file path GitHub Actions sets in `GITHUB_STEP_SUMMARY`, or undefined when absent or blank. */
export const gitHubStepSummary = (env: Environment): string | undefined => nonEmpty(env['GITHUB_STEP_SUMMARY'])

/** The repository root GitHub Actions sets in `GITHUB_WORKSPACE`, or undefined when absent or blank. */
export const gitHubWorkspace = (env: Environment): string | undefined => nonEmpty(env['GITHUB_WORKSPACE'])

/** Why a run in CI refuses `test.only`, and how to run it anyway, as the refusal ends. */
export const onlyInContinuousIntegration = 'CI is set: remove test.only, or pass --allow-only to run it anyway.'

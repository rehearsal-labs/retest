import type { InputDispatch } from '../driver/contract.ts'
import type { CommandResult } from '../protocol/commands.ts'
import { s, type Schema } from '../protocol/schema.ts'

// What decides a picture: the app's picture rules and the guard on pictures. Text redaction hides a secret's value in
// every text Retest writes, but never in pixels: a screenshot or a frame shows whatever the screen showed. So whether
// pixels of an app may be taken, and kept from judges, is decided here, from the config's rules and from what the driver
// says of the field a secret is typed into.

/** Whether an app's pixels may be taken at all. */
type PixelPermission = 'allowed' | 'never'

/**
 * What the config allows for one app. `screenshots` covers every single capture: the screenshot taken when a test
 * fails, each step's picture, the screenshots an AI check sends its judge, and a screenshot comparison's pictures.
 * `recordings` covers frames: saved video and live frames. Both are allowed unless the config says `never`; allowing
 * recordings does not turn recording on, which a run does only when asked. An agent session, whose host reads no
 * config, has the default rules.
 */
export type AppPixelRules = { readonly screenshots: PixelPermission; readonly recordings: PixelPermission }

/** The rules of an app the config says nothing about. */
export const defaultAppPixelRules: AppPixelRules = Object.freeze({ screenshots: 'allowed', recordings: 'allowed' })

/** The rules as a config writes them; a key left out is allowed. */
export type AppPixelRulesInput = { screenshots?: PixelPermission; recordings?: PixelPermission }

const permission = s.enum(['allowed', 'never'])

/** The schema of an app's rules in a config, for the config's validation. */
export const appPixelRulesSchema: Schema<AppPixelRulesInput> = s.object({ screenshots: s.optional(permission), recordings: s.optional(permission) })

/**
 * An app's rules with every key filled in.
 *
 * @example appPixelRules({ recordings: 'never' }) // { screenshots: 'allowed', recordings: 'never' }
 */
export function appPixelRules(input: AppPixelRulesInput | undefined): AppPixelRules {
  return Object.freeze({ screenshots: input?.screenshots ?? 'allowed', recordings: input?.recordings ?? 'allowed' })
}

/**
 * What a picture is for: a failed test, an AI check's judge, a screenshot comparison, or a step in a run that records.
 * The guard on pictures refuses the first two while it is on.
 */
export type ScreenshotUse = 'failure' | 'evaluation' | 'comparison' | 'step'

/** Why a capture was not taken: the app's rules forbid it, or a secret may be on screen. */
type WithheldReason = 'app_rules' | 'secret_entry'

/**
 * May a capture be taken or kept. A withheld one says why in words a report can show; it never quotes a value.
 */
export type PixelDecision = { readonly capture: true } | { readonly capture: false; readonly withheld: WithheldReason; readonly message: string }

/**
 * Whether a capture of `app` for `use` may be taken: never when the app's rules allow no screenshots. A marked session,
 * one a typed secret may show in, sends no picture to a judge and keeps no failure picture. The words for a failure
 * picture say so, and say that the step pictures and video go on when the run records `app` (`recorded`).
 */
export function decidePixels(rules: AppPixelRules, marked: boolean, app: string, use: ScreenshotUse, recorded = false): PixelDecision {
  if (rules.screenshots === 'never') return { capture: false, withheld: 'app_rules', message: `The config does not allow screenshots of ${app}, so Retest took none.` }
  if (!marked || (use !== 'failure' && use !== 'evaluation')) return { capture: true }
  const failed = `Retest took no failure screenshot of ${app} because a secret it typed may show there.${recorded ? ` Step pictures and video of ${app} may show the secret.` : ''}`
  return { capture: false, withheld: 'secret_entry', message: use === 'failure' ? failed : markMessage(app) }
}

/**
 * Whether a secret fill's answer takes off the mark set before it: the driver says the field masks its text, or that no
 * input was sent. Any other answer, one without `masks` too, leaves the session marked.
 */
export function secretHidden(result: CommandResult, input: InputDispatch | undefined): boolean {
  return result.ok ? result.kind === 'fill' && result.masks === true : input === 'not_sent'
}

/** Why Retest took no picture of a marked session's app. */
export const markMessage = (app: string): string => `Retest took no picture of ${app} because a secret it typed may show there.`

import type { CommandResult } from '../protocol/commands.ts'
import type { RecordIdentity } from '../protocol/identity.ts'
import { s, type Schema } from '../protocol/schema.ts'

// The pixel capture policy. Text redaction hides a secret's value in every text Retest writes, but never in pixels: a
// screenshot or a frame shows whatever the screen showed. So whether pixels of an app may be taken, and kept from
// judges, is decided here, from the config's rules and from what the driver says of the field a secret is typed into.

/** Whether an app's pixels may be taken at all. */
export type PixelPermission = 'allowed' | 'never'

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
 * A single capture: when a test failed, for an AI check's judge, a screenshot comparison, or
 * a step's picture in a run that records.
 */
export type ScreenshotUse = 'failure' | 'evaluation' | 'comparison' | 'step'

/** Why a capture was not taken: the app's rules forbid it, or a secret may be on screen. */
export type WithheldReason = 'app_rules' | 'secret_entry'

/**
 * May a capture be taken or kept. A withheld one says why in words a report can show; it never quotes a value.
 */
export type PixelDecision = { readonly capture: true } | { readonly capture: false; readonly withheld: WithheldReason; readonly message: string }

/**
 * One capture to decide on. `identity` is the session it shows, `use` what the capture is for.
 */
export type PixelRequest = { readonly identity: RecordIdentity; readonly use: ScreenshotUse }

/**
 * Whether a capture may be taken: never when the app's rules allow no screenshots. A secret typed into a field that does
 * not mask its text marks its session until it ends, and then no picture goes to a judge and no failure picture is kept.
 */
export function decidePixels(rules: AppPixelRules, marked: boolean, { identity, use }: PixelRequest): PixelDecision {
  if (rules.screenshots === 'never') return { capture: false, withheld: 'app_rules', message: `The config does not allow screenshots of ${identity.app}, so Retest took none.` }
  return marked && (use === 'failure' || use === 'evaluation') ? { capture: false, withheld: 'secret_entry', message: markMessage(identity.app) } : { capture: true }
}

/** Whether a secret's fill marks its session: the driver says its field does not mask. A failed fill says nothing. */
export function secretShown(result: CommandResult): boolean {
  return result.ok && result.kind === 'fill' && result.masks === false
}

/** Why Retest took no picture of a marked session's app. */
export const markMessage = (app: string): string => `Retest took no picture of ${app}: a secret was typed into a field there that shows its text.`

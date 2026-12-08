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

export type WebEngine = 'chromium' | 'firefox' | 'webkit'

/**
 * What the driver read of the field a secret's keys go to, in the same call that checks the field before the first
 * key, and again once the last key is in. A web field is the element itself: for an `<input>`, `inputType` is its
 * `type` property, which reads `text` for a type the browser does not know; `editable` is an element edited through
 * `contenteditable`. A native field is the element's type as the platform's accessibility tree gives it, such as
 * `TextField` or `SecureTextField`. `unread` is a field the driver could not read, with why.
 */
export type FieldFact =
  | { readonly kind: 'web'; readonly engine: WebEngine; readonly element: 'input'; readonly inputType: string; readonly reveals?: true }
  | { readonly kind: 'web'; readonly engine: WebEngine; readonly element: 'textarea' | 'editable' | 'other' }
  | { readonly kind: 'native'; readonly platform: 'ios' | 'macos'; readonly elementType: string }
  | { readonly kind: 'unread'; readonly reason: string }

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
 * What the driver read of the field a secret went into, after the last key and on each later read (C-063, C-064). The
 * field `masks` what it holds, `shows` it, holds nothing (`empty`), is out of its document but may come back (`gone`), or
 * its document is gone (`ended`), so this element can show nothing again; `unread` is a read that did not answer. A
 * field the browser puts back into another document is for the page's looks to find (`PageLook`), and a field whose
 * document is gone stays withheld until a look sees the next document painted, since an engine can keep the old
 * document's pixels on screen until then.
 * `changed` is true when, since the read before, the field's `type` was set or the field was put back into its
 * document, which a read cannot see after the fact. `sentUs` is when the read was sent and `answeredUs` when its answer
 * came, on the run's clock: what the read saw holds from `sentUs` back to the read before, and the field may have
 * shown what it held until `answeredUs`.
 */
export type FieldRead = {
  readonly state: 'masks' | 'shows' | 'empty' | 'gone' | 'ended' | 'unread'
  readonly changed: boolean
  readonly sentUs: number
  readonly answeredUs: number
}

/** Whether the driver reads the field again: `watch` while a secret may still be in it, `done` once nothing of it can show it. */
export type FieldWatchAnswer = 'watch' | 'done'

/**
 * A look at the documents of a page a secret was typed in, for a field that shows its text and holds a secret typed
 * there: a field `holds` the secret named, none does (`clear`), or the look did not answer (`unread`). A browser puts a
 * text field's value back after a reload or a move through history, so another document can hold what was typed into
 * this one. A clear look says whether the page's top document, and each frame whose watched field's document went, has
 * `painted` since it came up, as the browser counts a paint, and whether each has `rendered` at all, which a document
 * whose rendering is held, as by a stylesheet it waits for, has not: until then an engine can still show the document
 * before it. `sentUs` and `answeredUs` are as a field read's: what the look found held from `sentUs` back to the look
 * before, and a field may have shown what it held until `answeredUs`.
 */
export type PageLook =
  | { readonly state: 'clear'; readonly painted: boolean; readonly rendered: boolean; readonly sentUs: number; readonly answeredUs: number }
  | { readonly state: 'unread'; readonly sentUs: number; readonly answeredUs: number }
  | { readonly state: 'holds'; readonly secret: string; readonly sentUs: number; readonly answeredUs: number }

/**
 * The driver's side of a watched fill (C-063, C-064): the run's clock, the field as read just before the first key,
 * and each read after the last. `found` must be called before any key goes, and `read` again and again while it
 * answers `watch`. The policy decides on every capture of the session from these reads alone.
 */
export type SecretFieldWatch = {
  /** The run's clock, in whole microseconds: a read's `sentUs` and `answeredUs`, and `found`'s `readUs`. */
  clock(): number
  /** The field the keys go to, as read at `readUs`, just before the first key. */
  found(fact: FieldFact, readUs: number): void
  /** A read of the field after the last key, or a later one. */
  read(read: FieldRead): FieldWatchAnswer
  /**
   * Whether the page is to be looked at now: from the moment a secret went, or may have gone, into a field that shows
   * its text, or a field that masked one left its document while the page stayed, until the session ends.
   */
  looking(): boolean
  /** A look at the page, again and again while `looking` says so and it answers `watch`. */
  look(look: PageLook): FieldWatchAnswer
}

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

import { rawAccessHas } from './raw-access.ts'

// The one form of a refusal of something of Playwright's that Retest leaves out of 0.6.0 (phase-d-scope's gaps that
// stay): what it is, why when the reason helps, what to use instead when Retest has something, and the raw access
// sentence when raw Playwright access really has it. A member of Retest's objects (src/api/left-out.ts), an option of a
// member, an argument's form, a config key and an address all say it in these words, so "unknown option" and "unknown
// key" are left for a name that is nobody's.

/** Something left out: as a test or a config writes it, and what its refusal says. */
export type LeftOut = {
  readonly what: string
  readonly why?: string | undefined
  readonly instead?: string | undefined
  readonly raw: boolean
}

/**
 * The sentence a refusal of something left out says.
 *
 * @example leftOutSentence({ what: 'page.pdf()', raw: true }) // 'page.pdf() is not in Retest. Raw Playwright access has page.pdf(): give the test { raw: true } and call page.raw().'
 * @example leftOutSentence({ what: 'slowMo', raw: false }) // 'slowMo is not in Retest.'
 */
export function leftOutSentence(part: LeftOut): string {
  const why = part.why === undefined ? '.' : `: ${part.why}.`
  const instead = part.instead === undefined ? '' : ` ${part.instead}`
  const raw = part.raw ? ` ${rawAccessHas(part.what)}` : ''
  return `${part.what} is not in Retest${why}${instead}${raw}`
}

/**
 * What a `goto` to an address that is neither http nor https says on every driver (C-159).
 *
 * @example gotoSchemeRefusal('data:') // 'goto() to a data: address is not in Retest: goto opens http and https addresses. Raw Playwright access has …'
 */
export function gotoSchemeRefusal(protocol: string): string {
  return leftOutSentence({ what: `goto() to a ${protocol} address`, why: 'goto opens http and https addresses', raw: true })
}

// SURFACE C-161's reason, word for word.
const sandbox = 'it can turn off the sandbox or the popup blocker, or open a debugging port'

/** The launch and context options a browser target leaves out (C-161), by their config key. */
export const leftOutTargetKeys: Readonly<Record<string, LeftOut>> = {
  bypassCSP: { what: 'bypassCSP', raw: false },
  javaScriptEnabled: { what: 'javaScriptEnabled', raw: false },
  contrast: { what: 'contrast', raw: false },
  slowMo: { what: 'slowMo', raw: false },
  downloadsPath: { what: 'downloadsPath', instead: "A download's path() and saveAs() give its file.", raw: false },
  args: { what: 'args', why: sandbox, raw: false },
  ignoreDefaultArgs: { what: 'ignoreDefaultArgs', why: sandbox, raw: false },
  firefoxUserPrefs: { what: 'firefoxUserPrefs', why: sandbox, raw: false },
}

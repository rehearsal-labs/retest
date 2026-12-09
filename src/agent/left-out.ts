import type { Failure } from '../protocol/failures.ts'
import type { LeftOut } from '../protocol/left-out.ts'
import { failure } from '../protocol/failures.ts'
import { leftOutSentence, leftOutTargetKeys } from '../protocol/left-out.ts'

// The session library's extras that stay out of 0.6.0, since the door uses none of them (SURFACE C-109, C-115, C-117,
// C-118, C-119; phase-d-scope's gaps that stay). Each is refused where an agent meets it, in the words of the other
// left-out refusals (src/protocol/left-out.ts), so "unknown key" and "unknown option" are left for a name that is
// nobody's. The names are Playwright's.

// C-161's launch options, refused in the config's words.
const asTheConfigSays = ['args', 'ignoreDefaultArgs', 'firefoxUserPrefs', 'slowMo'] as const
const fromTheConfig: Record<string, LeftOut> = Object.fromEntries(
  asTheConfigSays.flatMap((key) => {
    const leftOut = leftOutTargetKeys[key]
    return leftOut === undefined ? [] : [[key, leftOut] as const]
  }),
)

/** C-109: Playwright's launch options, given to an agent host or to one of its targets. */
export const leftOutLaunchKeys: Readonly<Record<string, LeftOut>> = {
  ...fromTheConfig,
  chromiumSandbox: { what: 'chromiumSandbox', why: leftOutTargetKeys['args']?.why, raw: false },
  devtools: { what: 'devtools', raw: false },
  downloadsPath: { what: 'downloadsPath', raw: false },
  env: { what: 'env', raw: false },
  handleSIGHUP: { what: 'handleSIGHUP', raw: false },
  handleSIGINT: { what: 'handleSIGINT', raw: false },
  handleSIGTERM: { what: 'handleSIGTERM', raw: false },
  logger: { what: 'logger', raw: false },
  proxy: { what: 'a proxy for agent sessions', raw: false },
  timeout: { what: 'timeout', instead: "The host's timeouts.setup is how long a launch may take.", raw: false },
  tracesDir: { what: 'tracesDir', why: "Playwright's trace keeps what a session typed, a secret among it, in a file Retest does not redact (R1)", raw: false },
}

/** A target's own keys, which an agent host takes on each target and not beside them. */
export const targetOnlyKeys: ReadonlySet<string> = new Set(['engine', 'executablePath', 'channel', 'headless'])

const emulation: LeftOut = { what: 'emulation for an agent session', instead: 'A session opens on the viewport its request names.', raw: false }
const downloads: LeftOut = { what: 'a download folder for an agent session', instead: 'A test catches a download with page.download().', raw: false }

/** C-115 and C-118: a proxy, emulation and downloads on a session's open request, as Playwright's context options. */
export const leftOutOpenKeys: Readonly<Record<string, LeftOut>> = {
  proxy: { what: 'a proxy for an agent session', raw: false },
  ...Object.fromEntries(
    ['deviceScaleFactor', 'hasTouch', 'isMobile', 'userAgent', 'screen', 'locale', 'timezoneId', 'geolocation', 'permissions', 'colorScheme', 'reducedMotion', 'forcedColors', 'contrast', 'offline', 'javaScriptEnabled'].map((key) => [key, emulation]),
  ),
  acceptDownloads: downloads,
}

/** One problem line of an option an agent meets left out, as `<key>: <sentence>`, with no full stop of its own. */
export function leftOutLine(key: string, leftOut: LeftOut): string {
  return `${key}: ${leftOutSentence(leftOut).replace(/\.$/, '')}`
}

const oneFrame = 'a frame is one PNG of the page as the driver encoded it'

/** C-117: the options of `frame()` beyond its time, as Playwright's screenshot options. */
const leftOutFrameOptions: Readonly<Record<string, string | undefined>> = {
  type: oneFrame,
  scale: oneFrame,
  fullPage: oneFrame,
  clip: oneFrame,
  omitBackground: oneFrame,
  animations: oneFrame,
  caret: oneFrame,
  mask: oneFrame,
  maskColor: oneFrame,
  style: oneFrame,
  path: 'a frame comes back in its answer and is never written to a file',
  timeout: undefined,
}

/**
 * Why `frame()` refuses the options it was given, or undefined when it takes them: an option left out by name, any
 * other name as unknown.
 *
 * @example frameOptionsProblem({ type: 'jpeg' })?.message // 'session.frame({ type }) is not in Retest: a frame is one PNG of the page as the driver encoded it.'
 */
export function frameOptionsProblem(options: object): Failure | undefined {
  for (const key of Object.keys(options)) {
    if (key === 'timeoutMs') continue
    if (Object.hasOwn(leftOutFrameOptions, key)) {
      const why = leftOutFrameOptions[key]
      const message = leftOutSentence({ what: `session.frame({ ${key} })`, why, instead: key === 'timeout' ? 'Give its time as timeoutMs.' : undefined, raw: false })
      return { ...failure('unsupported', message), details: { option: key } }
    }
    return { ...failure('usage', `Unknown frame() option ${JSON.stringify(key)}. Its option is timeoutMs.`), details: { option: key } }
  }
  return undefined
}

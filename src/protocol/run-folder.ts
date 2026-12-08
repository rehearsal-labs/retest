// Paths are POSIX and relative to the run folder, so a run can be moved and still read.

/** One event per line, each line flushed as it is written. */
export const eventsFile = 'events.jsonl'

/**
 * Where the events are written whole when the run redacts them again at its end, before this file is moved into the
 * place of `events.jsonl`. A run killed in between leaves it beside the events it would have replaced.
 */
export const eventsRewriteFile = 'events.jsonl.partial'

/** Written only when the run ends, so a missing file means the run did not finish. */
export const resultFile = 'result.json'

/** Where every log goes: the test files', the browsers' and the app servers'. */
export const logsFolder = 'logs'

export const browserLogFile = 'logs/browser.log'

/** Where a test file's child process writes its stdout and stderr. */
export function childLogFile(file: string): string {
  return `logs/${slug(file)}.log`
}

/**
 * Where one of several browsers writes its stderr. `name` says which, such as the first app target that
 * launched it.
 *
 * @example targetBrowserLogFile('web=beta') // 'logs/browser-web-beta-<hash>.log'
 */
export function targetBrowserLogFile(name: string): string {
  return `logs/browser-${slug(name)}.log`
}

/**
 * Where the server an app's `start` command runs writes its stdout and stderr.
 *
 * @example appLogFile('web') // 'logs/app-web-<hash>.log'
 */
export function appLogFile(app: string): string {
  return `logs/app-${slug(app)}.log`
}

/** The folder saved sign-in states go in. It holds session cookies, so the run deletes it when it ends. */
export const statesFolder = 'states'

/**
 * Where a setup's saved sign-in state waits for the tests that need it. Its name comes from the state and the
 * target together, so no two pairs share a file.
 *
 * @example stateFile('signed-in', 'beta') // 'states/signed-in-beta-<hash>.json'
 */
export function stateFile(state: string, target: string): string {
  return `${statesFolder}/${slug(JSON.stringify([state, target]))}.json`
}

const titleSlugLength = 32
const safeAttemptId = /^[a-z0-9]{1,40}$/
const safeName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const nameSlugLength = 24

/**
 * Where a test's failure screenshot goes. A test with several apps takes one screenshot of each, named with the app,
 * and with the app's target when the test runs on more than one of them.
 *
 * @example failureScreenshotFile('examples/task.retest.ts > saves a task', 'k3v9q0x2mb', 'web') // 'artifacts/saves-a-task-k3v9q0x2mb-web-failure.png'
 */
export function failureScreenshotFile(testId: string, attemptId: string, app?: string, target?: string): string {
  return `artifacts/${attemptStem(testId, attemptId, app, target)}-failure.png`
}

/**
 * Where a file of a failed attempt's steps goes, in a folder named as its failure screenshot is: `steps.json`, and each
 * step's picture by its number.
 *
 * @example stepFile('examples/task.retest.ts > saves a task', 'k3v9q0x2mb', '1.png') // 'artifacts/saves-a-task-k3v9q0x2mb-steps/1.png'
 */
export function stepFile(testId: string, attemptId: string, name: string): string {
  return `artifacts/${attemptStem(testId, attemptId)}-steps/${name}`
}

/** Where diagnostics artifacts go: one JSON lines file for each session of each attempt. */
export const diagnosticsFolder = 'diagnostics'

/**
 * Where one session's console, runtime error and network records go, named as its failure screenshot would be. A test
 * with several apps has one file for each, named with the app, and with its target as the screenshot is.
 *
 * @example diagnosticsFile('examples/task.retest.ts > saves a task', 'k3v9q0x2mb', 'web') // 'diagnostics/saves-a-task-k3v9q0x2mb-web.jsonl'
 */
export function diagnosticsFile(testId: string, attemptId: string, app?: string, target?: string): string {
  return `${diagnosticsFolder}/${attemptStem(testId, attemptId, app, target)}.jsonl`
}

/**
 * The start of each file name of an attempt: its test's title, describe blocks first, cut at a word; its attempt id,
 * which keeps every attempt's files apart, a retry's, a repeat's, another target's and another share's alike; then the
 * app and its target, when given. A name or attempt id already safe in a file name stays as it is, and any other becomes
 * a slug. Only lowercase letters, digits, `-` and `_` are left, so no two names differ by case alone.
 *
 * @example attemptStem('examples/task.retest.ts > archive > archives a task', 'k3v9q0x2mb', 'desktop', 'chromium') // 'archive-archives-a-task-k3v9q0x2mb-desktop_chromium'
 */
export function attemptStem(testId: string, attemptId: string, app?: string, target?: string): string {
  const after = testId.indexOf(' > ')
  const title = words(after === -1 ? testId : testId.slice(after + 3)).replace(/^-+|-+$/g, '')
  const cut = title.length <= titleSlugLength ? title : title.slice(0, titleSlugLength + 1).replace(/-?[^-]*$/, '') || title.slice(0, titleSlugLength)
  const attempt = safeAttemptId.test(attemptId) ? attemptId : slug(attemptId)
  const named = app === undefined ? '' : `-${namePart(app)}${target === undefined ? '' : `_${namePart(target)}`}`
  return `${cut === '' ? 'test' : cut}-${attempt}${named}`
}

function namePart(name: string): string {
  return name.length <= nameSlugLength && safeName.test(name) ? name : slug(name, nameSlugLength)
}

/**
 * The run folder used when no output folder is given, relative to where Retest runs.
 *
 * @example defaultRunFolder(new Date('2026-09-30T09:15:00Z')) // '.retest/runs/2026-09-30T09-15-00.000Z'
 */
export function defaultRunFolder(startedAt: Date): string {
  return `.retest/runs/${folderTime(startedAt)}`
}

/**
 * Where `doctor` writes the logs of the browsers and servers it starts, relative to where Retest runs.
 *
 * @example doctorFolder(new Date('2026-09-30T09:15:00Z')) // '.retest/doctor/2026-09-30T09-15-00.000Z'
 */
export function doctorFolder(startedAt: Date): string {
  return `.retest/doctor/${folderTime(startedAt)}`
}

function folderTime(date: Date): string {
  return date.toISOString().replaceAll(':', '-')
}

/**
 * A test's stable identity: its file, POSIX and relative to the root directory, and its title.
 *
 * @example testId('examples/task.retest.ts', testTitle('archives a task', ['archive'])) // 'examples/task.retest.ts > archive > archives a task'
 */
export function testId(file: string, title: string): string {
  return `${file} > ${title}`
}

/**
 * A test's full title: the names of its `test.describe` blocks, outermost first, then its own. `--grep` matches it.
 *
 * @example testTitle('archives a task', ['archive']) // 'archive > archives a task'
 */
export function testTitle(name: string, describePath: readonly string[] = []): string {
  return [...describePath, name].join(' > ')
}

const hashLength = 13

/**
 * A file-name-safe form of any text: `[a-z0-9-]`, at most `maxLength` characters, ending in a hash of
 * the whole text so that different texts get different slugs. `maxLength` is at least the 13 the hash takes.
 *
 * @example slug('Saves a task') // 'saves-a-task-' followed by 13 hash characters
 */
export function slug(text: string, maxLength = 60): string {
  if (!Number.isInteger(maxLength) || maxLength < hashLength) {
    throw new RangeError(`A slug needs at least ${hashLength} characters for its hash, received ${maxLength}.`)
  }
  const readable = words(text)
    .slice(0, Math.max(0, maxLength - hashLength - 1))
    .replace(/^-+|-+$/g, '')
  const hash = fnv1a64(text)
  return readable === '' ? hash : `${readable}-${hash}`
}

// Text as lowercase ASCII words joined by `-`: accents and compatibility forms folded, everything else a separator.
function words(text: string): string {
  return text.normalize('NFKD').toLowerCase().replace(/\p{M}+/gu, '').replace(/[^a-z0-9]+/g, '-')
}

const fnvOffset = 0xcbf29ce484222325n
const fnvPrime = 0x100000001b3n
const sixtyFourBits = 0xffffffffffffffffn

function fnv1a64(text: string): string {
  let hash = fnvOffset
  for (let index = 0; index < text.length; index++) {
    hash = ((hash ^ BigInt(text.charCodeAt(index))) * fnvPrime) & sixtyFourBits
  }
  return hash.toString(36).padStart(hashLength, '0')
}

import type { Failure } from '../protocol/failures.ts'
import type { LineAnswer, LinePage, LineStep } from '../runner/run-line.ts'
import type { Hiding } from './look.ts'
import type { CallAnswer, TryAnswer, TryArgs, TryStep } from './wire.ts'
import { rawNotDeclared } from '../protocol/raw-access.ts'
import { printable } from '../reporters/format.ts'
import { shortLocator } from '../reporters/trace.ts'
import { HeldPage } from '../runner/held-page.ts'
import { runLine } from '../runner/run-line.ts'
import { describeNotFoundNear } from '../shared/near-match.ts'

// The try: one line of test code on a session's open screen, run by the runner's own `runLine`, so every rule is the one
// a test gets. The runner judges each look, a secret is typed by name only, and no click is forced. The line sees the
// session's pages by their app names and as `page`, with `expect`, `secret` and `inbox`, and no variable of an earlier
// line. "This test made no check" is not raised for a line. The answer says what the line did. On an opened session, the
// job of writing a test, it gives the line back to keep only when it passed, as it was written, since it is test code the
// agent wrote. It does not when a check of the line passed on a locator no line of the session ever matched: such a
// check passes whatever the app does, and a run would warn about it. On the screen a failed test kept it never gives a
// line back: that screen shows the app as it fails, so a check that passes there checks the bug, and the test's own
// checks stay as they are (the fix job: never change a check).

/** The most lines of what a line printed that its answer shows. */
const printedLines = 5

/**
 * Runs one line on a session's screen: a kept screen's held page, or an opened session's page with the config's
 * secrets and inboxes. `redactor` knows every value the session may type, so a line that holds one is not given back.
 *
 * @example await tryLine({ session: 's1', on: held, redactor: held.redactor }, { line: "await expect(page.getByRole('alert')).toHaveText('Card declined')" }, signal)
 */
export async function tryLine(screen: { readonly session: string; readonly on: HeldPage | LinePage; readonly redactor: Hiding }, args: TryArgs, signal: AbortSignal | undefined): Promise<CallAnswer> {
  const answer = await runLine(screen.on, args.line, signal === undefined ? {} : { signal })
  return { ok: true, answer: tryAnswer({ session: screen.session, line: args.line, answer, redactor: screen.redactor, failingScreen: screen.on instanceof HeldPage }) }
}

// What the line did, hidden again with every value the screen's holder knows: the line's run hid what this screen's own
// redactor knew, and another session of the holder may have learned a value since.
function tryAnswer({ session, line, answer, redactor, failingScreen }: { readonly session: string; readonly line: string; readonly answer: LineAnswer; readonly redactor: Hiding; readonly failingScreen: boolean }): TryAnswer {
  const steps = answer.steps.map(stepOf).map((step) => ({ ...step, label: redactor.redact(step.label) }))
  const output = printedOf(answer.output)
  const printed = output === undefined ? undefined : redactor.redact(output)
  const shown = { session, status: answer.status, steps, durationMs: answer.durationMs, ...(printed === undefined ? {} : { printed }), ...(failingScreen ? { failingScreen: true as const } : {}) }
  if (answer.status === 'failed') {
    const base = answer.failure === undefined ? undefined : redactor.redactFailure(sessionFailure(answer.failure))
    const failed = base?.class === 'not_found' ? answer.steps.findLast((step) => (step.type === 'assertion.failed' || step.type === 'action.failed') && step.failure.class === 'not_found') : undefined
    const near = failed === undefined || base === undefined ? undefined : describeNotFoundNear(failed.locator, base.details)
    return { ...shown, ...(base === undefined ? {} : { failure: near === undefined ? base : { ...base, message: redactor.redact(near) } }) }
  }
  if (failingScreen) return shown
  if (answer.neverMatched !== undefined) return { ...shown, neverMatched: answer.neverMatched.map((locator) => printable(redactor.redact(locator))) }
  const written = line.trim()
  // A line that holds the value of a secret is never given back: a test never holds one (R1).
  if (redactor.redact(written) !== written) return { ...shown, notKept: 'The line holds the value of a secret, so Retest does not give it back. Type the secret by its name, with secret().' }
  return { ...shown, keep: written }
}

// A session's line never asks for raw Playwright access: `page.raw()` there is refused by name, with the way a test asks
// for it, since a session holds only a page Retest alone drives.
function sessionFailure(failure: Failure): Failure {
  if (failure.message !== rawNotDeclared().message) return failure
  const message = "A line of a session never gets raw Playwright access, so page.raw() is refused here. A test that needs it asks with test(name, { raw: true }, fn), and runs with retest run."
  return { ...failure, message, details: { ...failure.details, refused: 'raw-access' } }
}

// An action or a check of the line, written short, as the short trace writes a call.
function stepOf(step: LineStep): TryStep {
  const outcome = step.type === 'action.completed' ? 'done' : step.type === 'assertion.passed' ? 'passed' : 'failed'
  return { label: printable(labelOf(step)), outcome, durationMs: step.durationMs }
}

function labelOf(step: LineStep): string {
  const target = step.locator === undefined ? undefined : shortLocator(step.locator)
  if (step.type === 'assertion.passed' || step.type === 'assertion.failed') return ['expect', target, step.matcher].filter((part) => part !== undefined).join(' ')
  switch (step.command) {
    case 'goto':
      return `goto ${step.pageUrl === undefined ? 'a page' : pathOf(step.pageUrl)}`
    case 'fill':
      return `fill ${target ?? 'the page'}${step.secret === undefined ? '' : ` with secret ${step.secret}`}`
    case 'press':
      return `press ${step.key ?? 'a key'}${target === undefined ? '' : ` in ${target}`}`
    default:
      return target === undefined ? step.command : `${step.command} ${target}`
  }
}

function pathOf(url: string): string {
  const path = url.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, '')
  return path === '' ? '/' : path
}

// What the line printed, its last few lines, or nothing when it printed nothing.
function printedOf(output: string): string | undefined {
  const lines = output.trimEnd().split('\n').filter((each) => each.trim() !== '')
  if (lines.length === 0) return undefined
  const shown = lines.slice(-printedLines).map(printable)
  return lines.length > printedLines ? [`${lines.length - printedLines} earlier lines left out`, ...shown].join('\n') : shown.join('\n')
}

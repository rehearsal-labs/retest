import type { ExitCode } from '../protocol/events.ts'
import type { Failure } from '../protocol/failures.ts'
import type { Schema } from '../protocol/schema.ts'
import type { ClientAnswer } from './client.ts'
import type { CallName, LastHolder, SessionCall, SessionFacts } from './wire.ts'
import { formatLine } from '../protocol/location.ts'
import { parse } from '../protocol/schema.ts'
import { retestCommand } from '../reporters/commands.ts'
import { traceLines } from '../reporters/trace.ts'
import { listWords } from '../shared/list-words.ts'
import { endingWords, holderEndWords } from './endings.ts'
import { closeAnswerSchema, endAnswerSchema, helloAnswerSchema, listAnswerSchema, openAnswerSchema, refusedAs, runAnswerSchema, traceAnswerSchema } from './wire.ts'

// What a person at a terminal and a coding agent over MCP read for one call's answer. `retest session` and
// `retest mcp` both print this text and nothing of their own, so the same call reads the same through either door.
// A lane that builds a later call adds its words here, in its own case, and both doors print them with no change.

/**
 * The text a call's answer reads as, and whether the call failed. A run's answer also carries the run's own exit code,
 * which `retest run --keep` exits with; whether its test passed is the run's to say, not the call's.
 */
export type AnswerText = { readonly ok: boolean; readonly text: string; readonly exitCode?: ExitCode }

/**
 * The text of one call's answer: what became of the holder before, when the client says, then the answer's own lines.
 * A failure reads as its message, after `Refused: <name>` when it was refused by name or by a rule.
 *
 * @example answerText({ call: 'list', args: {} }, { ok: true, answer: { sessions: [], holder: null } }, Date.now()).text // 'No session is open.'
 */
export function answerText(call: SessionCall, answer: ClientAnswer, now: number): AnswerText {
  if (call.call === 'run' && answer.ok) return runText(answer.answer, answer.lastHolder)
  const said = lastHolderLines(answer.lastHolder, now)
  if (!answer.ok) return { ok: false, text: [...failureLines(answer.failure), ...said].join('\n') }
  const words = answerWords(call.call, answer.answer, now)
  if (!words.ok) return { ok: false, text: words.problem }
  return { ok: true, text: [...said, ...words.lines].join('\n') }
}

// A run's answer: the short trace when a test did not pass, with where its screen is; otherwise the run's report, as
// `retest run` prints it. Its first line is the trace's or the report's own. The sessions the holder before held, which
// the run's own holder replaced, are named last.
function runText(answer: unknown, last: LastHolder | undefined): AnswerText {
  const parsed = parse(runAnswerSchema, answer)
  if (!parsed.ok) return { ok: false, text: shapeProblem(parsed.issues) }
  const { trace, screen, report, exitCode } = parsed.value
  const body = trace === null ? report.trimEnd().split('\n') : traceLines(trace, screen)
  // The holder before remembers every session it ever ended; those its end closed ended as stopped.
  const closed = last?.kind === 'ended' ? last.sessions.filter((session) => session.ending === 'stopped').map((session) => session.id) : []
  const before = last?.kind === 'died' ? [`The session holder before this run died (process ${last.pid}), and its sessions ended with it.`] : []
  const replaced = closed.length === 0 ? [] : [`Retest closed ${listWords(closed, 'and')} to start this run in a session holder of its own.`]
  return { ok: true, text: [...body, ...before, ...replaced].join('\n'), exitCode }
}

// A failure's lines: its message, under the name it was refused by. A rule's id, in `details.rule`, names it first;
// otherwise the holder's `details.refused`. A message that already starts with that line is not given it twice.
function failureLines(failure: Failure): string[] {
  const rule = failure.details?.['rule']
  const name = typeof rule === 'string' && rule !== '' ? rule : refusedAs(failure)
  if (name === undefined) return [failure.message]
  const head = `Refused: ${name}`
  return failure.message.startsWith(head) ? [failure.message] : [head, failure.message]
}

type Words = { readonly ok: true; readonly lines: string[] } | { readonly ok: false; readonly problem: string }

function answerWords(call: CallName, answer: unknown, now: number): Words {
  switch (call) {
    case 'open':
      return read(openAnswerSchema, answer, ({ session, withheld }) => {
        const browser = `${session.browser.product} ${session.browser.version}`
        const secrets = session.secrets.length === 0 ? [] : [`It may type the secrets ${listWords(session.secrets, 'and')}.`]
        const kept = withheld.length === 0 ? [] : [`It types no secret: this command did not start the session holder. To type ${listWords(withheld, 'and')}, close every session, then open again.`]
        return [
          `Session ${session.id} is open: the app ${session.app}, target ${session.target}, in ${browser}.`,
          ...(session.baseUrl === null ? [] : [`Relative addresses go to ${session.baseUrl}.`]),
          ...secrets,
          ...kept,
          `Close it with: ${retestCommand} session close ${session.id}`,
        ]
      })
    case 'close':
      return read(closeAnswerSchema, answer, (closed) => [
        `Session ${closed.session.id} is closed.`,
        ...(closed.problem === undefined ? [] : [`It did not close cleanly: ${closed.problem}`]),
        ...(closed.holderEnding ? ['No session is open now, so the session holder ends.'] : []),
      ])
    case 'list':
      return read(listAnswerSchema, answer, ({ sessions }) => (sessions.length === 0 ? ['No session is open.'] : sessions.map((session) => sessionLine(session, now))))
    case 'hello':
      return read(helloAnswerSchema, answer, ({ holder }) => [`The session holder for this project is process ${holder.pid}, on Retest ${holder.retest}. It holds ${holder.sessions} ${holder.sessions === 1 ? 'session' : 'sessions'}.`])
    case 'run':
      // Worded by `runText`, which also carries the run's exit code; a run that failed as a call is worded above.
      return { ok: true, lines: [] }
    case 'trace':
      return read(traceAnswerSchema, answer, ({ runFolder, exitCode, trace, screen, failure }) => {
        if (trace !== null) return traceLines(trace, screen)
        if (exitCode === 0) return [`Every test of the run in ${runFolder} passed.`]
        return [`No test of the run in ${runFolder} failed, and the run ended with exit code ${exitCode}${failure === undefined ? '.' : `: ${failure}`}`]
      })
    case 'end':
      return read(endAnswerSchema, answer, ({ pid, sessions }) => [
        `The session holder for this project (process ${pid}) ended.`,
        ...(sessions.length === 0 ? [] : [`It closed ${listWords(sessions.map((session) => session.id), 'and')}.`]),
      ])
    case 'look':
    case 'try':
      // Each of these is another lane's to word. Until it is, its answer is printed as the holder gave it, and says so.
      return { ok: true, lines: [`Retest has no words for the answer of ${call} yet. The session holder answered:`, JSON.stringify(answer)] }
  }
}

function sessionLine(session: SessionFacts, now: number): string {
  const where = session.address ?? 'no page yet'
  const kept = session.kept === undefined ? [] : [`kept by the run of ${formatLine(session.kept)}`]
  return [session.id, session.app, session.target, where, ...kept, `opened ${ago(session.openedAt, now)}, last called ${ago(session.lastCallAt, now)}`].join('  ')
}

// What became of the holder before, when none answered.
function lastHolderLines(last: LastHolder | undefined, now: number): string[] {
  if (last === undefined) return []
  if (last.kind === 'died') return [`The session holder for this project died (process ${last.pid}), and its sessions ended with it.`]
  const unclosed = last.sessions.filter((session) => session.ending !== 'ended').slice(-5)
  return [`The last session holder ended ${ago(last.endedAt, now)}: ${holderEndWords(last.why)}.`, ...unclosed.map((session) => `Session ${session.id} ended: ${endingWords(session.ending)}.`)]
}

function ago(iso: string, now: number): string {
  const seconds = Math.max(0, Math.round((now - Date.parse(iso)) / 1000))
  if (!Number.isFinite(seconds)) return 'at an unknown time'
  if (seconds < 60) return `${seconds} ${seconds === 1 ? 'second' : 'seconds'} ago`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'} ago`
  const hours = Math.round(minutes / 60)
  return `${hours} ${hours === 1 ? 'hour' : 'hours'} ago`
}

function read<T>(schema: Schema<T>, answer: unknown, words: (value: T) => string[]): Words {
  const parsed = parse(schema, answer)
  if (parsed.ok) return { ok: true, lines: words(parsed.value) }
  return { ok: false, problem: shapeProblem(parsed.issues) }
}

function shapeProblem(issues: readonly { readonly path: string; readonly message: string }[]): string {
  return `The session holder answered in a shape this Retest does not read: ${issues.map((issue) => `${issue.path} ${issue.message}`).join('; ')}.`
}

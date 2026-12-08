import type { ExitCode } from '../protocol/events.ts'
import type { Failure } from '../protocol/failures.ts'
import type { Schema } from '../protocol/schema.ts'
import type { ClientAnswer } from './client.ts'
import type { CallName, LastHolder, LookAnswer, LookConsole, LookNetwork, LookRequest, LookSince, SessionCall, SessionFacts, TreeLine, TryAnswer } from './wire.ts'
import { formatLine } from '../protocol/location.ts'
import { ruleInMessage } from '../protocol/rules.ts'
import { parse } from '../protocol/schema.ts'
import { failureLabel } from '../reporters/format.ts'
import { keepWords } from '../reporters/keep-offer.ts'
import { seconds, traceLines, traceWidth } from '../reporters/trace.ts'
import { listWords } from '../shared/list-words.ts'
import { endingWords, holderEndWords } from './endings.ts'
import { closeAnswerSchema, endAnswerSchema, helloAnswerSchema, listAnswerSchema, lookAnswerSchema, openAnswerSchema, refusedAs, runAnswerSchema, traceAnswerSchema, tryAnswerSchema } from './wire.ts'

// What a person at a terminal and a coding agent over MCP read for one call's answer. `retest session` and
// `retest mcp` both print this text and nothing of their own, so the same call reads the same through either door.
//
// A next step is named as the call it is, with its arguments, the same in both doors: `look s1`, `try s1 "<line>"`,
// `close s1`, `run`. In a terminal, `run` is `retest run` and every other call `retest session <call>`; over MCP each is
// the tool of the same name. The skill says so once, and no answer names a terminal command or a tool.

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
  if (call.call === 'try' && answer.ok) return tryText(answer.answer)
  const said = lastHolderLines(answer.lastHolder, now)
  if (!answer.ok) return { ok: false, text: [...failureLines(answer.failure), ...said].join('\n') }
  // A look with `trace` answers with the short trace of the run that kept the screen, worded as the trace call's.
  const words = answerWords(call.call === 'look' && call.args.trace === true ? 'trace' : call.call, answer.answer, now)
  if (!words.ok) return { ok: false, text: words.problem }
  return { ok: true, text: [...said, ...words.lines].join('\n') }
}

// A run's answer: the short trace when a test did not pass, with where its screen is, after the report's lines about
// the run; otherwise the run's report, as `retest run` prints it. Its first line is the report's own. The sessions the
// holder before held, which the run's own holder replaced, are named last.
function runText(answer: unknown, last: LastHolder | undefined): AnswerText {
  const parsed = parse(runAnswerSchema, answer)
  if (!parsed.ok) return { ok: false, text: shapeProblem(parsed.issues) }
  const { trace, screen, report, exitCode, keepRun } = parsed.value
  const body = trace === null ? report.trimEnd().split('\n') : [...runLines(report), ...traceLines(trace, screen)]
  // The holder before remembers every session it ever ended; those its end closed ended as stopped.
  const closed = last?.kind === 'ended' ? last.sessions.filter((session) => session.ending === 'stopped').map((session) => session.id) : []
  const before = last?.kind === 'died' ? [`The session holder before this run died (process ${last.pid}), and its sessions ended with it.`] : []
  const replaced = closed.length === 0 ? [] : [`Retest closed ${listWords(closed, 'and')} to start this run in a session holder of its own.`]
  // Last, the same run call that keeps the screen, as the run tool takes it.
  const keep = keepRun === undefined || trace === null ? [] : [`next: run ${JSON.stringify(keepRun)}`, `      ${keepWords(trace.otherTests + 1)}`]
  return { ok: true, text: [...body, ...before, ...replaced, ...keep].join('\n'), exitCode }
}

// The report's lines about the run itself: how it ended, with its exit code, then the run's own failure.
function runLines(report: string): string[] {
  const lines = report.trimEnd().split('\n')
  const from = lines.findIndex((line) => line.startsWith('run failed: '))
  const to = lines.findIndex((line, index) => index > from && !line.startsWith('  '))
  return [lines[0] ?? '', ...(from < 0 ? [] : lines.slice(from, to < 0 ? undefined : to))]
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

// The words of a call's answer by its name, and of a look's trace, which a look with `trace` answers with.
function answerWords(call: CallName | 'trace', answer: unknown, now: number): Words {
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
          `Look at it with look ${session.id}. Close it with close ${session.id}.`,
        ]
      })
    case 'close':
      return read(closeAnswerSchema, answer, (closed) => [
        closed.session === undefined ? `The run of ${closed.stoppedRun ?? 'a test'} is stopped. Its result is written, and its screen is not kept.` : `Session ${closed.session.id} is closed.`,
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
      return read(lookAnswerSchema, answer, lookLines)
    case 'try':
      // Worded by `tryText`, which also carries the exit code of a line that failed.
      return { ok: true, lines: [] }
  }
}

// What a line that passed on a failed test's screen comes to: it says something about the app as it fails, never what the
// test should check (the fix job: never change a check to get green).
const failingScreenWords = [
  'It passed on the screen the failed test kept, which shows the app as it fails.',
  "It is not a line to keep. Leave the test's checks as they are and fix the app.",
]

// What a line that passed comes to when a check of it passed on a locator nothing in the session matched: the run's own
// words for such a check, said of the session, and, last, the way forward.
function neverMatchedWords(locators: readonly string[]): { readonly happened: string[]; readonly todo: string } {
  const happened = `${listWords(locators, 'and')} matched nothing at any point in this session.`
  return { happened: [...wrapped(happened, traceWidth), 'A check on a locator that matches nothing passes whatever the app does.'], todo: 'Check the spelling, or first check that it is there.' }
}

// A try's answer: whether the line passed and in how long, each action and check it made, its failure, what it printed,
// and the line to keep, given back only when it passed and each of its checks rested on something the session found.
// Then a line says a try is not a pass, and a check that rested on nothing ends with what to do. A line that failed
// exits 1, as a failed test does; the call itself went through.
function tryText(answer: unknown): AnswerText {
  const parsed = parse(tryAnswerSchema, answer)
  if (!parsed.ok) return { ok: false, text: shapeProblem(parsed.issues) }
  const tried: TryAnswer = parsed.value
  const passed = tried.status === 'passed'
  const lines = [`The line ${passed ? 'passed' : 'failed'} in ${seconds(tried.durationMs)}.`, ...tried.steps.map((step) => cut(`  ${step.label.padEnd(36)}  ${step.outcome === 'failed' ? `failed after ${seconds(step.durationMs)}` : step.outcome}`, traceWidth))]
  const { failure } = tried
  if (failure !== undefined) lines.push(...tryFailureLines(failure))
  if (tried.printed !== undefined) lines.push('It printed:', ...tried.printed.split('\n').map((line) => cut(`  ${line}`, traceWidth)))
  const unmatched = passed && tried.neverMatched !== undefined && tried.failingScreen !== true ? neverMatchedWords(tried.neverMatched) : undefined
  if (passed && tried.failingScreen === true) lines.push(...failingScreenWords)
  else if (unmatched !== undefined) lines.push(...unmatched.happened)
  else if (tried.keep !== undefined) lines.push('Keep this line in the test:', `  ${tried.keep}`)
  else if (tried.notKept !== undefined) lines.push(...wrapped(tried.notKept, traceWidth))
  else lines.push('A line that failed is never one to keep.')
  lines.push('A try is not a pass. Only run decides whether the test passes.')
  if (unmatched !== undefined) lines.push(unmatched.todo)
  return passed ? { ok: true, text: lines.join('\n') } : { ok: true, text: lines.join('\n'), exitCode: 1 }
}

// What a shell does to a line inside double quotes before Retest gets it, and the ways to pass a line it leaves alone.
const shellWords =
  'A shell may have changed this line before Retest got it. Inside double quotes, a shell replaces $ and the name or number after it, runs what is between backticks, and drops a backslash before $, a backtick, " or \\. Put the line in single quotes, or pass it with --from <file>, or with --from - on standard input.'

/**
 * What a terminal adds to the answer of a try whose line a shell may have changed, and nothing otherwise: a line typed as
 * an argument that failed, and either did not parse or holds an empty quoted string, which is what a shell leaves of
 * `'$TOKEN'` inside double quotes. Over MCP no shell touches the line, so the tool's answer never says this.
 *
 * @example shellLines({ call: 'try', args: { line: "await page.getByLabel('Token').fill('')" } }, failedTry)[0] // 'A shell may have changed this line …'
 */
export function shellLines(call: SessionCall, answer: ClientAnswer): string[] {
  if (call.call !== 'try' || !answer.ok) return []
  const parsed = parse(tryAnswerSchema, answer.answer)
  if (!parsed.ok || parsed.value.status !== 'failed') return []
  const unparsed = /\bSyntaxError\b|transformer cannot read/.test(parsed.value.failure?.message ?? '')
  const emptied = /(['"`])\1/.test(call.args.line)
  return unparsed || emptied ? wrapped(shellWords, traceWidth) : []
}

// A try's failure. The one error for a capability a driver lacks names itself on its first line ("Not supported: …"),
// so it stands as it is. A refusal in a rule's form says its rule on its own line first, then what happened under the
// failure's class; any other failure is worded under its class.
function tryFailureLines(failure: Failure): string[] {
  if (failure.class === 'unsupported' && failure.message.startsWith('Not supported: ')) return failure.message.split('\n').flatMap((paragraph) => wrapped(paragraph, traceWidth))
  const [ruleLine = '', ...happened] = failure.message.split('\n')
  const words = ruleInMessage(failure.message) === undefined ? failureLines(failure) : [ruleLine, happened.join('\n')]
  const said = `${failureLabel(failure.class)}: ${words.at(-1) ?? failure.message}`
  return [...words.slice(0, -1), ...said.split('\n').flatMap((paragraph) => wrapped(paragraph, traceWidth))]
}

// The look's layout, as the short trace's: two spaces, a label of nine, then the content.
const labelWidth = 9
const under = ' '.repeat(2 + labelWidth)

// A look's answer: whose screen, the page and its title, the part looked inside, the tree or why there is none, then
// the dialogs, console errors and failed requests since the last look.
function lookLines(look: LookAnswer): string[] {
  const kept = look.kept === undefined ? '' : `, kept by the run of ${formatLine(look.kept)}`
  const page = look.address ?? 'no page yet'
  return [
    `Session ${look.session}, ${look.app}${kept}`,
    labelled('page', look.title === null ? page : `${page}  ${JSON.stringify(look.title)}`),
    ...(look.within === undefined ? [] : [labelled('part', look.within)]),
    ...treeOfLook(look),
    ...dialogLines(look.dialogs, look.since),
    ...consoleLines(look.console, look.since),
    ...networkLines(look.network, look.since),
  ]
}

/**
 * A look's tree under the label `tree`: why it was not read, that it holds nothing, or each node under its parent, then
 * how many more there are and `hint`, how a look sees them. A report, where no look follows, passes no hint.
 *
 * @example treeOfLook({ tree }, '') // ['  tree     button "Save"']
 */
export function treeOfLook(look: Pick<LookAnswer, 'tree' | 'within'>, hint = ` Look inside one part with in, such as ${look.within === undefined ? "in 'navigation'" : 'a smaller part'}.`): string[] {
  const { tree } = look
  if (tree.state === 'not-read') return wrapLabelled('tree', `not read. ${tree.reason}`, 3)
  const lines = tree.lines.length === 0 ? [labelled('tree', look.within === undefined ? 'nothing a person can see or act on, nothing that announces itself' : 'nothing a person can see or act on in this part')] : tree.lines.map((line, index) => cut(`${index === 0 ? `  ${'tree'.padEnd(labelWidth)}` : under}${'  '.repeat(line.depth)}${treeLine(line, traceWidth - under.length - 2 * line.depth)}`, line.role === 'text' || line.role === 'row' ? Infinity : traceWidth))
  if (tree.left > 0) lines.push(`${under}and ${tree.left} more.${hint}`)
  return lines
}

// One node as Playwright's own snapshots write it: its role, its name in quotes, its states, and its value. A text or a
// row is cut to the `room` its line has once its states and its quotes as written are in, and its test ids never are.
function treeLine(line: TreeLine, room: number): string {
  // A tree 0.6.0 and earlier wrote names a withheld value among its states, and nothing of the value.
  const states = line.valueWithheld === undefined ? line.states : [...line.states, line.valueWithheld]
  const shownStates = states.length === 0 ? '' : ` [${states.join(', ')}]`
  const text = line.role === 'text' || line.role === 'row' ? cut(line.name, Math.max(1, room - [...`${line.role} ${JSON.stringify(line.name)}${shownStates}`].length + [...line.name].length)) : line.name
  const name = text === '' ? '' : ` ${JSON.stringify(text)}`
  const value = line.valueWithheld !== undefined ? ': value withheld' : line.unread === true ? ': not shown, since Retest could not tell whether it is a password field' : line.value === undefined ? '' : `: ${line.value}`
  return `${line.role}${name}${shownStates}${value}`
}

function sinceWords(since: LookSince): string {
  return since === 'look' ? 'since the last look' : since === 'kept' ? 'since the screen was kept' : 'since the session opened'
}

function dialogLines(dialogs: readonly string[], since: LookSince): string[] {
  if (dialogs.length === 0) return [labelled('dialogs', `none ${sinceWords(since)}`)]
  return dialogs.flatMap((dialog, index) => wrapLabelled(index === 0 ? 'dialogs' : '', dialog, 2))
}

function consoleLines(capture: LookConsole, since: LookSince): string[] {
  if (capture.state === 'not-captured') return wrapLabelled('console', `not captured: ${capture.reason}`, 2)
  const [first] = capture.errors
  if (capture.count === 0 || first === undefined) return [labelled('console', `none ${sinceWords(since)}`)]
  const count = capture.count === 1 ? '1 new error: ' : `${capture.count} new errors, the first: `
  const text = `${first.text}${first.place === undefined ? '' : ` (${first.place})`}`
  return wrapLabelled('console', `${count}${text}`, 2)
}

function networkLines(network: LookNetwork, since: LookSince): string[] {
  if (network.state === 'not-captured') return wrapLabelled('network', `not captured: ${network.reason}`, 2)
  if (network.count === 0) return [labelled('network', `no failed requests ${sinceWords(since)}`)]
  const shown = network.failed.slice(0, network.count > 3 ? 2 : 3).map(describeRequest)
  const lines = shown.map((request, index) => (index === 0 ? labelled('network', request) : cut(`${under}${request}`, traceWidth)))
  const left = network.count - shown.length
  if (left > 0) lines.push(`${under}and ${left} more`)
  return lines
}

function describeRequest(request: LookRequest): string {
  return `${request.method} ${request.path} ${request.status === undefined ? `failed: ${request.failed ?? 'no answer'}` : String(request.status)}`
}

function labelled(label: string, text: string): string {
  return cut(`  ${label.padEnd(labelWidth)}${text}`, traceWidth)
}

// A labelled line whose text goes on under its label, at most `most` lines, broken at spaces.
function wrapLabelled(label: string, text: string, most: number): string[] {
  const room = traceWidth - under.length
  const lines: string[] = []
  let left = text.replace(/\s+/g, ' ').trim()
  while (left !== '' && lines.length < most) {
    if ([...left].length <= room || lines.length === most - 1) {
      lines.push(cut(left, room))
      break
    }
    const space = left.slice(0, room + 1).lastIndexOf(' ')
    const take = space > room / 3 ? space : room
    lines.push(left.slice(0, take).trimEnd())
    left = left.slice(take).trimStart()
  }
  return lines.map((line, index) => (index === 0 ? `  ${label.padEnd(labelWidth)}${line}` : `${under}${line}`))
}

// Text in lines of at most `width` characters, broken at spaces where it can be, none of it left out.
function wrapped(text: string, width: number): string[] {
  const lines: string[] = []
  let left = text.trimEnd()
  while ([...left].length > width) {
    const space = left.slice(0, width + 1).lastIndexOf(' ')
    const take = space > width / 3 ? space : width
    lines.push(left.slice(0, take).trimEnd())
    left = left.slice(take).trimStart()
  }
  return [...lines, left]
}

/** Text cut to `width` characters, its end replaced by an ellipsis. */
export function cut(text: string, width: number): string {
  const characters = [...text]
  return characters.length <= width ? text : `${characters.slice(0, Math.max(0, width - 1)).join('')}…`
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
  // A holder that ended as it should, its sessions closed or none opened, as after a green run, is nothing to tell.
  if (unclosed.length === 0 && (last.why === 'empty' || last.why === 'last-session-ended')) return []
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

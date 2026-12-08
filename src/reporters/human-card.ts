import { truncateText, type Failure, type FailureDetail, type SourceLocation, type TruncatedText } from '../protocol/failures.ts'
import { formatLocation } from '../protocol/location.ts'
import { describeLocator } from '../protocol/locator.ts'
import { ruleInMessage } from '../protocol/rules.ts'
import { readCodeFrame } from './code-frame.ts'
import { formatInspectCommand } from './commands.ts'
import { diffLines } from './diff.ts'
import {
  callLocator,
  callName,
  callNotes,
  cardText,
  describeAttempts,
  describeFileProblem,
  describeWait,
  recordedValues,
  unshownDetails,
  type FailureCard,
  type RecordedValues,
} from './failure-card.ts'
import {
  describePage,
  failureLabel,
  formatDetail,
  formatDuration,
  messageLines,
  quoteRecorded,
  shownValueLength,
  statusLabel,
} from './format.ts'
import {
  describeHostCheck,
  describeHostCheckWait,
  hostCheckExpectation,
  hostCheckHeading,
  hostCheckMessageRepeats,
  hostCheckPage,
  type FailedHostCheck,
} from './host-checks.ts'
import { visibleLength, type Style } from './style.ts'

export type HumanCardOptions = {
  style: Style
  runFolder: string
  /** The run's root directory, which the code frame reads from. Without it there is no code frame. */
  rootDir: string | undefined
  /** Hides each secret's value in the code frame, as the run's redactor does. */
  redact?: ((text: string) => string) | undefined
}

const indent = '    '
const labelWidth = 17
const maxDiffLines = 40

/**
 * A failure as one block of terminal text: what failed, the values, the wait, the code and the next
 * commands.
 *
 * @example stdout.write(renderCard(card, { style, runFolder, rootDir }))
 */
export function renderCard(card: FailureCard, options: HumanCardOptions): string {
  const { style } = options
  const lines = [heading(card, style), '', ...summary(card, style)]
  if (card.location !== undefined && options.rootDir !== undefined) {
    lines.push('', ...frame(options.rootDir, card.location, style, options.redact))
  }
  lines.push('', ...closing(card, options))
  return `${lines.join('\n')}\n`
}

function heading(card: FailureCard, style: Style): string {
  const after = card.test === undefined ? describeFileProblem(card.fileProblem) : formatDuration(card.test.durationMs)
  const variant = card.variant === undefined ? '' : `  ${style.cyan(card.variant)}`
  return `  ${style.red(style.marks.failed)} ${style.bold(card.title)}${card.test?.repeat === undefined ? '' : ` ${style.dim(`(repeat ${card.test.repeat})`)}`}${variant}  ${style.dim(after)}`
}

// The failure first, then each other host check that failed, then the host checks that never ran.
function summary(card: FailureCard, style: Style): string[] {
  const lines = card.hostCheck === undefined ? callLines(card, style) : hostCheckLines(card.hostCheck, style)
  for (const [key, value] of unshownDetails(card)) if (!saysAgain(card.failure, key, value, recordedValues(card.call))) lines.push(field(key, formatDetail(value)))
  const attempts = describeAttempts(card.test)
  if (attempts !== undefined) lines.push(field('Attempts', attempts))
  for (const check of card.alsoFailedChecks) lines.push('', ...hostCheckLines(check, style))
  if (card.notRunChecks.length > 0) lines.push('')
  for (const { check, app } of card.notRunChecks) lines.push(field('Not run', `host check ${describeHostCheck(check, app)}`))
  if (card.evaluations.length > 0) lines.push('')
  for (const { label, value } of card.evaluations) lines.push(field(label, value))
  return lines
}

// Fields the failure's sentence or the Warnings block says in words, and a lost server's process.
const saidAbove: ReadonlySet<string> = new Set(['inputSent', 'pid', 'member', 'warned'])

/** Whether the terminal leaves out a failure's detail the lines above say already. result.json and the events keep it. */
export function saysAgain(failure: Failure | undefined, key: string, value: FailureDetail, values?: RecordedValues): boolean {
  if (saidAbove.has(key)) return true
  // An app or a server's address is left out only when the sentence names it: a run can have several.
  if (key === 'app' || key === 'server') return typeof value === 'string' && (failure?.message ?? '').includes(value)
  if (key === 'rule') return failure?.details?.['warned'] !== undefined || ruleInMessage(failure?.message ?? '') !== undefined
  if (key === 'also') return value === `${failure?.class}: ${failure?.message}`
  const shown = key === 'expected' ? values?.expected : key === 'received' ? values?.actual : undefined
  return shown !== undefined && typeof value === 'object' && value?.text === shown.text
}

function callLines(card: FailureCard, style: Style): string[] {
  const { call } = card
  const values = recordedValues(call)
  const locator = call === undefined ? undefined : callLocator(call)
  const name = call === undefined ? '' : [callName(call), ...callNotes(call)].join(', ')
  const { message, hint } = cardText(card)
  const lines = [field(style.red(style.bold(headline(card))), name)]
  if (message !== undefined) lines.push(...ruledLines(message, style))
  if (locator !== undefined) lines.push(field('Locator', describeLocator(locator)))
  if (call?.pageUrl !== undefined) lines.push(field('Page', describePage(call.pageUrl, call.pageTitle)))
  if (values !== undefined) lines.push(...valueLines(values, style))
  if (hint !== undefined) lines.push(field('Hint', hint))
  if (values !== undefined && call?.type === 'assertion.failed' && call.comparison !== undefined) lines.push(field('Compared', call.comparison))
  if (call !== undefined) lines.push(field('Waited', describeWait(call, formatDuration)))
  return lines
}

// What the check asked, what the page showed it, and how long it looked.
function hostCheckLines(check: FailedHostCheck, style: Style): string[] {
  const { failure, looked } = check
  const lines = [field(style.red(style.bold(failureLabel(failure.class))), hostCheckHeading(check.check, check.app))]
  if (!hostCheckMessageRepeats(check)) lines.push(...ruledLines(failure.message, style))
  lines.push(field('Expected', hostCheckExpectation(check.check)))
  if (looked !== undefined) lines.push(field('Page', hostCheckPage(check.check, looked.actual)), field('Waited', describeHostCheckWait(looked, formatDuration)))
  return lines
}

function indented(message: string): string[] {
  return messageLines(message).map((line) => indent + line)
}

// A failure's message as the card prints it, with a rule's first line, "Refused: R7 real-input", in bold.
function ruledLines(message: string, style: Style): string[] {
  const lines = indented(message)
  if (ruleInMessage(message) === undefined) return lines
  const [first = '', ...rest] = lines
  return [`${indent}${style.bold(first.slice(indent.length))}`, ...rest]
}

export function headline(card: FailureCard): string {
  if (card.failure !== undefined) return failureLabel(card.failure)
  return card.test === undefined ? failureLabel('collection_failed') : statusLabel(card.test.status)
}

function valueLines(values: RecordedValues, style: Style): string[] {
  const { expected, actual } = values
  if (!expected.text.includes('\n') && !actual.text.includes('\n')) {
    return [field(style.green('- Expected'), quoteRecorded(expected)), field(style.red('+ Received'), quoteRecorded(actual))]
  }
  const diff = diffLines(shown(expected), shown(actual))
  const lines = [field(style.green('- Expected'), ''), field(style.red('+ Received'), ''), '']
  for (const line of diff.slice(0, maxDiffLines)) {
    if (line.kind === 'same') lines.push(`${indent}  ${line.text}`)
    else if (line.kind === 'expected') lines.push(style.green(`${indent}- ${line.text}`))
    else lines.push(style.red(`${indent}+ ${line.text}`))
  }
  if (diff.length > maxDiffLines) lines.push(style.dim(`${indent}… ${diff.length - maxDiffLines} more lines`))
  lines.push(...cutNote('Expected', expected, style), ...cutNote('Received', actual, style))
  return lines
}

function shown(value: TruncatedText): string {
  return truncateText(value.text, shownValueLength).text
}

function cutNote(label: string, value: TruncatedText, style: Style): string[] {
  const shownLength = shown(value).length
  if (shownLength === value.length) return []
  return [style.dim(`${indent}${label} shows ${shownLength} of ${value.length} characters.`)]
}

function frame(rootDir: string, location: SourceLocation, style: Style, redact: ((text: string) => string) | undefined): string[] {
  const where = `${indent}${style.dim(formatLocation(location))}`
  const code = readCodeFrame(rootDir, location, redact)
  if (!code.ok) return [`${where}  ${style.dim(`(${code.problem})`)}`]
  const width = String(code.lines.at(-1)?.number ?? location.line).length
  const lines = code.lines.map((line) => {
    const number = String(line.number).padStart(width)
    const text = line.text === '' ? '' : ` ${line.text}`
    return line.marked
      ? `${indent}${style.red('›')} ${style.bold(`${number} │`)}${text}`
      : `${indent}  ${style.dim(`${number} │`)}${text}`
  })
  return [where, ...lines]
}

function closing(card: FailureCard, options: HumanCardOptions): string[] {
  const lines = card.screenshots.map((path) => field('Screenshot', path))
  for (const problem of card.evidenceProblems) lines.push(field('Screenshot', `not saved: ${problem}`))
  for (const { name, path } of card.attachments ?? []) lines.push(field(attachmentLabel(name), path))
  for (const { label, value } of card.diagnostics ?? []) lines.push(field(label, value))
  for (const failure of card.cleanupFailures) {
    lines.push(field(options.style.red(failureLabel(failure.class)), messageLines(failure.message).join('\n')))
  }
  if (card.rerun !== undefined) lines.push(field('Rerun', card.rerun))
  const inspect = formatInspectCommand({ runFolder: options.runFolder, testId: card.test?.testId, targets: card.test?.targets, repeat: card.test?.repeat })
  lines.push(field('Inspect', inspect))
  return lines
}

// A screenshot comparison's pictures are named as a reader looks for them: what was expected, what came, and where.
function attachmentLabel(name: string): string {
  if (name === 'expected') return 'Expected'
  if (name === 'actual') return 'Actual'
  return name === 'diff' ? 'Difference' : name
}

// Labels may carry colour codes, so the padding counts only the visible characters.
function field(label: string, value: string): string {
  const gap = ' '.repeat(Math.max(2, labelWidth - visibleLength(label)))
  return value === '' ? `${indent}${label}` : `${indent}${label}${gap}${value}`
}

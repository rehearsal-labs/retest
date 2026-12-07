import type { TestResult } from '../../protocol/result.ts'
import type { StepRecord } from '../../runner/step-pictures.ts'
import type { TestEvent } from '../run-record.ts'
import type { ArtifactFiles } from './artifact-files.ts'
import type { Markup } from './markup.ts'
import { stepFile } from '../../protocol/run-folder.ts'
import { treeLine } from '../../session/answer-text.ts'
import { missingFileView } from './artifact-files.ts'
import { diagnosticsBetween } from './diagnostics-view.ts'
import { html } from './markup.ts'
import { pictureView } from './screenshots-view.ts'

/** What a failed test's steps add to its timeline: a panel for each action and check, or a note why there are none. */
export type StepPanels = { panels: ReadonlyMap<TestEvent, Markup>; note?: Markup }

/**
 * A panel for each action and check of a failed attempt, from the steps its run kept: the page's picture as the step
 * ended, the page's tree then, and the console and network rows since the step before ended. A step is matched to the
 * last action or check event at or after its time, since both are on the run's clock and a step is taken before its
 * event is written.
 *
 * @example stepPanels(test, events, files).panels.get(event)
 */
export function stepPanels(test: TestResult, events: readonly TestEvent[], files: ArtifactFiles): StepPanels {
  const file = files.steps(stepFile(test.testId, test.attemptId, 'steps.json'))
  if (!file.ok) {
    if (file.reason !== 'missing') return { panels: new Map(), note: missingFileView('The steps', file) }
    return { panels: new Map(), note: html`<p class="muted small">A run that records keeps a picture and a tree of each step. Set <code>recording: { record: true }</code> to keep them.</p>` }
  }
  const { steps } = file.record
  const between = diagnosticsBetween(test, events, files)
  const start = events[0]?.elapsedMs ?? 0
  const panels = new Map<TestEvent, Markup>()
  let next = 0
  let fromMs = Number.NEGATIVE_INFINITY
  for (const event of events) {
    if (event.type !== 'action.completed' && event.type !== 'action.failed' && event.type !== 'assertion.passed' && event.type !== 'assertion.failed') continue
    let taken: StepRecord | undefined
    while (next < steps.length && (steps[next]?.elapsedMs ?? Number.POSITIVE_INFINITY) <= event.elapsedMs) taken = steps[next++]
    if (taken === undefined) continue
    const toMs = event.elapsedMs - start
    panels.set(event, panel(taken, files, between(fromMs, toMs)))
    fromMs = toMs
  }
  return { panels }
}

function panel(step: StepRecord, files: ArtifactFiles, diagnostics: Markup): Markup {
  const picture = step.picture === undefined
    ? html`<div class="gap"><strong>No picture.</strong> ${step.noPicture ?? ''}</div>`
    : html`<div class="shots">${pictureView(files.picture(step.picture), `The page of ${step.app} as this step ended`, step.picture)}</div>`
  const { tree } = step
  const lines = tree.state === 'read' ? [...tree.lines.map((line) => `${'  '.repeat(line.depth)}${treeLine(line)}`), ...(tree.left > 0 ? [`and ${tree.left} more`] : [])] : []
  const treeView = tree.state === 'read' ? html`<pre class="words">${lines.join('\n')}</pre>` : html`<div class="gap"><strong>No tree.</strong> ${tree.reason}</div>`
  return html`<details class="part"><summary>The page as this step ended</summary>${picture}<h4>Tree</h4>${treeView}<h4>Console and network</h4>${diagnostics}</details>`
}

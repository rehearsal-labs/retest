import type { TestResult } from '../../protocol/result.ts'
import type { StepRecord } from '../../runner/step-pictures.ts'
import type { TestEvent } from '../run-record.ts'
import type { ArtifactFiles } from './artifact-files.ts'
import type { Markup } from './markup.ts'
import { stepFile } from '../../protocol/run-folder.ts'
import { treeOfLook } from '../../session/answer-text.ts'
import { missingFileView } from './artifact-files.ts'
import { diagnosticsBetween } from './diagnostics-view.ts'
import { html } from './markup.ts'
import { pictureView } from './screenshots-view.ts'

/** What a failed test's steps add to its timeline: a panel for each action and check, or a note why there are none. */
export type StepPanels = { panels: ReadonlyMap<TestEvent, Markup>; note?: Markup }

/**
 * A panel for each action and check of a failed attempt that its run kept a step of, found by the sequence of the event
 * that records it: the page's picture as the step ended or why there is none, the page's tree then, and the console and
 * network rows of the step's app after its step before answered, up to when this one answered.
 *
 * @example stepPanels(test, events, files).panels.get(event)
 */
export function stepPanels(test: TestResult, events: readonly TestEvent[], files: ArtifactFiles): StepPanels {
  const file = files.steps(stepFile(test.testId, test.attemptId, 'steps.json'))
  if (!file.ok && file.reason !== 'missing') return { panels: new Map(), note: missingFileView('The steps', file) }
  if (!file.ok && (test.recordings?.length ?? 0) > 0) return { panels: new Map(), note: html`<p class="muted small">The run folder holds no steps file for this attempt.</p>` }
  if (!file.ok) return { panels: new Map(), note: html`<p class="muted small">A run that records keeps a picture and a tree of each step. Set <code>recording: { record: true }</code> to keep them.</p>` }
  const steps = new Map(file.record.steps.map((step) => [step.sequence, step]))
  const between = diagnosticsBetween(test, events, files)
  const start = events[0]?.elapsedMs ?? 0
  const panels = new Map<TestEvent, Markup>()
  // When each app's last step answered, which starts the next step's rows, whether or not that step has a panel.
  const answered = new Map<string, number>()
  for (const event of events) {
    if (event.type !== 'action.completed' && event.type !== 'action.failed' && event.type !== 'assertion.passed' && event.type !== 'assertion.failed') continue
    const step = steps.get(event.sequence)
    const app = step?.app ?? event.session ?? ''
    const toMs = (step?.answeredMs ?? event.elapsedMs) - start
    const fromMs = answered.get(app) ?? Number.NEGATIVE_INFINITY
    answered.set(app, toMs)
    if (step !== undefined) panels.set(event, panel(step, files, between(app, fromMs, toMs)))
  }
  return { panels }
}

function panel(step: StepRecord, files: ArtifactFiles, diagnostics: Markup): Markup {
  const picture = 'picture' in step
    ? html`<div class="shots">${pictureView(files.picture(step.picture), `The page of ${step.app} as this step ended`, step.picture)}</div>`
    : html`<div class="gap"><strong>No picture.</strong> ${step.noPicture}</div>`
  const tree = step.tree === undefined ? undefined : html`<h4>Tree</h4><pre class="words">${treeOfLook({ tree: step.tree }, '').join('\n')}</pre>`
  return html`<details class="part"><summary>The page as this step ended</summary>${picture}${tree}<h4>Console and network</h4>${diagnostics}</details>`
}

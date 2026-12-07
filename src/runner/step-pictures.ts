import type { LookTree } from '../session/wire.ts'
import type { AppPage, PagesContext } from './test-pages.ts'
import { errorMessage } from '../protocol/failures.ts'
import { stepFile } from '../protocol/run-folder.ts'
import { s, type Schema } from '../protocol/schema.ts'
import { pageTree, redactTree } from '../session/look.ts'
import { lookTreeSchema } from '../session/wire.ts'
import { bounded } from './bounded.ts'
import { runStoppedNoPicture } from './running-test.ts'
import { stepPicture } from './test-pages.ts'

/**
 * One step as a failed attempt keeps it: the `sequence` of the event that records it, its app, when its page answered
 * on the run's clock, the path of its picture or why it has none, and the page's tree then, when it was read.
 */
export type StepRecord =
  | { sequence: number; app: string; answeredMs: number; tree?: LookTree; picture: string }
  | { sequence: number; app: string; answeredMs: number; tree?: LookTree; noPicture: string }

const stepFields = { sequence: s.number({ integer: true, min: 0 }), app: s.string(), answeredMs: s.number({ min: 0 }), tree: s.optional(lookTreeSchema) }
const stepSchema: Schema<StepRecord> = s.union([s.object({ ...stepFields, picture: s.string() }), s.object({ ...stepFields, noPicture: s.string() })])

/** What a failed attempt's `steps.json` holds: the version of its shape, and each step in the order it ended. */
export type StepsRecord = { version: 1; steps: StepRecord[] }

export const stepsRecordSchema: Schema<StepsRecord> = s.object({ version: s.literal(1), steps: s.array(stepSchema) })

// Pictures wait in memory until the attempt ends, so an attempt keeps the pictures and trees of this many last steps.
const mostSteps = 200
// A step's picture and its tree are read side by side. Each read gives up after this time, as does the policy's check of
// the picture, and the pair after three times it.
const stepBudgetMs = 1000

type Taken = { sequence?: number; app: string; answeredMs: number; tree?: LookTree; kept: { picture: Uint8Array } | { noPicture: string } }

/**
 * An attempt's steps in a run that records: the picture and the tree of the app's page as each action and check ends,
 * held in memory and written only for an attempt that did not pass, so a passing run's folder holds nothing more.
 */
export class AttemptSteps {
  readonly #context: PagesContext
  readonly #pages: readonly AppPage[]
  readonly #recorded: ReadonlySet<string>
  readonly #taken: Taken[] = []

  constructor(context: PagesContext, pages: readonly AppPage[], recorded: ReadonlySet<string>) {
    this.#context = context
    this.#pages = pages
    this.#recorded = recorded
  }

  /**
   * Takes the picture and the tree of the app's page now, or notes why not, as `skipped` says when the test may take
   * none. Answers with what names the step by the sequence of the event that records it. Never throws.
   */
  async take(app: string, skipped: string | undefined): Promise<(sequence: number) => void> {
    const answeredMs = this.#context.store.elapsedMs() ?? 0
    const taken: Taken = { app, answeredMs, ...(skipped === undefined ? await this.#read(app) : { kept: { noPicture: skipped } }) }
    this.#taken.push(taken)
    const earlier = this.#taken.at(-mostSteps - 1)
    if (earlier !== undefined) {
      earlier.kept = { noPicture: `Retest keeps the pictures of the last ${mostSteps} steps only.` }
      delete earlier.tree
    }
    return (sequence) => {
      taken.sequence = sequence
    }
  }

  // A page that shows a secret in its text has no picture, on any app, since the picture may show it too (R1).
  async #read(app: string): Promise<Pick<Taken, 'kept' | 'tree'>> {
    const page = this.#pages.find((each) => each.app === app)
    if (page === undefined) return { kept: { noPicture: 'Retest keeps no step pictures of a popup or another window.' } }
    if (!this.#recorded.has(app)) return { kept: { noPicture: `The run does not record ${app}, so Retest keeps no picture of it.` } }
    let shown = false
    const redact = (text: string): string => {
      const hidden = this.#context.redact(text)
      shown ||= hidden !== text
      return hidden
    }
    const read = await bounded(Promise.all([stepPicture(this.#context, page, stepBudgetMs), pageTree(page.page, redact, stepBudgetMs)]), 3 * stepBudgetMs, this.#context.stopped)
    if (read.status === 'stopped') return { kept: { noPicture: runStoppedNoPicture } }
    if (read.status === 'failed') return { kept: { noPicture: `Retest could not take the step picture: ${errorMessage(read.error)}. Run the test again.` } }
    if (read.status === 'timed_out') return { kept: { noPicture: `Retest could not take the step picture within ${3 * stepBudgetMs} ms. Run the test again.` } }
    const [picture, tree] = read.value
    return { kept: shown ? { noPicture: 'The page showed a secret in its text, so Retest kept no picture.' } : picture, tree }
  }

  /**
   * Writes each step that has its event: its picture, and `steps.json` beside them, with every text hidden again with
   * the secrets known now. A step whose tree changes then showed a secret the run learned later, and loses its picture.
   */
  write(): void {
    const { store, testId, attemptId, redact } = this.#context
    const steps = this.#taken.flatMap(({ sequence, app, answeredMs, tree, kept }, index): StepRecord[] => {
      if (sequence === undefined) return []
      const hidden = tree === undefined ? undefined : redactTree(tree, redact)
      const step = { sequence, app, answeredMs, ...(hidden === undefined ? {} : { tree: hidden }) }
      if (JSON.stringify(hidden) !== JSON.stringify(tree)) return [{ ...step, noPicture: 'The page showed a secret the run learned later, so Retest kept no picture.' }]
      if ('noPicture' in kept) return [{ ...step, noPicture: redact(kept.noPicture) }]
      const path = stepFile(testId, attemptId, `${index + 1}.png`)
      try {
        store.writeArtifact(path, kept.picture)
        return [{ ...step, picture: path }]
      } catch (error) {
        return [{ ...step, noPicture: `Retest could not save the picture: ${redact(errorMessage(error))}. Check that the run folder can be written.` }]
      }
    })
    const record: StepsRecord = { version: 1, steps }
    store.writeJsonArtifact(stepFile(testId, attemptId, 'steps.json'), JSON.stringify(record))
  }
}

import type { LookTree } from '../session/wire.ts'
import type { AppPage, PagesContext } from './test-pages.ts'
import { errorMessage } from '../protocol/failures.ts'
import { stepFile } from '../protocol/run-folder.ts'
import { s, type Schema } from '../protocol/schema.ts'
import { pageTree } from '../session/look.ts'
import { lookTreeSchema } from '../session/wire.ts'
import { stepPicture } from './test-pages.ts'

/**
 * One step as a failed attempt keeps it: when it ended on the run's clock, its app, the path of its picture or why it
 * has none, and the page's tree then.
 */
export type StepRecord = { elapsedMs: number; app: string; picture?: string; noPicture?: string; tree: LookTree }

/** What a failed attempt's `steps.json` holds: the version of its shape, and each step in the order it ended. */
export type StepsRecord = { version: 1; steps: StepRecord[] }

export const stepsRecordSchema: Schema<StepsRecord> = s.object({
  version: s.literal(1),
  steps: s.array(s.object({ elapsedMs: s.number({ min: 0 }), app: s.string(), picture: s.optional(s.string()), noPicture: s.optional(s.string()), tree: lookTreeSchema })),
})

// Pictures wait in memory until the attempt ends, so an attempt keeps this many steps at most.
const mostSteps = 200
// A step's picture and its tree are read side by side. Each read gives up after this time, as does the policy's check of
// the picture.
const stepBudgetMs = 1000

type Taken = Omit<StepRecord, 'picture'> & { picture?: Uint8Array }

/**
 * An attempt's steps in a run that records: the picture and the tree of the app's page as each action and check ends,
 * held in memory and written only for an attempt that did not pass, so a passing run's folder holds nothing more.
 */
export class AttemptSteps {
  readonly #context: PagesContext
  readonly #pages: readonly AppPage[]
  readonly #taken: Taken[] = []

  constructor(context: PagesContext, pages: readonly AppPage[]) {
    this.#context = context
    this.#pages = pages
  }

  /** Takes the picture and the tree of the app's page now, when the attempt records that app. Never throws. */
  async take(app: string): Promise<void> {
    const page = this.#pages.find((each) => each.app === app)
    if (page === undefined || this.#taken.length >= mostSteps) return
    const elapsedMs = this.#context.store.elapsedMs() ?? 0
    const [picture, tree] = await Promise.all([stepPicture(this.#context, page, stepBudgetMs), pageTree(page.page, this.#context.redact, stepBudgetMs)])
    this.#taken.push({ elapsedMs, app, ...picture, tree })
  }

  /** Writes each step's picture and `steps.json` beside them. A picture that cannot be saved says why in its step. */
  write(): void {
    const { store, testId, attemptId } = this.#context
    const steps = this.#taken.map(({ picture, ...step }, index): StepRecord => {
      if (picture === undefined) return step
      const path = stepFile(testId, attemptId, `${index + 1}.png`)
      try {
        store.writeArtifact(path, picture)
        return { ...step, picture: path }
      } catch (error) {
        return { ...step, noPicture: `Retest could not save the picture: ${errorMessage(error)}` }
      }
    })
    const record: StepsRecord = { version: 1, steps }
    store.writeJsonArtifact(stepFile(testId, attemptId, 'steps.json'), JSON.stringify(record))
  }
}

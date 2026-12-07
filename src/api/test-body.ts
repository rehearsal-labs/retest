import type { SourceLocation } from '../protocol/failures.ts'
import type { AppPage } from './app-page.ts'

/** The pages a test's function receives when it runs, each under the name its context gives it. */
export type RuntimeContext = Readonly<Record<string, AppPage>>

/** A test's or hook's function as the registry keeps it. */
export type RuntimeBody = (context: RuntimeContext) => unknown

/** A hook's function and where it was declared. */
export type Hook = { readonly body: RuntimeBody; readonly location: SourceLocation }

/** The `beforeAll` and `afterAll` hooks of the file or of one `test.describe` block, and the block's own name. */
export type BlockHooks = { readonly describe: { readonly name: string } | undefined; readonly beforeAll: readonly Hook[]; readonly afterAll: readonly Hook[] }

/** A test's hooks in the order they run, and `blocks`, the file and the `test.describe` blocks around it, outermost first. */
export type TestHooks = { readonly beforeEach: readonly Hook[]; readonly afterEach: readonly Hook[]; readonly blocks?: readonly BlockHooks[] }

/** What a test run executes: its function, the apps it declared, if any, its hooks, and whether it is a setup. */
export type RunnableTest = {
  readonly body: RuntimeBody
  readonly apps?: readonly string[] | undefined
  readonly hooks: TestHooks
  readonly setup?: true | undefined
}

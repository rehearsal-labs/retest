import type { AppPage } from './app-page.ts'
import type { Download, FileChooser } from './page.ts'
import type { TestRun } from './test-run.ts'
import { failure } from '../protocol/failures.ts'
import { rawAccessHas } from '../protocol/raw-access.ts'
import { isPlainObject } from '../protocol/schema.ts'
import { ruleRefusal } from '../protocol/rules.ts'
import { listWords } from '../shared/list-words.ts'
import { readCallOptions } from './call-options.ts'
import { AppDialog } from './dialog.ts'
import { awaitChooser, awaitDownload } from './files.ts'
import { formatValue } from './format-value.ts'
import { misuse } from './misuse.ts'

// `page.waitForEvent()`, Playwright's form of a wait set up before its action (C-032): for a dialog, a popup, a file
// picker or a download, as `page.dialog()`, `page.popup()`, `page.fileChooser()` and `page.download()` wait around their
// action. The wait is armed in the parent at once and holds no app, so the action that opens what it waits for goes as
// an ordinary command and is no second command (R2); a wait nothing awaits fails as `not_awaited`. It counts as waited
// for under R8, as the wrapping forms do. It takes no predicate (R6): the runner hands over the next one the page opens.

/** What `page.waitForEvent()` waits for. */
export type WaitedEvent = 'dialog' | 'popup' | 'filechooser' | 'download'

const waitedEvents: readonly WaitedEvent[] = ['dialog', 'popup', 'filechooser', 'download']

/** The page a wait is set up on: the test and app, and how a popup it opens becomes a page of the test. */
export type EventWaitTarget = { readonly run: TestRun; readonly app: string; readonly popupPage: (app: string) => AppPage }

/**
 * Sets up a wait for the next `event` the app's page opens, before its action, and resolves with it once it opens:
 * a dialog, a popup as a page of its own, a file picker or a download. The wait lasts its own `{ timeout }`, or the
 * page's default time, or else the action budget, from the moment it is set up (C-169).
 *
 * @example const dialog = await waitForEvent(target, 'dialog', undefined)
 */
export function waitForEvent(target: EventWaitTarget, event: unknown, options: unknown): Promise<AppDialog | AppPage | FileChooser | Download> {
  const { run, app } = target
  const location = run.location()
  const named = waitedEvent(event, run)
  const label = `page.waitForEvent('${named}')`
  const timeoutMs = readWaitOptions(named, options, run) ?? run.defaultTime(app, 'action') ?? run.timeouts.action
  switch (named) {
    case 'dialog':
      return run.waitForDialogAhead({ app, label, location, timeoutMs }, (record, acted) => new AppDialog(run, app, record, acted))
    case 'popup':
      return run.waitForPopupAhead({ app, label, location, timeoutMs }, (popup) => target.popupPage(popup.app))
    case 'filechooser':
      return awaitChooser({ run, app }, { label, location, timeoutMs })
    case 'download':
      return awaitDownload({ run, app }, { label, location, timeoutMs })
  }
}

// The four events Retest hands over; any other of Playwright's page events is refused by name.
function waitedEvent(event: unknown, run: TestRun): WaitedEvent {
  const found = waitedEvents.find((each) => each === event)
  if (found !== undefined) return found
  const listed = listWords(waitedEvents.map((each) => `'${each}'`), 'and')
  if (typeof event !== 'string') throw misuse(`page.waitForEvent() takes the event to wait for, one of ${listed}, received ${formatValue(event)}.`, run)
  throw run.fail({
    ...failure('unsupported', `page.waitForEvent(${JSON.stringify(event)}) is not in Retest, which waits for ${listed}. ${rawAccessHas("the page's other events")}`, run.location()),
    details: { capability: 'waitForEvent', event },
  })
}

// The wait's own `{ timeout }`, when it gave one. A predicate would let the test's own function choose what counts, which
// is the runner's to judge (R6), so it is refused by name, as a function or as an option.
function readWaitOptions(event: WaitedEvent, options: unknown, run: TestRun): number | undefined {
  if (typeof options === 'function' || (isPlainObject(options) && options['predicate'] !== undefined)) {
    const happened = `page.waitForEvent() takes no predicate. Retest hands over the next ${describeEvent(event)} the page opens, and only a check on the page decides the test.`
    throw run.fail(ruleRefusal('R6', { class: 'usage', happened, todo: `Wait for it as it is, then check what the page shows with expect(). ${rawAccessHas('a predicate')}`, location: run.location() }))
  }
  const read = readCallOptions('waitForEvent', options)
  if (!read.ok) throw misuse(read.problem, run)
  return read.timeoutMs
}

function describeEvent(event: WaitedEvent): string {
  switch (event) {
    case 'dialog':
      return 'dialog'
    case 'popup':
      return 'page'
    case 'filechooser':
      return 'file picker'
    case 'download':
      return 'download'
  }
}

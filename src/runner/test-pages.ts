import { NativePageAdapter } from './native-pool.ts'
import { NativeError } from '../native/session.ts'
import type { NewPageOptions, OwnedBrowser, OwnedPage, RuntimeIdentity, SessionIdentity } from '../browser/contract.ts'
import type { CaptureSpan, PixelDecision, PixelRequest } from '../media/policy.ts'
import type { EventBody } from '../protocol/events.ts'
import type { EvidenceReference } from '../protocol/evidence.ts'
import type { Failure, FailureClass } from '../protocol/failures.ts'
import type { CaptureSourceName } from '../protocol/identity.ts'
import type { Evidence } from '../protocol/result.ts'
import type { Timeouts } from '../protocol/timeouts.ts'
import type { RunStore } from '../store/run-store.ts'
import type { Opened } from './browser-pool.ts'
import { BrowserError } from '../browser/browser-error.ts'
import { openingCapabilities, undeclared } from '../driver/capabilities.ts'
import { errorMessage, failure } from '../protocol/failures.ts'
import { settleWaitMs } from '../media/policy.ts'
import { failureScreenshotFile, stateFile } from '../protocol/run-folder.ts'
import { PrivateFolderError } from '../shared/private-file.ts'
import { bounded } from './bounded.ts'
import { abortGraceMs } from './running-test.ts'
import { timerMs } from './timer.ts'

/**
 * One app's page in a test, the browser it belongs to, whether it emulates a touch screen, and the session it is:
 * its id, the run, test, attempt and app that hold it, and the browser it runs on. `popup` marks a page another page
 * opened, which `page.popup()` gave the test.
 */
export type AppPage = { app: string; page: OwnedPage; browser: OwnedBrowser; touch: boolean; session: SessionIdentity; popup?: true }

/** What the pages of a test need from the run. */
export type PagesContext = {
  store: RunStore
  timeouts: Timeouts
  /** Settles when the run is interrupted. */
  stopped: Promise<void>
  interruption: () => Failure | undefined
  connected: (browser: OwnedBrowser) => boolean
  /** Keeps work the run gave up waiting for, so the run can wait for it before it ends. */
  release: (work: Promise<unknown>) => void
  /** Whether screenshots and evidence name their app, as in a run from a config. */
  named: boolean
  /** Emits one of the test's events. */
  emit: (body: EventBody) => void
  /** Hides every secret value the run has read in text, before the text is quoted or cut for an event. */
  redact: (text: string) => string
  testId: string
  attemptId: string
  /**
   * The run's pixel capture policy, and the run's clock in whole microseconds, when the run has one: a screenshot is
   * asked about before it is taken and again once it is back, and one the policy withholds is never written.
   */
  pixels?: PixelJudge
}

/**
 * What a screenshot asks of the pixel capture policy. `PixelCapturePolicy` decides, and settles a capture that waits for
 * the next read of a field a secret is in, within `timeoutMs`; `clock` is the run's, in microseconds.
 */
export type PixelJudge = { decide(request: PixelRequest): PixelDecision; settle?(request: PixelRequest, timeoutMs: number): Promise<PixelDecision>; clock(): number }

/** Opens a page within the setup budget; one the run gave up on is disposed when it arrives. */
export async function openPage(context: PagesContext, browser: OwnedBrowser, options: NewPageOptions): Promise<Opened<OwnedPage>> {
  const { setup, cleanup } = context.timeouts
  // A screen, a proxy or a saved state the browser's driver did not declare is refused before the browser is asked.
  const refused = undeclared(browser.capabilities, openingCapabilities(options))
  if (refused !== undefined) return { ok: false, failure: refused }
  const opening = browser.newPage(options, setup)
  const opened = await bounded(opening, timerMs(setup + abortGraceMs), context.stopped)
  if (opened.status === 'done') return { ok: true, value: opened.value }
  if (opened.status !== 'failed') context.release(opening.then((page) => page.dispose(cleanup)))
  const interruption = context.interruption()
  if (opened.status === 'stopped' && interruption !== undefined) return { ok: false, failure: interruption }
  if (opened.status === 'timed_out') {
    return { ok: false, failure: failure('setup_failed', `Opening a new page took longer than the ${setup} ms setup budget.`) }
  }
  const lost = !browser.connected
  const detail = opened.status === 'failed' ? errorMessage(opened.error) : 'the run stopped'
  const kept = opened.status === 'failed' ? keptClass(opened.error) : undefined
  return { ok: false, failure: failure(lost ? 'session_lost' : kept ?? 'setup_failed', `Retest could not open a page: ${detail}`) }
}

/**
 * How the test a failure screenshot is for ended: it ran out of its time, or it failed otherwise. A test out of time
 * waits for the picture of a page still opening another document only as long as its stopped process gets to answer;
 * every other failure waits for its picture within the cleanup budget.
 */
export type FailureEnding = 'timed_out' | 'failed'

/**
 * Takes a screenshot of each page still reachable. Evidence never replaces the failure it illustrates; when it
 * cannot be taken, the reason is recorded.
 */
export async function captureFailure(context: PagesContext, pages: readonly AppPage[], ending: FailureEnding): Promise<Evidence[]> {
  const evidence: Evidence[] = []
  for (const page of pages) evidence.push(...(await screenshot(context, page, ending)))
  return evidence
}

/**
 * Saves the setup page's sign-in state for the target it ran on. Returns why it could not, as a failure of the
 * setup, since no test that needs the state can start from it.
 */
export async function saveState(context: PagesContext, { app, page, session }: AppPage, state: string, target: string): Promise<Failure | undefined> {
  const { setup } = context.timeouts
  const refused = undeclared(page.capabilities, ['savedState'])
  if (refused !== undefined) return refused
  const captured = await bounded(page.captureState(setup), timerMs(setup + abortGraceMs), context.stopped)
  if (captured.status === 'stopped') return context.interruption()
  const unsaved = (detail: string): Failure => failure('setup_failed', `Retest could not save the state ${JSON.stringify(state)}: ${detail}`)
  if (captured.status === 'timed_out') return unsaved(`reading it took longer than the ${setup} ms setup budget.`)
  if (captured.status === 'failed' && isUnsupported(captured.error)) {
    return failure('unsupported', `Retest could not save the state ${JSON.stringify(state)}: ${errorMessage(captured.error)}`)
  }
  if (captured.status === 'failed') return unsaved(errorMessage(captured.error))
  try {
    await context.store.writeState(stateFile(state, target), captured.value)
  } catch (error) {
    // A folder Windows would not keep private says so in a sentence; which tool refused, and how, is its detail.
    const unsavedState = unsaved(errorMessage(error))
    return error instanceof PrivateFolderError ? { ...unsavedState, details: { cause: error.detail } } : unsavedState
  }
  context.emit({ type: 'state.saved', testId: context.testId, attemptId: context.attemptId, state, app, target, sessionId: session.sessionId })
  return undefined
}

/**
 * What takes a page's screenshot: its engine's own capture, the DevTools protocol's for Chromium, Electron's included,
 * WebDriver BiDi's for Firefox and the inspector protocol's for WebKit; a native session's executor screenshot, or on
 * macOS the image of its own window. An iOS simulator app driven through agent-device is captured by simctl from the
 * simulator's display, Retest's own reading; an Android app through agent-device by agent-device's screenshot.
 *
 * @example screenshotSource(page.session.runtime) // 'chromium'
 */
export function screenshotSource(runtime: RuntimeIdentity): CaptureSourceName | undefined {
  // Each web engine's page takes its screenshot through that engine's own protocol, so the engine names the capture.
  if (runtime.kind === 'web') return runtime.engine
  if (runtime.kind === 'ios-simulator' && runtime.execution?.executor.name === 'agent-device') return 'simulator-display'
  return runtime.kind === 'macos' ? 'window-crop' : 'executor-screen'
}

/** Disposes each page's browser context. A browser that is gone, or about to be closed, takes its contexts with it. */
export async function disposePages(context: PagesContext, pages: readonly AppPage[]): Promise<Failure[]> {
  if (context.interruption() !== undefined) return []
  const cleanup = context.timeouts.cleanup
  const failures: Failure[] = []
  for (const { page, browser, app, session } of pages) {
    if (!context.connected(browser)) continue
    const disposed = await bounded(page.dispose(cleanup), timerMs(cleanup + abortGraceMs), context.stopped)
    if (disposed.status === 'timed_out') failures.push(failure('cleanup_failed', `Closing the test's ${page instanceof NativePageAdapter ? 'native session' : 'browser context'} took longer than ${cleanup} ms.`))
    if (disposed.status === 'done' && page instanceof NativePageAdapter) context.emit({ type: 'native.ended', testId: context.testId, attemptId: context.attemptId, session: app, sessionId: session.sessionId, unknownOutcomes: page.recordedOutcomes })
    if (disposed.status === 'failed') failures.push(failure('cleanup_failed', `Closing the test's ${page instanceof NativePageAdapter ? 'native session' : 'browser context'} failed: ${errorMessage(disposed.error)}`))
  }
  return failures
}

// The screenshot's event and its entry in the result name the session that took it, what took it, and when it came
// back, as an ISO time and on the run's clock.
async function screenshot(context: PagesContext, { app, page, browser, session, popup }: AppPage, ending: FailureEnding): Promise<Evidence[]> {
  if (context.interruption() !== undefined) return []
  const { testId, attemptId, named } = context
  const { sessionId } = session
  const cleanup = context.timeouts.cleanup
  const source = screenshotSource(session.runtime)
  const scope = { testId, attemptId, session: app, kind: 'screenshot', reason: 'failure', sessionId, ...(source === undefined ? {} : { source }) } as const
  const unavailable = (message: string): Evidence[] => {
    context.emit({ type: 'evidence.failed', ...scope, message })
    return []
  }
  const withheld = (decision: Extract<PixelDecision, { capture: false }>): Evidence[] => {
    context.emit({ type: 'evidence.failed', ...scope, message: decision.message, withheld: decision.withheld })
    return []
  }
  if (!context.connected(browser)) return unavailable(`The ${page instanceof NativePageAdapter ? 'native target' : 'browser'} was gone, so Retest took no screenshot.`)
  const askedUs = context.pixels?.clock()
  const before = withheldBy(context, { testId, attemptId, app, sessionId }, source)
  if (before !== undefined && before.pending !== true) return withheld(before)
  // A page on its way to another document may have no picture to give: on a fresh macOS machine in CI, a capture asked
  // for then went unanswered for 9999 ms, though the next document had painted a second in (17 November 2026). A test
  // out of time waits for that picture only the second its stopped process gets to answer, and keeps it when it comes.
  // That is Retest's own Chromium driver's capture; the Playwright driver's picture gets the cleanup budget, and no more
  // (C-062): it is taken of the document the page still shows, or of the next once it commits.
  const opening = ending === 'timed_out' && page.openingDocument?.() === true && page.capabilities.driver !== 'playwright'
  const onPlaywright = page.capabilities.driver === 'playwright'
  const captureMs = opening ? abortGraceMs : cleanup
  let nativeCapture: Awaited<ReturnType<NativePageAdapter['capture']>> | undefined
  const capturing = page instanceof NativePageAdapter ? page.capture(captureMs).then((captured) => { nativeCapture = captured; if (!captured.ok) throw new NativeError(captured.failure); return captured.capture.png }) : page.screenshot(captureMs)
  const shot = await bounded(capturing, timerMs(opening ? abortGraceMs : onPlaywright ? cleanup : cleanup + abortGraceMs), context.stopped)
  if (shot.status === 'stopped') return []
  if (opening && shot.status !== 'done' && context.connected(browser)) {
    return unavailable(`The page was still opening another document when the test ran out of time, and gave no picture within ${abortGraceMs} ms.`)
  }
  if (shot.status === 'timed_out') return unavailable(`Taking a screenshot took longer than ${cleanup} ms.`)
  if (shot.status === 'failed') return unavailable(`Retest could not take a screenshot: ${errorMessage(shot.error)}`)
  // A screenshot asked for before a stretch began and back after it may show the secret, so it is asked about again.
  const span = askedUs === undefined ? undefined : { earliestUs: askedUs, arrivedUs: context.pixels?.clock() ?? askedUs }
  const after = span === undefined ? undefined : await settledBy(context, { testId, attemptId, app, sessionId }, source, span, cleanup)
  if (after !== undefined) return withheld(after)
  const capturedAt = nativeCapture?.ok === true ? nativeCapture.capture.capturedAt : new Date().toISOString()
  const capturedElapsedMs = context.store.elapsedMs()
  // A popup's screenshot always names its app, so it never takes the place of its opener's.
  const path = named || popup === true ? failureScreenshotFile(testId, attemptId, app) : failureScreenshotFile(testId, attemptId)
  try {
    context.store.writeArtifact(path, shot.value)
  } catch (error) {
    return unavailable(`Retest could not save the screenshot: ${errorMessage(error)}`)
  }
  const clock = capturedElapsedMs === undefined ? {} : { capturedElapsedMs }
  const captureReference = nativeCapture?.ok === true ? { captureReference: { instance: nativeCapture.capture.reference.instance, generation: nativeCapture.capture.reference.generation, observationId: nativeCapture.capture.reference.observationId } } : {}
  const reference: EvidenceReference = { kind: 'screenshot', path, app, sessionId, testId, attemptId, capturedAt, ...clock, ...captureReference, ...(source === undefined ? {} : { source }) }
  context.emit(capturedEvent(reference))
  return [resultEvidence(reference, named || popup === true)]
}

// The policy's refusal of a failure screenshot, or undefined when it may be taken; none when the run has no policy. A
// capture whose source is unknown cannot be decided on, so it is withheld.
function withheldBy(context: PagesContext, identity: { testId: string; attemptId: string; app: string; sessionId: string }, source: CaptureSourceName | undefined, span?: CaptureSpan): Extract<PixelDecision, { capture: false }> | undefined {
  const { pixels } = context
  if (pixels === undefined) return undefined
  if (source === undefined) return { capture: false, withheld: 'app_rules', message: `Retest does not know what takes a screenshot of ${identity.app}, so its capture policy withheld it.` }
  const decision = pixels.decide({ identity, use: 'failure', source, ...(span === undefined ? {} : { span }) })
  return decision.capture ? undefined : decision
}

// The policy's decision on a failure screenshot that came back, once a field a secret is in has been read since it was
// taken (C-063), within `timeoutMs`; undefined when it is kept.
async function settledBy(context: PagesContext, identity: { testId: string; attemptId: string; app: string; sessionId: string }, source: CaptureSourceName | undefined, span: CaptureSpan, timeoutMs: number): Promise<Extract<PixelDecision, { capture: false }> | undefined> {
  const { pixels } = context
  if (pixels?.settle === undefined || source === undefined) return withheldBy(context, identity, source, span)
  const decision = await pixels.settle({ identity, use: 'failure', source, span }, Math.min(timeoutMs, settleWaitMs))
  return decision.capture ? undefined : decision
}

// The app is the event's `session`, as on every event about an app.
function capturedEvent({ kind, path, app, sessionId, testId, attemptId, ...captured }: EvidenceReference): EventBody {
  return { type: 'evidence.captured', testId, attemptId, session: app, kind, path, reason: 'failure', sessionId, ...captured }
}

// Only a run from a config names the app a screenshot shows.
function resultEvidence({ kind, path, app, sessionId, attemptId, testId: _testId, ...captured }: EvidenceReference, named: boolean): Evidence {
  return { kind, path, ...(named ? { app } : {}), sessionId, attemptId, ...captured }
}

function isUnsupported(error: unknown): boolean {
  return (error instanceof BrowserError || error instanceof NativeError) && error.failure.class === 'unsupported'
}

// The class a failed open keeps rather than reading as a setup that failed. A page the target cannot give with these
// options, as an Electron app's cannot take a saved state, is something the target does not do. A native launch that may
// have started the app keeps its unknown outcome, and one whose cleanup failed says so, so neither reads as a plain
// setup failure.
function keptClass(error: unknown): FailureClass | undefined {
  if (!(error instanceof BrowserError || error instanceof NativeError)) return undefined
  const kept: readonly FailureClass[] = error instanceof NativeError ? ['unsupported', 'outcome_unknown', 'cleanup_failed'] : ['unsupported']
  return kept.includes(error.failure.class) ? error.failure.class : undefined
}

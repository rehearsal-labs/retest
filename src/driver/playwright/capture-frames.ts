import type { WebEngine } from '../contract.ts'
import type { CaptureAvailability, CaptureMode, CaptureStart, CaptureStats, CapturedFrame, FrameSource, GrabbedImage, StartCapture } from '../../media/capture.ts'
import type { CaptureSourceName, RecordIdentity } from '../../protocol/identity.ts'
import type { Frame, Page } from './library.ts'
import type { PageSession } from './session.ts'
import { setTimeout as sleep } from 'node:timers/promises'
import { ScreenshotLoopSource } from '../../media/capture.ts'
import { errorMessage } from '../../protocol/failures.ts'
import { playwrightErrorText } from './errors.ts'

// Lane B5's frame sources for the recorder and for an agent session's live frames, by engine, as probe A3 decided
// (decision D38): Playwright's frame stream (`page.screencast`) on Chromium everywhere and on WebKit on Linux and
// Windows; a loop of screenshots on Firefox everywhere and on WebKit on macOS, where the stream tore or went stale.
// Frames arrive in Retest's own process and are stamped there on the run's clock; nothing of Playwright places them.
// Retest is the only client of a recorded page's stream: no tracing, no video and no action decorations of Playwright's
// own are ever started, since a second client keeps the stream running through a pause and is handed the last frame.

/** How long the stream waits before it starts again after a withheld stretch (decision D40). */
export const restartHoldMs = 300

/** How long one screenshot of the loop may take. */
const grabTimeoutMs = 5000

/**
 * How much sooner than the loop's own limit Playwright gives up a screenshot of it. A screenshot Playwright gave up has
 * settled, as one failed capture, and the loop asks again; one that has not settled when the loop's limit comes ends
 * capture for good. A loaded Mac took over 5 s for one WebKit screenshot, and the recording of the rest of the test was
 * lost (lane E, 2 December 2026).
 */
const screenshotSettleMs = 1000
const keptProblems = 8

/**
 * How long the stream may hand on nothing of a page after its main frame commits a document or loads it, before Retest
 * takes a picture of the page itself (the floor under the stream, lane E, 2 December 2026).
 */
export const paintFloorMs = 500

/**
 * Where an engine's frames come from on a system: Playwright's frame stream, or a loop of screenshots.
 *
 * @example frameRoute('webkit', 'darwin') // 'screenshot-loop'
 */
export function frameRoute(engine: WebEngine, platform: NodeJS.Platform = process.platform): CaptureMode {
  if (engine === 'chromium') return 'screencast'
  if (engine === 'webkit') return platform === 'darwin' ? 'screenshot-loop' : 'screencast'
  return 'screenshot-loop'
}

// The sessions each page has given a source of, so a later source of the same session is known to be a restart.
const opened = new WeakMap<Page, Set<string>>()

/**
 * A frame source of the page for the session `asked` names. Its frames carry the page's own identity; a page not yet
 * named, or named as another session, gives a source that is unavailable and says why, so one page is never recorded as
 * another's session. A later source of the same session is a restart after a withheld stretch, and its stream waits
 * `restartHoldMs` before it starts, since its first picture can still show what the stretch held. Sends no input.
 */
export function pageFrameSource(session: PageSession, own: RecordIdentity | undefined, asked: RecordIdentity): FrameSource {
  const refused = own === undefined
    ? `Retest has not named the session this page is, so it records nothing as ${asked.sessionId}.`
    : !sameSession(own, asked)
      ? `This page is session ${own.sessionId} of ${JSON.stringify(own.testId)}, not ${asked.sessionId} of ${JSON.stringify(asked.testId)}, so Retest records nothing of it as that session.`
      : undefined
  const identity = own ?? asked
  const sessions = opened.get(session.page) ?? new Set<string>()
  opened.set(session.page, sessions)
  const key = [identity.testId, identity.attemptId, identity.app, identity.sessionId].join('\u0000')
  const restart = refused === undefined && sessions.has(key)
  if (refused === undefined) sessions.add(key)
  if (frameRoute(session.engine) === 'screencast') return new PlaywrightStreamSource(session, identity, { holdMs: restart ? restartHoldMs : 0, refused })
  return screenshotLoop(session, identity, refused)
}

function sameSession(own: RecordIdentity, asked: RecordIdentity): boolean {
  return own.testId === asked.testId && own.attemptId === asked.attemptId && own.app === asked.app && own.sessionId === asked.sessionId
}

// Listens for the page's main frame committing a document or loading one, and returns a function that stops listening.
function onPageChange(page: Page, listener: () => void): () => void {
  const navigated = (frame: Frame): void => {
    if (frame.parentFrame() === null) listener()
  }
  const loaded = (): void => listener()
  page.on('framenavigated', navigated)
  page.on('load', loaded)
  return () => {
    page.off('framenavigated', navigated)
    page.off('load', loaded)
  }
}

// Listens for the page going away, once, and returns a function that stops listening.
function onPageLost(page: Page, listener: (reason: string) => void): () => void {
  const crashed = (): void => listener('the page crashed')
  const closed = (): void => listener('the page closed')
  page.on('crash', crashed)
  page.on('close', closed)
  return () => {
    page.off('crash', crashed)
    page.off('close', closed)
  }
}

/**
 * A loop of screenshots of the page, JPEG at the page's own CSS size, for Firefox and for WebKit on macOS. Each picture
 * is asked for on the cadence and none while frames are withheld; its read window is from its request to its arrival.
 * Playwright gives a screenshot up `screenshotSettleMs` before the loop would, so a slow one is one failed capture. A
 * state of the page shorter than one screenshot's round trip can be missed: the screen between two captures is never
 * seen, and under load a round trip took 0.9 s on Firefox and over 5 s on WebKit on a Mac running 16 test files.
 */
function screenshotLoop(session: PageSession, identity: RecordIdentity, refused: string | undefined): FrameSource {
  const { page } = session
  return new ScreenshotLoopSource({
    name: session.engine,
    identity,
    unavailable: () => refused ?? session.lost(),
    grabTimeoutMs,
    onLost: (listener) => onPageLost(page, listener),
    grab: async (timeoutMs, signal, withheld): Promise<GrabbedImage> => {
      if (withheld()) return { ok: false, problem: 'Pixels are withheld before the screenshot request.', withheld: true }
      const taking = page.screenshot({ type: 'jpeg', scale: 'css', caret: 'initial', animations: 'allow', timeout: Math.max(1, timeoutMs - screenshotSettleMs) })
      taking.catch(() => undefined)
      try {
        const bytes = await untilAborted(taking, signal)
        const lost = session.lost()
        return lost === undefined ? { ok: true, format: 'jpeg', bytes } : { ok: false, problem: lost, lost: true }
      } catch (error) {
        const lost = session.lost()
        if (lost !== undefined) return { ok: false, problem: lost, lost: true }
        return { ok: false, problem: signal.aborted ? 'The screenshot was given up.' : `The page could not be pictured: ${playwrightErrorText(error)}` }
      }
    },
  })
}

// Settles with the work, or rejects as soon as `signal` aborts.
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error('aborted'))
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => reject(new Error('aborted'))
    signal.addEventListener('abort', abort, { once: true })
    work.then(
      (value) => {
        signal.removeEventListener('abort', abort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', abort)
        reject(error)
      },
    )
  })
}

type State = 'idle' | 'starting' | 'running' | 'stopping' | 'ended' | 'stopped'

/** What a frame of Playwright's stream carries: the JPEG, and Playwright's own stamp, Chrome's frame swap time on Chromium. */
type StreamFrame = { readonly data: Buffer; readonly timestamp: number }

/**
 * Playwright's frame stream of one page, as a frame source: JPEG frames as the browser encoded them, at the page's
 * viewport size, each stamped with the run's clock when it reaches Retest. At most one frame is handed over each
 * `1/fps` of a second: one that comes sooner waits for its turn, and a newer frame that comes before then takes its
 * place, counted as superseded. A frame whose Playwright stamp is behind the newest one taken is superseded too, since
 * the browser can finish encoding an older frame after a newer one. Playwright lets several frames be in flight, so a
 * frame may have been painted any time since the stream started, its read window. Playwright accepts a start the browser
 * refused without a word, so a stream with no first frame within the start's time did not start. Withholding stops the
 * stream; it starts again `restartHoldMs` after the last stretch ends, however many begin and end in the hold (D40). A
 * source that starts inside a stretch, or again after one, counts as started with its frames withheld until then.
 *
 * Chrome sends a frame only when the page paints, and can send none of a new document's first paint: the page then
 * stays as the recording last saw it, for good if it never paints again. So the stream has a floor. Each time the main
 * frame commits a document or loads it, the stream must hand on a frame Chrome painted since, within `paintFloorMs`;
 * else Retest takes a picture of the page and hands it on as a frame, by the same path, with its read window from the
 * request to the answer. No picture is asked for while frames are withheld or before the stream may start again after
 * a stretch, and one a stretch began during is dropped. Sends no input.
 */
export class PlaywrightStreamSource implements FrameSource {
  readonly name: CaptureSourceName
  readonly identity: RecordIdentity
  readonly #session: PageSession
  readonly #holdMs: number
  readonly #refused: string | undefined
  readonly #listeners: (() => void)[] = []
  readonly #problems: string[] = []
  readonly #firstFrame = Promise.withResolvers<void>()
  readonly #giveUp = new AbortController()
  #state: State = 'idle'
  #capture: StartCapture | undefined
  #intervalUs = 0
  #delivered = 0
  #superseded = 0
  #dropped = 0
  #startedAtUs: number | undefined
  #stoppedAtUs: number | undefined
  #streamStartedUs: number | undefined
  #firstUs: number | undefined
  #lastUs: number | undefined
  #lastStamp: number | undefined
  #handedOverUs: number | undefined
  #waiting: CapturedFrame | undefined
  #timer: NodeJS.Timeout | undefined
  #endedEarly: string | undefined
  #stopping: Promise<CaptureStats> | undefined
  #streaming = false
  #paused = false
  #withheldFromUs: number | undefined
  #pauseStop: Promise<void> | undefined
  #resuming: Promise<void> | undefined
  // The moment, on `performance.now()`, before which the stream does not start again: `restartHoldMs` after the latest
  // end of a withheld stretch the source heard of, or the end of a restart's own hold.
  #restartAt = 0
  // How many times the stream started, and how many frames it handed on since the latest start.
  #streamStarts = 0
  #framesSinceStart = 0
  // The floor: the wall time of the latest change of the page no frame has answered yet, its check, whether a picture is
  // being taken, how many were handed on, and how many stretches began, so a picture one began during is dropped.
  #changedAtWall: number | undefined
  #floorTimer: NodeJS.Timeout | undefined
  #picturing = false
  #pictures = 0
  #stretches = 0

  constructor(session: PageSession, identity: RecordIdentity, options: { readonly holdMs: number; readonly refused: string | undefined }) {
    this.#session = session
    this.name = session.engine
    this.identity = identity
    this.#holdMs = options.holdMs
    this.#refused = options.refused
  }

  availability(): CaptureAvailability {
    const reason = this.#unavailable()
    return reason === undefined ? { available: true, mode: 'screencast' } : { available: false, reason }
  }

  async start(capture: StartCapture): Promise<CaptureStart> {
    if (this.#state !== 'idle') return { ok: false, reason: 'This capture has started before; a source captures once.' }
    const unavailable = this.#unavailable()
    if (unavailable !== undefined) return { ok: false, reason: unavailable }
    if (!Number.isFinite(capture.fps) || capture.fps <= 0) return { ok: false, reason: `A capture needs a cadence above 0 frames a second, not ${capture.fps}.` }
    const begun = performance.now()
    this.#state = 'starting'
    this.#capture = capture
    this.#intervalUs = Math.round(1_000_000 / capture.fps)
    this.#startedAtUs = capture.clock()
    this.#listeners.push(onPageLost(this.#session.page, (reason) => this.#end(reason)))
    this.#listeners.push(onPageChange(this.#session.page, () => this.#pageChanged()))
    if (capture.onWithholdingChange !== undefined) this.#listeners.push(capture.onWithholdingChange((held) => this.#withholding(held)))
    // Inside a stretch, or again after one, the source counts as started with its frames withheld, and its stream starts
    // `restartHoldMs` after the last stretch it hears of ends (D40). So a stretch that begins and ends in the hold, which
    // stops this source and opens the next, never fails a start.
    if (capture.withheld?.() === true || this.#holdMs > 0) {
      this.#paused = true
      this.#withheldFromUs = this.#startedAtUs
      this.#restartAt = performance.now() + this.#holdMs
      this.#state = 'running'
      if (capture.withheld?.() !== true) this.#scheduleResume()
      return { ok: true, mode: 'screencast' }
    }
    const left = (): number => Math.max(1, capture.timeoutMs - (performance.now() - begun))
    const started = await this.#startStream(left())
    if (started !== undefined) {
      // A start that answers late must not leave a stream running that nobody stops.
      await this.#stopStream(Math.max(1, Math.min(capture.timeoutMs, 5000)))
      if (this.#state === 'starting') {
        this.#stoppedAtUs = capture.clock()
        this.#release('stopped')
      }
      return { ok: false, reason: started }
    }
    const first = await Promise.race([this.#firstFrame.promise.then(() => true), sleep(left(), false, { ref: false }), this.#giveUpPromise()])
    if (this.#state !== 'starting') return { ok: false, reason: this.#endedEarly ?? 'The capture was stopped before it started.' }
    if (first !== true) {
      await this.#stopStream(Math.max(1, Math.min(capture.timeoutMs, 5000)))
      this.#stoppedAtUs = capture.clock()
      this.#release('stopped')
      return { ok: false, reason: `Playwright's frame stream of the page sent no frame within ${capture.timeoutMs} ms of its start, so the browser did not start it.` }
    }
    this.#state = 'running'
    if (this.#paused && capture.withheld?.() !== true) this.#withholding(false)
    // The page changed while the stream started, and that change's check found it not yet running.
    if (this.#changedAtWall !== undefined && this.#floorTimer === undefined) this.#scheduleFloor()
    return { ok: true, mode: 'screencast' }
  }

  stop(timeoutMs: number): Promise<CaptureStats> {
    this.#stopping ??= this.#stop(timeoutMs)
    return this.#stopping
  }

  async #stop(timeoutMs: number): Promise<CaptureStats> {
    if (this.#state !== 'starting' && this.#state !== 'running') {
      if (this.#state === 'idle') this.#state = 'stopped'
      return this.#stats()
    }
    this.#state = 'stopping'
    this.#giveUp.abort()
    const stoppingAt = performance.now()
    const remaining = (): number => Math.max(1, Math.floor(timeoutMs - (performance.now() - stoppingAt)))
    if (this.#resuming !== undefined) await within(this.#resuming, remaining())
    if (this.#pauseStop !== undefined) await within(this.#pauseStop, remaining())
    if (this.#streaming) await this.#stopStream(remaining())
    if (this.#state === 'stopping') {
      this.#handOverWaiting()
      this.#closeWithheldGap()
      this.#stoppedAtUs = this.#capture?.clock()
      this.#release('stopped')
    }
    return this.#stats()
  }

  #unavailable(): string | undefined {
    if (this.#refused !== undefined) return this.#refused
    const lost = this.#session.lost()
    return lost === undefined ? undefined : `The page is gone, so its frames cannot be captured: ${lost}.`
  }

  // Starts Playwright's stream at the viewport's size; returns why it could not, or undefined once it runs.
  async #startStream(timeoutMs: number): Promise<string | undefined> {
    const { page } = this.#session
    const size = page.viewportSize()
    const starting = page.screencast.start({ onFrame: (frame) => this.#frame(frame), ...(size === null ? {} : { size: { width: size.width, height: size.height } }) }).then(() => true)
    starting.catch(() => undefined)
    this.#streaming = true
    try {
      const answered = await within(starting, timeoutMs)
      if (answered !== true) return `Playwright did not start its frame stream of the page within ${timeoutMs} ms.`
      this.#streamStartedUs = this.#capture?.clock()
      this.#streamStarts += 1
      this.#framesSinceStart = 0
      return undefined
    } catch (error) {
      this.#streaming = false
      return `Playwright did not start its frame stream of the page: ${playwrightErrorText(error)}`
    }
  }

  async #stopStream(timeoutMs: number): Promise<void> {
    if (!this.#streaming) return
    this.#streaming = false
    const stopping = this.#session.page.screencast.stop().then(() => true)
    stopping.catch(() => undefined)
    try {
      // The stop answers with nothing, so the wait reads its own answer to tell an answer from the time running out.
      const answered = await within(stopping, timeoutMs)
      if (answered !== true) this.#problem(`Playwright did not confirm the end of its frame stream within ${timeoutMs} ms.`)
    } catch (error) {
      if (this.#session.lost() === undefined) this.#problem(`Playwright could not end its frame stream: ${playwrightErrorText(error)}`)
    }
  }

  #frame(frame: StreamFrame): void {
    const capture = this.#capture
    if (capture === undefined || (this.#state !== 'starting' && this.#state !== 'running' && this.#state !== 'stopping')) return
    if (capture.withheld?.() === true) this.#withholding(true)
    // A frame that comes while the stream is paused comes inside the withheld stretch, which reaches the recording as a
    // gap when it closes. Its read window says what it could show, not where it belongs in the recording.
    if (this.#paused) {
      this.#dropped += 1
      return
    }
    if (this.#lastStamp !== undefined && frame.timestamp < this.#lastStamp) {
      this.#superseded += 1
      return
    }
    this.#framesSinceStart += 1
    this.#lastStamp = frame.timestamp
    if (frame.data.byteLength === 0) {
      this.#dropped += 1
      this.#problem("Playwright's frame stream sent a frame with no image in it.")
      return
    }
    const timestampUs = capture.clock()
    this.#firstFrame.resolve()
    // Chrome painted this frame after the page last changed, so the floor has its answer.
    if (this.#changedAtWall !== undefined && frame.timestamp >= this.#changedAtWall) this.#floorAnswered()
    this.#offer({ identity: this.identity, timestampUs, earliestUs: Math.min(timestampUs, this.#streamStartedUs ?? this.#startedAtUs ?? timestampUs), format: 'jpeg', bytes: frame.data })
  }

  // The page's main frame committed a document or loaded one: a frame painted since must come within `paintFloorMs`.
  #pageChanged(): void {
    if (this.#state !== 'starting' && this.#state !== 'running') return
    this.#changedAtWall = Date.now()
    this.#scheduleFloor()
  }

  #scheduleFloor(): void {
    clearTimeout(this.#floorTimer)
    this.#floorTimer = setTimeout(() => {
      this.#floorTimer = undefined
      void this.#floor()
    }, paintFloorMs)
    // Capture never keeps the process alive on its own.
    this.#floorTimer.unref()
  }

  #floorAnswered(): void {
    this.#changedAtWall = undefined
    clearTimeout(this.#floorTimer)
    this.#floorTimer = undefined
  }

  // No frame came since the page changed: a picture of the page is taken and handed on as a frame. While frames are
  // withheld nothing is asked for; the stream's start after the stretch brings a frame of its own, and the floor waits
  // again from then. A picture is dropped when a stretch began while it was taken or frames are withheld once it comes.
  async #floor(): Promise<void> {
    const capture = this.#capture
    const changedAtWall = this.#changedAtWall
    if (capture === undefined || changedAtWall === undefined || this.#state !== 'running' || this.#picturing) return
    if (this.#paused || capture.withheld?.() === true) return
    this.#picturing = true
    const stretches = this.#stretches
    const requestedUs = capture.clock()
    try {
      const taking = this.#session.page.screenshot({ type: 'jpeg', scale: 'css', caret: 'initial', animations: 'allow', timeout: grabTimeoutMs })
      taking.catch(() => undefined)
      const bytes = await untilAborted(taking, this.#giveUp.signal)
      if (this.#state !== 'running' || this.#paused || this.#stretches !== stretches || capture.withheld?.() === true) {
        this.#dropped += 1
        return
      }
      this.#pictures += 1
      if (this.#changedAtWall === changedAtWall) this.#floorAnswered()
      const timestampUs = capture.clock()
      this.#offer({ identity: this.identity, timestampUs, earliestUs: requestedUs, format: 'jpeg', bytes })
    } catch (error) {
      // A failed picture is not asked for again until the page changes again, so a page that cannot be pictured, as
      // one a dialog holds, is not asked every half second.
      if (this.#changedAtWall === changedAtWall) this.#floorAnswered()
      if (this.#session.lost() === undefined && !this.#giveUp.signal.aborted) this.#problem(`A picture of the page, taken because its stream sent no frame after it changed, failed: ${playwrightErrorText(error)}`)
    } finally {
      this.#picturing = false
      // The page changed again while the picture was taken, and that change's check found a picture under way.
      if (this.#changedAtWall !== undefined && this.#floorTimer === undefined && this.#state === 'running') this.#scheduleFloor()
    }
  }

  // The stream stops at the stretch's start; it starts again `restartHoldMs` after the stretch ends. A stretch that ends
  // while the stream waits to start again moves its start to `restartHoldMs` after that end.
  #withholding(held: boolean): void {
    const capture = this.#capture
    if (capture === undefined || (this.#state !== 'starting' && this.#state !== 'running' && this.#state !== 'stopping')) return
    if (!held) {
      this.#restartAt = Math.max(this.#restartAt, performance.now() + restartHoldMs)
      this.#scheduleResume()
      return
    }
    this.#stretches += 1
    if (this.#paused) return
    this.#paused = true
    this.#withheldFromUs = capture.clock()
    this.#clearTimer()
    // The frame waiting for its turn is dropped. The recording would have placed it when it came, after every frame
    // handed on, so the stretch without it runs from then. Its read window can reach back to the stream's start, but
    // the frames handed on in that window are in the recording, and a gap from there would mark them missing too.
    if (this.#waiting !== undefined) {
      this.#withheldGap(this.#waiting.timestampUs, capture.clock())
      this.#dropped += 1
      this.#waiting = undefined
    }
    if (this.#streaming && this.#state !== 'stopping') this.#pauseStop = this.#stopStream(Math.max(1, capture.timeoutMs))
  }

  // Starts the stream again once nothing is withheld, one start at a time; and once more when a stretch began and ended
  // while it was starting.
  #scheduleResume(): void {
    if (this.#state !== 'running' || !this.#paused || this.#resuming !== undefined) return
    this.#resuming = this.#resume().finally(() => {
      this.#resuming = undefined
      if (this.#capture?.withheld?.() !== true) this.#scheduleResume()
    })
  }

  async #resume(): Promise<void> {
    const capture = this.#capture
    if (capture === undefined) return
    if (this.#pauseStop !== undefined) await this.#pauseStop
    this.#pauseStop = undefined
    await this.#holdUntilRestart()
    if (this.#state !== 'running' || capture.withheld?.() === true) return
    this.#closeWithheldGap()
    this.#paused = false
    const started = await this.#startStream(capture.timeoutMs)
    if (started !== undefined) return this.#end(`the stream could not start again after a withheld stretch: ${started}`, false)
    if (this.#changedAtWall !== undefined) this.#scheduleFloor()
    void this.#confirmFrames(this.#streamStarts, capture.timeoutMs)
  }

  // Waits until `restartHoldMs` has passed since the latest withheld stretch ended, as long as the source is not
  // stopped: a stretch that ends during the wait moves its end.
  async #holdUntilRestart(): Promise<void> {
    for (let leftMs = this.#restartAt - performance.now(); leftMs > 0 && !this.#giveUp.signal.aborted; leftMs = this.#restartAt - performance.now()) {
      await this.#hold(Math.ceil(leftMs))
    }
  }

  // A stream the browser did not start sends nothing: once a start has handed on no frame within the start's time while
  // nothing was withheld, capture ends and says so, as at the first start.
  async #confirmFrames(start: number, timeoutMs: number): Promise<void> {
    await Promise.race([sleep(timeoutMs, undefined, { ref: false }), this.#giveUpPromise()])
    if (this.#state !== 'running' || this.#paused || this.#streamStarts !== start || this.#framesSinceStart > 0) return
    this.#end(`Playwright's frame stream of the page sent no frame within ${timeoutMs} ms of its start, so the browser did not start it`, false)
  }

  // Waits before the stream starts, as long as the source is not stopped; the wait is a stretch whose frames were held.
  async #hold(holdMs: number): Promise<void> {
    const capture = this.#capture
    const fromUs = capture?.clock()
    await Promise.race([sleep(holdMs, undefined, { ref: false }), this.#giveUpPromise()])
    if (capture !== undefined && fromUs !== undefined) this.#withheldGap(fromUs, capture.clock())
  }

  #giveUpPromise(): Promise<false> {
    const signal = this.#giveUp.signal
    return new Promise((resolve) => {
      if (signal.aborted) return resolve(false)
      signal.addEventListener('abort', () => resolve(false), { once: true })
    })
  }

  #withheldGap(fromUs: number, toUs: number): void {
    if (toUs < fromUs) return
    try {
      this.#capture?.gap?.({ fromUs, toUs, reason: 'pixels_withheld' })
    } catch (error) {
      this.#problem(`Reporting withheld pixels failed: ${errorMessage(error)}`)
    }
  }

  #closeWithheldGap(): void {
    if (this.#withheldFromUs === undefined) return
    this.#withheldGap(this.#withheldFromUs, this.#capture?.clock() ?? this.#withheldFromUs)
    this.#withheldFromUs = undefined
  }

  // Hands over a due frame, or keeps the newest arrival until its turn.
  #offer(frame: CapturedFrame): void {
    const due = this.#handedOverUs === undefined ? frame.timestampUs : this.#handedOverUs + this.#intervalUs
    if (frame.timestampUs >= due) {
      this.#clearTimer()
      if (this.#waiting !== undefined) this.#superseded += 1
      this.#waiting = undefined
      this.#handOver(frame, frame.timestampUs)
      return
    }
    if (this.#waiting !== undefined) this.#superseded += 1
    this.#waiting = frame
    if (this.#timer !== undefined) return
    this.#timer = setTimeout(() => {
      this.#timer = undefined
      this.#handOverWaiting()
    }, Math.max(1, Math.ceil((due - frame.timestampUs) / 1000)))
    // Capture never keeps the process alive on its own.
    this.#timer.unref()
  }

  #handOverWaiting(): void {
    this.#clearTimer()
    const waiting = this.#waiting
    const capture = this.#capture
    this.#waiting = undefined
    if (this.#paused || waiting === undefined || capture === undefined) return
    this.#handOver(waiting, Math.max(waiting.timestampUs, capture.clock()))
  }

  #handOver(frame: CapturedFrame, atUs: number): void {
    this.#handedOverUs = atUs
    try {
      this.#capture?.deliver(frame)
      this.#delivered += 1
      this.#firstUs ??= frame.timestampUs
      this.#lastUs = frame.timestampUs
    } catch (error) {
      this.#dropped += 1
      this.#problem(`Taking a frame failed: ${errorMessage(error)}`)
    }
  }

  // The page closed or the browser went: what was waiting is handed over, since it arrived, and capture ends.
  #end(reason: string, targetLost = true): void {
    if (this.#state !== 'starting' && this.#state !== 'running' && this.#state !== 'stopping') return
    this.#handOverWaiting()
    this.#stoppedAtUs = this.#capture?.clock()
    this.#closeWithheldGap()
    this.#endedEarly = targetLost ? `The page's session ended: ${reason}.` : `The capture ended: ${reason}.`
    const fromUs = this.#lastUs ?? this.#startedAtUs
    if (fromUs !== undefined && this.#stoppedAtUs !== undefined) {
      try {
        this.#capture?.gap?.({ fromUs, toUs: this.#stoppedAtUs, reason: targetLost ? 'target_lost' : 'capture_failed' })
      } catch (error) {
        this.#problem(`Reporting the lost target failed: ${errorMessage(error)}`)
      }
    }
    this.#giveUp.abort()
    if (!targetLost) void this.#stopStream(5000)
    this.#release('ended')
    this.#capture?.ended(this.#endedEarly)
  }

  #release(state: 'ended' | 'stopped'): void {
    this.#state = state
    this.#clearTimer()
    clearTimeout(this.#floorTimer)
    this.#floorTimer = undefined
    for (const stop of this.#listeners.splice(0)) stop()
  }

  #clearTimer(): void {
    clearTimeout(this.#timer)
    this.#timer = undefined
  }

  #problem(problem: string): void {
    if (this.#problems.length < keptProblems) this.#problems.push(problem)
  }

  #stats(): CaptureStats {
    const started = this.#startedAtUs
    const stopped = this.#stoppedAtUs
    const span = started === undefined || stopped === undefined ? 0 : stopped - started
    const achievedFps = span > 0 ? Math.round((this.#delivered / (span / 1_000_000)) * 100) / 100 : undefined
    return {
      mode: 'screencast',
      requestedFps: this.#capture?.fps ?? 0,
      clockMapping: { timestamp: 'run-arrival', targetClock: 'not-used', imageRead: 'since-start' },
      delivered: this.#delivered,
      superseded: this.#superseded,
      dropped: this.#dropped,
      ...(this.#pictures === 0 ? {} : { pictures: this.#pictures }),
      ...(started === undefined ? {} : { startedAtUs: started }),
      ...(stopped === undefined ? {} : { stoppedAtUs: stopped }),
      ...(achievedFps === undefined ? {} : { achievedFps }),
      ...(this.#firstUs === undefined ? {} : { firstTimestampUs: this.#firstUs }),
      ...(this.#lastUs === undefined ? {} : { lastTimestampUs: this.#lastUs }),
      ...(this.#endedEarly === undefined ? {} : { endedEarly: this.#endedEarly }),
      problems: [...this.#problems],
    }
  }
}

// Settles with the work's value, or with undefined once `timeoutMs` passes first.
async function within<T>(work: Promise<T>, timeoutMs: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([work, new Promise<undefined>((settle) => { timer = setTimeout(settle, Math.max(1, timeoutMs), undefined) })])
  } finally {
    clearTimeout(timer)
  }
}

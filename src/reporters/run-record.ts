import type { RetestEvent, TestStatus } from '../protocol/events.ts'
import type { SourceLocation } from '../protocol/failures.ts'
import { variantKey, type Variant } from '../protocol/variant.ts'

export type EventOfType<T extends RetestEvent['type']> = Extract<RetestEvent, { type: T }>

/** An event that belongs to one test. */
export type TestEvent = Extract<RetestEvent, { testId: string }> | (EventOfType<'artifact.removal_requested' | 'artifact.removed' | 'artifact.removal_failed'> & { testId: string; attemptId: string })

/** A test as collection or its start described it, one per variant when it runs on several targets. */
export type TestDescription = {
  testId: string
  name: string
  file: string
  location: SourceLocation
  /** A `test.for` row's number in its list, from 1. */
  row?: number | undefined
  /** Declared with `test.skip`, or inside `test.describe.skip`. */
  skip?: true | undefined
  describePath?: string[] | undefined
  variant?: Variant | undefined
  variantKey?: string | undefined
  repeat?: number | undefined
  setup?: true | undefined
  /** For a setup taken from a file the run was not given, the files whose tests start from its state. */
  setupFor?: string[] | undefined
}

export type TestRecord = TestDescription & {
  /** Every event of the test, in sequence order. */
  events: TestEvent[]
  started?: EventOfType<'test.started'> | undefined
  finished?: EventOfType<'test.finished'> | undefined
  /** The attempt its latest start named, which a retention event that names no variant finds it by. */
  attemptId?: string
}

export type FileRecord = {
  file: string
  collection?: EventOfType<'collection.completed'> | EventOfType<'collection.failed'>
  /** Each of the file's processes that failed outside its tests, in the order they said so. */
  failed: EventOfType<'file.failed'>[]
  tests: TestRecord[]
}

/**
 * What identifies one result: the test, and its variant when it has one.
 *
 * @example resultKey('a.retest.ts > saves', 'web=beta') // 'a.retest.ts > saves [web=beta]'
 */
function resultKey(testId: string, variant?: string, repeat?: number): string {
  return `${variant === undefined ? testId : `${testId} [${variant}]`}${repeat === undefined ? '' : ` #${repeat}`}`
}

/** The statuses a test gets a failure card for, made once the run ends from every event of the test. */
export const cardedStatuses = ['failed', 'error', 'inconclusive', 'unsteady'] as const

/** @example isCarded('unsteady') // true */
export function isCarded(status: TestStatus): status is (typeof cardedStatuses)[number] {
  return cardedStatuses.some((carded) => carded === status)
}

/** What a run's events say so far. Reporters and `inspect` read it; it never decides an outcome. */
export class RunRecord {
  started: EventOfType<'run.started'> | undefined
  /**
   * The first target the run started browsers for, as its first line names it: the browser that says how many the
   * target has. A target's browsers start together, so a further one, which carries only its number, may come first.
   */
  browser: EventOfType<'browser.started'> | undefined
  /** Every browser the run started, in order. */
  readonly browsers: EventOfType<'browser.started'>[] = []
  readonly natives: EventOfType<'native.started'>[] = []
  /** The run's media process and what it did outside any test: its starts, failures, loss, close and leftovers found. */
  readonly media: EventOfType<'media.started' | 'media.failed' | 'media.lost' | 'media.closed' | 'media.leftovers'>[] = []
  /** Retention requests and their removal or failure completions. */
  readonly removals: EventOfType<'artifact.removal_requested' | 'artifact.removed' | 'artifact.removal_failed'>[] = []
  finished: EventOfType<'run.finished'> | undefined
  outcome: EventOfType<'run.outcome'> | undefined
  /** How `test.only` narrowed the run, when it did. */
  narrowed: EventOfType<'run.narrowed'> | undefined
  last: RetestEvent | undefined
  readonly files: Map<string, FileRecord> = new Map()
  /** Keyed by `resultKey`. */
  readonly tests: Map<string, TestRecord> = new Map()
  /** Events naming a test that no collection or start described. */
  readonly strays: TestEvent[] = []
  /** The tests whose events were let go, which keep none of the events that still come for them. */
  readonly #released = new WeakSet<TestRecord>()

  add(event: RetestEvent): void {
    this.last = event
    if (event.type === 'native.started') this.natives.push(event)
    switch (event.type) {
      case 'run.started':
        this.started = event
        for (const file of event.files) this.#file(file)
        return
      case 'browser.started':
        if (event.instance === undefined) this.browser ??= event
        this.browsers.push(event)
        return
      case 'run.finished':
        this.finished = event
        return
      case 'run.outcome':
        this.outcome = event
        return
      case 'run.narrowed':
        this.narrowed = event
        return
      case 'app.started':
      case 'app.reused':
      case 'app.failed':
        return
      case 'media.started':
      case 'media.failed':
      case 'media.lost':
      case 'media.closed':
      case 'media.leftovers':
        this.media.push(event)
        return
      case 'artifact.removal_requested':
      case 'artifact.removed':
      case 'artifact.removal_failed':
        this.removals.push(event)
        if (event.testId !== undefined && event.attemptId !== undefined) {
          const scoped = { ...event, testId: event.testId, attemptId: event.attemptId }
          const test = this.test(scoped.testId, scoped.variantKey, scoped.repeat) ?? [...this.tests.values()].find((record) => record.testId === scoped.testId && record.attemptId === scoped.attemptId)
          if (test === undefined) this.strays.push(scoped)
          else this.#keep(test, scoped)
        }
        return
      case 'collection.completed': {
        const file = this.#file(event.file)
        file.collection = event
        for (const test of event.tests) {
          const variants = test.variants ?? []
          if (variants.length === 0) this.#test({ ...test, file: event.file })
          for (const variant of variants) this.#test({ ...test, file: event.file, variant, variantKey: variantKey(variant) })
        }
        return
      }
      case 'collection.failed':
        this.#file(event.file).collection = event
        return
      case 'file.failed':
        this.#file(event.file).failed.push(event)
        return
      case 'test.started': {
        const base = event.repeat === undefined ? undefined : this.test(event.testId, event.variantKey)
        const test = this.#test(base === undefined ? event : { ...event, row: base.row, setupFor: base.setupFor })
        // A new attempt of a test that was let go is kept again from its start.
        this.#released.delete(test)
        test.started = event
        test.attemptId = event.attemptId
        test.events.push(event)
        return
      }
      default: {
        const base = event.repeat === undefined ? undefined : this.test(event.testId, event.variantKey)
        const test = this.test(event.testId, event.variantKey, event.repeat) ?? (base === undefined ? undefined : this.#test({ ...base, repeat: event.repeat }))
        if (test === undefined) {
          this.strays.push(event)
          return
        }
        this.#keep(test, event)
        if (event.type === 'test.finished') test.finished = event
      }
    }
  }

  /** The record of one test, or of one of its variants. */
  test(testId: string, variant?: string, repeat?: number): TestRecord | undefined {
    return this.tests.get(resultKey(testId, variant, repeat))
  }

  /**
   * Lets go of the events of a test that has just finished, its start and its end among them, once a reporter has read
   * what it needs of them, unless the test failed, ended in an error or could not be decided: its card is made from every
   * event of it once the run ends. Its description stays, and an event that still comes for it is not kept. A reporter of
   * a running run calls this, so what it holds does not grow with every test that passes.
   *
   * @example record.add(finished); print(record.test(finished.testId, finished.variantKey)); record.release(finished)
   */
  release(finished: EventOfType<'test.finished'>): void {
    const test = this.test(finished.testId, finished.variantKey, finished.repeat)
    // A retry comes after an attempt that did not pass, and the test's card is made from that attempt's events.
    if (test === undefined || isCarded(finished.status) || test.started?.retry !== undefined) return
    // Set rather than deleted, so every record keeps one shape and none turns into a slower, larger dictionary.
    test.events = []
    test.started = undefined
    test.finished = undefined
    this.#released.add(test)
  }

  /**
   * Passes every event the record keeps of its tests through `redact`, as a reporter does when the run ends: an event
   * kept from before a value was learned can hold that value.
   */
  redactKept(redact: (event: RetestEvent) => RetestEvent): void {
    for (const test of this.tests.values()) {
      test.events = test.events.map((event) => redactedTestEvent(event, redact))
      const { started, finished } = test
      const startedNow = started === undefined ? undefined : redact(started)
      if (startedNow?.type === 'test.started') test.started = startedNow
      const finishedNow = finished === undefined ? undefined : redact(finished)
      if (finishedNow?.type === 'test.finished') test.finished = finishedNow
    }
    for (const [index, stray] of this.strays.entries()) this.strays[index] = redactedTestEvent(stray, redact)
  }

  #keep(test: TestRecord, event: TestEvent): void {
    if (!this.#released.has(test)) test.events.push(event)
  }

  #file(name: string): FileRecord {
    const existing = this.files.get(name)
    if (existing !== undefined) return existing
    const file: FileRecord = { file: name, failed: [], tests: [] }
    this.files.set(name, file)
    return file
  }

  #test(described: TestDescription): TestRecord {
    const key = resultKey(described.testId, described.variantKey, described.repeat)
    const existing = this.tests.get(key)
    if (existing !== undefined) return existing
    const test: TestRecord = {
      testId: described.testId,
      name: described.name,
      file: described.file,
      location: described.location,
      row: described.row,
      describePath: described.describePath,
      variant: described.variant,
      variantKey: described.variantKey,
      repeat: described.repeat,
      setup: described.setup,
      setupFor: described.setupFor,
      skip: described.skip,
      events: [],
    }
    this.tests.set(key, test)
    this.#file(described.file).tests.push(test)
    return test
  }
}

/**
 * A record of every event given.
 *
 * @example recordEvents(events).test('examples/task.retest.ts > saves a task')
 */
export function recordEvents(events: Iterable<RetestEvent>): RunRecord {
  const record = new RunRecord()
  for (const event of events) record.add(event)
  return record
}

// A test's event passed through `redact`, which keeps every key, so it is the test's event still.
function redactedTestEvent(event: TestEvent, redact: (event: RetestEvent) => RetestEvent): TestEvent {
  const redacted = redact(event)
  return isTestEvent(redacted) ? redacted : event
}

function isTestEvent(event: RetestEvent): event is TestEvent {
  return 'testId' in event && typeof event.testId === 'string'
}

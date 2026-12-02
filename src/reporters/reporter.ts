import type { RetestEvent } from '../protocol/events.ts'
import type { RunResult } from '../protocol/result.ts'

/** What a reporter is given as the run ends: the run's redactor as it stands then, for text and for an event. */
export type RunEndContext = {
  readonly redactText: (text: string) => string
  /**
   * An event as the run would write it now. An event a reporter kept from before a value was learned, as a secret's
   * function is read only at its first fill, can hold that value until it is passed through this.
   */
  readonly redactEvent?: (event: RetestEvent) => RetestEvent
}

/** Receives every event in sequence order, then the result. A reporter never decides an outcome. */
export interface Reporter {
  /** Recorded in `run.started`, and named in a failure when the reporter throws. */
  readonly name: string
  onEvent(event: RetestEvent): void | Promise<void>
  onRunEnd(result: RunResult, context?: RunEndContext): void | Promise<void>
}

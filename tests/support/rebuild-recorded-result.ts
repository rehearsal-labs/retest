// The result the parent recorded, rebuilt from a run's events, for suites that compare it with the run's result.json.
import type { RetestEvent } from '../../src/protocol/events.ts'
import type { RunResult } from '../../src/protocol/result.ts'
import { recordEvents } from '../../src/reporters/run-record.ts'
import { RunFolderReadError, rebuildResult } from '../../src/store/rebuild-result.ts'

/**
 * Reconstructs the parent-recorded result for comparison with an existing result.json. It does not prove that the
 * file was written. Readers of a missing result must keep using rebuildResult, which always reports that loss.
 * Older events lack the exact result clock fields and cannot be reconstructed this way.
 */
export function rebuildRecordedResult(events: readonly RetestEvent[]): RunResult {
  const { finished, outcome } = recordEvents(events)
  if (finished?.resultFacts === undefined) throw new RunFolderReadError('The events have no exact final result facts; only an incomplete result can be rebuilt.')
  const incomplete = rebuildResult(events)
  if ((['passed', 'failed', 'error', 'notRun', 'inconclusive'] as const).some((key) => incomplete.counts[key] !== finished.counts[key]) || (['skipped', 'unsteady'] as const).some((key) => (incomplete.counts[key] ?? 0) !== (finished.counts[key] ?? 0))) throw new RunFolderReadError('The final counts do not agree with the recorded tests.')
  const { failure: _missing, browsers, ...facts } = incomplete
  const settled = outcome ?? finished
  return {
    ...facts,
    startedAt: finished.resultFacts.startedAt,
    finishedAt: finished.resultFacts.finishedAt,
    durationMs: finished.durationMs,
    complete: settled.complete,
    status: settled.status,
    exitCode: settled.exitCode,
    ...(finished.resultFacts.namedApps === true ? { browsers: browsers ?? [] } : {}),
    ...(settled.failure === undefined ? {} : { failure: settled.failure }),
  }
}


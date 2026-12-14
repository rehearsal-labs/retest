import type { Finding, TestRecord } from './types.ts';

/** What one run of a test shows by itself, before anything is broken. */
export function judge(_record: TestRecord): Finding[] {
  throw new Error('judge is not built yet.');
}

import type { Run, RunOptions } from './types.ts';

/** Runs the project's Playwright tests once, with Retest between the tests and the browser. */
export async function runTests(_options: RunOptions): Promise<Run> {
  throw new Error('runTests is not built yet.');
}

import type { Break, BreakResult, TestRecord } from './types.ts';

/** The breaks worth trying on a test that passed with no finding. */
export function planBreaks(_record: TestRecord): Break[] {
  throw new Error('planBreaks is not built yet.');
}

/** What one break showed: `broken` is the test's record from the break's run, `control` from the run without a break after it. */
export function outcomeOf(_plan: Break, _broken: TestRecord | undefined, _control: TestRecord | undefined): BreakResult {
  throw new Error('outcomeOf is not built yet.');
}

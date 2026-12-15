import type { Break, BreakResult, TestRecord } from './types.ts';

/** The breaks worth trying on a test that passed with no finding. */
export function planBreaks(record: TestRecord): Break[] {
  const checks = [...record.pageChecks, ...record.valueChecks].filter((check) => check.passed);
  const lastCheckEnded = Math.max(...checks.map((check) => check.ended));
  const breaks: Break[] = [];

  const saveIndex = record.requests.findLastIndex(
    (request) => request.own && request.save && request.answeredBy === 'app' && request.at <= lastCheckEnded,
  );
  const save = record.requests[saveIndex];
  if (save) {
    const occurrence = record.requests
      .slice(0, saveIndex + 1)
      .filter((request) => request.method === save.method && request.url === save.url).length;
    breaks.push({ kind: 'failed-save', method: save.method, url: save.url, occurrence });
  }

  const actionIndex = record.actions.findLastIndex((action) => action.at <= lastCheckEnded);
  const action = record.actions[actionIndex];
  if (action) {
    breaks.push({
      kind: 'skipped-action',
      position: actionIndex + 1,
      action: action.kind,
      selector: action.selector,
      ...(action.place ? { place: action.place } : {}),
    });
  }

  return breaks;
}

/** What one break showed: `broken` is the test's record from the break's run, `control` from the run without a break after it. */
export function outcomeOf(plan: Break, broken: TestRecord | undefined, control: TestRecord | undefined): BreakResult {
  const { name, change } = phrases(plan);
  // Playwright may not run a test when a test it depends on failed, such as under that test's own break.
  if (broken === undefined || broken.status === 'skipped') return { break: plan, outcome: 'not-applied', words: 'The test did not run in this run, so the break was not tried.' };
  if (broken.applied?.at === undefined) return { break: plan, outcome: 'not-applied', words: `${name} never came up in this run.` };
  if (broken.appUnreachable !== undefined) return { break: plan, outcome: 'unsure', words: 'The app stopped answering in this run.' };
  if (broken.status === 'passed') return { break: plan, outcome: 'survived', words: `The test still passed when ${change}.` };
  if (control?.status === 'passed') return { break: plan, outcome: 'caught', words: `The test failed when ${change}.` };
  return { break: plan, outcome: 'unsure', words: 'The test also failed without the break, so this run shows nothing.' };
}

function phrases(plan: Break): { name: string; change: string } {
  if (plan.kind === 'failed-save') {
    // A person reads the path. The break keeps the origin.
    const save = `${plan.method} ${URL.canParse(plan.url) ? new URL(plan.url).pathname : plan.url}`;
    return { name: `The save ${save}`, change: `${save} answered 500` };
  }
  const action = `${plan.action} ${plan.place ? `at line ${plan.place.line}` : `on ${plan.selector}`}`;
  return { name: `The ${action}`, change: `the ${action} was skipped` };
}

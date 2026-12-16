import type { Action, AppRequest, Break, BreakResult, PageCheck, Place, TestRecord, ValueCheck } from './types.ts';

/** Whether the test's own code did this, not a fixture or a hook: a sign-in before the test is not what the test proves. */
export const inBody = (record: TestRecord, { at }: { at: number }): boolean => at >= record.body.from && at <= record.body.to;

/** The requests `url` names, as the source of a regular expression. A `*` in it stands for one part of a path. */
export const urlSource = (url: string): string => url.replace(/[.+?^${}()|[\]\\/]/g, '\\$&').replaceAll('*', '[^/?#]+');

const ownSaves = (record: TestRecord): AppRequest[] => record.requests.filter((request) => inBody(record, request) && request.own && request.save);

/** The breaks worth trying on a test that passed with no finding. `again` is the test's record from a second run with no break. */
export function planBreaks(record: TestRecord, again?: TestRecord): Break[] {
  const checks = [...record.pageChecks, ...record.valueChecks].filter((check) => check.passed && inBody(record, check));
  const lastCheckEnded = Math.max(...checks.map((check) => check.ended));
  const breaks: Break[] = [];

  const saves = ownSaves(record);
  const save = saves.findLast((request) => request.answeredBy === 'app' && request.at <= lastCheckEnded);
  if (save) {
    const url = steadyUrl(save, again && ownSaves(again)[saves.indexOf(save)]);
    const named = new RegExp(`^${urlSource(url)}$`);
    const occurrence = record.requests
      .slice(0, record.requests.indexOf(save) + 1)
      .filter((request) => request.method === save.method && named.test(request.url)).length;
    breaks.push({ kind: 'failed-save', method: save.method, url, occurrence });
  }

  // When a read might feed an assertion outside Playwright, only a surviving omission is conclusive.
  const boundary = checks.length ? lastCheckEnded : Math.max(...record.reads.filter((read) => inBody(record, read)).map((read) => read.at));
  const actionIndex = record.actions.findLastIndex((action) => inBody(record, action) && action.at <= boundary);
  const action = record.actions[actionIndex];
  if (action) {
    const { place } = action;
    const same = (other: Action): boolean =>
      other.kind === action.kind && (place ? other.place?.file === place.file && other.place.line === place.line && other.place.column === place.column : other.selector === action.selector);
    breaks.push({
      kind: 'skipped-action',
      occurrence: record.actions.slice(0, actionIndex + 1).filter(same).length,
      action: action.kind,
      selector: action.selector,
      ...(place && { place }),
    });
  }

  return breaks;
}

/** The save's url, with `*` for each part that is different in the same save of a second run. */
function steadyUrl({ method, url }: AppRequest, again: AppRequest | undefined): string {
  const parts = url.split('/');
  const others = again?.url.split('/') ?? [];
  // Another host, method or depth is another save, not the same one with new data.
  if (again?.method !== method || others.length !== parts.length || others[2] !== parts[2]) return url;
  return parts.map((part, index) => (part === others[index] ? part : '*')).join('/');
}

/** What one break showed: `broken` is the test's record from the break's run, `control` from the second run, which had no break. */
export function outcomeOf(plan: Break, broken: (TestRecord & { failure?: Place }) | undefined, control: TestRecord | undefined, first: TestRecord): BreakResult {
  const { name, change } = phrases(plan);
  // Playwright may not run a test when a test it depends on failed, such as under that test's own break.
  if (broken === undefined || broken.status === 'skipped') return { break: plan, outcome: 'not-applied', words: 'The test did not run in this run, so the break was not tried.' };
  if (broken.applied?.at === undefined) return { break: plan, outcome: 'not-applied', words: `${name} never came up in this run.` };
  if (broken.appUnreachable !== undefined) return { break: plan, outcome: 'unsure', words: 'The app stopped answering in this run.' };
  if (control?.status !== 'passed' || control.appUnreachable !== undefined) {
    return { break: plan, outcome: 'unsure', words: 'The test did not pass the unchanged comparison.' };
  }
  if (broken.status === 'passed' && plan.kind === 'failed-save') {
    const injected = broken.requests.findIndex((request) => request.answeredBy === 'retest');
    const save = broken.requests[injected];
    if (save && broken.requests.slice(injected + 1).some((request) =>
      request.method === save.method && request.url === save.url && request.answeredBy === 'app'
      && request.status !== undefined && request.status >= 200 && request.status < 400,
    )) {
      return { break: plan, outcome: 'unsure', words: 'The app accepted another request to the same address after the 500. The save may have recovered.' };
    }
  }
  if (broken.status === 'passed') return { break: plan, outcome: 'survived', words: `The test still passed when ${change}.` };

  const failure = broken.failure;
  if (broken.status === 'failed' && failure && caughtByCheck({ first, control, broken, failure, applied: broken.applied.at })) {
    return { break: plan, outcome: 'caught', words: `The check at line ${failure.line} failed when ${change}.` };
  }
  return { break: plan, outcome: 'unsure', words: 'Retest could not match the failure to a check that passed in both unchanged runs.' };
}

function caughtByCheck({ first, control, broken, failure, applied }: {
  first: TestRecord;
  control: TestRecord;
  broken: TestRecord;
  failure: Place;
  applied: number;
}): boolean {
  if (!inBody(broken, { at: applied })) return false;
  const checks = (record: TestRecord) => [...record.pageChecks, ...record.valueChecks].filter(({ at, place }) =>
    inBody(record, { at }) && place?.file === failure.file && place.line === failure.line && place.column === failure.column,
  );
  const failed = checks(broken).find((check) => !check.passed && check.ended >= applied);
  if (!failed) return false;
  const same = (check: PageCheck | ValueCheck) => {
    if (!check.passed) return false;
    if ('name' in failed) return 'name' in check && check.name === failed.name;
    return 'expression' in check && check.expression === failed.expression && check.negated === failed.negated && check.selector === failed.selector;
  };
  return checks(first).some(same) && checks(control).some(same);
}

function phrases(plan: Break): { name: string; change: string } {
  if (plan.kind === 'failed-save') {
    const save = `the ${plan.method} request`;
    return { name: `The ${plan.method} request`, change: `${save} answered 500` };
  }
  const label = plan.action === 'keyboardPress' ? 'key press' :
    plan.action === 'keyboardType' ? 'typing' : plan.action === 'keyboardInsertText' ? 'text insertion' : plan.action;
  const action = `${label} ${plan.place ? `at line ${plan.place.line}` : 'in the test'}`;
  return { name: `The ${action}`, change: `the ${action} was skipped` };
}

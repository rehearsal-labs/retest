import type { Action, AppRequest, Break, BreakResult, TestRecord } from './types.ts';

/** Whether the test's own code did this, not a fixture or a hook: a sign-in before the test is not what the test proves. */
export const inBody = (record: TestRecord, { at }: { at: number }): boolean => at >= record.body.from && at <= record.body.to;

/** The requests `url` names, as the source of a regular expression. A `*` in it stands for one part of a path. */
export const urlSource = (url: string): string => url.replace(/[.+?^${}()|[\]\\/]/g, '\\$&').replaceAll('*', '[^/?#]+');

const ownSaves = (record: TestRecord): AppRequest[] => record.requests.filter((request) => inBody(record, request) && request.own && request.save);

/** The breaks worth trying on a test that passed with no finding. `again` is the test's record from a second run with no break. */
export function planBreaks(record: TestRecord, again?: TestRecord): Break[] {
  const checks = [...record.pageChecks, ...record.valueChecks].filter((check) => check.passed);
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

  const actionIndex = record.actions.findLastIndex((action) => inBody(record, action) && action.at <= lastCheckEnded);
  const action = record.actions[actionIndex];
  if (action) {
    const { place } = action;
    const same = (other: Action): boolean =>
      other.kind === action.kind && (place ? other.place?.line === place.line && other.place.column === place.column : other.selector === action.selector);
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

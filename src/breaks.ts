import type { Action, AppRequest, Simulation, SimulationResult, PageCheck, SourceLocation, TestRecord, ValueCheck } from './types.ts';

/** Whether the test's own code did this, not a fixture or a hook: a sign-in before the test is not what the test proves. */
export const inBody = (record: TestRecord, { at }: { at: number }): boolean => at >= record.body.from && at <= record.body.to;

/** The requests `url` names, as the source of a regular expression. A `*` in it stands for one part of a path. */
export const urlSource = (url: string): string => url.replace(/[.+?^${}()|[\]\\/]/g, '\\$&').replaceAll('*', '[^/?#]+');

const ownSaves = (record: TestRecord): AppRequest[] => record.requests.filter((request) => inBody(record, request) && request.own && request.save);

/** The simulations worth trying on a test that passed with no finding. `again` is the test's record from a second run with no simulation. */
export function planSimulations(record: TestRecord, again?: TestRecord): Simulation[] {
  const checks = [...record.pageChecks, ...record.valueChecks].filter((check) => check.passed && inBody(record, check));
  const lastCheckEnded = Math.max(...checks.map((check) => check.ended));
  const simulations: Simulation[] = [];

  const saves = ownSaves(record);
  const save = saves.findLast((request) => request.answeredBy === 'app' && request.at <= lastCheckEnded);
  if (save) {
    const url = steadyUrl(save, again && ownSaves(again)[saves.indexOf(save)]);
    const named = new RegExp(`^${urlSource(url)}$`);
    const occurrence = record.requests
      .slice(0, record.requests.indexOf(save) + 1)
      .filter((request) => request.method === save.method && named.test(request.url)).length;
    simulations.push({ kind: 'failed-request', method: save.method, url, occurrence });
  }

  // When a read might feed an assertion outside Playwright, only a surviving omission is conclusive.
  const boundary = checks.length ? lastCheckEnded : Math.max(...record.reads.filter((read) => inBody(record, read)).map((read) => read.at));
  const actionIndex = record.actions.findLastIndex((action) => inBody(record, action) && action.at <= boundary);
  const action = record.actions[actionIndex];
  if (action) {
    const { location } = action;
    const same = (other: Action): boolean =>
      other.kind === action.kind && (location ? other.location?.file === location.file && other.location.line === location.line && other.location.column === location.column : other.selector === action.selector);
    simulations.push({
      kind: 'skipped-action',
      occurrence: record.actions.slice(0, actionIndex + 1).filter(same).length,
      action: action.kind,
      selector: action.selector,
      ...(location && { location }),
    });
  }

  return simulations;
}

/** The save's url, with `*` for each part that is different in the same save of a second run. */
function steadyUrl({ method, url }: AppRequest, again: AppRequest | undefined): string {
  const parts = url.split('/');
  const others = again?.url.split('/') ?? [];
  // Another host, method or depth is another save, not the same one with new data.
  if (again?.method !== method || others.length !== parts.length || others[2] !== parts[2]) return url;
  return parts.map((part, index) => (part === others[index] ? part : '*')).join('/');
}

/** What one simulation showed: `broken` is the test's record from the simulation's run, `control` from the second run, which had no simulation. */
export function outcomeOf(plan: Simulation, broken: (TestRecord & { failure?: SourceLocation }) | undefined, control: TestRecord | undefined, first: TestRecord): SimulationResult {
  const { unconfirmed, missed, detected } = phrases(plan);
  // Playwright may not run a test when a test it depends on failed, such as under that test's own simulation.
  if (broken === undefined || broken.status === 'skipped') return { simulation: plan, outcome: 'not-applied', message: 'The test didn\'t run. Retest couldn\'t apply the simulation.' };
  if (broken.applied?.at === undefined) return { simulation: plan, outcome: 'not-applied', message: unconfirmed };
  if (broken.appUnreachable !== undefined) return { simulation: plan, outcome: 'inconclusive', message: 'The application was unavailable during the simulation.' };
  if (control?.status !== 'passed' || control.appUnreachable !== undefined) {
    return { simulation: plan, outcome: 'inconclusive', message: 'The test did not pass the comparison run.' };
  }
  if (broken.status === 'passed' && plan.kind === 'failed-request') {
    const injected = broken.requests.findIndex((request) => request.answeredBy === 'retest');
    const save = broken.requests[injected];
    if (save && broken.requests.slice(injected + 1).some((request) =>
      request.method === save.method && request.url === save.url && request.answeredBy === 'app'
      && request.status !== undefined && request.status >= 200 && request.status < 400,
    )) {
      return { simulation: plan, outcome: 'inconclusive', message: 'A later request to the same address succeeded. The application may have recovered from the simulated HTTP 500 response.' };
    }
  }
  if (broken.status === 'passed') return { simulation: plan, outcome: 'missed', message: missed };

  const failure = broken.failure;
  if (broken.status === 'failed' && failure && detectedByCheck({ first, control, broken, failure, applied: broken.applied.at })) {
    return { simulation: plan, outcome: 'detected', message: `The check on line ${failure.line} failed ${detected}.` };
  }
  return { simulation: plan, outcome: 'inconclusive', message: 'Retest could not match this failure to a check that passed in both the initial and comparison runs.' };
}

function detectedByCheck({ first, control, broken, failure, applied }: {
  first: TestRecord;
  control: TestRecord;
  broken: TestRecord;
  failure: SourceLocation;
  applied: number;
}): boolean {
  if (!inBody(broken, { at: applied })) return false;
  const checks = (record: TestRecord) => [...record.pageChecks, ...record.valueChecks].filter(({ at, location }) =>
    inBody(record, { at }) && location?.file === failure.file && location.line === failure.line && location.column === failure.column,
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

// A page can choose an arbitrary string as a request method.
export function publicMethod(method: string): string {
  return ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) ? method : '[redacted]';
}

function phrases(plan: Simulation) {
  if (plan.kind === 'failed-request') {
    const request = `the ${publicMethod(plan.method)} request`;
    return {
      unconfirmed: `Retest could not confirm the simulated failure for ${request}.`,
      missed: `The test passed despite a simulated HTTP 500 response to ${request}.`,
      detected: `after Retest simulated an HTTP 500 response to ${request}`,
    };
  }
  const label = plan.action === 'keyboardPress' ? 'key press' :
    plan.action === 'keyboardType' ? 'typing' : plan.action === 'keyboardInsertText' ? 'text insertion' : plan.action;
  const action = `the ${label}${plan.location ? ` on line ${plan.location.line}` : ''}`;
  return {
    unconfirmed: `Retest could not confirm that it skipped ${action}.`,
    missed: `The test passed even when Retest skipped ${action}.`,
    detected: `when Retest skipped ${action}`,
  };
}

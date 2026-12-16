import path from 'node:path';
import type { ReporterMessage } from './reporter.ts';
import type { Action, AppRequest, Break, PageCheck, Place, Read, Status, TestRecord, ValueCheck } from './types.ts';

/** A test as the reporter announced it, with its end once the reporter told it. Places and files are absolute. */
export type TestEntry = Omit<Extract<ReporterMessage, { kind: 'test' }>, 'kind'> & { status?: Status; ended?: number; from?: number; to?: number; failure?: Place };
type StepEntry = Omit<Extract<ReporterMessage, { kind: 'step' }>, 'kind'>;

/** Something the relay saw on the wire of one Playwright worker. */
interface Seen {
  worker: number;
  at: number;
}
export type SeenAction = Action & Seen;
export type SeenCheck = PageCheck & Seen;
type SeenRead = Read & Seen;
export type SeenRequest = AppRequest & Seen & { mainFrame?: true };

/** Everything one run showed, before it is split into tests. */
export interface Observations {
  tests: TestEntry[];
  finished?: Extract<ReporterMessage, { kind: 'finished' }>;
  steps: StepEntry[];
  actions: SeenAction[];
  pageChecks: SeenCheck[];
  reads: SeenRead[];
  requests: SeenRequest[];
  unreachable: Array<Seen & { host: string }>;
  /** When a break was proven applied, by test id. */
  applied: Map<string, number>;
}

/** The test that runs on `worker` at `at`: the one with the latest start at or before it. */
export function testAt(tests: readonly TestEntry[], worker: number, at: number): TestEntry | undefined {
  let found: TestEntry | undefined;
  for (const test of tests) if (test.worker === worker && test.started <= at && (!found || test.started >= found.started)) found = test;
  return found;
}

const placeKey = (place: Place | undefined): string => (place ? `${place.file}:${place.line}:${place.column}` : '');
// `Expect "not toBe"` is the step of `expect(value).not.toBe()`. A custom message replaces the whole title.
const matcherOf = (title: string): string => /^Expect "(?:(?:poll|soft|not) )*(\w+)/.exec(title)?.[1] ?? title;

/** One record for each test the reporter announced. A test Playwright ran again keeps its last attempt. */
export function buildRecords(seen: Observations, cwd: string, breaks: ReadonlyMap<string, Break> = new Map()): (TestRecord & { failure?: Place; redirected?: true })[] {
  const relative = (place: Place | undefined): { place?: Place } => (place ? { place: { ...place, file: path.relative(cwd, place.file) } } : {});
  const groups = new Map<TestEntry, { actions: SeenAction[]; checks: SeenCheck[]; reads: SeenRead[]; requests: SeenRequest[]; unreachable: string[] }>();
  const group = (item: Seen) => {
    const test = testAt(seen.tests, item.worker, item.at);
    if (!test) return undefined;
    const found = groups.get(test) ?? { actions: [], checks: [], reads: [], requests: [], unreachable: [] };
    groups.set(test, found);
    return found;
  };
  for (const item of seen.actions) group(item)?.actions.push(item);
  for (const item of seen.pageChecks) group(item)?.checks.push(item);
  for (const item of seen.reads) group(item)?.reads.push(item);
  for (const item of seen.requests) group(item)?.requests.push(item);
  for (const item of seen.unreachable) group(item)?.unreachable.push(item.host);

  const last = new Map(seen.tests.map((test) => [test.id, test]));
  return [...last.values()].map((test) => {
    const mine = groups.get(test) ?? { actions: [], checks: [], reads: [], requests: [], unreachable: [] };
    const steps = seen.steps.filter((step) => step.test === test.id);
    const passedSteps = new Set(steps.filter((step) => step.passed).map((step) => step.id));
    // A failed check inside a retrying check (`toPass`, `expect.poll`) that passed in the end is left out.
    const retried = (step: StepEntry | undefined) => step?.outer.some((id) => passedSteps.has(id)) === true;
    const stepOf = (check: SeenCheck) =>
      steps.filter((step) => placeKey(step.place) === placeKey(check.place) && step.started <= check.at).sort((a, b) => b.started - a.started)[0];
    const pagePlaces = new Set(mine.checks.map((check) => placeKey(check.place)));

    const pageChecks = mine.checks
      .filter((check) => {
        const step = stepOf(check);
        return !step?.inHook && (check.passed || !retried(step));
      })
      .map(({ worker: _worker, place, ...check }): PageCheck => ({ ...check, ...relative(place) }));
    const valueChecks = steps
      .filter((step) => !step.inHook && !pagePlaces.has(placeKey(step.place)) && (step.passed || !retried(step)))
      .map((step): ValueCheck => ({ at: step.started, ended: step.ended, name: matcherOf(step.title), passed: step.passed, ...relative(step.place) }));
    const breakOf = breaks.get(test.id);
    const appliedAt = seen.applied.get(test.id);
    return {
      test: { id: test.id, project: test.project, file: path.relative(cwd, test.file), line: test.line, title: test.title },
      listed: test.listed,
      ...(test.setup && { setup: true }),
      ...(mine.requests.some((item) => item.mainFrame && item.status && [301, 302, 303, 307, 308].includes(item.status)) && { redirected: true as const }),
      status: test.status ?? 'interrupted',
      ...(test.failure && { failure: { ...test.failure, file: path.relative(cwd, test.failure.file) } }),
      started: test.started,
      ended: test.ended ?? test.started,
      body: { from: test.from ?? test.started, to: test.to ?? Infinity },
      actions: mine.actions.map(({ worker: _worker, place, ...action }): Action => ({ ...action, ...relative(place) })),
      pageChecks,
      valueChecks,
      reads: mine.reads.map(({ worker: _worker, place, ...read }): Read => ({ ...read, ...relative(place) })),
      requests: mine.requests.map(
        ({ at, ended, method, url, status, failed, own, save, answeredBy }): AppRequest => ({
          at,
          method,
          url,
          own,
          save,
          answeredBy,
          ...(ended !== undefined && { ended }),
          ...(status !== undefined && { status }),
          ...(failed && { failed }),
        }),
      ),
      ...(mine.unreachable[0] !== undefined && { appUnreachable: mine.unreachable[0] }),
      ...(breakOf && { applied: { break: breakOf, ...(appliedAt !== undefined && { at: appliedAt }) } }),
    };
  });
}

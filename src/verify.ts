import { inBody, outcomeOf, planBreaks } from './breaks.ts';
import type { Server } from './playwright.ts';
import { judge } from './rules.ts';
import { runTests } from './run.ts';
import type { Break, BreakResult, Finding, Result, RunOptions, TestRecord, TestResult, Verdict, VerifyOptions } from './types.ts';

/** The parts `verify` puts together. The real ones by default; tests pass fakes. */
export interface Parts {
  runTests: (options: RunOptions) => ReturnType<typeof runTests>;
  judge: typeof judge;
  planBreaks: typeof planBreaks;
  outcomeOf: typeof outcomeOf;
  /** One line for the person watching, written before each run after the first. */
  note: (line: string) => void;
}

/** A test that passed with no finding and has breaks to try. */
interface Pending {
  record: TestRecord;
  plans: Break[];
  results: BreakResult[];
}

/** Runs the project's tests, judges every pass, breaks the app from outside and runs again. Never throws. */
export async function verify(options: VerifyOptions = {}, parts: Partial<Parts> = {}): Promise<Result> {
  const controller = new AbortController();
  const session: { server?: Server; signal: AbortSignal } = { signal: controller.signal };
  const interrupt = () => controller.abort(new Error('The run was stopped with Ctrl-C.'));
  const use: Parts = {
    runTests: (run) => runTests(run, session),
    judge,
    planBreaks,
    outcomeOf,
    note: (line) => process.stderr.write(`${line}\n`),
    ...parts,
  };
  const cwd = options.cwd ?? process.cwd();
  const args = options.args ?? [];
  let playwright = '';
  process.on('SIGINT', interrupt);
  try {
    const first = await use.runTests({ cwd, args, kind: 'first' });
    playwright = first.playwright;
    const looks = first.tests.filter((record) => record.status !== 'skipped').map((record) => firstLook(record, use));
    if (looks.length === 0) return { playwright, tests: [], exitCode: 2, error: 'No test ran.' };

    const controls = new Map<string, Promise<TestRecord[]>>();
    const jobs = looks.flatMap((look) => 'record' in look
      ? look.plans.map(({ kind }, index) => ({ look, kind, index }))
      : []);
    const queue = jobs.values();
    // Each worker waits for its comparison before applying a single break in a fresh run.
    async function worker(): Promise<void> {
      for (const { look, kind, index } of queue) {
        const { record } = look;
        // Select setup through its dependents even when the user's filter excludes setup itself.
        const dependents = first.dependents?.get(record.test.project);
        const selection = record.setup && !dependents ? {} : { only: dependents ?? [record.listed] };
        const key = JSON.stringify(selection.only ?? []);
        let unchanged = controls.get(key);
        if (!unchanged) {
          use.note('Running the tests again with no break, to compare.');
          unchanged = use.runTests({ cwd, args, kind: 'control', ...selection }).then((run) => run.tests);
          controls.set(key, unchanged);
        }
        const sameTest = (other: TestRecord) => other.test.id === record.test.id;
        const control = (await unchanged).find(sameTest);
        session.signal.throwIfAborted();
        const plan = use.planBreaks(record, control).find((candidate) => candidate.kind === kind);
        if (!plan) throw new Error('The comparison changed which breaks Retest could try.');
        const breaks = new Map([[record.test.id, plan]]);
        use.note(kind === 'failed-save' ? 'Running again with one failed save.' : 'Running again with one skipped action.');
        const run = await use.runTests({ cwd, args, kind, breaks, ...selection });
        session.signal.throwIfAborted();
        look.results[index] = use.outcomeOf(plan, run.tests.find(sameTest), control, record);
      }
    }

    // Stop all children on the first error and wait for their cleanup before closing the launcher.
    const count = Math.min(first.concurrency ?? 1, jobs.length);
    await Promise.all(Array.from({ length: count }, () => worker().catch((error: unknown) => controller.abort(error))));
    session.signal.throwIfAborted();
    const tests = looks.map((look) => 'record' in look ? afterBreaks(look.record, look.results) : look);
    return { playwright, tests, exitCode: exitCodeOf(tests) };
  } catch (error) {
    return { playwright, tests: [], exitCode: 2, error: error instanceof Error ? error.message : String(error) };
  } finally {
    process.off('SIGINT', interrupt);
    await session.server?.close();
  }
}

/** Verdicts 1 to 4, from the first run alone, or the breaks still to try. */
function firstLook(record: TestRecord & { redirected?: true }, use: Parts): TestResult | Pending {
  if (record.appUnreachable !== undefined) {
    const words = `The app at ${record.appUnreachable} stopped answering during the test.`;
    return testResult(record, 'incomplete', [{ reason: 'app-stopped', words }]);
  }
  if (record.status !== 'passed') return testResult(record, 'failed');
  const findings = use.judge(record);
  if (findings.length === 1 && findings[0]?.reason === 'no-check' &&
    ![...record.pageChecks, ...record.valueChecks].some((check) => inBody(record, check))) {
    const plans = use.planBreaks(record);
    if (plans.length > 0) return { record, plans, results: [] };
  }
  if (findings.length > 0) {
    const uncertain = findings.every(({ reason }) => reason === 'faked-answer' ||
      (reason === 'no-check' && record.reads.some((read) => inBody(record, read))));
    return testResult(record, uncertain ? 'incomplete' : 'proves-nothing', findings);
  }
  const checks = record.pageChecks.filter((check) => inBody(record, check));
  if (record.redirected && checks.length && checks.every((check) => check.negated || check.expression === 'to.be.hidden')
    && !record.valueChecks.some((check) => inBody(record, check))) {
    return testResult(record, 'incomplete', [{ reason: 'no-check', words: 'The page redirected. Retest saw no positive check of the destination.' }]);
  }
  const plans = use.planBreaks(record);
  if (plans.length === 0) return testResult(record, 'passed');
  return { record, plans, results: [] };
}

/** Verdicts 5 to 7. */
function afterBreaks(record: TestRecord, breaks: BreakResult[]): TestResult {
  const survived = breaks.filter(({ outcome }) => outcome === 'survived');
  if (survived.length > 0) return testResult(record, 'proves-nothing', survived.map(survivedFinding), breaks);
  if (breaks.length > 0 && breaks.every(({ outcome }) => outcome === 'caught')) return testResult(record, 'real-pass', [], breaks);
  return testResult(record, 'incomplete', [], breaks);
}

function survivedFinding({ break: plan, words }: BreakResult): Finding {
  const finding: Finding = { reason: `survived-${plan.kind}`, words };
  if (plan.kind === 'skipped-action' && plan.place) finding.place = plan.place;
  return finding;
}

function testResult(record: TestRecord, verdict: Verdict, findings: Finding[] = [], breaks: BreakResult[] = []): TestResult {
  // Paths and selectors can carry account names or single-use links.
  const safe = breaks.map((result): BreakResult => {
    const plan = result.break;
    return { ...result, break: plan.kind === 'failed-save' ? { ...plan, url: '[redacted]' } : { ...plan, selector: '[redacted]' } };
  });
  return { test: record.test, status: record.status, verdict, findings, breaks: safe };
}

function exitCodeOf(tests: TestResult[]): 0 | 1 | 2 {
  if (tests.some(({ verdict }) => verdict === 'failed' || verdict === 'proves-nothing')) return 1;
  if (tests.some(({ verdict }) => verdict === 'incomplete')) return 2;
  return 0;
}

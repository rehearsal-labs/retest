import { outcomeOf, planBreaks } from './breaks.ts';
import { judge } from './rules.ts';
import { runTests } from './run.ts';
import type { Break, BreakResult, Finding, Result, RunKind, TestRecord, TestResult, Verdict, VerifyOptions } from './types.ts';

/** The parts `verify` puts together. The real ones by default; tests pass fakes. */
export interface Parts {
  runTests: typeof runTests;
  judge: typeof judge;
  planBreaks: typeof planBreaks;
  outcomeOf: typeof outcomeOf;
  /** One line for the person watching, written before each run after the first. */
  note: (line: string) => void;
}

const realParts: Parts = {
  runTests,
  judge,
  planBreaks,
  outcomeOf,
  note: (line) => process.stderr.write(`${line}\n`),
};

/** A test that passed with no finding and has breaks to try. */
interface Pending {
  record: TestRecord;
  plans: Break[];
  /** The test in the run with no break. */
  control?: TestRecord | undefined;
}

/** Runs the project's tests, judges every pass, breaks the app from outside and runs again. Never throws. */
export async function verify(options: VerifyOptions = {}, parts: Partial<Parts> = {}): Promise<Result> {
  const use: Parts = { ...realParts, ...parts };
  const cwd = options.cwd ?? process.cwd();
  const args = options.args ?? [];
  let playwright = '';
  try {
    const first = await use.runTests({ cwd, args, kind: 'first' });
    playwright = first.playwright;
    const looks = first.tests.filter((record) => record.status !== 'skipped').map((record) => firstLook(record, use));
    if (looks.length === 0) return { playwright, tests: [], exitCode: 2, error: 'No test ran.' };

    const pending = looks.filter((look) => 'plans' in look);
    if (pending.length > 0) {
      // Before any break: it shows which tests pass twice, and which parts of a save's address are new in each run.
      use.note('Running the tests again with no break, to compare.');
      const { tests } = await use.runTests({ cwd, args, kind: 'control', only: filesOf(pending) });
      for (const look of pending) {
        look.control = tests.find((record) => record.test.id === look.record.test.id);
        look.plans = use.planBreaks(look.record, look.control);
      }
    }
    const runs = new Map<RunKind, Map<string, TestRecord>>();
    const brokenRecord = (id: string, plan: Break): TestRecord | undefined => runs.get(plan.kind)?.get(id);
    for (const kind of ['failed-save', 'skipped-action'] as const) {
      const breaks = new Map<string, Break>();
      for (const { record, plans } of pending) {
        const plan = plans.find((candidate) => candidate.kind === kind);
        if (plan) breaks.set(record.test.id, plan);
      }
      const what = kind === 'failed-save' ? 'a failed save' : 'a skipped action';
      const ran = new Map<string, TestRecord>();
      runs.set(kind, ran);
      // A test that fails under its own break, such as a sign-in, keeps the tests that need it from running.
      // Those run again without that break, until every test had its turn or a run brings none further.
      for (let before = 0; breaks.size > 0 && breaks.size !== before; ) {
        before = breaks.size;
        use.note(`Running the tests again with ${what} in ${before} ${before === 1 ? 'test' : 'tests'}.`);
        for (const record of (await use.runTests({ cwd, args, kind, breaks, only: filesOf(pending.filter(({ record }) => breaks.has(record.test.id))) })).tests) {
          if (record.status !== 'skipped' && breaks.delete(record.test.id)) ran.set(record.test.id, record);
        }
      }
    }

    const tests = looks.map((look) => {
      if (!('plans' in look)) return look;
      const { record, plans, control } = look;
      return afterBreaks(record, plans.map((plan) => use.outcomeOf(plan, brokenRecord(record.test.id, plan), control)));
    });
    return { playwright, tests, exitCode: exitCodeOf(tests) };
  } catch (error) {
    return { playwright, tests: [], exitCode: 2, error: error instanceof Error ? error.message : String(error) };
  }
}

const filesOf = (looks: Pending[]): string[] => [...new Set(looks.map(({ record }) => record.listed))];

/** Verdicts 1 to 4, from the first run alone, or the breaks still to try. */
function firstLook(record: TestRecord, use: Parts): TestResult | Pending {
  if (record.appUnreachable !== undefined) {
    const words = `The app at ${record.appUnreachable} stopped answering during the test.`;
    return testResult(record, 'incomplete', [{ reason: 'app-stopped', words }]);
  }
  if (record.status !== 'passed') return testResult(record, 'failed');
  const findings = use.judge(record);
  if (findings.length > 0) return testResult(record, 'proves-nothing', findings);
  const plans = use.planBreaks(record);
  if (plans.length === 0) return testResult(record, 'passed');
  return { record, plans };
}

/** Verdicts 5 to 7. */
function afterBreaks(record: TestRecord, breaks: BreakResult[]): TestResult {
  const survived = breaks.filter(({ outcome }) => outcome === 'survived');
  if (survived.length > 0) return testResult(record, 'proves-nothing', survived.map(survivedFinding), breaks);
  if (breaks.some(({ outcome }) => outcome === 'caught')) return testResult(record, 'real-pass', [], breaks);
  return testResult(record, 'incomplete', [], breaks);
}

function survivedFinding({ break: plan, words }: BreakResult): Finding {
  const finding: Finding = { reason: `survived-${plan.kind}`, words };
  if (plan.kind === 'skipped-action' && plan.place) finding.place = plan.place;
  return finding;
}

function testResult(record: TestRecord, verdict: Verdict, findings: Finding[] = [], breaks: BreakResult[] = []): TestResult {
  return { test: record.test, status: record.status, verdict, findings, breaks };
}

function exitCodeOf(tests: TestResult[]): 0 | 1 | 2 {
  if (tests.some(({ verdict }) => verdict === 'failed' || verdict === 'proves-nothing')) return 1;
  if (tests.some(({ verdict }) => verdict === 'incomplete')) return 2;
  return 0;
}

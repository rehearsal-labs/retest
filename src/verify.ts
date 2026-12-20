import { publicMethod, inBody, outcomeOf, planSimulations } from './breaks.ts';
import { VerificationError, type Server } from './playwright.ts';
import { judge } from './rules.ts';
import { runTests } from './run.ts';
import type { Simulation, SimulationResult, Finding, VerificationResult, RunOptions, TestRecord, TestResult, Verdict, VerifyOptions } from './types.ts';

/** The parts `verify` puts together. The real ones by default; tests pass fakes. */
export interface Parts {
  runTests: (options: RunOptions & { target?: string }) => ReturnType<typeof runTests>;
  judge: typeof judge;
  planSimulations: typeof planSimulations;
  outcomeOf: typeof outcomeOf;
  /** One line for the person watching, written before each run after the first. */
  note: (line: string) => void;
}

/** A test that passed with no finding and has simulations to try. */
interface Pending {
  record: TestRecord;
  plans: Simulation[];
  results: SimulationResult[];
}

/** Runs the project's tests, evaluates passing tests and simulates failures in the browser. Never throws. */
export async function verify(options: VerifyOptions = {}, parts: Partial<Parts> = {}): Promise<VerificationResult> {
  const controller = new AbortController();
  const session: { server?: Server; signal: AbortSignal } = { signal: controller.signal };
  const interrupt = () => controller.abort(new VerificationError('Verification interrupted. Check that it is safe to repeat the tests.'));
  const use: Parts = {
    runTests: (run) => runTests(run, session),
    judge,
    planSimulations,
    outcomeOf,
    note: (line) => process.stderr.write(`${line}\n`),
    ...parts,
  };
  const cwd = options.cwd ?? process.cwd();
  const args = options.args ?? [];
  let playwright = '';
  process.on('SIGINT', interrupt);
  try {
    const first = await use.runTests({ cwd, args, kind: 'initial' });
    playwright = first.playwright;
    const looks = first.tests.filter((record) => record.status !== 'skipped').map((record) => firstLook(record, use));
    if (looks.length === 0) return { playwright, tests: [], exitCode: 2, error: 'No tests were executed. Check your filters with npx playwright test --list.' };

    const controls = new Map<string, Promise<TestRecord[]>>();
    function comparison(selection: { only?: string[]; target?: string }): Promise<TestRecord[]> {
      const key = JSON.stringify(selection);
      let unchanged = controls.get(key);
      if (!unchanged) {
        use.note('Running comparison…');
        unchanged = use.runTests({ cwd, args, kind: 'comparison', ...selection }).then((run) => run.tests);
        controls.set(key, unchanged);
      }
      return unchanged;
    }
    const jobs = looks.flatMap((look) => 'record' in look
      ? look.plans.map(({ kind }, index) => ({ look, kind, index }))
      : []);
    const queue = jobs.values();
    // Each worker waits for its comparison before applying a single simulation in a fresh run.
    async function worker(): Promise<void> {
      for (const { look, kind, index } of queue) {
        const { record } = look;
        // Select setup through its dependents even when the user's filter excludes setup itself.
        const dependents = first.dependents?.get(record.test.project);
        // Never broaden an explicit test list or repartition a shard.
        const filtered = first.sharded || args.some((arg) => /^--test-list(?:=|$)/.test(arg));
        const group = filtered || (record.setup && !dependents) ? {} : { only: dependents ?? [record.listed] };
        const sameTest = (other: TestRecord) => other.test.id === record.test.id;
        const narrow = !filtered && first.isolated?.has(record.test.id) &&
          first.tests.some((other) => other.listed === record.listed && !sameTest(other));
        let selection = narrow ? { ...group, target: record.test.id } : group;
        let control = (await comparison(selection)).find(sameTest);
        // A passing sibling may have prepared state without declaring a serial suite.
        if (narrow && control?.status === 'failed' && !control.appUnreachable) {
          session.signal.throwIfAborted();
          selection = group;
          control = (await comparison(selection)).find(sameTest);
        }
        session.signal.throwIfAborted();
        const plan = use.planSimulations(record, control).find((candidate) => candidate.kind === kind);
        if (!plan) throw new VerificationError('Retest could not reproduce the same actions or requests in the comparison run. Reset the test data and check that the application URL stays the same.');
        const simulations = new Map([[record.test.id, plan]]);
        use.note(kind === 'failed-request' ? 'Simulating a failed request…' : 'Simulating a skipped action…');
        const run = await use.runTests({ cwd, args, kind, simulations, ...selection });
        session.signal.throwIfAborted();
        look.results[index] = use.outcomeOf(plan, run.tests.find(sameTest), control, record);
      }
    }

    // Stop all children on the first error and wait for their cleanup before closing the launcher.
    const count = Math.min(first.concurrency ?? 1, jobs.length);
    await Promise.all(Array.from({ length: count }, () => worker().catch((error: unknown) => controller.abort(error))));
    session.signal.throwIfAborted();
    const tests = looks.map((look) => 'record' in look ? afterSimulations(look.record, look.results) : look);
    return { playwright, tests, exitCode: exitCodeOf(tests) };
  } catch (error) {
    return { playwright, tests: [], exitCode: 2, error: error instanceof VerificationError ? error.message : 'Verification stopped. Check the project setup and file permissions.' };
  } finally {
    process.off('SIGINT', interrupt);
    await session.server?.close();
  }
}

/** Return a verdict from the initial run or schedule simulations. */
function firstLook(record: TestRecord & { redirected?: true }, use: Parts): TestResult | Pending {
  if (record.appUnreachable !== undefined) {
    const message = 'The application was unavailable during verification.';
    return testResult(record, 'inconclusive', [{ code: 'application-unavailable', message }]);
  }
  if (record.status !== 'passed') return testResult(record, 'failed');
  const findings = use.judge(record);
  if (findings.length === 1 && findings[0]?.code === 'missing-assertion' &&
    ![...record.pageChecks, ...record.valueChecks].some((check) => inBody(record, check))) {
    const plans = use.planSimulations(record);
    if (plans.length > 0) return { record, plans, results: [] };
  }
  if (findings.length > 0) {
    const uncertain = findings.every(({ code }) => code === 'intercepted-response' ||
      (code === 'missing-assertion' && record.reads.some((read) => inBody(record, read))));
    return testResult(record, uncertain ? 'inconclusive' : 'needs-attention', findings);
  }
  const checks = record.pageChecks.filter((check) => inBody(record, check));
  if (record.redirected && checks.length && checks.every((check) => check.negated || check.expression === 'to.be.hidden')
    && !record.valueChecks.some((check) => inBody(record, check))) {
    return testResult(record, 'inconclusive', [{ code: 'missing-assertion', message: 'The page redirected. No check confirmed the destination.' }]);
  }
  const plans = use.planSimulations(record);
  if (plans.length === 0) return testResult(record, 'no-simulation');
  return { record, plans, results: [] };
}

/** A confirmed miss takes priority over inconclusive simulations. */
function afterSimulations(record: TestRecord, simulations: SimulationResult[]): TestResult {
  const missed = simulations.filter(({ outcome }) => outcome === 'missed');
  if (missed.length > 0) return testResult(record, 'needs-attention', missed.map(missedFinding), simulations);
  if (simulations.length > 0 && simulations.every(({ outcome }) => outcome === 'detected')) return testResult(record, 'verified', [], simulations);
  return testResult(record, 'inconclusive', [], simulations);
}

function missedFinding({ simulation: plan, message }: SimulationResult): Finding {
  const finding: Finding = { code: plan.kind === 'failed-request' ? 'undetected-request-failure' : 'undetected-skipped-action', message };
  if (plan.kind === 'skipped-action' && plan.location) finding.location = plan.location;
  return finding;
}

function testResult(record: TestRecord, verdict: Verdict, findings: Finding[] = [], simulations: SimulationResult[] = []): TestResult {
  // Paths and selectors can carry account names or single-use links.
  const safe = simulations.map((result): SimulationResult => {
    const plan = result.simulation;
    return { ...result, simulation: plan.kind === 'failed-request' ? { ...plan, method: publicMethod(plan.method), url: '[redacted]' } : { ...publicLocation(plan), selector: '[redacted]' } };
  });
  const test = {
    ...record.test,
    project: publicLabel(record.test.project),
    file: publicLabel(record.test.file),
    title: record.test.title.map(publicLabel),
  };
  const passed = record.status === 'passed';
  const failurePhase = passed ? null : record.failurePhase ?? 'unknown';
  const testBodyExecuted = passed ? true : record.testBodyExecuted ?? null;
  return { test, status: record.status, failurePhase, testBodyExecuted, verdict,
    findings: findings.map(publicLocation), simulations: safe };
}

function publicLocation<T extends { location?: { file: string } }>(item: T): T {
  return item.location ? { ...item, location: { ...item.location, file: publicLabel(item.location.file) } } : item;
}

/** Labels come from project code. Withhold likely credentials, links and opaque identifiers. */
export function publicLabel(text: string): string {
  if (/[\p{C}@?#]|:\/\/|\d{6}|[\da-z_-]{24,}|\bbearer\s+\S|(?:password|passcode|secret|token|authorization|cookie|otp|code|session|api[_-]?key)\s*[:=]\s*\S/iu.test(text)) return '[redacted]';
  return text;
}

function exitCodeOf(tests: TestResult[]): 0 | 1 | 2 {
  if (tests.some(({ verdict }) => verdict === 'failed' || verdict === 'needs-attention')) return 1;
  if (tests.some(({ verdict }) => verdict === 'inconclusive')) return 2;
  return 0;
}

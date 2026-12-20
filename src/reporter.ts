// Retest's reporter. Playwright loads this file by its path, so it imports nothing else at runtime.
import type { SourceLocation, PlaywrightStatus, TestResult as PublicResult } from './types.ts';

// The fields of Playwright's reporter objects this file reads. Playwright's own types need the DOM's.
interface Suite {
  parent?: Suite;
  project(): { name: string; dependencies: string[] } | undefined;
}
interface TestCase {
  id: string;
  /** `failed` for a test marked `test.fail()`. */
  expectedStatus: PlaywrightStatus;
  location: SourceLocation;
  titlePath(): string[];
  parent: Suite;
  retries: number;
}
interface Config {
  shard: { total: number } | null;
  metadata?: { retest?: { concurrency?: unknown } };
  projects: Array<{ dependencies: string[]; teardown?: string }>;
}
interface TestResult {
  steps: TestStep[];
  workerIndex: number;
  startTime: Date;
  status: PlaywrightStatus;
  errors: { location?: SourceLocation }[];
}
interface TestStep {
  category: string;
  title: string;
  location?: SourceLocation;
  startTime: Date;
  duration: number;
  error?: unknown;
  steps: TestStep[];
  parent?: TestStep;
}

/** What the reporter tells the relay, one JSON message each. Files are absolute. */
export type ReporterMessage =
  | { kind: 'test'; id: string; project: string; file: string; line: number; title: string[]; listed: string; dependencies: string[]; setup: boolean; isolated: boolean; worker: number; started: number }
  /** An `expect` step. `outer` holds the ids of the `expect` steps around it, innermost first. */
  | { kind: 'step'; inHook: boolean; test: string; id: number; outer: number[]; title: string; location?: SourceLocation; started: number; ended: number; passed: boolean }
  /** The test's own code began (`from`) or ended (`to`). Its fixtures and hooks run outside this time. */
  | { kind: 'body'; test: string; from?: number; to?: number }
  | ({ kind: 'end'; test: string; status: PlaywrightStatus; ended: number; failure?: SourceLocation } & Phase)
  | { kind: 'finished'; status: 'passed' | 'failed' | 'timedout' | 'interrupted'; runnerError: boolean; sharded: boolean; concurrency: number | null };

/** Tells Retest's relay which test runs on which worker, and how each check ended. Prints nothing. */
export default class RetestReporter {
  #socket: WebSocket | undefined;
  #waiting: string[] = [];
  #ids = new WeakMap<TestStep, number>();
  #nextId = 1;
  #runnerError = false;
  #sharded = false;
  #target = process.env['RETEST_TARGET'];
  #isolated = new Set<string>();
  #concurrency: number | null = 1;
  /** The projects other projects depend on, and their teardown projects. */
  #setups = new Set<string>();

  constructor() {
    // Playwright builds its reporters before it starts the workers and the web server, so they never get the address.
    const url = process.env['RETEST_RELAY'];
    delete process.env['RETEST_RELAY'];
    delete process.env['RETEST_TARGET'];
    if (!url) return;
    const socket = new WebSocket(url);
    socket.addEventListener('open', () => {
      for (const text of this.#waiting) socket.send(text);
      this.#waiting = [];
    });
    this.#socket = socket;
  }

  printsToStdio(): boolean {
    return false;
  }

  async preprocess({ suite, testRun }: {
    suite: { allTests(): TestCase[] };
    testRun: { mode(suite: Suite): string; exclude(test: TestCase): void };
  }): Promise<void> {
    const tests = suite.allTests();
    for (const test of tests) {
      let parent: Suite | undefined = test.parent;
      while (parent && testRun.mode(parent) !== 'serial') parent = parent.parent;
      if (!parent && !test.retries) this.#isolated.add(test.id);
    }
    if (!this.#target) return;
    // Playwright selects dependencies. Filter by id only within the target project.
    const target = tests.find((test) => test.id === this.#target);
    if (!target || !this.#isolated.has(target.id)) throw new Error('The selected test changed.');
    for (const test of tests) {
      if (test !== target && test.parent.project() === target.parent.project()) testRun.exclude(test);
    }
  }

  onBegin(config: Config): void {
    this.#sharded = (config.shard?.total ?? 1) > 1;
    const value = config.metadata?.retest?.concurrency;
    if (value !== undefined) this.#concurrency = typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
    this.#setups = new Set(config.projects.flatMap(({ dependencies, teardown }) => [...dependencies, ...(teardown ? [teardown] : [])]));
  }

  onTestBegin(test: TestCase, result: TestResult): void {
    const { file, line } = test.location;
    const current = test.parent.project();
    const project = current?.name ?? '';
    const [, , spec, ...title] = test.titlePath();
    const listed = `${project ? `[${project}] › ` : ''}${spec}`;
    this.#send({ kind: 'test', id: test.id, project, file, line, title, listed, dependencies: current?.dependencies ?? [], setup: this.#setups.has(project), isolated: this.#isolated.has(test.id), worker: result.workerIndex, started: result.startTime.getTime() });
  }

  onStepBegin(test: TestCase, _result: TestResult, step: TestStep): void {
    if (step.category === 'hook' && step.title === 'After Hooks') this.#send({ kind: 'body', test: test.id, to: step.startTime.getTime() });
  }

  onStepEnd(test: TestCase, _result: TestResult, step: TestStep): void {
    if (step.category === 'hook' && step.title === 'Before Hooks') this.#send({ kind: 'body', test: test.id, from: step.startTime.getTime() + step.duration });
    if (step.category !== 'expect') return;
    const outer: number[] = [];
    let inHook = false;
    for (let parent = step.parent; parent; parent = parent.parent) {
      if (parent.category === 'expect') outer.push(this.#id(parent));
      if (parent.category === 'hook' || parent.category === 'fixture') inHook = true;
    }
    const started = step.startTime.getTime();
    const location = step.location && { file: step.location.file, line: step.location.line, column: step.location.column };
    this.#send({ kind: 'step', inHook, test: test.id, id: this.#id(step), outer, title: step.title, ...(location && { location }), started, ended: started + step.duration, passed: step.error === undefined });
  }

  onTestEnd(test: TestCase, result: TestResult): void {
    // A test's duration leaves out the time of its worker's fixtures, so it does not give the end on the clock.
    // Only a single located error can identify the check that failed the test.
    const failure = result.errors.length === 1 ? result.errors[0]?.location : undefined;
    this.#send({ kind: 'end', test: test.id, status: statusOf(test, result), ...phaseOf(result), ended: Date.now(), ...(failure && { failure }) });
  }

  onError(): void {
    this.#runnerError = true;
  }

  async onEnd(result: { status: 'passed' | 'failed' | 'timedout' | 'interrupted' }): Promise<void> {
    this.#send({ kind: 'finished', status: result.status, runnerError: this.#runnerError, sharded: this.#sharded, concurrency: this.#concurrency });
    const socket = this.#socket;
    if (!socket || socket.readyState === WebSocket.CLOSED) return;
    const closed = new Promise((resolve) => socket.addEventListener('close', resolve));
    if (socket.readyState === WebSocket.CONNECTING) await Promise.race([closed, new Promise((resolve) => socket.addEventListener('open', resolve))]);
    socket.close();
    await closed;
  }

  #send(message: ReporterMessage): void {
    const text = JSON.stringify(message);
    if (this.#socket?.readyState === WebSocket.OPEN) this.#socket.send(text);
    else if (this.#socket?.readyState === WebSocket.CONNECTING) this.#waiting.push(text);
  }

  #id(step: TestStep): number {
    const id = this.#ids.get(step) ?? this.#nextId++;
    this.#ids.set(step, id);
    return id;
  }
}

type Phase = Pick<PublicResult, 'failurePhase' | 'testBodyExecuted'>;

function phaseOf(result: TestResult): Phase {
  if (result.status === 'passed') return { failurePhase: null, testBodyExecuted: true };
  const before = result.steps.find((step) => step.category === 'hook' && step.title === 'Before Hooks');
  const after = result.steps.find((step) => step.category === 'hook' && step.title === 'After Hooks');
  const unknown = { failurePhase: 'unknown', testBodyExecuted: null } as const;
  if (!before || !after || before.duration < 0 || after.duration < 0) return unknown;
  const body = result.steps.slice(result.steps.indexOf(before) + 1, result.steps.indexOf(after));
  // A soft assertion can mark a hook failed even though execution continued.
  const failedExpect = (step: TestStep): boolean =>
    (step.category === 'expect' && step.error !== undefined) || step.steps.some(failedExpect);
  const blocked = before.steps.some((step) => (step.category === 'fixture' || step.category === 'hook') && step.error) && !failedExpect(before);
  const executed = body.length ? true : before.error ? (blocked ? false : null) : result.status === 'failed' ? true : null;
  const cleanup = after.error || result.steps.some((step) => step.category === 'hook' && step.title === 'Worker Cleanup' && step.error);
  if (result.errors.length !== 1 || result.status !== 'failed' || (before.error && cleanup)) {
    return { ...unknown, testBodyExecuted: executed };
  }
  const failurePhase = before.error ? 'setup' : cleanup ? 'teardown' : 'body';
  return { failurePhase, testBodyExecuted: executed };
}

/** A test marked `test.fail()` that failed did what it was marked for, so Retest leaves it out like a skipped test. One that passed failed, as Playwright counts it. */
function statusOf(test: TestCase, result: TestResult): PlaywrightStatus {
  if (test.expectedStatus !== 'failed') return result.status;
  if (result.status === 'failed') return 'skipped';
  return result.status === 'passed' ? 'failed' : result.status;
}

// Retest's reporter. Playwright loads this file by its path, so it imports nothing else at runtime.
import type { SourceLocation, PlaywrightStatus } from './types.ts';

// The fields of Playwright's reporter objects this file reads. Playwright's own types need the DOM's.
interface TestCase {
  id: string;
  /** `failed` for a test marked `test.fail()`. */
  expectedStatus: PlaywrightStatus;
  location: SourceLocation;
  titlePath(): string[];
  parent: { project(): { name: string; dependencies: string[] } | undefined };
}
interface Config {
  metadata?: { retest?: { concurrency?: unknown } };
  projects: Array<{ dependencies: string[]; teardown?: string }>;
}
interface TestResult {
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
  parent?: TestStep;
}

/** What the reporter tells the relay, one JSON message each. Files are absolute. */
export type ReporterMessage =
  | { kind: 'test'; id: string; project: string; file: string; line: number; title: string[]; listed: string; dependencies: string[]; setup: boolean; worker: number; started: number }
  /** An `expect` step. `outer` holds the ids of the `expect` steps around it, innermost first. */
  | { kind: 'step'; inHook: boolean; test: string; id: number; outer: number[]; title: string; location?: SourceLocation; started: number; ended: number; passed: boolean }
  /** The test's own code began (`from`) or ended (`to`). Its fixtures and hooks run outside this time. */
  | { kind: 'body'; test: string; from?: number; to?: number }
  | { kind: 'end'; test: string; status: PlaywrightStatus; ended: number; failure?: SourceLocation }
  | { kind: 'finished'; status: 'passed' | 'failed' | 'timedout' | 'interrupted'; runnerError: boolean; concurrency: number | null };

/** Tells Retest's relay which test runs on which worker, and how each check ended. Prints nothing. */
export default class RetestReporter {
  #socket: WebSocket | undefined;
  #waiting: string[] = [];
  #ids = new WeakMap<TestStep, number>();
  #nextId = 1;
  #runnerError = false;
  #concurrency: number | null = 1;
  /** The projects other projects depend on, and their teardown projects. */
  #setups = new Set<string>();

  constructor() {
    // Playwright builds its reporters before it starts the workers and the web server, so they never get the address.
    const url = process.env['RETEST_RELAY'];
    delete process.env['RETEST_RELAY'];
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

  onBegin(config: Config): void {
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
    this.#send({ kind: 'test', id: test.id, project, file, line, title, listed, dependencies: current?.dependencies ?? [], setup: this.#setups.has(project), worker: result.workerIndex, started: result.startTime.getTime() });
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
    this.#send({ kind: 'end', test: test.id, status: statusOf(test, result), ended: Date.now(), ...(failure && { failure }) });
  }

  onError(): void {
    this.#runnerError = true;
  }

  async onEnd(result: { status: 'passed' | 'failed' | 'timedout' | 'interrupted' }): Promise<void> {
    this.#send({ kind: 'finished', status: result.status, runnerError: this.#runnerError, concurrency: this.#concurrency });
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

/** A test marked `test.fail()` that failed did what it was marked for, so Retest leaves it out like a skipped test. One that passed failed, as Playwright counts it. */
function statusOf(test: TestCase, result: TestResult): PlaywrightStatus {
  if (test.expectedStatus !== 'failed') return result.status;
  if (result.status === 'failed') return 'skipped';
  return result.status === 'passed' ? 'failed' : result.status;
}

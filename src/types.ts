// The shapes every part of Retest shares. A part may keep a private helper type in its own file.

/** A place in the project's test code, as Playwright reports it. `file` is relative to the project's folder. */
export interface Place {
  file: string;
  line: number;
  column: number;
}

/** One test of the project, as Playwright names it. `id` is Playwright's own test id and is the same in every run. */
export interface TestKey {
  id: string;
  project: string;
  /** Relative to the project's folder. */
  file: string;
  line: number;
  /** The describe titles and the test's title, outermost first. */
  title: string[];
}

/** What Playwright said about the test's last attempt in one run. */
export type Status = 'passed' | 'failed' | 'timedOut' | 'skipped' | 'interrupted';

/** An input the test sent to the page: a click, a fill, a key press. Never a navigation. Times are milliseconds on this machine's clock. */
export interface Action {
  at: number;
  /** Playwright's own name of the call, for example `click` or `fill`. */
  kind: string;
  selector: string;
  place?: Place;
  /** Retest answered this call itself and the browser never got it. */
  skipped?: true;
}

/** A check the browser decided: `await expect(locator).toHaveText(...)` and its family. */
export interface PageCheck {
  at: number;
  ended: number;
  /** Playwright's own name of the check, for example `to.have.text`. */
  expression: string;
  selector: string;
  negated: boolean;
  passed: boolean;
  place?: Place;
  /**
   * Set only on the last page check that passed in its browser context, when it passed while a save to the app was
   * still unanswered. When the test closed that context, Retest waited for the answer and asked the check again. Not
   * set when the page was already gone.
   */
  early?: { save: string; holdsAfter: boolean };
}

/** A check the test's own process decided: `expect(value).toBe(...)`. It never reaches the browser. */
export interface ValueCheck {
  at: number;
  ended: number;
  /** The matcher, for example `toBe`. */
  name: string;
  passed: boolean;
  place?: Place;
}

/** The test read the page and decided nothing with a check: `isVisible()`, `textContent()`, `count()`. */
export interface Read {
  at: number;
  kind: string;
  selector: string;
  place?: Place;
}

/** A request the page sent. */
export interface AppRequest {
  at: number;
  /** Missing when no answer came before the test ended. */
  ended?: number;
  method: string;
  /** Origin and path, without the query. */
  url: string;
  status?: number;
  failed?: true;
  /** Sent to the host its own page came from, whatever the port. */
  own: boolean;
  /** A request with a method other than GET, HEAD or OPTIONS. */
  save: boolean;
  /** Who answered: the app, the test itself (`route.fulfill`), or Retest (a break). */
  answeredBy: 'app' | 'test' | 'retest';
}

/**
 * Everything Retest saw of one test in one run.
 * A failed check that sits inside a retrying check (`toPass`, `expect.poll`) which itself passed is left out of both check lists.
 */
export interface TestRecord {
  test: TestKey;
  /** The test's project and file as Playwright's `--test-list` names them. */
  listed: string;
  /** The test prepares or cleans up for others: its project is a dependency or the teardown of another project. */
  setup?: true;
  status: Status;
  started: number;
  ended: number;
  /** When the test's own code ran: after its fixtures and `before` hooks, and before its `after` hooks. */
  body: { from: number; to: number };
  actions: Action[];
  pageChecks: PageCheck[];
  valueChecks: ValueCheck[];
  reads: Read[];
  requests: AppRequest[];
  /** A request to the app's own host failed and that host refused Retest's own connection: `host:port`. */
  appUnreachable?: string;
  /** The break Retest was asked to apply to this test in this run. `at` is set once Retest has proof that it was applied. */
  applied?: { break: Break; at?: number };
}

/** The two ways Retest breaks the app from outside. */
export type Break =
  | {
      kind: 'failed-save';
      method: string;
      /** The internal match address. The public result replaces it with [redacted]. */
      url: string;
      /** 1 for the test's first request with this method and url. */
      occurrence: number;
    }
  | {
      kind: 'skipped-action';
      /** 1 for the first time the test made this call at this place. */
      occurrence: number;
      action: string;
      /** The public result replaces the selector with [redacted]. */
      selector: string;
      place?: Place;
    };

export type Outcome =
  /** The break was applied and the test failed at a check that passed in both unchanged runs. */
  | 'caught'
  /** The break was applied and the test still passed. */
  | 'survived'
  /** The request or the action never came up in the break's run. */
  | 'not-applied'
  /** The break was applied but the result cannot be pinned on it: the run without a break failed too, or the app stopped answering. */
  | 'unsure';

export interface BreakResult {
  break: Break;
  outcome: Outcome;
  /** One plain sentence for a person. */
  words: string;
}

export type Reason =
  | 'no-check'
  | 'failed-check-ignored'
  | 'checked-too-early'
  | 'faked-answer'
  | 'app-stopped'
  | 'survived-failed-save'
  | 'survived-skipped-action';

export interface Finding {
  reason: Reason;
  place?: Place;
  /** One or two plain sentences for a person. */
  words: string;
}

export type Verdict =
  /** Passed, no finding, every planned break was caught. */
  | 'real-pass'
  /** Passed with no finding, and there was nothing to break. */
  | 'passed'
  /** Passed, but a rule or a surviving break shows the pass says nothing about the app. */
  | 'proves-nothing'
  /** The run cannot be judged: the app stopped answering, or a break gave no sure result and none survived. */
  | 'incomplete'
  /** Playwright says the test did not pass. */
  | 'failed';

export interface TestResult {
  test: TestKey;
  status: Status;
  verdict: Verdict;
  findings: Finding[];
  breaks: BreakResult[];
}

export interface Result {
  /** The version of the project's Playwright. Empty when Retest could not find it. */
  playwright: string;
  tests: TestResult[];
  /** 0: every test is `real-pass` or `passed`. 1: a test is `failed` or `proves-nothing`. 2: none of those and a test is `incomplete`, or Retest could not finish. */
  exitCode: 0 | 1 | 2;
  /** Set when Retest could not finish. */
  error?: string;
}

export type RunKind = 'first' | 'control' | 'failed-save' | 'skipped-action';

export interface RunOptions {
  /** The project's folder. */
  cwd: string;
  /** Passed to `playwright test` as they are. */
  args: string[];
  kind: RunKind;
  /** The break to apply to each test, by test id. */
  breaks?: ReadonlyMap<string, Break>;
  /** Run only these projects and files, named as in `TestRecord.listed`. Playwright adds the projects they depend on. */
  only?: string[];
}

export interface Run {
  /** The version of the project's Playwright. */
  playwright: string;
  /** One record for each test Playwright started. */
  tests: TestRecord[];
}

export interface VerifyOptions {
  /** The project's folder. The current folder when left out. */
  cwd?: string;
  /** Passed to `playwright test` as they are. */
  args?: string[];
}

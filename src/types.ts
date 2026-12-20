// The shapes every part of Retest shares. A part may keep a private helper type in its own file.

/** A location in the project's test code, as Playwright reports it. `file` is relative to the project's folder. */
export interface SourceLocation {
  file: string;
  line: number;
  column: number;
}

/** One test of the project, as Playwright names it. `id` is Playwright's own test id and is the same in every run. */
export interface TestIdentity {
  id: string;
  project: string;
  /** Relative to the project's folder. */
  file: string;
  line: number;
  /** The describe titles and the test's title, outermost first. */
  title: string[];
}

/** What Playwright said about the test's last attempt in one run. */
export type PlaywrightStatus = 'passed' | 'failed' | 'timedOut' | 'skipped' | 'interrupted';

/** An input the test sent to the page: a click, a fill, a key press. Never a navigation. Times are milliseconds on this machine's clock. */
export interface Action {
  at: number;
  /** Playwright's own name of the call, for example `click` or `fill`. */
  kind: string;
  selector: string;
  location?: SourceLocation;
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
  location?: SourceLocation;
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
  location?: SourceLocation;
}

/** The test read the page and decided nothing with a check: `isVisible()`, `textContent()`, `count()`. */
export interface Read {
  at: number;
  kind: string;
  selector: string;
  location?: SourceLocation;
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
  /** Who answered: the app, the test itself (`route.fulfill`), or Retest (a simulation). */
  answeredBy: 'app' | 'test' | 'retest';
}

/**
 * Everything Retest saw of one test in one run.
 * A failed check that sits inside a retrying check (`toPass`, `expect.poll`) which itself passed is left out of both check lists.
 */
export interface TestRecord {
  test: TestIdentity;
  /** The test's project and file as Playwright's `--test-list` names them. */
  listed: string;
  /** The test prepares or cleans up for others: its project is a dependency or the teardown of another project. */
  setup?: true;
  status: PlaywrightStatus;
  failurePhase?: TestResult['failurePhase'];
  testBodyExecuted?: boolean | null;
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
  /** The simulation Retest was asked to apply to this test in this run. `at` is set once Retest has proof that it was applied. */
  applied?: { simulation: Simulation; at?: number };
}

/** A failure Retest can simulate in the browser. */
export type Simulation =
  | {
      kind: 'failed-request';
      method: string;
      /** The URL used for matching. The public result replaces it with [redacted]. */
      url: string;
      /** 1 for the test's first request with this method and url. */
      occurrence: number;
    }
  | {
      kind: 'skipped-action';
      /** 1 for the first time the test made this call at this location. */
      occurrence: number;
      action: string;
      /** The public result replaces the selector with [redacted]. */
      selector: string;
      location?: SourceLocation;
    };

export type SimulationKind = Simulation['kind'];

export type SimulationOutcome =
  /** The simulation was applied and the test failed at a check that passed in both unchanged runs. */
  | 'detected'
  /** The simulation was applied and the test still passed. */
  | 'missed'
  /** Retest could not confirm that it applied the simulation. */
  | 'not-applied'
  /** Retest could not reliably attribute the result to the simulation. */
  | 'inconclusive';

export interface SimulationResult {
  simulation: Simulation;
  outcome: SimulationOutcome;
  /** One plain sentence for a person. */
  message: string;
}

export type FindingCode =
  | 'missing-assertion'
  | 'ignored-assertion-failure'
  | 'premature-assertion'
  | 'intercepted-response'
  | 'application-unavailable'
  | 'undetected-request-failure'
  | 'undetected-skipped-action';

export interface Finding {
  code: FindingCode;
  location?: SourceLocation;
  /** One or two plain sentences for a person. */
  message: string;
}

export type Verdict =
  /** The test detected every planned simulation, at least one. */
  | 'verified'
  /** The test passed the rules but had no eligible simulation. */
  | 'no-simulation'
  /** A rule found an issue or the test missed a simulated failure. */
  | 'needs-attention'
  /** The evidence was insufficient and no simulation was confirmed missed. */
  | 'inconclusive'
  /** Playwright reported an unexpected result in the initial run. */
  | 'failed';

export interface TestResult {
  test: TestIdentity;
  status: PlaywrightStatus;
  /** Evidence from the initial run's last attempt. Null for a pass, unknown when the failure cannot be placed. */
  failurePhase: 'setup' | 'body' | 'teardown' | 'unknown' | null;
  /** Null when Playwright did not establish whether the body ran. */
  testBodyExecuted: boolean | null;
  verdict: Verdict;
  findings: Finding[];
  simulations: SimulationResult[];
}

export interface VerificationResult {
  /** Playwright version, empty if the initial run did not finish. */
  playwright: string;
  tests: TestResult[];
  /** 0: every test is `verified` or `no-simulation`. 1: a test is `failed` or `needs-attention`. 2: none of those and a test is `inconclusive`, or Retest could not finish. */
  exitCode: 0 | 1 | 2;
  /** Set when Retest could not finish. */
  error?: string;
}

export type RunKind = 'initial' | 'comparison' | SimulationKind;

export interface RunOptions {
  /** The project's folder. */
  cwd: string;
  /** Passed to `playwright test` as they are. */
  args: string[];
  kind: RunKind;
  /** The simulation to apply to each test, by test id. */
  simulations?: ReadonlyMap<string, Simulation>;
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

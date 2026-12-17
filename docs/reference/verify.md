# The verify() function

`verify()` does what `npx retest verify` does and returns the result as an object instead of printing a report. Use it to run Retest from your own script.

## Run Retest from a script

`verify()` is the one function the `retest` package exports. Save this script as `verify.mjs` beside your Playwright config, and run it with `node verify.mjs`:

```ts
import { verify } from 'retest';

const result = await verify({ args: ['--project=chromium'] });
if (result.error !== undefined) console.error(result.error);
for (const { test, verdict, findings } of result.tests) {
  console.log(`${verdict} ${test.file}:${test.line} ${test.title.join(' › ')}`);
  for (const finding of findings) console.log(`  ${finding.words}`);
}
process.exitCode = result.exitCode;
```

The script runs the tests of the current folder in Chromium, prints each verdict with its findings, and exits with Retest's exit code.

While `verify()` runs, the first run prints Playwright's own output, and a line goes to stderr before each later run, as with the command. The report itself is not printed.

## Options

```ts
function verify(options?: VerifyOptions): Promise<Result>;

interface VerifyOptions {
  /** The project's folder. The current folder when left out. */
  cwd?: string;
  /** Passed to `playwright test` as they are. */
  args?: string[];
}
```

`verify()` never throws. When Retest cannot finish, the result has `error` set to a short message, `exitCode` set to `2`, and no tests. A Ctrl-C during the run ends it the same way.

## The result

```ts
interface Result {
  /** The version of the project's Playwright. Empty when the first run did not finish. */
  playwright: string;
  /** One result for each test that ran. Skipped tests are left out. */
  tests: TestResult[];
  /** 0: every test is a real pass or passed. 1: a test failed or proves nothing. 2: none of those and a test is incomplete, or Retest could not finish. */
  exitCode: 0 | 1 | 2;
  /** Set when Retest could not finish. */
  error?: string;
}

interface TestResult {
  test: TestKey;
  /** What Playwright said about the test in the first run. */
  status: 'passed' | 'failed' | 'timedOut' | 'skipped' | 'interrupted';
  verdict: 'real-pass' | 'passed' | 'proves-nothing' | 'incomplete' | 'failed';
  findings: Finding[];
  /** One for each break Retest tried on the test. */
  breaks: BreakResult[];
}

interface TestKey {
  /** Playwright's own test id, the same in every run. */
  id: string;
  /** The Playwright project, such as `chromium`. */
  project: string;
  /** Relative to the project's folder. */
  file: string;
  line: number;
  /** The describe titles and the test's title, outermost first. */
  title: string[];
}
```

`verdict` is one of the five verdicts in [Verdicts and exit codes](../verdicts.md).

## Findings

A finding is one thing Retest found in a test. The report prints its words under the test:

```ts
interface Finding {
  reason:
    | 'failed-check-ignored'
    | 'no-check'
    | 'checked-too-early'
    | 'faked-answer'
    | 'app-stopped'
    | 'survived-failed-save'
    | 'survived-skipped-action';
  /** The check's or the action's place in the test, when the finding is about one. */
  place?: Place;
  /** One or two plain sentences, as the report prints them. */
  words: string;
}

interface Place {
  /** Relative to the project's folder. */
  file: string;
  line: number;
  column: number;
}
```

The first five reasons are explained in [the rules](../rules.md). `survived-failed-save` and `survived-skipped-action` mean a break survived, and [the breaks](../breaks.md) explains them.

## Breaks

```ts
interface BreakResult {
  break: Break;
  outcome: 'caught' | 'survived' | 'not-applied' | 'unsure';
  /** One plain sentence, as the report prints it. */
  words: string;
}

type Break =
  | {
      kind: 'failed-save';
      method: string;
      /** Always [redacted] in the result. */
      url: string;
      /** 1 for the test's first request with this method and url. */
      occurrence: number;
    }
  | {
      kind: 'skipped-action';
      /** 1 for the first time the test made this call at this place. */
      occurrence: number;
      /** Playwright's own name of the call, such as `click` or `fill`. */
      action: string;
      /** Always [redacted] in the result. */
      selector: string;
      place?: Place;
    };
```

## Types

The package exports the types of the result, so a TypeScript script can name them:

```ts
import type { Result, TestResult, Verdict } from 'retest';
```

The exported types include `VerifyOptions`, `Result`, `TestResult`, `TestKey`, `Status`, `Verdict`, `Finding`, `Reason`, `Place`, `BreakResult`, `Break` and `Outcome`.

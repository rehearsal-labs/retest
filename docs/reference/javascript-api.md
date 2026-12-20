# TypeScript API

Use `verify()` in JavaScript or TypeScript to run Retest and read the results in Node.js. The `retest` package is an ES module and includes TypeScript declarations.

```ts
import { verify } from 'retest';
import type { VerificationResult, TestResult, Verdict } from 'retest';
```

## `verify()`

```ts
function verify(options?: VerifyOptions): Promise<VerificationResult>;
```

`verify()` runs the same verification as [`retest verify`](cli.md#retest-verify) and resolves with a verdict for each evaluated test. Skipped tests and expected failures (tests marked `test.fail()` that failed) get none.

- It never throws. If verification can't finish, the result has an `error`, exit code `2` and no tests.
- Unlike the CLI, it prints no verdicts and writes no `retest-report/`.
- On Ctrl-C, it stops Playwright and resolves with the error `Verification interrupted. Check that it is safe to repeat the tests.`

> [!NOTE]
> The `parts` parameter in the type declaration is for Retest's own tests; leave it out.

### Example

Save this as `verify.mjs` next to your Playwright config, replace `chromium` with one of your projects, and run `node verify.mjs`.

```js
import { verify } from 'retest';

const result = await verify({ args: ['--project=chromium'] });

if (result.error !== undefined) console.error(result.error);

for (const { test, verdict, findings } of result.tests) {
  console.log(`${verdict} ${test.file}:${test.line} ${test.title.join(' › ')}`);
  for (const finding of findings) console.log(`  ${finding.message}`);
}

process.exitCode = result.exitCode;
```

With two cart tests, it prints this after the progress messages:

```text
verified tests/cart.spec.js:3 adds a lamp to the cart
needs-attention tests/cart.spec.js:10 shows the shop heading
  The test passed despite a simulated HTTP 500 response to the POST request.
  The test passed even when Retest skipped the click on line 12.
```

### Options

```ts
interface VerifyOptions {
  cwd?: string;
  args?: string[];
}
```

| Option | Description |
| --- | --- |
| `cwd` | The project folder, by default the current one. |
| `args` | Arguments for `playwright test` in every run. The [arguments Retest sets](cli.md#arguments-retest-sets) still apply. |

## `VerificationResult`

```ts
interface VerificationResult {
  playwright: string;
  tests: TestResult[];
  exitCode: 0 | 1 | 2;
  error?: string;
}
```

| Field | Description |
| --- | --- |
| `playwright` | The project's Playwright version. Empty if verification stopped during the initial run. |
| `tests` | One `TestResult` per test from the initial run, excluding skipped tests and expected failures. |
| `exitCode` | The [CLI exit code](cli.md#exit-codes). `2` with no `error` means a test got **Inconclusive**. |
| `error` | Why verification stopped. |

## `TestResult`

```ts
interface TestResult {
  test: TestIdentity;
  status: PlaywrightStatus;
  failurePhase: 'setup' | 'body' | 'teardown' | 'unknown' | null;
  testBodyExecuted: boolean | null;
  verdict: Verdict;
  findings: Finding[];
  simulations: SimulationResult[];
}
```

| Field | Description |
| --- | --- |
| `status` | Playwright's status for the test's last attempt in the initial run. |
| `failurePhase` | Where the initial run's last attempt failed. A pass gives `null`. Ambiguous evidence gives `unknown`. |
| `testBodyExecuted` | Whether the body ran on that attempt. A value of `null` means Playwright didn't establish this. |
| `findings` | What the rules and simulated failures found. Empty for **Verified**, **No simulation** and **Test failed**. |
| `simulations` | The simulated failures Retest planned, at most one of each kind. |

The second test, as `verify()` returns it:

```json
{
  "test": {
    "id": "ceb0bea1dd12be5aadb7-244703b424abe1eb9064",
    "project": "chromium",
    "file": "tests/cart.spec.js",
    "line": 10,
    "title": ["shows the shop heading"]
  },
  "status": "passed",
  "failurePhase": null,
  "testBodyExecuted": true,
  "verdict": "needs-attention",
  "findings": [
    {
      "code": "undetected-request-failure",
      "message": "The test passed despite a simulated HTTP 500 response to the POST request."
    },
    {
      "code": "undetected-skipped-action",
      "message": "The test passed even when Retest skipped the click on line 12.",
      "location": { "file": "tests/cart.spec.js", "line": 12, "column": 69 }
    }
  ],
  "simulations": [
    {
      "simulation": { "kind": "failed-request", "method": "POST", "url": "[redacted]", "occurrence": 1 },
      "outcome": "missed",
      "message": "The test passed despite a simulated HTTP 500 response to the POST request."
    },
    {
      "simulation": {
        "kind": "skipped-action",
        "occurrence": 1,
        "action": "click",
        "selector": "[redacted]",
        "location": { "file": "tests/cart.spec.js", "line": 12, "column": 69 }
      },
      "outcome": "missed",
      "message": "The test passed even when Retest skipped the click on line 12."
    }
  ]
}
```

## `TestIdentity`

```ts
interface TestIdentity {
  id: string;
  project: string;
  file: string;
  line: number;
  title: string[];
}
```

`id` is Playwright's test id, the same in every run. `project` is empty without named projects. `file` is relative to `cwd`. `title` lists the `describe` titles and the test title, outermost first. Retest can replace a sensitive title, project or file name with `[redacted]`.

## `PlaywrightStatus`

```ts
type PlaywrightStatus = 'passed' | 'failed' | 'timedOut' | 'skipped' | 'interrupted';
```

A `TestResult` never has `skipped`. A test marked `test.fail()` that passed has `failed`.

## `Verdict`

```ts
type Verdict = 'verified' | 'no-simulation' | 'needs-attention' | 'inconclusive' | 'failed';
```

`status` describes the initial Playwright result. `verdict` describes the evidence Retest collected. A passing test can receive `needs-attention`. The `failed` verdict appears as **Test failed**. [Understanding results](../understanding-results.md) explains each verdict.

## `Finding`

```ts
interface Finding {
  code: FindingCode;
  location?: SourceLocation;
  message: string;
}
```

Use `code` for programmatic decisions and `message` for display. `location` identifies the relevant step when available.

## `FindingCode`

```ts
type FindingCode =
  | 'missing-assertion'
  | 'ignored-assertion-failure'
  | 'premature-assertion'
  | 'intercepted-response'
  | 'application-unavailable'
  | 'undetected-request-failure'
  | 'undetected-skipped-action';
```

| Code | Meaning |
| --- | --- |
| `missing-assertion` | No observed check in the test body, none after the first action, or no positive check of a redirect destination. |
| `ignored-assertion-failure` | An assertion failed and the test still passed. |
| `premature-assertion` | The last page assertion passed before a write request finished and failed when checked again. |
| `intercepted-response` | A test route supplied the response to a write request to the app's host. |
| `application-unavailable` | The app stopped responding. |
| `undetected-request-failure` | The test passed with a failed request. |
| `undetected-skipped-action` | The test passed with a skipped action. |

[Verification rules](../how-it-works.md#verification-rules) explains each rule.

## `SourceLocation`

```ts
interface SourceLocation {
  file: string;
  line: number;
  column: number;
}
```

A location in the test code, with `file` relative to `cwd`.

## `SimulationResult`

```ts
interface SimulationResult {
  simulation: Simulation;
  outcome: SimulationOutcome;
  message: string;
}
```

The planned simulation, its outcome and a human-readable explanation.

## `Simulation` and `SimulationKind`

```ts
type Simulation =
  | { kind: 'failed-request'; method: string; url: string; occurrence: number }
  | { kind: 'skipped-action'; occurrence: number; action: string; selector: string; location?: SourceLocation };
```

`SimulationKind` is `Simulation['kind']`, either `failed-request` or `skipped-action`.

`failed-request` targets a write request, which Retest answers with status 500 if it applies the change. `skipped-action` targets a user action, and `action` names the Playwright call, such as `click` or `fill`. `occurrence` counts matching requests or actions from `1`. `url` and `selector` are always `[redacted]`.

## `SimulationOutcome`

```ts
type SimulationOutcome = 'detected' | 'missed' | 'not-applied' | 'inconclusive';
```

| Outcome | Meaning |
| --- | --- |
| `detected` | The test failed at an assertion that passed in the initial and comparison runs. |
| `missed` | Retest applied the change and the test still passed. |
| `not-applied` | Retest couldn't confirm the change, or the test didn't run. |
| `inconclusive` | Retest applied the change but can't attribute the result. |

## Run record types

The package also exports the run record types, which `verify()` doesn't return: `TestRecord`, `Action`, `PageCheck`, `ValueCheck`, `Read`, `AppRequest`, `Run`, `RunOptions` and `RunKind`. Run kinds are `initial`, `comparison`, `failed-request` and `skipped-action`. [`src/types.ts`](../../src/types.ts) defines them.

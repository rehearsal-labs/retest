# verify()

Run Retest from JavaScript or TypeScript and use the results in your own tools.

## Run a verification

Save this example as `verify.mjs` next to your Playwright config. Replace `chromium` with your project name and run `node verify.mjs`.

```ts
import { verify } from 'retest';

const result = await verify({ args: ['--project=chromium'] });

if (result.error) console.error(result.error);

for (const { test, verdict, findings } of result.tests) {
  console.log(`${verdict} ${test.file}:${test.line} ${test.title.join(' › ')}`);
  for (const finding of findings) console.log(finding.words);
}

process.exitCode = result.exitCode;
```

Playwright prints its usual output on the first run. Retest writes progress to standard error. The API returns the final report as data.

## Options

```ts
function verify(options?: VerifyOptions): Promise<Result>;

interface VerifyOptions {
  cwd?: string;
  args?: string[];
}
```

- `cwd` defaults to the current working directory.
- `args` passes arguments to `playwright test`. Omit it to use the project defaults.

## The result

| Field | Type | Meaning |
| --- | --- | --- |
| `playwright` | `string` | Playwright version, or an empty string if the first run didn’t finish |
| `tests` | `TestResult[]` | Results for the tests Retest evaluated |
| `exitCode` | `0`, `1`, or `2` | Same [exit code](../verdicts.md#exit-codes) as the CLI |
| `error` | Optional string | Reason verification stopped |

If verification can’t finish, including after Ctrl-C, `verify()` returns an error, exit code `2`, and an empty test list. An individual **Incomplete** verdict can also produce code `2`. In that case, the test results are available.

## Test results

```ts
interface TestResult {
  test: TestKey;
  status: Status;
  verdict: Verdict;
  findings: Finding[];
  breaks: BreakResult[];
}
```

- `test` identifies the Playwright test by `id`, `project`, `file`, `line`, and `title`. The title is an array from the outermost group to the test name.
- `status` is the initial Playwright result. The possible values are `passed`, `failed`, `timedOut`, `skipped`, and `interrupted`. Retest omits skipped tests.
- `verdict` is Retest’s [assessment](../verdicts.md). The values are `real-pass`, `passed`, `proves-nothing`, `incomplete`, and `failed`.

## Findings

Each finding has a `reason`, a message in `words`, and an optional `place` with the file, line, and column.

The [verification rules](../rules.md) explain `failed-check-ignored`, `no-check`, `checked-too-early`, `faked-answer`, and `app-stopped`. The remaining reasons, `survived-failed-save` and `survived-skipped-action`, mean the test still passed after a simulated failure.

## Breaks

Each `BreakResult` contains the `break`, its `outcome`, and a short explanation in `words`. The [four outcomes](../breaks.md#interpreting-a-simulation) are `caught`, `survived`, `not-applied`, and `unsure`.

| `break.kind` | Details |
| --- | --- |
| `failed-save` | HTTP `method` and redacted `url` |
| `skipped-action` | Playwright `action`, redacted `selector`, and optional `place` |

Both include `occurrence`, starting at 1. The public result replaces sensitive URLs and selectors with `[redacted]`.

## Types

Import types directly from the package.

```ts
import type { Result, TestResult, Verdict } from 'retest';
```

Other exports include `VerifyOptions`, `TestKey`, `Status`, `Finding`, `Reason`, `Place`, `BreakResult`, `Break`, and `Outcome`.

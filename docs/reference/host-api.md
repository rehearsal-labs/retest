# Host API reference

After this page you can run Retest programmatically from Node.js, enforce parent-side host checks and AI checks, limit concurrent sessions, keep failing pages open, and drive standalone agent sessions.

## Package entry points

- `retest`: test authoring API (`test`, `expect`, `secret`, `inbox`, `defineConfig`, browser helpers, `EvaluatorFactory`, `OptionChoice`, `ScrollDelta`, `SecretContext`, `InboxContext`, `InboxMessage`).
- `retest/runner`: `runFiles`, `verifyFiles`, `runLine`, `collectFiles`, `validateConfig`, `resolveSecrets`, `readRunFolder`, `SessionBudget`, `defaultTimeouts`, `mergeTimeouts`, `RunFolderError`, `RunFolderReadError`, and runner types (`RunOptions`, `VerifyOptions`, `VerifyResult`, `VerifyTest`, `VerifyMutant`, `VerifyMutantName`, `VerifyOutcome`, `Shard`, `StopReason`, `HostCheck`, `HostEvaluation`, `HostPreparation`, `Requirement`, `KeepPages`, `KeptRun`, `HeldPage`, `LineAnswer`, `Reporter`, `OwnedPage`, `WebSession`, `WebRuntime`).
- `retest/protocol`: event/result/command/failure types and schemas, `parse`, `testId`, `testTitle`, `eventSchemaUrl`, `resultSchemaUrl`, `eventsFile`, `resultFile`, `logsFolder`, `formatSessionId`, `testWarning`, `isWarned`, `mustCheckRule`, `rawAccessUsed`, `passedWithRawAccess`.
- `retest/agent`: `AgentHost` and `AgentSession` for browser automation without test files.
- `retest/playwright`: Playwright compatibility entry used by `--playwright`.
- `retest/evaluation/ai-sdk`: Vercel AI SDK judge adapter (`createAiSdkEvaluatorWith`).

## Run tests from code (`runFiles`)

Build a config in memory with `defineConfig` and `validateConfig(value, label)`, resolve secrets with `resolveSecrets(config, env)`, and call `runFiles(options, reporters)`. See [examples/host/host.ts](https://github.com/rehearsal-labs/retest/blob/main/examples/host/host.ts) for a complete runnable host.

```ts
import { chromium, defineConfig } from 'retest'
import { defaultTimeouts, resolveSecrets, runFiles, validateConfig } from 'retest/runner'

const loaded = validateConfig(
  defineConfig({
    apps: { web: chromium({ baseUrl }) },
    secrets: { password: () => vault.read('password') },
  }),
  '/work/host.config.ts',
)
if (!loaded.ok) throw new Error(loaded.failure.message)
const secrets = resolveSecrets(loaded.config, {})
if (!secrets.ok) throw new Error(secrets.failure.message)

const result = await runFiles(
  {
    files: [file],
    rootDir: root,
    apps: { kind: 'config', config: loaded.config, secrets: secrets.secrets },
    timeouts: defaultTimeouts,
    outputDir,
    headless: true,
    signal: new AbortController().signal,
    lastRunFile: false,
  },
  [reporter],
)
```

Key `RunOptions` fields:

- `signal`: `AbortSignal` to stop a run cleanly (`'SIGTERM'` exits 143; `'SIGINT'` or a `Failure` object exits 130).
- `testEnvironment`: explicit environment passed to test processes (`env()` secret variables are always removed).
- `forbidOnly`: message string that refuses `test.only` before any test starts.
- `strict`: defaults to `true` (or the config's `strict` when omitted). Exits 2 on rule warnings (class `no_assertions`, labelled `Warning in a strict run`). Set `false` to let warned runs exit 0. `{ raw: true }` tests run in strict runs too.
- `shard`: `{ current, total }` (from 1) to run one share of the test files and write a selection fingerprint into `result.json`.
- `repeatEach`: whole number from 1 to run each chosen test that many times (setups run once per target).
- `retries`: whole number from `0` to `100` (default: config `retries`, or `0`). Overrides the config. A wrong value fails as `usage` with exit `2`. Ignored when `keep` is set ([Retries](../run.md#retries)).
- `diagnostics` and `recording`: override config blocks for one run.
- `lastRunFile`: custom path or `false` to skip writing `.retest/last-run.json`.
- Multiple `runFiles` calls can run concurrently in one process with separate roots and output folders.

## Host checks and host AI checks

- **`RunOptions.hostChecks`:** keyed by POSIX relative file path or `testId(file, title)`. Runs in Retest's own process after a passing test body and `afterEach` hooks, before screenshots and teardown. Two kinds:
  - `{ kind: 'address', origin, path?, app?, name?, id?, timeoutMs? }`
  - `{ kind: 'text', text, ignoreCase?, absent?, app?, name?, id?, timeoutMs? }` (reads `document.body.innerText` of top-level document; pair `absent: true` with an `address` check).
- **`RunOptions.hostEvaluations`:** required parent-side AI checks keyed by file or test id (`{ id, criteria, evidence, judge?, context?, timeoutMs? }`). Runs after `hostChecks` pass.
- A host check or host AI check keyed to a `test.skip` test ends the run with `host_check_failed` (exit 2) so test code cannot waive required checks.

## Requirements and provenance

- **`RunOptions.requirement`:** `{ version, checks?: Record<id, sha256> }`. Requires every host check to carry an `id` and binds each id to its content fingerprint. Passing `checks` back freezes the requirement: any changed, missing or extra check fails before any test starts.
- **`RunOptions.appBuilds`:** records app build metadata in `execution.appBuilds`.
- Every attempt records `execution` (loaded module hashes, config fingerprint, runtime, sessions, `startingState`) and `ending` (`passed`, `unsteady`, `assertion_failed`, `required_check_failed`, `check_error`, `action_failed`, `setup_failed`, `timed_out`, `crashed`, `cancelled`, `outcome_unknown`, `inconclusive`, `evaluation_error`, `test_error`, `cleanup_failed`, `not_run`, `skipped`).

## Preparation, cleanup and session budgets

- **`RunOptions.prepare`:** keyed by file or test id with `{ prepare({ attemptId, signal }), cleanup?({ prepared, failed }), backendData?: 'reused' | 'external', apps?, timeoutMs?, cleanupTimeoutMs? }`. Runs after locks/leases/sessions are acquired and before pages open; `cleanup` runs whenever `prepare` ran.
- **`SessionBudget` and `RunOptions.sessions`:** `new SessionBudget({ perOwner, host })` shared across `runFiles` and `AgentHost` in one process. Pass `sessions: { owner, budget, waitMs? }`. Attempts acquire all app sessions at once in FIFO order and release them when contexts close.

## Keep a failing page (`keep` and `runLine`)

Pass `keep: 'on-failure' | 'always'` on a single-test, single-target `runFiles` call to receive `{ result, held, notHeld }`:

```ts
const { result, held } = await runFiles({ ...options, selection: { locations: [{ file, line }] }, keep: 'on-failure' }, [reporter])
if (held !== undefined) {
  const answer = await runLine(held, "await expect(page.getByText('Order #')).toBeVisible()")
  await held.release()
}
```

`runLine` executes one test line in a fresh test-file process under Retest's rules (except a line with no check is allowed) and returns `{ status, failure, steps, looks, events }`. Call `held.release()` to close the browser, context, routes, sessions and managed app server.

## Verify tests from code (`verifyFiles`)

`verifyFiles(options, reporters?)` proves that passing tests fail when the app breaks. It runs a strict baseline with no retries (passing `reporters`), then runs each cleanly passing test once per applicable mutant under `<outputDir>/mutants/<name>` without retries or reporters:

```ts
import { verifyFiles } from 'retest/runner'

const verification = await verifyFiles({ ...options, mutations: ['network-fail', 'skip-action'] }, [reporter])
```

- **`VerifyOptions`:** `RunOptions` without `updateScreenshots`, `updateSnapshots`, `repeatEach` and `shard`, plus optional `mutations?: readonly VerifyMutantName[]` (`'network-fail' | 'skip-action'`; both run when omitted).
- **`VerifyResult`:** `{ exitCode, durationMs, tests, totals }`, where `totals` holds `{ tests, killed, survived, notApplicable, error }` and `exitCode` is the baseline's exit code when non-zero, `1` when any mutant survived, `2` when any mutant ended `error`, or `0`.
- **`VerifyTest` and `VerifyMutant`:** each test entry carries `testId`, `name`, `location`, `describePath?`, `variant?`, `baseline` (`'passed' | 'failed' | 'error' | 'warned'`), `warning?`, `raw?`, and `mutants` (`{ name, outcome, subject?, durationMs?, message? }` with `VerifyOutcome` `'killed' | 'survived' | 'not_applicable' | 'error'`). See [Verify tests](../verify.md).

## Standalone agent sessions (`AgentHost`)

`AgentHost` (`retest/agent`) drives browsers directly without test files, sharing the same drivers, R1/R7/R8 guards and `SessionBudget`:

- `host.open({ owner, app, purpose, target, engine, baseUrl, state?, secrets?, locks?, holdMs?, waitMs? })` opens a leased session (`AgentSession`).
- `session.act(command)` runs navigation, click, hover, fill, press, select, check, uncheck or scroll by `locator` or pinned `ref`.
- `session.observe(locator)` returns up to 100 elements with pinned `ref`s (valid only for the same session, document and unchanged match); `session.recipe(ref, locator)` verifies a durable locator resolves to that exact node.
- `session.observePage()`, `session.saveState()`, `session.frame()`, `session.frameSource()`, `session.check(hostCheck, requirement)`, `session.renew()`, `session.end()`, `host.stop(reason)`, `host.close()`.
- Agent sessions write no run folder or events.

## Reading run folders and trust boundary

- `readRunFolder(folder)` validates a run folder against schema v1 and returns `{ source, result, events, warnings }` (rebuilding incomplete runs from `events.jsonl`).
- For untrusted test code: take verdicts from `runFiles`'s return value and in-memory reporter events (passing retained events through `context.redactEvent` in `onRunEnd` when function secrets were used), and run Retest inside your own OS/container isolation because the test process runs as the same user.

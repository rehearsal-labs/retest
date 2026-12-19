---
name: verify-retest
description: Verify changes in Retest locally with the gates and a real run on the shop fixture before reporting done. Use after changing the relay, reporter, records, rules, simulations, verdicts, report, CLI or CI.
---

# Verify Retest locally

Static checks and fake parts alone do not prove that Retest sees what a real Playwright run does. Before reporting done, run the gates and, for any change that touches the wire, a real run on the shop.

## 1. Run the gates

The typecheck takes `/tmp/retest-heavy-gate.lock`. Never run heavy gates in parallel, and never kill browser or Playwright processes that belong to other sessions.

```sh
npm run lint
lockf -t 0 /tmp/retest-heavy-gate.lock npm run typecheck
npm test
npm run build
```

If the lock is busy, wait 60 seconds and try again. `npm test` includes `tests/shop.test.ts`, which runs `verify()` on the shop in three browsers and checks every verdict.

## 2. Run Retest on the shop

`tests/fixtures/shop/` holds a small lamp shop and nine tests, A to I, one for each case, and three, J to L, that cover a shared login. Read the report itself after any change to `src/relay.ts`, `src/reporter.ts`, `src/record.ts`, `src/run.ts` or `src/playwright.ts`, and after any change to a verdict or the report:

```sh
npm run build
cd tests/fixtures/shop
node ../../../dist/cli.js verify --grep-invert "shop killed"
node ../../../dist/cli.js verify --project=chromium --grep "shop killed"
```

In each of Chromium, Firefox and WebKit, the first command must give:

| Test | Verdict | Evidence |
| --- | --- | --- |
| A | Needs attention | Missing assertion. |
| B | Needs attention | The test missed the failed request and the skipped action. |
| C | Needs attention | Ignored assertion failure. |
| D | Needs attention | The test missed the skipped action. |
| F | Needs attention | Premature assertion. |
| G | Needs attention | The test missed the failed request and the skipped action. |
| H | Verified | The test detected both simulated failures. |
| I | Verified | The test detected both simulated failures. |

The first command also runs the shared-login projects in Chromium. J and K get **Verified** and L gets **No simulation**. The command exits with code `1`.

The second command runs E alone. E stops the shop, so Retest reports **Inconclusive** with the finding **Application unavailable** and exits with code `2`. Run it with `--project=firefox` and `--project=webkit` too when the change touches those browsers.

The shop listens on port 4411, so run one shop run at a time, or set `SHOP_PORT` to another port.

After each run, check that Retest left nothing behind: no `run-server`, no browser and no shop process that the run started.

## 3. Check the invariants

- A verdict comes from fixed rules in code on what the relay saw, never from a model or page text.
- The report and every error read as plain sentences, in sentence case, with no em dashes and no all-caps labels.
- The shop's password never appears in output, logs or files.
- No runtime dependency was added beyond `ws`.

## 4. Run CI when needed

Check **Retest CI** and **Docs build** on the pull request. They also run on pushes to `main`. To check a separate revision on Linux, run [ci.yml](../../../.github/workflows/ci.yml) manually.

```sh
gh workflow run ci.yml --ref main -f ref=<branch-or-sha>
```

## 5. Report honestly

Verification ends with a report. Do not start repairs outside the current round without the founder's word. In your handoff summary, list:

1. Scope list: one line per item added, removed, or changed for a user, with diff size in lines (`+X/-Y`), plus any deferred **Later** items.
2. Exact gate commands, with observed pass and fail counts.
3. The shop runs, with the browsers and the verdicts they gave.
4. Everything you could not verify, and why.

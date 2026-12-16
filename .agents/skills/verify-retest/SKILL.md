---
name: verify-retest
description: Verify changes in Retest locally with the gates and a real run on the shop fixture before reporting done. Use after changing the relay, reporter, records, rules, breaks, verdicts, report, CLI or CI.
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

| Test | Verdict | Finding |
| --- | --- | --- |
| A | Proves nothing | This test checks nothing. |
| B | Proves nothing | The test still passed with the save answered with 500 and with the click skipped. |
| C | Proves nothing | The check at line 8 failed and the test still passed. |
| D | Proves nothing | This test checks nothing, with one read. |
| F | Proves nothing | The check at line 6 passed before the app answered. |
| G | Proves nothing | Both breaks survived. |
| H | Real pass | Both breaks were caught. |
| I | Real pass | Both breaks were caught. |

J and K are real passes and L is passed, in Chromium only. The command exits with `1`. The second command runs E alone, because E stops the shop. E is incomplete because the app stopped answering, and the command exits with `2`. Run it with `--project=firefox` and `--project=webkit` too when the change touches those browsers.

The shop listens on port 4411, so run one shop run at a time, or set `SHOP_PORT` to another port.

After each run, check that Retest left nothing behind: no `run-server`, no browser and no shop process that the run started.

## 3. Check the invariants

- A verdict comes from fixed rules in code on what the relay saw, never from a model or page text.
- The report and every error read as plain sentences, in sentence case, with no em dashes and no all-caps labels.
- The shop's password never appears in output, logs or files.
- No runtime dependency was added beyond `ws`.

## 4. Run CI when needed

When the change touches CI or needs a clean Linux machine, dispatch [ci.yml](../../../.github/workflows/ci.yml):

```sh
gh workflow run ci.yml --ref main -f ref=<branch-or-sha>
```

## 5. Report honestly

Verification ends with a report. Do not start repairs outside the current round without the founder's word. In your handoff summary, list:

1. Scope list: one line per item added, removed, or changed for a user, with diff size in lines (`+X/-Y`), plus any deferred **Later** items.
2. Exact gate commands, with observed pass and fail counts.
3. The shop runs, with the browsers and the verdicts they gave.
4. Everything you could not verify, and why.

# Introduction

Retest is the test verification engine for AI coding agents. It runs your Playwright tests, judges every pass with fixed rules, then breaks your app on purpose and runs the tests again. It is open-source and deterministic, and no model decides a verdict.

## Why a pass is not enough

A coding agent can write a feature and its test in one go, and both can be wrong in the same way. The test passes, the agent reports success, and nobody has checked that the test would notice a broken app.

A test can pass for reasons that have nothing to do with the app. It checks nothing. Its only check failed inside a `try`. It checked the page before the app answered. It checked that something is hidden, with a locator that matches nothing at all. Each of these tests still passes while the feature is broken.

Retest asks one question of every test that passes: would it fail if the app broke? The answer is one of five verdicts, such as real pass or proves nothing.

## How it works

Your tests stay plain `@playwright/test` files, and Playwright's own runner runs them. Retest starts Playwright's own browser server and sits on the connection between the tests and the browser. Every call between a test and the browser passes through Retest. It records each test's actions, checks, reads and requests.

You run one command:

```sh
npx retest verify
```

The command goes through these steps:

1. It runs your tests once, with Playwright's own output, reporters and results.
2. It judges every test that passed with fixed rules, such as "This test checks nothing". A test that breaks a rule proves nothing.
3. For each test that keeps to the rules, it picks the last save the test sent to the app and the last action it took before its last check.
4. It runs the tests again with that save answered with status 500, then again with that action skipped.
5. When a test failed with a break, it runs the tests once more with no break, to see whether the break caused the failure.
6. It prints one verdict for each test and exits with a code your CI can read.

A test that fails when the app breaks, and passes again without the break, is a real pass. A test that still passes on a broken app proves nothing about that part of the app.

## What the result looks like

This is the end of the report of a real run on a small shop with seven tests:

```text
Proves nothing  tests/f-count-too-early.spec.js:3  F the count checked as 0 right after the click (chromium)
                The check at line 6 passed before the app answered POST /api/cart. After the answer the check no longer holds.
Proves nothing  tests/g-ends-loading.spec.js:3  G a test that ends on a loading state (chromium)
                The test still passed when POST /api/cart answered 500.
                The test still passed when the click at line 5 was skipped.
Real pass       tests/h-control.spec.js:4  H the count and the total after adding a lamp (chromium)

7 tests: 1 real pass, 6 prove nothing.
```

Each line under a test says what Retest found, in plain words, and names the line of the test when it can. [Verdicts and exit codes](verdicts.md) explains how to read the whole report.

## What Retest works with

Retest verifies end-to-end web tests that `@playwright/test` 1.66.0 or newer runs in Chromium, Firefox and WebKit, on Node 22 or newer. It needs no config and no change to your tests. This version is a beta.

[What Retest sees](what-retest-sees.md) lists what Retest can see from where it sits, and what it cannot.

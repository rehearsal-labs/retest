# Introduction

Retest helps developers and AI coding agents verify the effectiveness of their tests.

A passing test tells you that its checks succeeded. Would those same checks fail if the feature broke?

## Did the lamp make it into the cart?

Imagine two tests that add a lamp to a shopping cart. The first checks that the shop heading is visible. The second checks the item count and total.

Both pass in Playwright. Now skip the click that adds the lamp.

| What the test checks | Normal run | Skipped click |
| --- | --- | --- |
| The shop heading is visible | Passes | Passes |
| The cart contains one item and the total is correct | Passes | Fails |

The heading was there before the click. Only the second test catches the empty cart.

## How it works

Run Retest in your existing Playwright project.

```sh
npx retest verify
```

1. Playwright runs your tests. Retest checks the passing tests for [common problems](rules.md), such as an ignored assertion.
2. Retest repeats affected files unchanged for comparison. It then [simulates a failure](breaks.md) in one test at a time.
3. The [report](verdicts.md) shows which tests caught the change, which missed it, and where the evidence was inconclusive.

Retest runs locally. Fixed rules determine the verdicts, so you can use it with or without an AI coding agent.

## Supported frameworks

Retest currently supports Playwright end-to-end web tests in Chromium, Firefox, and WebKit.

[Verify your first test](start.md) or explore [what Retest can verify](what-retest-sees.md).

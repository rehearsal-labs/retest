# What the skill names that this branch does not have yet

For the orchestrator of the round "Retest on Playwright", step 3. Delete an entry when the lane that builds it is merged, and delete this file when it is empty. It is not part of the skill: `init` does not copy it and the package does not ship it.

The skill is written for the finished door, as SURFACE.md part 6 describes it. On `feat/door-skill`, at 0.5.2, these are still missing.

## Commands

The test `tests/unit/skill-files.test.ts` reads this list. Every command the skill names must be in the command table or here, and an entry the command table now has fails the test until it is taken off.

- `retest run --keep`: lane D2. A run that stops at its first failure and keeps that screen as a session.
- `retest session open`: lane D3, on lane D1's holder.
- `retest session look`: lane D3.
- `retest session try`: lane D3, on step 2's way to bind a test file's process to a held page.
- `retest session close`: lane D3.

## Behaviour

These are not checked by a test. Each is a claim in the skill that holds only once its lane is merged.

- The short trace that `retest run` prints on a failure, in the shape of `fix.md` (lane D2): the failing line, the steps, `saw`, `console`, `network`, `rule` and `screen`.
- A session's id in the trace (`kept open as session s1`), and `retest session look` and `try` reaching the one kept screen without naming it (lanes D1 to D3). How a command names one of several open sessions is not written yet, so the skill does not say.
- A new run of a test closes the screen kept from its last run (lane D2 or D3).
- `retest session open` with no app named opens the config's one app (lane D3). How it names one of several apps is not written yet, so the skill does not say.
- What `look` prints: the address, what a person can act on, any dialog, and new console errors and failed requests (lane D3).
- `try` printing the line to keep, never giving back a line that failed, seeing no variable from an earlier line, and raising no R2 warning (lane D3).
- Rule ids at the start of refusals, `Refused: R1 secret-stays-out`, `Refused: R7 real-input` and `Refused: R8 nothing-unasked`, with the wording SURFACE.md part 1 gives (step 2). Today the same refusals fail without an id and in other words: R1 as `usage`, R7 as `not_actionable`, R8 as `not_actionable` with "Retest dismissed it".
- The warning stage of R2 (step 2): `Warning: R2 must-check`, "There are no checks in this test." and "Nothing in this test checked the page." Today a test with no checks fails `no_assertions`, and a test with only value checks or only AI checks passes.
- R3 and R6 giving R2's warning for a test whose only passed checks are AI checks or value checks (step 2).
- A setting that makes warnings stop the run (step 2, D22). The skill says only "Some projects make warnings stop the run".
- Retest running on the `playwright` library, and finding, waiting and acting as Playwright does (step 2). Named in `playwright.md`.
- `page.dialog()` on Firefox and WebKit (step 2). The skill names it with no engine; today it fails `unsupported` there.
- "There is no `page.evaluate`" in `playwright.md` holds for Retest's own page. If raw Playwright access lands (D19), say there that a raw page is stamped and refused in strict mode.

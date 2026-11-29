# What the skill names that this branch does not have yet

For the orchestrator of the round "Retest on Playwright", step 3. Delete an entry when the lane that builds it is merged, and delete this file when it is empty. It is not part of the skill: `init` does not copy it and the package does not ship it.

The skill is written for the finished door, as SURFACE.md part 6 describes it. Every command it names is built on `feat/agent-door`. What is left is step 2's.

## Behaviour

These are not checked by a test. Each is a claim in the skill that holds only once step 2 is merged.

- Rule ids at the start of refusals, `Refused: R1 secret-stays-out`, `Refused: R7 real-input` and `Refused: R8 nothing-unasked`, with the wording SURFACE.md part 1 gives. Today the same refusals fail without an id and in other words: R1 as `usage`, R7 as `not_actionable`, R8 as `not_actionable` with "Retest dismissed it". The trace's `rule` line and a try's answer print `details.rule` as soon as it is there.
- The warning stage of R2: `Warning: R2 must-check`, "There are no checks in this test." and "Nothing in this test checked the page." Today a test with no checks fails `no_assertions`, and a test with only value checks or only AI checks passes. R3 and R6 giving that warning for a test whose only passed checks are AI checks or value checks belongs to it, and so does the setting that makes warnings stop the run (D22); the skill says only "Some projects make warnings stop the run".
- Retest running on the `playwright` library by default, and finding, waiting and acting as Playwright does, named in `playwright.md`. Today that needs `RETEST_DRIVER=playwright`, and the page's tree in a look needs it too.
- `page.dialog()` on Firefox and WebKit, which the skill names with no engine; it fails `unsupported` there on Retest's own drivers.
- "There is no `page.evaluate`" in `playwright.md` holds for Retest's own page. If raw Playwright access lands (D19), say there that a raw page is stamped and refused in strict mode.

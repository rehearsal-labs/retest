# What the skill names that this branch does not have yet

For the orchestrator of the round "Retest on Playwright", step 3. Delete an entry when the lane that builds it is merged, and delete this file when it is empty. It is not part of the skill: `init` does not copy it and the package does not ship it.

The skill is written for the finished door, as SURFACE.md part 6 describes it. Every command it names is built on `feat/agent-door`. What is left is step 2's.

## Behaviour

These are not checked by a test. Each is a claim in the skill that holds only once step 2 is merged.

- "There is no `page.evaluate`" in `playwright.md` holds for Retest's own page. If raw Playwright access lands (D19), say there that a raw page is stamped and refused in strict mode.

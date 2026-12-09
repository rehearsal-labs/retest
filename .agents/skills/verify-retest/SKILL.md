---
name: verify-retest
description: Verify changes in Retest locally across static gates, unit/type suites, real CLI or browser targets, and trust rules before reporting done. Use after implementing runner, driver, API, CLI, or CI changes.
---

# Verify Retest locally

Static checks alone do not prove that a browser, driver, or CLI flow works. Before reporting done, run the required local gates and exercise the real target for every claimed behaviour.

## 1. Run static, unit, and type gates

Heavy gates (`typecheck`, `test:integration`) share `/tmp/retest-heavy-gate.lock`. Never run heavy gates in parallel or kill idle browser processes belonging to other sessions. Never run `npm run bench` unless asked.

```sh
npm run check:docs
npm run lint
npm run build
lockf -t 0 /tmp/retest-heavy-gate.lock npm run typecheck
npm run test:unit
npm run test:types
```

Or run `npm run check:changed` to execute docs, Oxlint, TS 6 + TS 7 typecheck (through the lock), unit tests, type tests, and changed integration files in one step.

## 2. Verify real targets and CLI behaviour

- Exercise changed CLI flows from source (`node --conditions=retest-source src/cli/main.ts ...`) or built output (`node dist/cli/main.js ...`).
- Run every integration test file your change touches through the lock:
  ```sh
  lockf -t 0 /tmp/retest-heavy-gate.lock node --conditions=retest-source --test tests/integration/<file>.test.ts
  ```
- A claim that a browser, driver, or platform works requires exercising it on that real target. Never claim native macOS, iOS, Android, or Windows behaviour from mocks or browser emulation.
- Check process cleanup: child processes and browsers opened by a run exit cleanly, and cancellation reports uncertainty instead of claiming an unverified undo.

## 3. Verify trust and safety invariants

- Check relevant trust rules (R1 to R9 in [rules.md](../../../docs/rules.md)): actions never silently retry after an unknown outcome; assertions retry cleanly until deadline; test assertions are never loosened or skipped.
- Confirm secrets appear only as `{{name}}` in text records, reports, events, and logs, and that secret fills keep picture guards active until proven hidden or unsent.
- Confirm no new runtime dependency was added beyond pinned Playwright 1.65.1.

## 4. Run manual CI checks when needed

When verifying CI workflow or platform-specific behaviour, dispatch [ci.yml](../../../.github/workflows/ci.yml) per [releasing.md](../../../docs/releasing.md):

```sh
gh workflow run ci.yml --ref main -f ref=<branch-or-sha> -f suite=checks -f platform=linux-x64
```

## 5. Report honestly

Verification ends with a report. Do not start repairs outside the current round without the founder's word. In your handoff summary, list:

1. Scope list: one line per item added, removed, or changed for a user, with diff size in lines (`+X/-Y`), plus any deferred **Later** items.
2. Exact gate commands and integration files run, with observed pass/fail counts.
3. Real CLI commands or target browsers exercised.
4. Everything you could not verify (for example native macOS/Windows suites or full release matrix) and why.

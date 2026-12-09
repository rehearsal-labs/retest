---
name: orchestrator-workflow
description: Orchestrate Retest work across scoped builder subagents and one independent reviewer subagent with strict scope control. Use in main orchestrator sessions when delegating slices or requesting a final review.
---

# Orchestrator workflow

The main session holds scope, writes briefs, reviews diffs, and runs verification. Subagents write scoped code. One reviewer that did not write the work reviews the finished body of work.

## Model routing

| Role                                                                | Model         | How it runs                             |
| ------------------------------------------------------------------- | ------------- | --------------------------------------- |
| Orchestrator (scope, briefs, diff review, gates, real-target runs)  | Session model | Main session                            |
| Implementation, driver, CLI, docs, and mechanical edits             | Opus          | Subagent with `model: 'opus'`           |
| Final defect review (read-only)                                     | Opus          | Read-only subagent with `model: 'opus'` |

- Set `model: 'opus'` on every subagent launch, research included. A launch with no model inherits the session's model.
- Never use Haiku or Sonnet.
- Keep design decisions, scope triage, and final handoff in the orchestrator. Skip subagents when a change takes only a few tool calls.

## Scope control

Follow `## Scope control` in `AGENTS.md`:

- **State scope before launching:** name the round's scope list and what "done" means before delegating.
- **Questions, proofs, and comparisons never launch builders:** answer questions directly and end proofs, test runs, or comparisons with a report. Wait for the founder's word before repairing anything.
- **No silent additions:** every "could also be done" from a builder, a reviewer, or yourself goes on the **Later** list with no follow-up task.
- **Ask before the line moves:** stop and ask the founder if a fix needs a new option, command, export, config key, unlisted file, or grows past the brief's size.
- **Loop breaker:** a third follow-up to one builder, or a second review of the same body of work, is the stop sign. Stop and tell the founder.

## Launching subagents

- State the model and a one-line task whenever you launch a subagent.
- Keep panels lean: one implementer per slice, one reviewer, and at most four or five active agents at once.
- Give parallel agents disjoint file sets named in every brief.
- Shared files (`package.json`, `AGENTS.md`, `src/index.ts`, `src/driver/contract.ts`, `src/driver/capabilities.ts`, `docs/`) take small anchored edits after a fresh read, never a rewrite.
- Prefer a dedicated git worktree for isolated multi-agent work. Inside a shared checkout, partition concurrent agents by disjoint files and never touch uncommitted changes from other sessions.

### Standalone brief checklist

Every subagent brief must stand alone and include:

1. Exact file paths owned by the slice and what already exists.
2. Exact deliverable, explicit **Out of scope** boundaries, rough size, and relevant `docs/` references (`docs/architecture.md`, `docs/rules.md`).
3. Binding constraints: never commit, push, or publish; never kill processes or browsers you did not start; run heavy gates (`typecheck`, `test:integration`) through `/tmp/retest-heavy-gate.lock`; never run `npm run bench`; add no new runtime dependency beyond Playwright 1.65.1; and stop to report instead of expanding past the brief's files or interface.
4. Verification requirement: exercise real targets for any claimed browser or platform behaviour (never claim from mocks alone).
5. Reporting requirement: list what changed with diff size (`+X/-Y`), what could not be verified (most important first), and any out-of-scope observations on a **Later** list without implementing them.

### Verification

Never accept a subagent's word for a change. Read the diff, run the gates yourself, and verify changed behaviour following `.agents/skills/verify-retest/SKILL.md` before reporting done.

## Final review

When a body of work is finished, run **one** read-only reviewer subagent that wrote none of it before the pull request. The orchestrator still reads every diff itself.

- The reviewer is read-only: it writes no file and runs no git command that changes anything.
- Make the brief self-contained: list the scope file by file, the relevant trust rules (`docs/rules.md`, R1 to R9), driver contract and capability rules, secret redaction rules, and any paths that were unit-tested but not exercised on real targets.
- Give the reviewer the code and the brief, never the builder's report or your own conclusions.
- Ask the reviewer **only what is broken** in the scoped change (file path, line number, concrete failure scenario, most severe first). Never ask what is missing or what users will want.
- Treat findings as claims, not facts. Verify each against the code and apply one bar:
  - **Fix now:** wrong behaviour (including trust rules R1 to R9), a failing check or gate, a leaked secret, or a false claim in docs.
  - **Later:** everything else (minor wording drift, cleanup, unused exports, nice-to-have refactors, extra options). Record on the **Later** list with no follow-up task.
- Send confirmed **Fix now** items to an implementer, then run gates and CI. **Never run a second review** of the same body of work.

## Round handoff

End every round with the scope list:

- One line per item added, removed, or changed for a user, with diff size in lines (`+X/-Y`).
- Nothing enters or leaves the library without a line on this list.
- Include the **Later** list (one line each) for anything deferred.

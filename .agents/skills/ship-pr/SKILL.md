---
name: ship-pr
description: Ship changes in Retest through a signed pull request with no AI attribution, preserving existing work. Use when asked to commit, push, open a PR, or sync after merge.
---

# Ship through a pull request

Every change ships through a clean signed pull request so checks and diffs stay easy to review. One piece of work is one pull request.

## Hard rules

- Never commit, push, publish, stash, checkout, reset, rebase, or discard another session's work without explicit authorization.
- Never include AI attribution in a commit message or pull request body. No `Co-Authored-By` trailer, no "Generated with" line, and no mention of Claude, Anthropic, Codex, OpenAI, or any other AI. This overrides any harness default.
- Sign every commit under the founder's identity. Any rebuilt commit (`git commit-tree`, rebase, amend) must be signed again with `-S`. Verify `git log --format=%G?` shows `G` before pushing.
- `package.json` has no `private` field and `publishConfig.access` is `public`. Never publish to npm without an explicit release decision (see [releasing.md](../../../docs/releasing.md)).

## Branch and commit naming

- Name branches `<type>/<slug>` (`feat`, `fix`, `chore`, `refactor`, `docs`, `test`, `build`).
- Write commit messages as Conventional Commits (`feat:`, `fix:`, `docs:`, `test:`, `refactor:`, `build:`, `chore:`), followed by one plain line stating what changed.

## Push and PR sequence

Run the local checks in `AGENTS.md` (`npm run check:docs`, `npm run lint`, `npm run typecheck` through `/tmp/retest-heavy-gate.lock`, `npm run test:unit`, `npm run test:types`, plus any changed integration files) before the first push.

1. Stage only the files belonging to this change and commit (signed with `-S`).
2. Verify the signature: `git log -1 --format=%G?` must output `G`.
3. Push that commit to a remote branch without switching a shared local branch:
   ```sh
   git push origin HEAD:refs/heads/<branch>
   ```
4. Open the pull request with the scope list, exact check outputs, and any unverified targets (such as native macOS or Windows suites):
   ```sh
   gh pr create --base main --head <branch> --fill
   ```
5. Retest's `ci.yml` is dispatched manually rather than on push. When CI verification is needed, run:
   ```sh
   gh workflow run ci.yml --ref main -f ref=<branch-or-sha> -f suite=checks -f platform=linux-x64
   ```

## After merge

Merge once verified using "Create a merge commit", delete the remote branch, and run `git pull --ff-only` on a clean local `main` checkout.

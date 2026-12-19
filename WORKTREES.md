# Worktrees

Use one permanent checkout per repository. Use it for routine work when the files are free.
Create a linked worktree for concurrent edits or checks that need isolation.
If access is blocked, ask to open the existing repository. Never work around a
restriction by cloning the repository or copying its source into another project.

## Before starting

1. Run `git worktree list --porcelain`. Its first path is the permanent checkout.
   Use **that checkout's WORKTREES.md** for every session, including linked checkouts.
2. Compare the table with Git. Check who owns any overlapping files, branches or paths.
   Reuse your existing worktree when the task continues. Ask before taking over another session.
3. Reserve a row before running `git worktree add`. Include your session, task, branch,
   path and cleanup condition. Reread the table after saving to catch concurrent edits.
4. Choose the intended base explicitly. Check the new branch and starting commit.
   If creation fails, release your reservation. Record any scratch paths and servers
   you create outside the worktree in the same row. Keep credentials out of this file.

## Before finishing

1. Confirm the work is merged or saved on a retained branch. Hand unfinished work to a
   named owner and update the row. Never discard someone else's changes.
2. Stop only processes you started. Run `git status --short --ignored` in the worktree.
   Check for uncommitted and ignored files, other users of the path and Git locks.
   If anything needs preserving, keep the row and explain what blocks cleanup.
3. From the permanent checkout, run `git worktree remove <path>` without force.
   Remove only disposable files and empty directories created for this task.
   Keep shared branches. Delete a temporary branch only when merged and safe to remove.
4. Check that the path is gone and run `git worktree list` again. Remove your row last.
   Report any remaining path, owner and reason. When all work ends, only the permanent
   checkout should remain.

## Local register

Keep the instructions and empty table in version control. Exclude live rows from commits.
Paths are relative to the permanent checkout unless they start with `~/`.
Older entries marked **Unknown** need an owner or an explicit cleanup decision.

| Owner | Task | Branch or commit | Path | Cleanup condition |
| --- | --- | --- | --- | --- |

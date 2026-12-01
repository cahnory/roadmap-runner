# Changelog

## 3.3.0

- Projects can work in their own Git worktree and branch: `roadmap project worktree` (or `project new --worktree`) creates `<repo>.worktrees/<project>` on `roadmap/<project>` and installs its dependencies; the main checkout stays yours. `roadmap project sync` merges your base branch into the project's branch.
- Switching projects no longer requires a clean checkout when the active project works in its own worktree.

## 3.2.1

- Commit messages may contain a colon in their summary (`node:test`, URLs, times); only a second `scope:` prefix is still rejected.
- Rescope and retry stashes are restored by hash, so another worktree's or your own `git stash` can no longer be popped in their place.
- The package no longer ships the internal reference notes.

## 3.2.0

First release as a standalone package: the `roadmap` command, `roadmap init`, and the `prepare-roadmap`, `tune-runner`, `unblock-task`, `write-adr` and `deliver-milestone` agent skills.

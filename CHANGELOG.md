# Changelog

## 3.2.1

- Commit messages may contain a colon in their summary (`node:test`, URLs, times); only a second `scope:` prefix is still rejected.
- Rescope and retry stashes are restored by hash, so another worktree's or your own `git stash` can no longer be popped in their place.
- The package no longer ships the internal reference notes.

## 3.2.0

First release as a standalone package: the `roadmap` command, `roadmap init`, and the `prepare-roadmap`, `tune-runner`, `unblock-task`, `write-adr` and `deliver-milestone` agent skills.

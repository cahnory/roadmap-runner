---
name: deliver-milestone
description: Prepare the work roadmap-runner committed for delivery - review the commits of a run or milestone, check that docs and roadmap status match the code, write release notes or changesets, and draft the pull request. Use when a milestone is closed, when the user wants to push or open a PR for the runner's commits, asks what the runner did and whether it is ready to ship, or says a project's pull request was merged and its worktree and branch need cleaning up.
---

# Deliver a milestone done by roadmap-runner

The runner commits locally and never pushes. Delivery is the user's step: review, write what users need to know, push, open the pull request. Help with each part; push or open the pull request only when the user asks.

## 1. Find what to deliver

- `roadmap report` summarizes the current or last run: tasks done with their commits, tasks added or replaced, what is left.
- `git log --oneline <upstream>..HEAD` (usually `origin/main..HEAD`, or the branch's upstream) lists what is not delivered yet.
- The roadmap tells which milestones are closed. Deliver whole milestones when possible.

## 2. Review

If the runner's code reviews are on, start from their findings: `roadmap report` lists the reviews of the last run, and `.roadmap-runner/projects/<project>/state/reviews.json` keeps them all. Notes and findings recorded without a fix (after `maxRounds`) are the open points to check first. In Claude Code, `/code-review` on the branch gives another, independent review.

Read the diff by milestone (`git diff <upstream>...HEAD -- <paths>`), and check:

- the acceptance criteria of each closed milestone are met, as the roadmap states them;
- the roadmap status, changelogs and user-facing documentation match what the code does now;
- nothing unfinished leaks into a public surface: exported APIs, published packages, CLI flags, configuration;
- each commit passed validation when it was made, but the whole may still miss something: run the full check and, if the repository has them, the slower suites that the runner's validation skips.

Report problems with the file and the fix. Small fixes can be committed directly; larger ones become roadmap tasks.

## 3. Write what users need to know

Follow the repository's release process (read its CONTRIBUTING.md, release docs and CI workflows):

- **Changesets** (a `.changeset/` folder): write one changeset per user-visible change, for the packages that changed, at the right level (major for breaking changes; on 0.x versions, breaking changes are usually minor). Write for users: what changed and what to do, not the internal steps. Internal refactors need none. Check that no package is published by accident: in a changesets repository, a public package whose version is not on the registry yet gets published by the next release.
- **Changelog** maintained by hand: add the entries in its existing style.
- **No release tooling**: write the release notes into the pull request description.

## 4. Pull request

Draft a description: the milestones delivered and their outcome, user-visible changes, anything reviewers should look at closely, and how it was verified. Then, when the user asks, push the branch and open the pull request with the repository's usual tools.

## 5. After the merge

Ask the user to tell you when the pull request is merged, then:

- **The project continues** (only some milestones were delivered): bring the base branch back into the project's branch with `roadmap project sync`, between tasks. Merge commits keep this trivial; after a squash merge, the project's branch no longer shares history with the base branch, and sync conflicts on every file it changed.
- **The project is finished**: run `roadmap project close <project>`. It refuses while tasks remain, the worktree has uncommitted changes or the branch is not merged into its base (it fetches the base's upstream first and recognizes squash merges), then removes the worktree and the local branch and deactivates the project. Do not use `--force` without the user's agreement: it discards uncommitted changes. Delete the remote branch only if the user agrees (the command prints how). The roadmap stays in the repository as the record of the project.

## Changes that are not part of the project

A change the project's work revealed but that is not specific to it (a repository-wide move, a cleanup, a fix in shared tooling) does not belong on `roadmap/<project>`: put it on its own branch created from the up-to-date base branch, in a separate worktree, so it can be reviewed and merged on its own. This matters most when the base branch is protected and only accepts pull requests. Once it is merged, bring it into the project's branch with `roadmap project sync`.

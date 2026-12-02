# Changelog

## Unreleased

- During a run, the terminal's title shows what the runner is doing instead of the command lines of the processes it starts: the phase (`🗺 plan`, `🔨 implement`, `🔍 review`, `🧪` a validation command, `🔐 waiting for you` on a permission question, `⏳` a quota wait, `⏸ paused`), the task, its position in the queue and the project, e.g. `🔨 DIA-03-10 implement · sonnet · task 4/12 · Parse dialect headers — dialects`. The previous title comes back when the runner exits. `ROADMAP_PLAIN=1` leaves the title alone.

## 3.10.0

- Code reviews (`review`): a read-only reviewer agent checks a task before its commit (`task`), a milestone when it closes (`milestone`) or the whole roadmap when every milestone is done (`roadmap`), and returns blocking findings and notes. Each level is off when absent and is turned on with `true` or an object that overrides the top-level `profiles`, `prompt`, `maxRounds` and `onFindings`; `roadmap init` turns on the milestone and roadmap levels. The built-in prompts are full checklists, one per level, read from the package's `templates/reviews/`: spec and intent, simplicity (including hand-rolled infrastructure), duplication and half-migrations, correctness (swallowed errors, race conditions, security), compatibility, placement and tests; each finding's summary starts with the point it falls under, and notes say whether they are a nit, a suggestion, a question or a fix to plan later. `prompt` replaces them with a prompt file or inline text, so a review can use a skill such as Claude Code's `/code-review`. Blocking findings are fixed by the implementer before the commit (`fix`, task reviews), planned as tasks (`tasks`), recorded (`note`) or stop the run (`block`); `maxRounds` caps the fix rounds. A review that fails is skipped with a warning. `roadmap report` lists the run's reviews and findings, `roadmap dry` and `roadmap doctor` show the settings, and `roadmap stats` counts them as `audit` sessions.

- `milestonePattern` sets the regular expression that recognizes milestone IDs in roadmap headings, tables and diagrams (default `[A-Z][A-Z0-9]*-\d+`, as before). The fallback commit message uses it to drop the task ID from the task title, which now also removes IDs with a digit in their prefix (`P2-01`) or a word suffix (`API-03-docs`). `roadmap doctor` lists the milestones each roadmap has.

## 3.9.1

- `roadmap report` pads task titles to a fixed width, so the bracketed details line up in every section; truncated titles end with `…`.

## 3.9.0

- An agent session that emits nothing for `idleTimeoutMinutes` (default 15; 0 disables) is stopped instead of running into `timeoutMinutes`. An implementation session is then resumed once, told that a command probably hung; a second silence interrupts the task as before. Time spent waiting for a permission review or the operator does not count as silence.
- Resumed sessions (the fix after a failed validation, and the new idle resume) record only their own cost: Claude reports the whole session's cost on resume, so stats counted the earlier part again.
- `roadmap stats` takes a project name or `--all`, and reports on every project when none is active.

## 3.8.0

- The runner keeps a roadmap's milestone `Status` column and its Mermaid diagram's `class … done|active` lines in step with the checklists, after each task and in the task's commit. It only updates what the roadmap already has; `statusLabels` and `statusSync` configure it.
- Roadmap compaction: when a milestone closes or its section outgrows `compactionThresholdChars` (default 40% of `maxExcerptChars`), a short session condenses the section; the runner keeps the rewrite only if headings, checklist lines, bold-label lines, links and task IDs survive and validation passes, and commits it on its own. Automatic for roadmaps Git tracks, suggested only for ignored ones (`compaction`: `auto`, `manual` or `off`). `roadmap compact [milestone]` and `roadmap compact --list` run it on demand.
- Escalating during a run is now `^E` (Ctrl+E) instead of pressing `e` twice: like `^C`, the red shortcuts need Ctrl, so a stray key cannot trigger them. A plain `e` only prints a hint.

## 3.7.0

- `roadmap project close [name]` closes a finished project: it checks that no task remains, that the worktree has no uncommitted changes and that the branch is merged into its base or the base's upstream (fetched first; squash merges count), then removes the worktree and the branch and deactivates the project. `--force` skips the checks; the branch's last commit is recorded in the project's config. A closed project no longer runs or activates until `roadmap project reopen <name>`; `roadmap project list` shows when it was closed.
- The deliver-milestone skill covers what follows a merge; prepare-roadmap and the README recommend versioning roadmaps. The README and the tune-runner skill explain how to scope validation to what a task changed when the full check gets slow.

## 3.6.0

- `roadmap init` asks whether projects should work in their own worktree, unless `--worktree`/`--no-worktree` is given or `config.json` already decides. Outside a terminal it reads a `y`/`n` line from stdin, and no answer means no.

## 3.5.0 (not published to npm; included in 3.6.0)

- `worktreeByDefault` in `config.json` gives every new project its own worktree; `roadmap project new --no-worktree` opts one out. `roadmap init --worktree` turns it on and gives the first project its worktree.

## 3.4.0

- A roadmap that Git ignores stays in your checkout when its project works in a worktree: the runner copies it in for each agent session and copies the agent's updates back. If you edited it meanwhile, yours is kept and the agent's version is saved beside it (`ROADMAP.from-<project>.md`).

## 3.3.0 (not published to npm; included in 3.4.0)

- Projects can work in their own Git worktree and branch: `roadmap project worktree` (or `project new --worktree`) creates `<repo>.worktrees/<project>` on `roadmap/<project>` and installs its dependencies; the main checkout stays yours. `roadmap project sync` merges your base branch into the project's branch.
- Switching projects no longer requires a clean checkout when the active project works in its own worktree.

## 3.2.1

- Commit messages may contain a colon in their summary (`node:test`, URLs, times); only a second `scope:` prefix is still rejected.
- Rescope and retry stashes are restored by hash, so another worktree's or your own `git stash` can no longer be popped in their place.
- The package no longer ships the internal reference notes.

## 3.2.0

First release as a standalone package: the `roadmap` command, `roadmap init`, and the `prepare-roadmap`, `tune-runner`, `unblock-task`, `write-adr` and `deliver-milestone` agent skills.

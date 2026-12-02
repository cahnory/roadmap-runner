---
name: tune-runner
description: Fit roadmap-runner's configuration to a repository, or tune it from experience. Use after `roadmap init`, when setting up the runner on a new repository, when tasks fail validation for avoidable reasons, when agents keep hitting permission refusals, when commit messages don't match the repository's convention, or when the user asks why runs cost so much (`roadmap stats`).
---

# Tune roadmap-runner for a repository

The runner's configuration lives in `.roadmap-runner/config.json` (repository-wide) and `.roadmap-runner/projects/<project>/config.json` (per project; its keys replace the global ones, arrays as a whole). Change the files, then check with `roadmap doctor` and `roadmap dry`. A running run picks the changes up when the user presses `r`.

## First setup

1. **Validation** (`validation`: a list of commands, each a list of arguments). It must be the repository's complete check, the same as CI runs: format, lint, types and tests, not only tests. Read `package.json` scripts, the CI workflows and the contributor guidance to find it. A task is committed only if every command passes. When validation takes a large share of run time (`roadmap stats`: validation minutes against implementation minutes), it may be scoped: validation runs before the commit, so the task's changes are `git diff HEAD` plus untracked files, and a script can check only the packages the task changed and their dependents, falling back to the full check when root configuration, lockfile-only or unknown files change. Keep format and lint global when they are fast.
2. **Commit convention**. Read `git log --format=%s -50` and set:
   - `commitConvention`: the convention in words, as the agent should follow it;
   - `commitPattern`: a regular expression the subject must match (the runner falls back to `<commitScope or project name>: <task title>` when it doesn't);
   - `commitScope`: the fallback scope.
   For Conventional Commits, for example: `^(feat|fix|refactor|perf|test|docs|build|ci|chore)(\([a-z0-9./-]+\))?!?: [a-z].*[^.]$`. Check the result with `roadmap dry`, which marks each done task's subject ✓ or ✖.
3. **Context sections** (project `contextSections`: `[{ "file": "ROADMAP.md", "section": "Architectural invariants" }]`): roadmap sections that every task must see. Keep them short: they are sent with every task.
4. **Models** (`profiles`, `plannerProfiles`): keep only providers the user has. Each profile's `description` is what the planner reads to pick a model, so describe what it is good for in this repository. `tier` orders models within a provider (1 = cheapest). `escalationOnly` hides a profile from the planner but keeps it in the escalation ladder; `lastResort` excludes it unless `--allow-last-resort` is passed.
5. **Worktrees**: if the user wants the runner on separate branches (their checkout stays free, delivery by pull request), set `"worktreeByDefault": true` and give existing projects one with `roadmap project worktree <name>`. Roadmaps the repository ignores stay in the checkout and are copied in for each session.
6. **Limits**: `maxTasksPerRun`, `maxPlansPerRun`, `maxNewTasksPerPlan`, `timeoutMinutes` (per agent session), `idleTimeoutMinutes` (a session silent that long is stopped and, for an implementation, resumed once with a warning; default 15, above the Bash tool's 10-minute ceiling; 0 disables). Start small (a few tasks) until the user trusts the setup.
7. **Permissions**: add the repository's own tools (build tools, generators, database CLIs) as narrow allow rules in `.roadmap-runner/projects/<project>/permissions.json` or `.roadmap-runner/permissions.json`: `{ "allowedTools": ["Bash(cargo test *)"] }`. Do not set `providers.claude.allowedTools` for this: it **replaces** the built-in list instead of adding to it. Prefer narrow rules (`Bash(curl -sL https://example.com/*)` over `Bash(curl *)`); never allow `Bash(env *)` or a shell. Optionally set `approvals.reviewers` to a cheap model so harmless requests are approved without waking the user.
8. **Code reviews** (`review`, off by default): ask the user how much checking they want for the cost. `milestone: true` is the best value: one session per milestone, findings planned as tasks. `task: true` catches more, earlier, but adds a session to every task: worth it when tasks touch risky code or cheap models implement most of them. `roadmap: true` checks the whole before delivery. Choose reviewer `profiles` on another provider than the implementers, at a capable tier (a weak reviewer produces noise). A repository with its own review checklist, or a review skill the agent has (such as Claude Code's `/code-review`), goes in `prompt`: a `.md` file in the project's `prompts/`, or one line naming the skill. Check the result with `roadmap dry`.

## Tuning from experience

- `roadmap stats`: cost, tokens and duration by model and by task. Expensive tasks on a cheap model that failed and escalated mean the planner over-trusts that model: make its description more restrictive. Many escalations from the cheapest tier mean the same.
- Repeated validation failures on the same kind of mistake: add the rule to the repository's contributor guidance (AGENTS.md, CLAUDE.md, CONTRIBUTING.md) or to the project's prompts in `.roadmap-runner/projects/<project>/prompts/`.
- Repeated permission refusals for the same command: add a narrow rule as above.
- Tasks blocked on decisions: improve the roadmap (the `prepare-roadmap` skill), not the configuration.
- Code reviews (`roadmap report`, `.roadmap-runner/projects/<project>/state/reviews.json`): blocking findings that keep coming back for the same kind of mistake belong in the contributor guidance or the implement prompt; findings the user rejects call for a narrower review `prompt`; reviews that approve everything at a high `audit` cost in `roadmap stats` can be turned off or moved to a cheaper level (`milestone` instead of `task`).

Explain each change and why to the user before writing it; configuration changes affect every later task.

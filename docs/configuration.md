# Configuration reference

The runner reads `.roadmap-runner/config.json`, created by `roadmap init` from [`config.example.json`](../config.example.json). A project can override any top-level key in `.roadmap-runner/projects/<name>/config.json`: the project's value replaces the repository's whole value (objects such as `review` or `providers` are not merged key by key).

Run `roadmap doctor` after a change: it checks the configuration. During a run, press `r` (or run `roadmap reload`) to apply it after the current task.

Keys marked *required* have no default.

## Models

### `profiles` *(required)*

The models the runner may use, by name. List them from cheapest to most capable.

```json
"claude-sonnet": {
  "provider": "claude",
  "model": "claude-sonnet-5-5",
  "effort": "medium",
  "tier": 2,
  "description": "Default implementation: localized features, well-understood bug fixes, tests"
}
```

| Key | What it does |
| --- | --- |
| `provider` | `claude` or `codex`. Default: `codex`. |
| `model` | Model ID, passed to the provider's CLI. *Required.* |
| `effort` | Reasoning effort, passed to the CLI (`--effort` for Claude, `model_reasoning_effort` for Codex). |
| `tier` | Cost and capability within its provider, 1 being the cheapest. A failing task escalates to the higher tiers of the same provider. Default: the profile's position among the profiles of its provider. |
| `description` | What the profile is good for. The planner reads it to choose a profile for each task: this is where you steer it. |
| `escalationOnly` | Never offered to the planner; reached only by escalation from a lower tier. |
| `lastResort` | Never offered to the planner; reached by escalation only when `allowLastResort` or `--allow-last-resort` is set. |
| `quotaBucket` | Profiles of a provider that share this name share a quota cooldown. Default: one bucket per provider. |
| `maxBudgetUsd` | Claude only: the most a session may spend (`--max-budget-usd`). |

### `plannerProfiles` *(required)*

Profiles that plan the tasks, in fallback order, for example `["claude-opus", "astra-medium"]`. They are also the default for code reviews and compaction.

### `allowLastResort`

Let escalation reach the `lastResort` profiles on every run. Default: `false`; `roadmap run --allow-last-resort` allows them for one run.

### `providers`

Settings for each agent CLI, under `claude` and `codex`.

| Key | What it does |
| --- | --- |
| `command` | The CLI to run. Default: `claude` or `codex`. `roadmap init` writes the full path it found. |
| `env` | Environment variables added for its sessions. |
| `extraArgs` | Arguments added to every session. They replace the defaults: for Claude, `--strict-mcp-config --disable-slash-commands --exclude-dynamic-system-prompt-sections`; for Codex, none. |
| `tools` | Claude only: the tools of implementation sessions (`--tools`). Default: `Bash,Read,Edit,Write,Glob,Grep`. |
| `allowedTools` | Claude only: the commands implementation sessions may run without asking (`--allowedTools`). Default: package scripts, read-only Git and common file tools. Setting it replaces the default list. |

Rules you allow during a run (for the project or for all projects) are stored apart, in `projects/<name>/permissions.json` and `permissions.json`, and added to this list.

## Validation

### `validation` *(required)*

The commands that must pass before a commit, each an array of arguments, run in order: `[["pnpm", "check"], ["pnpm", "test"]]`. They run with `HEAD` still at the commit the task started from, so a script can check only what changed (`git diff HEAD` plus untracked files).

### `validationTailLines`, `validationTailChars`

How much of a failing validation's output the agent receives: its last 150 lines, at most 12000 characters, by default.

## Limits

| Key | What it does | Default |
| --- | --- | --- |
| `maxTasksPerRun` *(required)* | Tasks one run may start before it stops. | |
| `maxNewTasksPerPlan` *(required)* | Tasks the planner may add at a time. | |
| `maxPlansPerRun` | Times one run may call the planner, each time no task is runnable. | `1` |
| `maxAttemptsPerProfile` *(required)* | Attempts of a task with one profile before it escalates to the next. | |
| `timeoutMinutes` *(required)* | Longest an agent session or a validation command may run. | |
| `idleTimeoutMinutes` | Stop an agent session that has printed nothing for this long; an implementation session is then resumed once. `0` turns it off. | `15` |
| `onRescope` | When an agent says its task is wrongly scoped: `replan` asks the planner to split it or plan the work it needs first; `stop` stops the run for you. | `replan` |
| `maxRescopeDepth` | How many times a task's replacements may be rescoped again before the run stops. | `2` |

## Roadmaps and context

| Key | What it does | Default |
| --- | --- | --- |
| `roadmaps` | The project's roadmap files, relative to the repository root. Usually set in the project's `config.json` by `roadmap init` or `roadmap project new`. | `["ROADMAP.md"]` |
| `contextSections` | Roadmap sections every agent receives verbatim, besides the ones its task cites: `[{ "file": "ROADMAP.md", "section": "Invariants" }]`. `section` is the heading text, without the `#`. | none |
| `maxExcerptChars` | Most roadmap text one session receives. | `24000` |
| `milestonePattern` | Regular expression for a milestone ID at the start of a heading (`### API-03 — Pagination`), of a milestone table row or of a Mermaid node label. The whole match is the ID; it must not be followed by a letter, a digit, `_` or `-`. Status sync, compaction and milestone reviews find milestones with it, the fallback commit message drops a task ID built on it from the task title, and a task belongs to a milestone when its ID starts with `<milestone ID>-`. `roadmap doctor` lists the milestones it finds. Escape backslashes in JSON: `"M\\d+"`. | `[A-Z][A-Z0-9]*-\d+` |

### Roadmap status

| Key | What it does | Default |
| --- | --- | --- |
| `statusSync` | Keep the milestone table's `Status` column and the Mermaid diagram's classes in step with the checklists. | `true` |
| `statusLabels` | The words of the `Status` column: `{ "done": …, "active": …, "pending": … }`. | `✅ Done`, `🟡 In progress`, `Pending` |

### Compaction

| Key | What it does | Default |
| --- | --- | --- |
| `compaction` | `auto`: rewrite a milestone's section shorter when it closes or outgrows the threshold. `manual`: only suggest `roadmap compact`. `off`: never. | `auto` when Git tracks the roadmaps, else `manual` |
| `compactionThresholdChars` | Section size that calls for compaction. | 40% of `maxExcerptChars` |
| `compactionProfiles` | Profiles for compaction sessions, in fallback order. | `plannerProfiles` |

See [Keeping the roadmap readable](../README.md#keeping-the-roadmap-readable).

## Commits

| Key | What it does | Default |
| --- | --- | --- |
| `commitConvention` | The commit message convention, in words, given to the agents. | `<scope>: <Summary>`, at most 72 characters, imperative verb |
| `commitPattern` | Regular expression a proposed message must match; otherwise the runner uses `<commitScope>: <task title>`. Messages over 72 characters, on several lines or ending with a period are always refused. | `^[a-z][a-z0-9./-]*: [A-Z]…` |
| `commitScope` | Scope of the fallback message. | the project name |

## Worktrees

| Key | What it does | Default |
| --- | --- | --- |
| `worktreeByDefault` | New projects get their own worktree and branch, unless created with `--no-worktree`. | `false` |
| `worktreeSetup` | Commands run in a new worktree before its first task, each an array of arguments. | your package manager's locked install |

`worktree` and `closed` are written by `roadmap project worktree` and `roadmap project close`; don't edit them. See [Working on a separate branch](../README.md#working-on-a-separate-branch).

## Permissions

`approvals`: what happens when a Claude agent needs a command outside its allowed list. See [Permissions](../README.md#permissions).

| Key | What it does | Default |
| --- | --- | --- |
| `prompt` | In a terminal, ask you. Otherwise, the command is refused. | `true` |
| `timeoutSeconds` | How long the question waits before the command is refused. Any key stops the countdown. | `120` |
| `reviewers` | Profiles that judge the request first, in fallback order: they allow the harmless ones and refuse the dangerous ones, and ask you about the rest. | none |
| `investigate` | When a reviewer is unsure, let it read files to settle its doubt before asking you. | `true` |

## Code reviews

`review`: reviews by a read-only agent, off when absent. `roadmap init` turns on `milestone` and `roadmap`. See [Code reviews](../README.md#code-reviews) for how they work.

```jsonc
"review": {
  "profiles": ["sol-high", "claude-opus"],
  "maxRounds": 1,
  "task": false,
  "milestone": true,
  "roadmap": { "prompt": "Use the code-review skill.", "profiles": ["claude-opus"] }
}
```

`task`, `milestone` and `roadmap` turn each level on: `false` (or absent) for off, `true` for the defaults, or an object that overrides the options below. The top-level options are the defaults of every level. `"review": false` turns them all off.

| Option | What it does | Default |
| --- | --- | --- |
| `profiles` | Reviewer profiles, in fallback order. | `plannerProfiles` |
| `prompt` | A prompt file (a name ending in `.md`, looked up in the project's `prompts/` folder, then the project folder, then the repository) or inline text, replacing the built-in prompt. | the level's file in [`templates/reviews/`](../templates/reviews/) |
| `onFindings` | What happens with blocking findings: `fix` (task reviews only), `tasks`, `note` or `block`. | `fix` for tasks, `tasks` for milestones and the roadmap |
| `maxRounds` | Rounds of fixes a review may ask for; after that, its blocking findings are recorded as notes. | `1` |

## Quotas

`quotaPolicy`: what the runner does when a provider's quota runs out. See [Costs](../README.md#costs).

| Key | What it does | Default |
| --- | --- | --- |
| `wait` | Wait for the quota to reset instead of ending the run, when no other provider is available. | `true` |
| `maxWaitHours` | Longest the runner waits, in all, per process. | `12` |
| `preflight` | Codex only: check the quota before starting a session, and skip a profile whose quota is full. | `true` |
| `unknownCooldownMinutes` | How long a profile is set aside after a quota error that gives no reset time. | `30` |

## Notifications and logs

| Key | What it does | Default |
| --- | --- | --- |
| `notifications` | Desktop notifications when a task is committed and when a run ends. `false` keeps only the sounds. | `true` |
| `sounds` | `{ "step": …, "run": … }`: the sound played when a task is committed and when a run ends, or `false` for none. macOS system sound names (`Glass`, `Hero`…) or freedesktop sound IDs on Linux. | `Funk` and `Glass` on macOS, `complete` and `message-new-instant` on Linux |
| `notificationApp` | macOS: the app focused when you click a notification (a bundle ID), or `false`. Needs `terminal-notifier`. | the app running the runner |
| `keepLogs` | How many agent sessions' logs to keep in the project's state folder; older ones are deleted. | `60` |

## Legacy keys

Still read, for older configurations: `planner` (a single planner profile; use `plannerProfiles`) and `codex` (the Codex command; use `providers.codex.command`).

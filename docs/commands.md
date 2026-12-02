# Command reference

Every command, with its arguments and options. `roadmap <command> --help` prints the same from your installed version.

Commands marked *no lock* only read the runner's state: run them from another terminal while a run is going on.

## Global options

These work with every command.

| Option | What it does |
| --- | --- |
| `--help`, `-h` | Show the help of the command |
| `--version`, `-v` | Show the installed version |
| `--completions <shell>` | Print a shell completion script: `bash`, `zsh`, `fish`, `sh`, `powershell` or `pwsh` (see [Shell completion](../README.md#shell-completion)) |
| `--wizard` | Build the command interactively, option by option |
| `--log-level <level>` | Minimum log level: `all`, `trace`, `debug`, `info`, `warn`, `warning`, `error`, `fatal` or `none` |

## Setting up

### `roadmap init [roadmap...]`

Set up the runner in this repository: the `.roadmap-runner/` data directory, its `config.json`, the Git exclude line, and a first project with its roadmap. Safe to run again: it only adds what is missing.

| Argument / option | What it does |
| --- | --- |
| `roadmap...` | Roadmap files of the first project, relative to the repository root. Default: `ROADMAP.md`. Missing files are created from a starter template. |
| `--project <name>` | Name of the first project. Default: `main`. |
| `--worktree` / `--no-worktree` | Make a separate worktree and branch per project the repository's default (`worktreeByDefault`), or work in this checkout. Asked when omitted and not set in `config.json` yet. |

```sh
roadmap init
roadmap init ROADMAP.backend.md --project backend
```

### `roadmap doctor`

Check the agent CLIs, the profiles, the quotas and the roadmap context sections. *No lock.*

### `roadmap dry` (alias `dry-run`)

Preview without running: the queue, each task's escalation ladder and commit message, and the effective review settings. *No lock.*

## Running

### `roadmap run`

Run the pending tasks; when none is runnable, plan new ones from the roadmap. Stops on an unresolved task.

| Option | What it does |
| --- | --- |
| `--allow-last-resort` | Let escalation reach the last-resort profiles (`lastResort: true`) for this run. Same as `allowLastResort` in the configuration. |

### `roadmap resume`

Continue the interrupted task, keeping its work and attempt counters. A blocked task is unblocked by `--note` or `--allow`; in a terminal, both are asked for when omitted.

| Option | What it does |
| --- | --- |
| `--note <text>` | Your decision for the next attempt, passed to the agent. |
| `--allow <rule>` | An allow rule granted to the task, for example `"Bash(curl *)"`. Repeatable. Claude only. In a terminal, the commands refused during the last session are also offered. |
| `--allow-last-resort` | As for `run`. |

```sh
roadmap resume --note "Option b: keep the ceiling, move the test to DIA-03-10"
roadmap resume --allow "Bash(curl *)" --allow "Bash(shasum *)"
```

### `roadmap retry`

Restart the unresolved task from scratch. Its work in progress is saved in a Git stash first (`roadmap backup: <id>`).

| Option | What it does |
| --- | --- |
| `--note <text>` | As for `resume`. |
| `--allow <rule>` | As for `resume`. |
| `--yes`, `-y` | Confirm without asking. Required outside a terminal. |

### `roadmap recover`

You state that the unresolved task is complete as it stands: the runner validates the worktree, then commits it.

| Option | What it does |
| --- | --- |
| `--yes`, `-y` | Confirm without asking. Required outside a terminal. |

### `roadmap replan`

Back up the queue and keep only the done tasks; the next run plans again.

### `roadmap reload`

Ask the running `run` (or `resume`) to reload its code and configuration after the current task, like the `r` key. *No lock.*

| Option | What it does |
| --- | --- |
| `--cancel` | Withdraw a requested reload. |

### `roadmap compact [milestone]`

Rewrite a milestone's roadmap section shorter (status notes condensed, links and checklists kept), then validate and commit it. See [Keeping the roadmap readable](../README.md#keeping-the-roadmap-readable).

| Argument / option | What it does |
| --- | --- |
| `milestone` | Milestone ID to compact. Default: every section that calls for it. |
| `--list` | Show each milestone section's size and whether it calls for compaction, without changing anything. |

```sh
roadmap compact PGA-08
roadmap compact --list
```

## Following a run

### `roadmap status`

The queue, quota cooldowns, the last steps of the latest session and the checkpoint. *No lock.*

### `roadmap watch`

`status`, then follow the running session live until the runner stops. *No lock.*

### `roadmap report`

Report of the current or latest run: tasks, commits, reviews and costs. *No lock.*

| Option | What it does |
| --- | --- |
| `--short` | Compact report. |

### `roadmap stats [project]`

Tokens, cost and duration by kind of session, profile and task. *No lock.*

| Argument / option | What it does |
| --- | --- |
| `project` | Project to report on. Default: the active project, or every project when none is active. |
| `--all` | Every project of the repository, closed ones included. |

## Projects

A project is one roadmap (or set of roadmaps) with its own prompts, queue and state. See [Projects](../README.md#projects) and [Working on a separate branch](../README.md#working-on-a-separate-branch).

| Command | What it does |
| --- | --- |
| `roadmap project list` | List the projects with their progress. |
| `roadmap project current` | Print the active project. |
| `roadmap project new <name> [roadmap...]` | Create a project. It becomes active only when no project is active, or with `--activate`. |
| `roadmap project switch [name]` | Activate a project (asked for in a terminal when omitted). Needs a clean worktree. |
| `roadmap project rename <name> <new-name>` | Rename a project. |
| `roadmap project import <name> [source] [roadmap...]` | Copy a legacy runner folder (prompts, queue, state; default `.roadmap-runner`) into a new project. |
| `roadmap project worktree [name]` | Give a project its own worktree (`<repo>.worktrees/<name>`) on the branch `roadmap/<name>`, and install its dependencies there. |
| `roadmap project sync [name]` | Merge the base branch into the project's branch. Needs no task in progress. |
| `roadmap project close [name]` | Close a finished project once its branch is merged: remove its worktree and branch, and stop it from running. Its data stays. |
| `roadmap project reopen <name>` | Reopen a closed project. |

Where `name` is optional, it defaults to the active project. Roadmap files are relative to the repository root, `ROADMAP.md` by default.

| Option | Command | What it does |
| --- | --- | --- |
| `--activate` | `new` | Make it the active project even if another one is active (needs the lock and a clean worktree). |
| `--worktree` / `--no-worktree` | `new` | Give the project its own worktree, or keep it in this checkout. Default: `worktreeByDefault`. |
| `--base <branch>` | `worktree` | Branch to start from. Default: the main checkout's current branch. |
| `--force` | `close` | Close even with pending tasks, uncommitted changes in the worktree (lost) or an unmerged branch (its last commit is recorded). |

## Environment variables

| Variable | What it does |
| --- | --- |
| `ROADMAP_RUNNER_DIR` | Use this data directory instead of `.roadmap-runner/` at the root of the repository. |
| `ROADMAP_PLAIN` | Print plain lines instead of the live terminal view, and leave the terminal title alone (also the case outside a terminal and in CI). |

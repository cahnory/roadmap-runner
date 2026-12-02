# roadmap-runner

Turn a roadmap into commits while you sleep.

`roadmap-runner` reads your repository's roadmap, plans it into small tasks, and has a coding agent (Claude Code or Codex) implement them one by one. Each task is checked with your own validation command (tests, lint, types) and committed only when it passes. You stay in charge: the runner never pushes, and it stops and asks when a task needs a decision.

## How it works

1. **Plan.** A planner agent reads your roadmap and returns a queue of small tasks, each with acceptance criteria, the files it touches and the roadmap sections it relies on.
2. **Implement.** Each task starts with the cheapest model that fits it. If that model fails or gives up, the task escalates to a more capable one.
3. **Validate.** The runner runs your validation command. On failure, the same agent gets the error output and tries again.
4. **Commit.** A passing task is committed with a clear message, and the next task starts. When the queue is empty, the runner plans again.

Optionally, a reviewer agent checks each task before its commit, each milestone when it closes, or the whole roadmap when it is done (see [Code reviews](#code-reviews)).

Along the way, it handles provider quotas (it waits for the reset or switches provider), asks you before an agent does something outside its allowed commands, and keeps track of what every task cost.

## Requirements

- Node.js 24 or later
- Git
- Claude Code and/or the Codex CLI, installed and signed in
- macOS or Linux (on Windows, use WSL)

## Installation

```sh
npm install --global roadmap-runner
# or
pnpm add --global roadmap-runner
```

This installs the `roadmap` command.

### Shell completion

`roadmap --completions <shell>` prints a completion script for `bash`, `zsh`, `fish`, `sh`, `powershell` or `pwsh`. Install it once:

```sh
# zsh: a folder in your fpath, listed in ~/.zshrc before compinit runs
mkdir -p ~/.zsh/completions
roadmap --completions zsh > ~/.zsh/completions/_roadmap
# in ~/.zshrc, before compinit: fpath=(~/.zsh/completions $fpath)

# bash, with the bash-completion package
mkdir -p ~/.local/share/bash-completion/completions
roadmap --completions bash > ~/.local/share/bash-completion/completions/roadmap

# fish
roadmap --completions fish > ~/.config/fish/completions/roadmap.fish
```

Open a new shell to use it. The script lists the commands and options of the version that wrote it: write it again after upgrading.

## Getting started

**1. Set up the runner in your repository.**

```sh
roadmap init
```

This creates `.roadmap-runner/` at the root of the repository, where the runner keeps its configuration, queue and logs, and keeps that folder out of your commits. It detects your validation command (your `check` or `test` script) and the agent CLIs you have installed, and creates a first project for `ROADMAP.md`. For another roadmap file, run `roadmap init docs/ROADMAP.api.md --project api`. It also asks whether each project should [work on a separate branch](#working-on-a-separate-branch); answer in advance with `--worktree` or `--no-worktree`. You can run `init` again at any time: it only adds what is missing.

**2. Write your roadmap.** If the file did not exist, `init` created it from a starter template. Clear headings, milestones and acceptance criteria give the best plans: the agents receive the sections a task refers to, not the whole file. The [`prepare-roadmap` skill](#agent-skills) helps you write or clean it up.

**3. Review `.roadmap-runner/config.json`.** At minimum, check:

- `validation`: the command that must pass before a commit, for example `[["npm", "run", "test"]]`. It runs before the commit, with `HEAD` still at the commit the task started from: when the full check gets slow, a script can check only what the task changed (`git diff HEAD` plus untracked files) and what depends on it.
- `profiles`: the models the runner may use, from cheapest to most capable.
- `maxTasksPerRun`: how many tasks one run may do before stopping.

The [configuration reference](docs/configuration.md) lists every setting.

**4. Check the setup before starting.**

```sh
roadmap doctor   # checks the CLIs, models and quotas
roadmap dry      # what would run, with which models
```

**5. Run it.**

```sh
roadmap run
```

Start from a clean working tree. The runner commits on the branch you are on.

## During a run

The terminal shows each task, the agent's latest steps, and its cost. Keyboard shortcuts:

| Key | Action |
| --- | --- |
| `s` | Stop once the current task is finished |
| `p` | Pause after the current task, until you press `p` again |
| `r` | Reload the configuration (and the runner's code) after the current task, then go on |
| `u` | Unattended: deny permission questions instead of waiting for you |
| `n` | Mute notifications and sounds |
| `a` | Keep the computer awake while the runner works |
| `d` | Show every agent step instead of the last few |
| `i` | Show progress, elapsed time and cost |
| `Ctrl-E` | Give up on the current model and move the task to the next one |
| `Ctrl-C` | Stop now (the task can be resumed later) |

You get a desktop notification when a task is committed and when the run ends.

From another terminal, without disturbing the run:

```sh
roadmap status   # the queue and what the agent is doing
roadmap watch    # follow the agent live
roadmap report   # what this run has done so far
```

## When the runner needs you

A run stops when a task cannot go on by itself. `roadmap status` tells you why, and one of these commands continues:

- **`roadmap resume`**: continue the task where it stopped (after a quota pause, a crash or Ctrl-C). If the task is blocked on a decision, give it with `--note "…"`; the agent follows your note.
- **`roadmap retry`**: start the task again from scratch. The work in progress is saved in a Git stash first.
- **`roadmap recover`**: you finished the task yourself. The runner validates and commits it.
- **`roadmap replan`**: drop the pending tasks and plan again from the roadmap, for example after you changed it.

When a task turns out to be wrongly scoped, the agent says so, and the runner asks the planner to split it or to plan the design work it needs first.

## Permissions

Agents can only run an allowed set of commands (package scripts, read-only Git, common file tools). When an agent needs something else, the runner asks you: allow it once, or allow a rule for the task, the run, the project or all projects. You can also have a small, cheap model review these requests first (`approvals.reviewers`): it allows the harmless ones and refuses anything that pushes, publishes, writes outside the repository or reads secrets.

These checks are safeguards, not a security sandbox. Use the runner on repositories and machines where you would let an agent work on its own.

## Projects

A project is a roadmap with its own queue, prompts and history. Use several when a repository has several roadmaps:

```sh
roadmap project new docs ROADMAP.docs.md
roadmap project list
roadmap project switch docs
```

A project can override any setting in `.roadmap-runner/projects/<name>/config.json`, and its prompts live in `.roadmap-runner/projects/<name>/prompts/`.

## Working on a separate branch

By default the runner works and commits in your checkout, so you shouldn't edit files there during a run. Give a project its own worktree and it works on a separate branch in a separate folder instead, and your checkout stays free:

```sh
roadmap project worktree          # for the active project
roadmap project new api ROADMAP.api.md --worktree
```

To make it the default for every new project in the repository, set `"worktreeByDefault": true` in `.roadmap-runner/config.json` (or start with `roadmap init --worktree`); `roadmap project new <name> --no-worktree` then keeps a project in your checkout.

The project then works in `<your-repo>.worktrees/<project>` on the branch `roadmap/<project>`. Its dependencies are installed there first (your package manager's locked install, or the commands in `worktreeSetup`).

- **Deliver** the work when you choose: push `roadmap/<project>` and open a pull request, or merge it yourself. The runner never pushes.
- **Bring your own changes in** (commits, roadmap edits) with `roadmap project sync`: it merges your base branch into the project's branch between tasks. If the merge conflicts, it is undone and the files are listed, so you can merge by hand.
- Each project can have its own worktree, so several roadmaps progress on separate branches.
- **Close the project** when it is finished and its branch merged: `roadmap project close` checks that the branch is merged into its base (fetching the base's upstream first, so a pull request merged on the server counts, squash merges included), then removes the worktree and the branch, and stops the project from running. Its data in `.roadmap-runner/projects/<name>/` stays, for its history and stats; `roadmap project reopen` undoes the closure.
- **Version your roadmap** if you can: it then travels with the project's branch, and its updates have a history. It can also stay out of Git: if Git ignores it (for example through `.git/info/exclude`), it stays in your checkout: the runner copies it into the worktree for each agent session and copies the agent's updates back. If you edited it in the meantime, your version is kept and the agent's is saved beside it. A tracked roadmap is simply part of the project's branch.

## Keeping the roadmap readable

Agents tick a milestone's checkboxes and add a short status note under them. The runner keeps the rest in step:

- **Status.** After each task, the runner updates the `Status` column of the milestone table (✅ Done when every checkbox of the milestone is ticked, 🟡 In progress once one is ticked or one of its tasks is done, Pending otherwise) and, in a Mermaid diagram that defines `classDef done` and `classDef active`, the `class … done` and `class … active` lines. It only updates what your roadmap already has; a cell holding your own value (for example "Deferred") is left alone. Set `statusLabels` to use other words, or `"statusSync": false` to turn it off.
- **Compaction.** Every task of a milestone receives its section verbatim, so the notes that pile up there cost on every later task. When a milestone closes, or its section grows past `compactionThresholdChars` (default: 40% of `maxExcerptChars`), a short session rewrites the section shorter: status notes condensed, details left to the records they link to. The runner keeps the rewrite only if every heading, checklist line, bold-label line (`**Acceptance:**`…), link and task ID is still there and validation passes, then commits it on its own (`roadmap: …`), easy to review or revert.

Compaction is automatic (`"compaction": "auto"`) when Git tracks your roadmaps. A roadmap that Git ignores has no history to undo a bad rewrite, so the runner then only suggests `roadmap compact <milestone>` (`"manual"`); `"off"` disables it. `roadmap compact --list` shows each section's size, and `roadmap compact [milestone]` compacts on demand. Compaction sessions use `compactionProfiles` (default: your planner profiles).

## Code reviews

Validation proves that the code builds and the tests pass, not that a task did what it was asked. Reviews add a reviewer agent that reads the changes and returns blocking findings (an acceptance criterion not met, a bug, tests weakened, changes outside the scope) and notes (everything else). They work at three levels; `roadmap init` turns on the milestone and roadmap levels, and a configuration without `review` has them all off:

- **`task`**: after a task passes validation, before its commit. By default, the implementer gets the blocking findings and fixes them, like a validation failure.
- **`milestone`**: after the task that closes a milestone (every checkbox ticked) is committed. The reviewer sees the milestone's section, its tasks and their combined changes. By default, the planner turns blocking findings into tasks of that milestone.
- **`roadmap`**: when the planner finds nothing left and every milestone is done, before the run ends. The reviewer sees the roadmap and all the changes not reviewed yet. By default, the findings become tasks, and the run goes on with them.

```jsonc
"review": {
  "profiles": ["sol-high", "claude-opus"],  // reviewers, in fallback order (default: plannerProfiles)
  "maxRounds": 1,
  "task": false,
  "milestone": true,
  "roadmap": { "prompt": "Use the code-review skill.", "profiles": ["claude-opus"] }
}
```

The top-level settings are defaults that every level inherits. Each level is `false` (or absent) to turn it off, `true` to use the defaults, or an object to override some of them. `"review": false` turns them all off, and a project's `config.json` can override the whole block.

- **`profiles`**: a reviewer on another provider than the implementer finds more than one that reviews its own kind of work.
- **`prompt`**: a prompt file (a name ending in `.md`, looked up in the project's `prompts/` folder, then the project folder, then the repository) or inline text. It replaces the built-in prompt of the level, a checklist kept in the package's [`templates/reviews/`](templates/reviews/) (`task.md`, `milestone.md`, `roadmap.md`): copy one into your project's `prompts/` folder to start your own. Whatever the prompt, the runner adds its own rules (read only, what counts as blocking, the answer format) and the input: the diff, the task or milestone, the roadmap. To use a skill your agent has, such as Claude Code's `/code-review`, name it in the prompt; skills are available to review sessions.
- **`onFindings`**: what happens with blocking findings. `fix` (task reviews only): the implementer fixes them before the commit; the round counts as an attempt, so a model that cannot fix them escalates. `tasks`: the planner turns them into tasks (it may decline a finding that needs your decision, and says so). `note`: recorded only. `block`: the run stops; for a task, fix it and run `roadmap recover`, or give your decision with `roadmap resume --note`.
- **`maxRounds`** (default 1): how many rounds of fixes a review may ask for. After that, blocking findings of the same task, milestone or roadmap are recorded as notes, so a reviewer and an implementer that disagree cannot loop.

Reviewers only read: they cannot edit files, their shell is limited to read-only Git and search, and the runner stops if the worktree changed during a review. A review that fails (error, quota, invalid answer) is skipped with a warning and the run goes on. `roadmap report` lists each review of the run with its findings (they are kept in `state/reviews.json`), `roadmap stats` shows their cost as `audit` sessions, and `roadmap dry` shows the effective settings of each level.

## Costs

The runner starts each task with the cheapest suitable model and escalates only when needed. `roadmap stats` shows tokens, cost and duration by model and by task (for the active project, a named one, or `--all`), so you can spot expensive tasks and tune the model descriptions the planner chooses from.

When a provider's quota is reached, the runner moves to the other provider or waits for the reset (up to `quotaPolicy.maxWaitHours`). It never buys extra usage; turn off overage billing on your provider accounts yourself.

## Agent skills

The package ships skills for your coding agent (Claude Code, Codex and others that read agent skills):

- **`prepare-roadmap`**: writes, restructures or reviews a roadmap so the runner plans it well: self-contained milestones, verifiable acceptance criteria, explicit open questions.
- **`tune-runner`**: fits the configuration to your repository (full validation command, commit convention, context sections, models, permissions), and tunes it later from `roadmap stats`.
- **`unblock-task`**: when a run stops, finds out why from the runner's logs and your working tree, explains it, and drafts the command to continue (`resume --note`, `retry` or `recover`).
- **`write-adr`**: settles an open design question in a decision record precise enough for the agents to implement without guessing.
- **`deliver-milestone`**: reviews what the runner committed (starting from the runner's own review findings, if reviews are on), checks docs and roadmap status, writes changesets or release notes, and drafts the pull request.

With pnpm 12.11 or later, approve them once after installing and pnpm links them into your agents' skill folders:

```sh
pnpm add --global roadmap-runner
pnpm approve --global
```

With another package manager, copy the folders from the package's `skills/` directory into your agent's skill folder (for example `~/.claude/skills/`).

## Commands

| Command | What it does |
| --- | --- |
| `roadmap init` | Set up the runner in this repository |
| `roadmap run` | Run the queue, planning when it is empty |
| `roadmap resume` / `retry` / `recover` | Continue, restart or close the unresolved task |
| `roadmap replan` | Drop pending tasks and plan again |
| `roadmap reload` | Like `r`, from another terminal |
| `roadmap status` / `watch` / `report` | Follow a run |
| `roadmap dry` | Preview the queue, model ladders and commit messages |
| `roadmap compact` | Condense a milestone's roadmap section (`--list` shows sizes) |
| `roadmap doctor` | Check the setup |
| `roadmap stats [project] [--all]` | Tokens, cost and duration |
| `roadmap project …` | `new`, `list`, `current`, `switch`, `rename`, `import`, `worktree`, `sync`, `close`, `reopen` |

[docs/commands.md](docs/commands.md) details every command and option, and `roadmap <command> --help` prints them from your installed version. For shell completion, see [above](#shell-completion).

## Configuration

Every setting of `.roadmap-runner/config.json`, with its default, is in [docs/configuration.md](docs/configuration.md).

## Contributing

```sh
git clone https://github.com/cahnory/roadmap-runner.git
cd roadmap-runner
pnpm install
pnpm add --global link:$PWD
```

The `roadmap` command then runs your checkout's TypeScript sources directly, with no build step: an edit takes effect at the next command, or with `r` in a running run. `pnpm check` type checks, and `pnpm build` compiles the published version.

## License

[MIT](LICENSE)

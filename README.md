# roadmap-runner

Plans tasks from a roadmap, has a coding agent (Claude Code or Codex) implement each one with the cheapest suitable model, validates and commits it. Needs Node 24+, Git, and the Codex CLI and/or Claude Code. macOS or Linux for runs (WSL on Windows).

## Setup

Install the `roadmap` command globally (`pnpm add -g roadmap-runner`), then give the repository a data directory, `.roadmap-runner/` at its root, holding `config.json` (start from `config.example.json` in the package) and, once created, `projects/`, `state/` and `permissions.json`. Keep it untracked: `printf '\n/.roadmap-runner/\n' >> .git/info/exclude`. Run `roadmap` from anywhere in the repository: the data directory is found at the root of the main worktree (through `git rev-parse --git-common-dir`); `ROADMAP_RUNNER_DIR` overrides it. Never run concurrent agents on one worktree. Inspect any stale lock before removing it.

## Development

Clone this repository, `pnpm install`, then `pnpm link --global`: the `roadmap` command then runs this checkout's TypeScript sources directly (Node type stripping, no build), so an edit takes effect at the next command, or at once in a running run with reload (`r`). `bin/roadmap.js` runs `src/main.ts` when it exists, else `dist/main.js`: the published package ships the compiled build only, because Node does not strip types under `node_modules`. `pnpm check` type checks; `pnpm build` compiles to `dist/` (also run by `prepack`).

Code: `src/` (entry `main.ts`), `schemas/` (agent output schemas), `templates/prompts/` (prompts copied into new projects). Paths are in `src/paths.ts`: `PACKAGE_DIR` for the package's own files, `DATA_DIR` and `REPO_ROOT` for the repository.

## Source layout

- `main.ts`: entry point, command dispatch, global lock, end-of-run notification
- `commands/`: `run.ts` (run loop, resume/retry/recover, replan), `projects.ts` (project commands), `inspect.ts` (doctor, dry-run)
- `execute.ts`: one task through its escalation ladder, validation, commit
- `planning.ts`: planner calls, plan checks, rescoping
- `agent.ts`: one logged and accounted agent session; fallback across providers on quota errors
- `prompts.ts`, `roadmap.ts`, `commits.ts`: prompt and schema construction, roadmap excerpts, commit messages
- `profiles.ts`, `quotas.ts`: tiers and escalation ladder, quota cooldowns and Codex preflight
- `queue.ts`, `config.ts`, `validation.ts`, `git.ts`: queue I/O and checks, config checks, validation commands, git helpers
- `reload.ts`: reload (`r`, `roadmap reload`): preflight with `roadmap dry`, then execve into a new `roadmap run`
- `awake.ts`: keep awake (`a`): caffeinate or systemd-inhibit, watching the runner's pid
- `quota-wait.ts`: waiting for a quota reset, then resuming the task or planning again
- `monitor.ts`, `usage.ts`, `notify.ts`: status/watch, usage.jsonl and stats, desktop notifications (macOS, Linux)
- `providers/`: CLI arguments (`argv.ts`), process supervision (`spawn.ts`), session result parsing (`invoke.ts`, `results.ts`), Codex rate-limit probe, event one-liners (`events.ts`)
- `project.ts`, `projects.ts`, `paths.ts`, `types.ts`: loaded project and merged config, project registry, paths, shared types

## Importing a legacy runner folder (copy, not move)

From the repository, with the old runner stopped:

```
roadmap project import codegen .roadmap-runner ROADMAP.codegen.md
roadmap project import sqlite .roadmap-runner/saves/sqlite ROADMAP.md
roadmap project switch codegen
roadmap dry
```

Change the names/roadmaps to match your actual projects. Imports copy prompts, seed queue and state including logs and history; original copies remain. Imported prompts are preserved verbatim: review them to remove obsolete hardcoded model routing or roadmap paths, and remove any instruction to read whole roadmaps in implement.md (it defeats roadmap excerpts, see Token economy). The runner appends current profile catalog and roadmap paths. First import can preserve a dirty interrupted task if HEAD matches its baseCommit; then resume/recover before switching. Old task.profile is supported; new tasks use ordered task.profiles. Old attempts may not have full per-profile history. Do not import a legacy folder with a stale lock until you have checked no agent is active.

## Projects

```
roadmap project new vscode ROADMAP.md
roadmap project list
roadmap project current
roadmap project switch sqlite
roadmap project rename sqlite sqlite-dialect
```

New projects use templates/prompts. `roadmap project new` makes the new project active only when no project is active yet, or with `--activate` (which takes the global lock and needs a clean worktree, like switch); otherwise it only creates `projects/<name>`, without the lock, so it can run while a run is in progress. The live queue is `projects/<name>/state/queue.json`, written by the runner. An optional `projects/<name>/queue.json` seeds a new project with hand-written tasks: it is read only while no live queue exists, and a missing seed means an empty queue (the first run plans). roadmap project new no longer creates it. Project config.json overrides global keys (shallow, arrays/maps replaced as whole). Roadmaps default to ROADMAP.md. Active project persists in active-project.json. Global state/quotas.json caches quota cooldowns. A global lock prevents concurrent runner operations. All projects share HEAD and worktree; switch refuses dirty/staged project changes. If HEAD changes since an interruption, recovery refuses rather than guessing.

## Providers

Keep your existing config.json, adding entries from config.example.json as desired. Missing provider means codex (backward compatible). Set plannerProfiles to an ordered list, or retain legacy planner. Each profile may set tier (relative cost/capability within its provider, 1 = cheapest; default: config order within the provider) and maxBudgetUsd (Claude only, --max-budget-usd). Profile catalog and planner schema are generated per run; no manual enum edits. For new tasks planner chooses one preferred profile per provider, in preference order. Escalation ladder: first preferred profile, then the higher tiers of the same provider in tier order, then the next preferred profile and its higher tiers. Unavailable (quota) profiles are skipped, so a quota on one provider falls through to the other. Check ladders with roadmap dry. Old tasks with single profile use first configured profile of other providers as fallback. Inspect imported queue if that is not appropriate.

Codex preflight uses app-server account/rateLimits/read (no model call), checking default codex bucket or explicit profile.quotaBucket. Unknown preflight results do not prevent execution. Claude quota detection is reactive, via rate_limit_event and error messages. Unknown reset uses configurable cooldown (30 min default). Quotas shared by provider and optional quotaBucket; set explicit bucket only if known. When no eligible profile is available, the run waits for the first reset (plus one minute), then resumes the task (work and attempt counters kept, like `resume`) or plans again: a spinner shows the reset time and a notification announces the wait; `s` or Ctrl-C ends the run there (the task stays interrupted, for `resume`) and `r` reloads (the reloaded run resumes the task). `resume` waits the same way. With an unknown reset, the wait is the cooldown and the retry may hit the quota again. `quotaPolicy.maxWaitHours` (default 12) caps the total wait of a process, beyond which the run ends as before; `quotaPolicy.wait: false` ends the run at once (rerun/resume after reset). No paid reset calls, no automatic top-ups; billing/overage settings must be disabled on provider accounts yourself. CLI authentication and environment are your responsibility. Rate-limit errors are classified heuristically when structured data is absent; not every auth/network error triggers fallback. Session resume is used only to fix a validation failure with the same profile (see Token economy); escalation, cross-provider fallback and roadmap resume use fresh sessions, shared worktree and optional checkpoint. Checkpoints are agent-written best effort, not guaranteed on abrupt shutdown. Claude planning uses read-only tools; implementation uses acceptEdits, not bypassPermissions, with shell allow rules from providers.claude.allowedTools (default: pnpm, node, npx, tsc, read-only git, cd, standard text and file tools such as cat, rg, grep, sed, awk, find, sort, head, tail, diff, jq, plus echo, ps, time, mkdir, curl, and read-only inspection: md5, shasum, tar -t, uname, sw_vers, pgrep, npm view, git check-ignore; no rm, xargs or python). Claude's own guards still refuse commands with variables, $(...), loops or obfuscated quoting, so the prompt asks for simple commands and Edit/Write for file changes. Temporary files go to <os tmpdir>/roadmap-runner/<project>, granted with --add-dir. Claude runs with providers.claude.extraArgs (default: --strict-mcp-config --disable-slash-commands --exclude-dynamic-system-prompt-sections), so user MCP servers and skills are not loaded; override the list to restore them. Git checks are safeguards, not a security sandbox for Claude.

## Commands

`roadmap --help` lists the commands; `roadmap <command> --help` details one (flags, examples). Unknown commands and flags are errors with a suggestion, never ignored. `--completions zsh` prints a shell completion script.

In a terminal, the runner asks instead of failing: `resume` on a blocked task asks for your decision (the `--note`), `retry` confirms before stashing work in progress, `recover` confirms that the task is complete, and `project switch` without a name offers the projects. Outside a terminal (scripts, CI), pass `--note`, `--allow` and `--yes` (`-y`) explicitly. See Permissions for approvals while an agent runs.

Commands: run, dry (dry-run), doctor, stats, status, watch, report, resume, retry, recover, replan, reload, project (list, current, new, import, switch, rename). Resume keeps working files and attempt counters; retry stashes dirty project files and resets task; recover requires operator confirmation that work is complete, then validates and commits. Replan backs up active queue, retains done tasks and drops pending tasks; next run plans again. No soft replan. A blocked task must be explicitly resolved/retried. Never manually reset HEAD or discard unfinished files. If commit fails after staging, inspect and unstage before recover. Review config.validation and project overrides. No push. A run executes runnable pending tasks and calls the planner whenever none is left, at most `maxPlansPerRun` times (default 1); it stops at `maxTasksPerRun` tasks, when the planner returns no task, or after the last allowed plan's tasks are done.

## Decision tree

`roadmap run` (and resume/retry/recover/replan):

```mermaid
flowchart TD
  start(["roadmap command"]) --> checks{"Several unresolved tasks<br/>or staged files?"}
  checks -- yes --> err1[/"Error: inspect queue / unstage"/]
  checks -- no --> mode{"Mode?"}

  mode -- replan --> rp{"Unresolved task<br/>or dirty worktree?"}
  rp -- yes --> err2[/"Error: resolve active work"/]
  rp -- no --> rpdo["Back up queue, keep done tasks,<br/>drop the rest"] --> fin(["End"])

  mode -- "resume / retry / recover" --> unres{"Unresolved task?"}
  unres -- no --> err3[/"Error: nothing to recover"/]
  unres -- yes --> rmode{"Which?"}
  rmode -- retry --> retry["Stash WIP (confirm), grant permissions,<br/>reset task to pending (+ --note)"] --> fin
  rmode -- recover --> rec["Confirm complete → validate"]
  rec --> recok{"Passes?"}
  recok -- yes --> commit["Commit, task done"] --> fin
  recok -- no --> err4[/"Error: validation failed"/]
  rmode -- resume --> res["Grant permissions, take --note<br/>(asked in a terminal if blocked)"]
  res --> stillblocked{"Still blocked?"}
  stillblocked -- yes --> err5[/"Error: needs --note or retry"/]
  stillblocked -- no --> task[["Execute task<br/>(resuming)"]] --> fin

  mode -- run --> runpre{"Unresolved task<br/>or dirty worktree?"}
  runpre -- yes --> err6[/"Error: resume / retry / recover,<br/>or commit / stash first"/]
  runpre -- no --> loop{"Fewer than maxTasksPerRun<br/>tasks executed?"}
  loop -- no --> fin
  loop -- yes --> ctl{"Pause / stop key?"}
  ctl -- "p" --> wait["Wait until p again"] --> ctl
  ctl -- "s" --> fin
  ctl -- none --> next{"Runnable pending task<br/>(dependencies done)?"}
  next -- yes --> task2[["Execute task"]] --> loop
  next -- no --> pend{"Pending tasks left?"}
  pend -- yes --> err7[/"Error: unresolved dependencies"/]
  pend -- no --> plans{"Fewer than maxPlansPerRun<br/>plans so far?"}
  plans -- no --> fin
  plans -- yes --> plan["Planner (first available<br/>plannerProfiles)"]
  plan --> got{"Tasks returned?"}
  got -- no --> fin
  got -- yes --> append["Append to queue"] --> loop
```

Executing one task:

```mermaid
flowchart TD
  t0(["Execute task"]) --> ladder["Escalation ladder<br/>(resume: interrupted profile first)"]
  ladder --> prof{"Next profile?"}
  prof -- none left --> exh{"Skipped any<br/>for quota?"}
  exh -- yes --> intr[/"interrupted: resume after quota reset"/]
  exh -- no --> blk[/"blocked: escalation exhausted<br/>(names withheld last-resort profiles)"/]
  prof -- "yes" --> avail{"Attempts left and<br/>quota available?"}
  avail -- no --> prof
  avail -- yes --> sess["Agent session<br/>(resumes previous session<br/>after a validation failure)"]
  sess --> err{"Session error?"}
  err -- "quota" --> mark["Mark unavailable"] --> prof
  err -- "key e" --> prof
  err -- other --> intr2[/"interrupted: roadmap resume"/]
  err -- no --> status{"Result status?"}
  status -- blocked --> blk2[/"blocked: roadmap resume --note"/]
  status -- escalate --> prof
  status -- done --> val{"Validation passes?"}
  val -- yes --> ok(["Commit, task done"])
  val -- no --> fix["Keep failure tail (pendingFix),<br/>count attempt"] --> avail
  status -- rescope --> rs{"onRescope = replan<br/>and depth below maxRescopeDepth?"}
  rs -- no --> blk3[/"stopped: decide with<br/>resume --note / retry / recover"/]
  rs -- yes --> stash["Stash WIP, ask planner<br/>with findings"]
  stash --> repl{"Replacement tasks?"}
  repl -- no --> blk4[/"Restore WIP, blocked:<br/>planner needs a decision"/]
  repl -- yes --> replaced(["Task replaced; dependents<br/>now depend on replacements"])
```

Provider references: https://learn.chatgpt.com/docs/app-server and https://code.claude.com/docs/en/cli-reference . Live integration depends on installed CLI versions and permissions.

## Permissions

Claude implementation sessions run under an allow list (see Providers). Two mechanisms handle an action outside it; Codex has neither (its sandbox has no approval hook in headless runs).

- Live approval, in a terminal: the runner gives Claude an approval tool (`--permission-prompt-tool`, a small MCP server talking to the runner over a Unix socket). When an action needs approval, you get a notification and a choice: allow once; allow a narrow rule (such as `Bash(curl *)`, shown with the question) for this task, this run, this project or every project; deny; or deny with a message to the agent. A granted rule is reused without asking. Task grants are stored on the task (`extraAllowedTools`, cleared when it is done), run grants last until the runner exits, project grants are saved in `projects/<name>/permissions.json` and runner-wide grants in `permissions.json` (`{"allowedTools": [...]}`, editable by hand). Without an answer within `approvals.timeoutSeconds` (default 120) the action is denied and the agent continues or reports `blocked`; any key stops the countdown. Agent output is held while the question is on screen. Disable with `"approvals": { "prompt": false }`. Outside a terminal there is no approval tool and refusals are immediate, as before.
- After the session: refusals are recorded on the task (`permissionDenials`), shown by `status` and in the blocked message. `roadmap resume` (or `retry`) offers them in a terminal: pick suggested rules, add your own and choose the scope (task, run, project, every project); `--allow "<rule>"` (repeatable) grants rules to the task in scripts. Granted rules are stored by scope as above, added to `--allowedTools` for the next sessions, mentioned to the agent in `operatorNote`, and unblock a task blocked by refusals. `status` lists the saved project and runner grants.

- Reviewer agents (`approvals.reviewers`, profile names in fallback order, e.g. `["claude-haiku", "sol-light"]`; absent or empty disables them): before you are asked, a short tool-less session applies a fixed policy and answers allow, deny or ask, with a reason. Allowed: reads, read-only network requests, writes inside the repository or the scratch directory, project tooling, read-only Git, system inspection. Denied: Git history or remote changes, publishing, global installs, writes outside the repository and scratch directory, uploads, secrets, obfuscated commands. When the reviewer answers ask, it names the fact that would settle it, and a second pass of the same profiles (`investigate`, read-only Read/Grep/Glob in the repository and the scratch directory, at most 8 turns) checks that fact, e.g. the install prefix in a build's CMakeCache.txt, and answers again (🔎); `"investigate": false` skips it. The reviewer sees the session's last shell commands and earlier setup commands (cmake -D, --prefix, configure, export), with paths shortened to $REPO and $SCRATCH. What is still asked after that: you get the question with the reviewer's reason in a terminal; outside a terminal (or with `"prompt": false`) it is denied. Each verdict appears in the session's live steps (🤖), is cached for identical actions in the session, and is logged as a `review` (or `investigate`) session in usage.jsonl (`stats` shows its cost). Reviewers fall back to the next profile on quota errors, like planners. With reviewers configured, approvals also run outside a terminal.

Prefer narrow rules (`Bash(curl -sL https://cdn.mysql.com/*)` over `Bash(curl *)`); `Bash(env *)` would allow any command.

## Token economy

- Planner tasks carry `acceptance`, `files` and `roadmapRefs` (file + heading). The implementer receives the referenced sections verbatim (`roadmapExcerpts`, capped by `maxExcerptChars`, default 24000) and is told not to read whole roadmaps. Add sections every task must see with project config `contextSections`, e.g. `[{"file":"ROADMAP.codegen.md","section":"Architectural invariants"}]`. Heading match is exact, then substring (`GEN-12` matches `GEN-12 — Effect SQL model generator`). Unresolved refs are reported after planning and by roadmap doctor (context sections).
- Implementation payload is compact: task fields, excerpts, checkpoint path, findings. Prompt order is template, fixed runner rules, then JSON input, to keep the prefix stable.
- The implementer is asked to batch independent tool calls in one turn and not to re-read files: each turn re-sends the whole context as cache reads, which is the largest cost item in practice.
- Validation output goes to `state/<stamp>-validation-<n>.log`. On failure its tail (`validationTailLines`, default 150; `validationTailChars`, default 12000) is handed to the next attempt.
- `maxAttemptsPerProfile` 2: after a validation failure the same profile resumes its previous session (`codex exec resume`, `claude --resume`) with just the failure tail, instead of re-exploring. A failed resume falls back to a fresh session. `escalate` skips the remaining attempts and moves to the next profile.
- The implementer gets the validation commands but does not run them in full: it runs targeted, concise checks (changed packages and files, formatter on changed files), and the runner's validation covers the rest; on failure, the same session resumes with the output tail. Validate with the repository's complete check (here `pnpm check`: format, lint, tests, types), not only the tests.
- Prompts (templates and projects) ask for documentation and roadmap updates as short as the facts allow: one or two sentences of status per task in the roadmap, details in a linked record. Long roadmap sections are re-sent to every task as excerpts.
- Every agent call and validation is appended to `state/usage.jsonl` (normalized tokens: input including cache, cached, cache writes, output, Claude cost and turns, duration, outcome). `roadmap stats` aggregates them by profile and lists the most expensive tasks. Use it to tune tiers and descriptions.
- Run artifacts (`<stamp>-*` in state) are pruned to the last `keepLogs` (default 60) at each run; usage.jsonl and queue backups are kept.

## Monitoring

In a terminal, roadmap run draws a clack rail: one block per task (ladder as colored profile chips), each agent session showing its last steps live and collapsing to one line when it ends (outcome, steps, duration, cost; the steps stay visible on failure), and a spinner with elapsed time during validation. A footer pinned to the last line lists keyboard shortcuts. Toggles show a clack checkbox (◻ off, ◼ on), and pressing the key again reverts them: `s` stop once the current task (or plan) is finished; `p` pause there until `p` is pressed again; `r` reload, see below; `u` unattended, permission questions are denied at once (reviewers still decide); `n` mute notifications and sounds; `d` keep every agent step on screen instead of the last few; `a` keep the machine awake while the runner runs (macOS: `caffeinate -i -s -w <pid>`, which needs AC power for system sleep and does not stop a closed lid from sleeping; Linux: `systemd-inhibit` on idle and sleep; elsewhere unavailable), the helper ending with the runner even if it is killed. Immediate actions follow the separator: `i` prints progress, elapsed time and cost of the run; `e` (red: irreversible, press twice within 3 s) stops the current implementation session and moves the task to the next profile, keeping its work; Ctrl-C stops at once (the task becomes interrupted, for `resume`). `s` and `p` only appear for `run`, `r` for `run` and `resume`. Other typed keys are ignored, so they cannot garble the display. Reload (`r`): once the current task (or plan) is finished, the runner replaces itself (same PID and terminal) with a fresh `roadmap run` that reads the edited sources and config.json: edit the runner or raise `maxTasksPerRun` before leaving it overnight, press `r`, and it continues with the new code and limits. It reloads whenever the run ends without error, also when it reached `maxTasksPerRun`, the last allowed plan or a planner with nothing left (the new run plans once more), and after `resume`, which then continues as `run`. From another terminal (tmux, ssh), `roadmap reload` does the same as `r` and `roadmap reload --cancel` withdraws it (picked up within 2 s by a run or resume). It does not reload after an error (blocked task, exhausted quota). The new run counts `maxTasksPerRun` and `maxPlansPerRun` from zero; `u`, `n`, `d` and `a` (the same keep-awake helper), `--allow-last-resort` and the run's start (`report`, `i`) carry over. `r` and `s` exclude each other; `r` during a pause reloads at once. Before replacing itself it runs `roadmap dry` on the new code and config: if that fails, the reload is cancelled with a warning and a notification, and the run goes on with what it has. Outside a terminal, or with ROADMAP_PLAIN=1, it prints plain lines instead (every step, a heartbeat every minute without output, validation durations), so a redirected log stays readable. From another terminal, without taking the lock: `roadmap status` shows the queue, quota cooldowns, the last steps of the latest session and the task checkpoint; `roadmap watch` does the same, then follows the running session until the runner stops. `roadmap report` (also lock-free) shows what the current run did: tasks done (commit, profiles, duration, cost), tasks added by the planner or by rescoping, replaced tasks, the task in progress, the remaining tasks with what they wait on, and sessions by profile; then a short summary, printed last so it is what the terminal shows. `--short` prints only the summary (`roadmap report --short`). Without an active run it reports the last recorded one: each run/resume/retry/recover/replan writes `state/run.json` (start, command, starting statuses, end and error). A run started before this file existed is inferred from the lock and the planner results. A timeout or Ctrl-C stops the agent's whole process group. Claude runs with background tasks and cron disabled (CLAUDE_CODE_DISABLE_BACKGROUND_TASKS, CLAUDE_CODE_DISABLE_CRON) and implementation tools limited to providers.claude.tools (default Bash,Read,Edit,Write,Glob,Grep); extra variables go in providers.<name>.env.

Notifications: a notification with a sound (macOS: Funk) when a task is committed, and one (macOS: Glass) when roadmap run/resume/retry/recover/replan ends (progress on success, the error otherwise). With terminal-notifier installed (`brew install terminal-notifier`), clicking a notification focuses the app running the runner (macOS __CFBundleIdentifier, e.g. VS Code for its terminal); set `"notificationApp": "<bundle id>"` to choose it, or `false` for a click that does nothing. Without it, notifications come from osascript and a click opens Script Editor (allow it in System Settings > Notifications). Override sounds with config `"sounds": {"step": "Pop", "run": "Hero"}` (platform names: /System/Library/Sounds on macOS, freedesktop sound theme ids on Linux) or `"sounds": false`; `"notifications": false` keeps sounds only. On Linux, notifications go through notify-send and sounds through canberra-gtk-play or paplay (defaults `complete` and `message-new-instant`); a missing tool is skipped. Other platforms get none. Runs (run/resume/retry/recover/replan) need macOS or Linux: on Windows, use WSL.

## Commit messages

The implementer returns `commitMessage` (added to the implement schema at runtime) following `commitConvention` (default: `<scope>: <Summary>`, lowercase package/area scope, imperative capitalized summary, no task ID, at most 72 characters; `roadmap` only for roadmap-only changes). The runner checks it against `commitPattern` (default `^[a-z][a-z0-9./-]*: [A-Z][^:]*$`, no trailing period) and otherwise falls back to `<commitScope or project name>: <task title>`, truncated at a word boundary. roadmap dry lists the commit subject of every done task (✓/✖ against the convention) and the fallback for pending ones. roadmap dry, roadmap stats and roadmap doctor no longer take the lock, so they work during a run.

## Rescoping and last resort

Implementers return `rescope` (instead of `escalate`) when a task cannot be done as specified: substantial changes outside its scope, a missing prerequisite, or a design decision the roadmap or an ADR has not made. They decide before editing when they can; a problem found after editing is reported without reverting. The runner then stops escalating. With `onRescope: "replan"` (default), it stashes any work in progress (`roadmap rescope: <id>`) and sends the findings and the stash reference to the planner, which returns replacement tasks (prerequisites, design tasks, implementation). The original task becomes `replaced`, and tasks that depended on it now depend on all replacements. The stash is kept and recorded as `rescopeStash` on the replaced task. The planner can also return no task, with the decision it needs; the work is then restored to the worktree and the task is blocked for you. Record your decision with `roadmap resume --note "<decision>"`: it unblocks the task, keeps the work and passes the note to the next attempt as `operatorNote`, which overrides the task instructions. `roadmap retry --note` restarts from scratch with the note. `onRescope: "stop"` always blocks. `maxRescopeDepth` (default 2) limits successive rescoping. The planner is also asked to check the dependency closure before listing `files`, and to plan a design task before any implementation that needs an undecided design choice.

Profiles with `lastResort: true` (claude-fable) are never offered to the planner and are skipped by escalation unless `allowLastResort: true` or `--allow-last-resort` is passed (e.g. `roadmap resume --allow-last-resort`). The "Escalation exhausted" error names the skipped profiles.

Profiles with `escalationOnly: true` (claude-sonnet-high) are also hidden from the planner but stay in the ladder: a task planned on claude-sonnet escalates to claude-sonnet-high, then claude-opus.

roadmap stats prints a totals line (sessions, tokens, Claude cost, completed tasks, cost and uncached input per completed task, planning included), a cost column per task, and validation durations.

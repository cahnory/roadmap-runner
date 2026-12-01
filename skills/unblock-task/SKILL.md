---
name: unblock-task
description: Help the user continue after a roadmap-runner run stopped on a task (blocked, interrupted, rescoped, escalation exhausted, validation failing, permission refused). Use when the user says the runner stopped or is stuck, asks what `roadmap status` means, or needs to choose between `roadmap resume --note`, `retry` and `recover`.
---

# Unblock a roadmap-runner task

A run stops when a task cannot go on by itself. Your job: find out why from the evidence the runner keeps, explain it in a few sentences, and propose the exact command to continue. The user decides; do not run `resume`, `retry` or `recover` yourself unless they ask, because those start agents or commit.

## Where the evidence is

Everything is under `.roadmap-runner/` at the repository root (the active project is named in `active-project.json`):

- `roadmap status` (safe to run at any time): the queue, quota cooldowns, the last steps of the latest session, the task's checkpoint and any refused permissions.
- `projects/<project>/state/queue.json`: the task (`status`, `instructions`, `acceptance`, `files`, `roadmapRefs`, `findings`, `interruption`, `pendingFix`, `permissionDenials`, `operatorNote`, `rescopeStash`, `replacedBy`, `baseCommit`).
- `projects/<project>/state/checkpoints/<task id>.md`: the agent's handoff note.
- `projects/<project>/state/<stamp>-implement-<profile>.result.json` and `.jsonl`: the session's result and its steps; `<stamp>-validation-<n>.log`: full validation output.
- The worktree itself: `git status`, `git diff`, untracked files. Unfinished work stays there; never discard it.

## Read the situation

| What you see | Meaning | Usual way on |
| --- | --- | --- |
| `interrupted`, quota or timeout or crash in `interruption` | Nothing is wrong with the task | `roadmap resume` (after the quota reset if needed) |
| `blocked`, with refused permissions | The agent needed a command outside its allow list | `roadmap resume`: it offers the refused rules; grant the narrowest one, or `--allow "<rule>"` |
| `blocked`, agent reported an external blocker or a needed decision | A human decision is missing | Decide, then `roadmap resume --note "<decision>"` |
| `blocked` after a rescope, planner returned no task | The planner needs a decision to split the task | Same: `resume --note`, or `retry --note` to restart clean |
| "Escalation exhausted" | Every allowed model failed | Look at the last validation log and findings: fix the instructions with `--note`, allow the last-resort model (`--allow-last-resort`), or finish it yourself and `recover` |
| Validation failing on something outside the task | The repository or the check is broken | Fix it outside the runner (commit it), then `resume` |
| Work looks complete in the worktree | The agent stopped before reporting | Verify, then `roadmap recover` (it validates, then commits) |
| Work is wrong or tangled | Start over | `roadmap retry` (the work is saved in a stash first) |

## Procedure

1. Run `roadmap status`, then read the task in `queue.json`, its checkpoint, the latest result and validation log, and the worktree diff.
2. Explain in plain words: what the task was, how far it got, and the actual cause, quoting the decisive line (error, refusal, finding).
3. When a decision is needed, lay out the options with their consequences and recommend one. Check the roadmap and design records first: the answer is often already written there.
4. Draft the command. A `--note` is read by the next agent and overrides the task instructions: write it as a short, precise instruction ("Keep the public API; move the migration into a separate task DIA-14-19 and finish only the parser here."), not as a discussion.
5. If the cause is in the roadmap (vague acceptance, missing design decision), suggest fixing the roadmap too, so the next tasks don't hit it again.

Never reset HEAD, drop a stash or delete unfinished files. If a commit failed after staging, unstage (`git restore --staged .`) before `recover`.

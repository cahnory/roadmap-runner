// roadmap run and its recovery modes (--resume, --retry, --recover) and --replan.
import fs from "node:fs";
import path from "node:path";

import { completeTask } from "../execute.ts";
import { dirtyFiles, git, stagedFiles, stashPush } from "../git.ts";
import { writeJsonAtomic } from "../json.ts";
import { WORK_ROOT } from "../paths.ts";
import { reviewRoadmap } from "../code-review.ts";
import { planPayload, planReviewFixes, planTasks, runTask, warnUnresolvedRefs } from "../planning.ts";
import { project } from "../project.ts";
import { EXECUTION_KEYS, isUnresolved, readQueue, saveQueue, verifyQueue } from "../queue.ts";
import type { Queue, Task } from "../types.ts";
import { options } from "../options.ts";
import { recordRunStart } from "../report.ts";
import { askConfirm, askMultiselect, askOptionalText, askSelect, askText, interactive } from "../ui.ts";
import { grant, GRANT_SCOPES, scopeLabel, type GrantScope } from "../grants.ts";
import { pruneRunArtifacts } from "../usage.ts";
import { controls, escalateNow, waitWhilePaused } from "../controls.ts";
import { isAwake, setAwake } from "../awake.ts";
import { drawFooter, registerKey } from "../keys.ts";
import { RELOAD, withQuotaWait } from "../quota-wait.ts";
import { carried, reloadReady, restoreControls, takeReloadRequest } from "../reload.ts";
import { runCost } from "../usage.ts";
import { titlePhase, titleRun, titleTask } from "../title.ts";
import { detail, emit, info, note, runStart, success, warn } from "../view.ts";
import { formatDuration } from "../providers/events.ts";
import { assertSafe, validate } from "../validation.ts";

/** run: continue the roadmap; the others resolve the unresolved task, or rebuild the queue (replan). */
export type RunMode = "run" | "resume" | "retry" | "recover" | "replan";
type RecoveryMode = Exclude<RunMode, "run" | "replan">;

function assertRunnerSetup(): void {
  if (path.resolve(git("rev-parse", "--show-toplevel")) !== path.resolve(WORK_ROOT())) {
    throw Error("Runner must be at Git root");
  }
}

function assertRunnerIgnored(): void {
  if (!git("check-ignore", ".roadmap-runner/")) throw Error("Add /.roadmap-runner/ to .git/info/exclude");
  if (git("ls-files", ".roadmap-runner/")) throw Error("Runner files must not be tracked");
}

/** Backs up the queue, keeps done tasks and drops the rest; the next run plans again. */
function replan(queue: Queue, active: Task[]): void {
  if (active.length || dirtyFiles()) throw Error("Resolve active work before replanning");
  writeJsonAtomic(project().queueFile + "." + Date.now() + ".bak", queue);
  saveQueue(queue.filter((t) => t.status === "done"));
}

/** Allow rules: --allow (for the task), plus, in a terminal, the operator's pick among the last session's refusals and its scope. */
async function askPermissions(task: Task): Promise<{ rules: string[]; scope: GrantScope }> {
  let scope: GrantScope = "task";
  const rules = [...options().allow];
  const denials = task.permissionDenials ?? [];
  if (denials.length && interactive()) {
    warn(`The last session of ${task.id} was refused:`);
    for (const denial of denials) detail(`⛔ ${denial.tool}: ${denial.detail}`);
    const suggested = [...new Set(denials.flatMap((d) => d.rules))].filter((r) => !rules.includes(r));
    if (suggested.length) {
      rules.push(
        ...(await askMultiselect(
          "Allow for this task (space toggles, enter confirms; none is fine)",
          suggested.map((rule) => ({ value: rule, label: rule })),
        )),
      );
    }
    const custom = await askOptionalText(
      "Other allow rules, comma-separated (optional)",
      "e.g. Bash(curl -sL https://cdn.mysql.com/*)",
    );
    rules.push(...custom.split(/,\s*(?=[A-Z][A-Za-z]*(?:\(|$))/).map((r) => r.trim()).filter(Boolean));
    if (rules.length) {
      scope = await askSelect(
        "Allow them for",
        GRANT_SCOPES.map(({ value, label }) => ({
          value,
          label,
          ...(value === "project" || value === "runner" ? { hint: "saved" } : {}),
        })),
      );
    }
  }
  return { rules: [...new Set(rules)], scope };
}

/** Records granted rules and tells the next attempt; unblocks a task blocked by refusals. */
function grantPermissions(task: Task, { rules, scope }: { rules: string[]; scope: GrantScope }): void {
  if (!rules.length) return;
  if (scope === "task") task.extraAllowedTools = [...new Set([...(task.extraAllowedTools ?? []), ...rules])];
  else grant(scope, rules);
  delete task.permissionDenials;
  const note = `The operator now allows ${rules.join(", ")}; retry the actions that were refused.`;
  task.operatorNote = task.operatorNote ? `${task.operatorNote}\n${note}` : note;
  if (task.status === "blocked") task.status = "interrupted";
  delete task.interruption;
  success(`Allowed for ${scope === "task" ? task.id : scopeLabel(scope)}: ${rules.join(", ")}`);
}

async function recover(mode: RecoveryMode, task: Task | undefined, queue: Queue): Promise<void> {
  if (!task) throw Error("No unresolved task to recover.");
  assertSafe(task);

  if (mode === "retry") {
    // Stash unfinished work as a backup, then restart the task from scratch.
    if (dirtyFiles()) {
      await confirmOrStop(`Stash the work in progress of ${task.id} and restart it from scratch?`);
      info(`Backup stash: ${stashPush(`roadmap backup: ${task.id}`)}`);
    }
    const granted = await askPermissions(task);
    task.status = "pending";
    for (const key of EXECUTION_KEYS) delete task[key];
    const { note } = options();
    if (note) task.operatorNote = note;
    grantPermissions(task, granted);
    saveQueue(queue);
    return;
  }

  if (mode === "recover") {
    // Explicit operator assertion of completeness; checks alone cannot establish task scope.
    await confirmOrStop(`Confirm that ${task.id} is complete as it stands (validate and commit the worktree)?`);
    const failure = await validate(task);
    if (failure) throw Error(`Validation failed: ${failure.command} (log: ${failure.log})`);
    completeTask(task, queue);
    return;
  }

  // --resume: keep working files and attempt counters. Granted permissions or a note (the operator's
  // decision) unblock a blocked task.
  const granted = await askPermissions(task);
  if (granted.rules.length) {
    grantPermissions(task, granted);
    saveQueue(queue);
  }
  let { note } = options();
  if (!note && task.status === "blocked" && interactive()) {
    warn(`${task.id} is blocked:\n${task.interruption ?? task.findings ?? "(no reason recorded)"}`);
    note = await askText("Your decision for the next attempt (kept as operatorNote)", "e.g. Option b: …");
  }
  if (note) {
    task.operatorNote = task.operatorNote ? `${task.operatorNote}\n${note}` : note;
    if (task.status === "blocked") task.status = "interrupted";
    delete task.interruption;
    saveQueue(queue);
  }
  if (task.status === "blocked") {
    throw Error(
      'Task is blocked, not interrupted. Record your decision with roadmap resume --note "<decision>" (keeps the work), or use roadmap retry.',
    );
  }
  // RELOAD (r during a quota wait): main.ts reloads into roadmap run, which resumes the task.
  await withQuotaWait(() => runTask(task, queue, true));
}

const nextRunnableTask = (queue: Queue): Task | undefined =>
  queue.find(
    (t) => t.status === "pending" && t.dependsOn.every((d) => queue.find((x) => x.id === d)?.status === "done"),
  );

/** Asks for confirmation in a terminal; elsewhere, requires --yes. */
async function confirmOrStop(question: string): Promise<void> {
  if (options().yes) return;
  if (!interactive()) throw Error(`${question} Rerun with --yes to confirm.`);
  if (!(await askConfirm(question))) throw Error("Cancelled.");
}

const toggleLine = (on: boolean, yes: string, no: string) => emit(on ? yes : no);

/**
 * Footer shortcuts (keys.ts). Stop and pause only make sense when more tasks may follow; reload also
 * after resume (it then continues with roadmap run).
 */
function registerRunKeys(mode: RunMode): void {
  const multiTask = mode === "run";
  if (multiTask) {
    registerKey({
      key: "s",
      label: "stop",
      kind: "toggle",
      checked: () => controls.stop,
      run: () => {
        controls.stop = !controls.stop;
        if (controls.stop && controls.reload) {
          controls.reload = false;
          emit("↻ reload cancelled");
        }
        toggleLine(controls.stop, "⏹ the run will stop after the current task", "▶ stop cancelled");
      },
    });
    registerKey({
      key: "p",
      label: "pause",
      kind: "toggle",
      checked: () => controls.pause,
      run: () => {
        controls.pause = !controls.pause;
        toggleLine(controls.pause, "⏸ the run will pause after the current task", "▶ pause cancelled");
      },
    });
  }
  if (multiTask || mode === "resume") {
    const toggleReload = () => {
      controls.reload = !controls.reload;
      if (controls.reload && controls.stop) {
        controls.stop = false;
        emit("▶ stop cancelled");
      }
      toggleLine(
        controls.reload,
        "↻ after the current task, the runner reloads its code and config and continues with a new roadmap run" +
          (multiTask ? " (even if this run would have ended)" : ""),
        "↻ reload cancelled",
      );
    };
    registerKey({ key: "r", label: "reload", kind: "toggle", checked: () => controls.reload, run: toggleReload });
    // roadmap reload [--cancel] from another terminal.
    setInterval(() => {
      const requested = takeReloadRequest();
      if (requested === null || requested === controls.reload) return;
      emit("↻ roadmap reload" + (requested ? "" : " --cancel") + " from another terminal");
      toggleReload();
      drawFooter();
    }, 2000).unref();
  }
  registerKey({
    key: "u",
    label: "unattended",
    kind: "toggle",
    checked: () => controls.unattended,
    run: () => {
      controls.unattended = !controls.unattended;
      toggleLine(controls.unattended, "🌙 unattended: permission questions are denied at once", "☀ attended: permission questions are asked again");
    },
  });
  registerKey({
    key: "n",
    label: "mute",
    kind: "toggle",
    checked: () => controls.muted,
    run: () => {
      controls.muted = !controls.muted;
      toggleLine(controls.muted, "🔕 notifications and sounds off", "🔔 notifications and sounds on");
    },
  });
  registerKey({
    key: "d",
    label: "all steps",
    kind: "toggle",
    checked: () => controls.detail,
    run: () => {
      controls.detail = !controls.detail;
      toggleLine(controls.detail, "📜 every step stays on screen", "📜 only the last steps are shown");
    },
  });
  registerKey({ key: "a", label: "awake", kind: "toggle", checked: isAwake, run: () => setAwake(!isAwake()) });
  registerKey({ key: "i", label: "info", kind: "action", run: printRunInfo });
  registerKey({
    key: "e",
    label: "escalate",
    kind: "danger",
    onPlainKey: () => emit("escalate is ^E (Ctrl+E): it stops this session and moves the task to the next profile"),
    run: () => {
      if (!escalateNow()) emit("no implementation session is running");
    },
  });
}

/** i: progress, elapsed time and cost of the run so far. */
function printRunInfo(): void {
  const queue = readQueue();
  const count = (status: string) => queue.filter((t) => t.status === status).length;
  const current = queue.find((t) => t.status === "running");
  const startedAt = runStartedAt ?? Date.now();
  const { sessions, costUsd } = runCost(startedAt);
  note(
    [
      `ℹ ${count("done")}/${queue.length} done · ${count("pending")} pending` +
        (current ? ` · running ${current.id} on ${current.activeProfile ?? "?"}` : ""),
      `this run: ${formatDuration(Date.now() - startedAt)} · ${sessions} agent sessions · $${costUsd.toFixed(2)}`,
    ].join("\n"),
  );
}

/** Start of the run (before any reload); null before runRoadmap. */
export let runStartedAt: number | null = null;

export async function runRoadmap(mode: RunMode = "run"): Promise<void> {
  const { config, stateDir } = project();
  assertRunnerSetup();
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  pruneRunArtifacts();

  let queue = readQueue();
  verifyQueue(queue);
  recordRunStart(options().command, queue, carried !== null);
  runStartedAt = carried?.startedAt ?? Date.now();
  restoreControls();
  const done = queue.filter((t) => t.status === "done").length;
  runStart(
    `roadmap ${options().command.split(" ")[0]} · ${project().name} · ${done}/${queue.length} done` +
      (carried ? ` · ↻ reload ${carried.count}` : ""),
  );
  titleRun(project().name, queue);

  const active = queue.filter(isUnresolved);
  if (active.length > 1) throw Error("Multiple unresolved tasks; inspect queue manually.");
  if (stagedFiles()) throw Error("Unstage existing changes before starting.");
  assertRunnerIgnored();

  if (mode === "replan") return replan(queue, active);
  if (mode !== "run") {
    registerRunKeys(mode);
    return recover(mode, active[0], queue);
  }

  // After a reload, an interrupted task (reload during a quota wait) is resumed first.
  let resumeFirst = carried && active[0]?.status === "interrupted" ? active[0] : undefined;
  if (active.length && !resumeFirst) {
    throw Error(
      "Unresolved task; use roadmap resume for interruptions, roadmap retry for a backed-up restart, or roadmap recover only after verifying completeness.",
    );
  }
  if (!resumeFirst && dirtyFiles()) {
    throw Error("Commit or stash existing project changes before starting (runner files are excluded).");
  }

  registerRunKeys(mode);

  // Run pending tasks; when none is runnable, plan (up to maxPlansPerRun times), then continue with the new tasks.
  // A requested reload ends the loop at the next boundary; main.ts then replaces the process (reload.ts).
  const maxPlans = config.maxPlansPerRun ?? 1;
  let executed = 0;
  let plans = 0;
  while (executed < config.maxTasksPerRun) {
    if (controls.pause && !controls.stop && !controls.reload) {
      info("⏸ Paused: press p to continue, s then p to stop, or r to reload.");
      const endTitle = titlePhase("⏸", "paused");
      await waitWhilePaused();
      endTitle();
      if (!controls.stop && !controls.reload) info("▶ Resumed.");
    }
    if (controls.stop) {
      info("⏹ Stopped on request: the next task was not started.");
      break;
    }
    if (controls.reload) {
      if (reloadReady()) break;
      continue; // Reload cancelled (reloadReady warned): back to the pause check.
    }
    const resuming = resumeFirst !== undefined;
    const task = resumeFirst ?? nextRunnableTask(queue);
    resumeFirst = undefined;
    if (task) {
      executed++;
      // On quota exhaustion: wait for the reset, then resume the task (quota-wait.ts).
      if ((await withQuotaWait((retry) => runTask(task, queue, resuming || retry))) === RELOAD) break;
      continue;
    }

    if (queue.some((t) => t.status === "pending")) throw Error("No runnable task: unresolved dependencies");
    if (plans >= maxPlans) break;
    plans++;
    titleTask(null, queue);

    const result = await withQuotaWait(() => planTasks(planPayload(queue), queue));
    if (result === RELOAD) break;
    if (!result.tasks.length) {
      info(result.reason);
      // Nothing left to plan: the roadmap review, when enabled, checks the whole before the run ends.
      const findings = await reviewRoadmap(queue);
      if (findings && (await planReviewFixes(queue, findings)) > 0) continue;
      break;
    }
    const next: Queue = [...queue, ...result.tasks.map((t): Task => ({ ...t, status: "pending" }))];
    verifyQueue(next);
    queue = next;
    saveQueue(queue);
    warnUnresolvedRefs(result.tasks);
  }
}

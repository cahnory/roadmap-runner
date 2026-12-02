// Planning new tasks, and replanning a task whose implementer asked for a rescope.
import { runAgent, runOnFirstAvailableSession } from "./agent.ts";
import { plannerProfiles } from "./config.ts";
import { reviewMilestones, type ReviewFixRequest } from "./code-review.ts";
import { compactAfterTask } from "./compaction.ts";
import { executeTask } from "./execute.ts";
import { dirtyFiles, stagedFiles, stashPush, stashRestore } from "./git.ts";
import { copyRoadmapsIn } from "./roadmap-files.ts";
import { plannableProfiles, profileConfig, providerOfProfile, tierOf } from "./profiles.ts";
import { project } from "./project.ts";
import { isUnavailableError } from "./providers/invoke.ts";
import { providerOf } from "./providers/argv.ts";
import { markUnavailable, QuotaExhausted } from "./quotas.ts";
import { EXECUTION_KEYS, saveQueue, verifyQueue } from "./queue.ts";
import { unresolvedRefs } from "./roadmap.ts";
import type { PlannedTask, PlanResult, Queue, Task } from "./types.ts";
import { profileHistory } from "./usage.ts";
import { detail, info, warn } from "./view.ts";

export function planPayload(queue: Queue) {
  const { config } = project();
  const history = profileHistory();
  const profileCatalog = plannableProfiles().map((name) => {
    const profile = profileConfig(name);
    return {
      name,
      provider: providerOf(profile),
      model: profile.model,
      effort: profile.effort,
      tier: tierOf(name),
      description: profile.description,
      history: history[name] ?? "no sessions yet in this project",
    };
  });
  return {
    knownTasks: queue.map(({ id, title, status }) => ({ id, title, status })),
    maxNewTasks: config.maxNewTasksPerPlan,
    roadmaps: config.roadmaps ?? ["ROADMAP.md"],
    profileCatalog,
  };
}

/** Corrections asked of the planner (in its own session) before the plan is given up. */
const MAX_PLAN_CORRECTIONS = 2;

/**
 * Problems in a planner result that the planner can fix itself, all of them (an empty list when the
 * result is valid). `replacedId`: the task being rescoped, which the replacements may still name.
 */
export function planIssues(result: PlanResult, queue: Queue, replacedId?: string): string[] {
  if (!result || !Array.isArray(result.tasks)) return ["`tasks` must be an array"];
  const issues: string[] = [];
  const max = project().config.maxNewTasksPerPlan;
  if (result.tasks.length > max) issues.push(`${result.tasks.length} tasks returned; at most ${max} are allowed (maxNewTasks)`);

  const plannable = plannableProfiles();
  const providers = [...new Set(plannable.map(providerOfProfile))];
  const known = new Set(queue.map((t) => t.id));
  const seen = new Set<string>();
  for (const task of result.tasks) {
    if (known.has(task.id)) issues.push(`${task.id}: this ID already exists in knownTasks; use a new one`);
    else if (seen.has(task.id)) issues.push(`${task.id}: this ID is used by two tasks of the plan`);
    seen.add(task.id);

    const profiles = Array.isArray(task.profiles) ? task.profiles : [];
    const unknown = profiles.filter((p) => !plannable.includes(p));
    if (unknown.length) {
      issues.push(`${task.id}: unknown profiles ${unknown.join(", ")}; use names from profileCatalog`);
    } else {
      const used = profiles.map(providerOfProfile);
      const twice = providers.filter((p) => used.filter((u) => u === p).length > 1);
      const missing = providers.filter((p) => !used.includes(p));
      if (twice.length || missing.length) {
        const problems = [
          ...twice.map((p) => `several ${p} profiles`),
          ...(missing.length ? [`none for ${missing.join(", ")}`] : []),
        ];
        issues.push(
          `${task.id}: profiles [${profiles.join(", ")}] have ${problems.join(" and ")}; ` +
            `give exactly one profile per provider (${providers.join(", ")}), the runner escalates within a provider by itself`,
        );
      }
    }

    for (const key of ["acceptance", "files", "roadmapRefs", "dependsOn"] as const) {
      if (!Array.isArray(task[key])) issues.push(`${task.id}: \`${key}\` must be an array`);
    }
  }

  const ids = new Set([...known, ...seen]);
  for (const task of result.tasks) {
    if (!Array.isArray(task.dependsOn)) continue;
    for (const dependency of task.dependsOn) {
      if (dependency === task.id) issues.push(`${task.id}: depends on itself`);
      else if (!ids.has(dependency) && dependency !== replacedId) {
        issues.push(`${task.id}: depends on ${dependency}, which is neither a known task nor a task of the plan`);
      }
    }
  }
  return issues;
}

function correctionPrompt(issues: string[]): string {
  return `The runner rejected your plan:
${issues.map((issue) => "- " + issue).join("\n")}

Return the complete corrected plan (every task, same output schema), changing only what these issues require. Do not explore the repository again unless an issue needs it.`;
}

/**
 * Runs the planner, then has it correct its own result (in the same session, so it does not explore
 * again) while the result has issues, up to MAX_PLAN_CORRECTIONS times. A planner that changes the
 * worktree, or a result still invalid after the corrections, stops the run.
 */
export async function planTasks(payload: unknown, queue: Queue, replacedId?: string): Promise<PlanResult> {
  let { profile, session } = await runOnFirstAvailableSession("plan", plannerProfiles(), payload);
  for (let round = 0; ; round++) {
    if (dirtyFiles() || stagedFiles()) throw Error("Planner modified worktree; inspect changes.");
    const result = session.result as PlanResult;
    const issues = planIssues(result, queue, replacedId);
    if (!issues.length) return result;
    const list = issues.map((issue) => "  " + issue).join("\n");
    if (round >= MAX_PLAN_CORRECTIONS || !session.sessionId) {
      throw Error(`Invalid planner result${round ? ` after ${round} correction(s)` : ""}:\n${list}`);
    }
    warn(`Planner result rejected (${issues.length} issue${issues.length > 1 ? "s" : ""}), asking ${profile} to correct it:\n${list}`);
    try {
      session = await runAgent("plan", profile, null, { resumeId: session.sessionId, followUp: correctionPrompt(issues) });
    } catch (error) {
      if (!isUnavailableError(error)) throw error;
      // Out of quota mid-correction: wait for the reset (quota-wait.ts), then plan again.
      markUnavailable(profile, error);
      throw new QuotaExhausted(`${profile} unavailable while correcting its plan (${error.message})`, [profile]);
    }
  }
}

export function warnUnresolvedRefs(tasks: PlannedTask[]): void {
  for (const task of tasks) {
    const missing = unresolvedRefs(task.roadmapRefs);
    if (missing.length) {
      warn(`Unresolved roadmapRefs for ${task.id}: ${missing.map((s) => s.file + "#" + s.section).join(", ")}`);
    }
  }
}

/** The implementer reported a wrong scope: the planner replaces the task (or explains the decision it needs). */
async function rescopeTask(task: Task, queue: Queue, findings: string): Promise<void> {
  const { config } = project();
  const stop = (reason: string): never => {
    task.status = "blocked";
    task.interruption = reason;
    saveQueue(queue);
    throw Error(reason);
  };
  const depth = task.rescopeDepth ?? 0;

  const preview = findings
    .split("\n")
    .slice(0, 8)
    .map((line) => "  " + line)
    .join("\n");
  warn(`🔀 ${task.id} needs rescoping:\n${preview}`);

  const decide = `Decide, then continue with roadmap resume --note "<decision>" (keeps the work), or use roadmap retry / roadmap recover.`;
  if ((config.onRescope ?? "replan") !== "replan") stop(`Rescope requested for ${task.id} (onRescope=stop). ${decide}`);
  if (depth >= (config.maxRescopeDepth ?? 2)) stop(`Rescope limit reached for ${task.id} (depth ${depth}). ${decide}`);

  // Late rescope (found after editing): set the work aside while the planner looks at a clean tree.
  let stash: string | undefined;
  if (dirtyFiles()) {
    stash = stashPush(`roadmap rescope: ${task.id}`);
    detail(`work in progress stashed: ${stash.slice(0, 10)}`);
  }
  const restore = () => {
    if (!stash) return;
    stashRestore(stash);
    detail("work in progress restored to the worktree");
  };

  const { id, title, instructions, acceptance, files, roadmapRefs, dependsOn } = task;
  let result: PlanResult;
  try {
    result = await planTasks(
      {
        ...planPayload(queue),
        rescope: { task: { id, title, instructions, acceptance, files, roadmapRefs, dependsOn }, findings, ...(stash ? { stash } : {}) },
      },
      queue,
      id,
    );
  } catch (error) {
    if (!dirtyFiles()) restore();
    else if (stash) detail(`work in progress kept in stash ${stash} (worktree not clean, not restored)`);
    throw error;
  }
  if (!result.tasks.length) {
    restore();
    stop(`${task.id} needs a decision before it can be replanned:\n${result.reason}\n${decide}`);
  }

  const newIds = result.tasks.map((t) => t.id);
  const replacements: Task[] = result.tasks.map((t) => ({
    ...t,
    dependsOn: t.dependsOn.filter((d) => d !== id),
    status: "pending",
    rescopeDepth: depth + 1,
  }));
  const replaced: Task = { ...task, status: "replaced", replacedBy: newIds, findings, ...(stash ? { rescopeStash: stash } : {}) };
  for (const key of EXECUTION_KEYS) if (key !== "attempts") delete replaced[key];

  // Tasks that depended on the replaced task now depend on all its replacements.
  const next = queue.flatMap((t) =>
    t === task ? [replaced, ...replacements] : [{ ...t, dependsOn: t.dependsOn.flatMap((d) => (d === id ? newIds : [d])) }],
  );
  verifyQueue(next);
  queue.splice(0, queue.length, ...next);
  saveQueue(queue);

  const plannerNote = result.reason ? "\nplanner: " + result.reason.split("\n")[0] : "";
  info(`${id} replaced by ${newIds.join(", ")}${plannerNote}`);
  if (stash) detail(`partial work stays in stash ${stash.slice(0, 10)} (git stash list: "roadmap rescope: ${id}")`);
  warnUnresolvedRefs(result.tasks);
}

/**
 * Plans the blocking findings of a code review as new tasks (the planner may decline them). Returns the
 * number of tasks added. A planner failure leaves the findings in roadmap report and the run goes on.
 */
export async function planReviewFixes(queue: Queue, review: ReviewFixRequest): Promise<number> {
  const what = review.scope === "milestone" ? `milestone ${review.milestone}` : review.scope === "task" ? `task ${review.reviewedTasks[0]}` : "roadmap";
  let result: PlanResult;
  try {
    result = await planTasks({ ...planPayload(queue), review }, queue);
  } catch (error) {
    if (dirtyFiles() || stagedFiles()) throw error;
    warn(`The ${what} review findings were not planned (${(error as Error).message.split("\n")[0]}); roadmap report lists them.`);
    return 0;
  }
  if (!result.tasks.length) {
    info(`No task planned for the ${what} review findings: ${result.reason}`);
    return 0;
  }
  const next: Queue = [...queue, ...result.tasks.map((t): Task => ({ ...t, status: "pending" }))];
  verifyQueue(next);
  queue.splice(0, queue.length, ...next);
  saveQueue(queue);
  info(`🔍 ${what} review findings planned as ${result.tasks.map((t) => t.id).join(", ")}`);
  warnUnresolvedRefs(result.tasks);
  return result.tasks.length;
}

export async function runTask(task: Task, queue: Queue, resume: boolean): Promise<void> {
  // The roadmap excerpts are built from your latest version of an ignored roadmap.
  copyRoadmapsIn();
  const outcome = await executeTask(task, queue, resume);
  if (outcome && "rescope" in outcome) return rescopeTask(task, queue, outcome.rescope);
  if (task.status !== "done") return;
  if (outcome?.reviewFixes) await planReviewFixes(queue, outcome.reviewFixes);
  // A milestone that gets review tasks is compacted once they are done.
  let planned = 0;
  for (const request of await reviewMilestones(task, queue)) planned += await planReviewFixes(queue, request);
  if (!planned) await compactAfterTask(task, queue);
}

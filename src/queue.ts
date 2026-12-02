// The task queue: loading, saving and structural checks.
import { writeJsonAtomic } from "./json.ts";
import { preferredProfiles } from "./profiles.ts";
import { project } from "./project.ts";
import { readQueueIn } from "./projects.ts";
import { TASK_STATUSES, type Queue, type Task } from "./types.ts";

export const TASK_ID_PATTERN = "^[a-zA-Z0-9][a-zA-Z0-9-]{0,79}$";

/** The live queue, or the optional seed queue before the first save, or an empty queue. */
export const readQueue = (): Queue => readQueueIn(project().dir);

export const saveQueue = (queue: Queue): void => writeJsonAtomic(project().queueFile, queue);

/** A task that was started and needs operator attention (resume, retry or recover). */
export const isUnresolved = (task: Task): boolean => ["running", "interrupted", "blocked"].includes(task.status);

export const isClosed = (task: Task): boolean => task.status === "done" || task.status === "replaced";

/** Keys that only make sense while a task is being executed. */
export const EXECUTION_KEYS = [
  "activeProfile",
  "attemptIndex",
  "attempts",
  "baseCommit",
  "interruption",
  "session",
  "pendingFix",
  "pendingReview",
  "reviewRounds",
  "commitMessage",
  "operatorNote",
  "permissionDenials",
] as const satisfies readonly (keyof Task)[];

export function verifyQueue(queue: Queue): void {
  const { profiles } = project();
  const ids = new Set<string>();

  for (const task of queue) {
    const preferred = preferredProfiles(task);
    const validProfiles = isClosed(task) || (preferred.length > 0 && preferred.every((p) => profiles.includes(p)));
    const valid =
      new RegExp(TASK_ID_PATTERN).test(task.id) &&
      !ids.has(task.id) &&
      validProfiles &&
      Array.isArray(task.dependsOn) &&
      typeof task.instructions === "string" &&
      typeof task.title === "string" &&
      TASK_STATUSES.includes(task.status);
    if (!valid) throw Error("Invalid task: " + JSON.stringify(task));
    ids.add(task.id);
  }

  for (const task of queue) {
    for (const dependency of task.dependsOn) {
      if (!ids.has(dependency) || dependency === task.id) throw Error("Invalid dependency: " + dependency);
    }
  }

  const visit = (task: Task, stack: Set<string>) => {
    if (stack.has(task.id)) throw Error("Dependency cycle: " + task.id);
    const next = new Set([...stack, task.id]);
    for (const dependency of task.dependsOn) visit(queue.find((t) => t.id === dependency)!, next);
  };
  for (const task of queue) visit(task, new Set());
}

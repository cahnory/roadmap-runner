// Executing one task: walk the escalation ladder until validation passes, then commit.
import { idleTimeoutMs, runAgent } from "./agent.ts";
import { reviewTask, type ReviewFixRequest } from "./code-review.ts";
import { commitMessageFor } from "./commits.ts";
import { dirtyFiles, git, headCommit } from "./git.ts";
import { notify } from "./notify.ts";
import { escalationLadder, withheldLastResorts } from "./profiles.ts";
import { project } from "./project.ts";
import { fixPrompt, idlePrompt, implementPayload, reviewFixPrompt } from "./prompts.ts";
import { AgentError, isUnavailableError, type InvokeResult } from "./providers/invoke.ts";
import { isAvailable, markUnavailable, QuotaExhausted } from "./quotas.ts";
import { saveQueue } from "./queue.ts";
import { copyRoadmapsOut } from "./roadmap-files.ts";
import { syncRoadmapStatus } from "./roadmap-status.ts";
import type { ImplementResult, ImplementStatus, PermissionDenial, Queue, Task } from "./types.ts";
import { logUsage } from "./usage.ts";
import { titleTask } from "./title.ts";
import { detail, dim, success, taskStart, warn } from "./view.ts";
import { assertSafe, validate } from "./validation.ts";

const IMPLEMENT_STATUSES: readonly ImplementStatus[] = ["done", "blocked", "escalate", "rescope"];

/** Commits the task's changes (if any) and marks it done. */
export function completeTask(task: Task, queue: Queue): void {
  assertSafe(task);
  let message = "no changes to commit";
  if (dirtyFiles()) {
    message = commitMessageFor(task);
    git("add", "-A", "--", ".");
    git("commit", "-m", message);
  }

  task.status = "done";
  task.commit = headCommit();
  delete task.interruption;
  delete task.pendingFix;
  delete task.pendingReview;
  delete task.reviewRounds;
  delete task.session;
  delete task.attemptIndex;
  delete task.commitMessage;
  delete task.operatorNote;
  delete task.permissionDenials;
  delete task.extraAllowedTools;
  saveQueue(queue);

  const short = task.commit.slice(0, 7);
  notify("step", { subtitle: `✅ ${task.id} terminé`, message: `${task.title} (${short})` });
  success(`${task.id} done  ${message}  ${dim(short)}`);
}

/**
 * One implementation session. After a validation failure on the same profile, the previous session
 * is continued with just the failure (its context is already loaded and cached); if that fails,
 * a fresh session starts.
 */
async function implementSession(task: Task, queue: Queue, profile: string, resume: boolean): Promise<InvokeResult> {
  const permissions = {
    taskTitle: task.title,
    extraAllowedTools: task.extraAllowedTools ?? [],
    onGrant: (rules: string[]) => {
      task.extraAllowedTools = [...new Set([...(task.extraAllowedTools ?? []), ...rules])];
      saveQueue(queue);
    },
  };
  // A session stopped for silence is resumed once, told why; a second silence interrupts the task.
  const resumeIfIdle = async (start: () => Promise<InvokeResult>): Promise<InvokeResult> => {
    try {
      return await start();
    } catch (error) {
      if (!(error instanceof AgentError && error.idle && error.sessionId)) throw error;
      assertSafe(task);
      const minutes = Math.round(idleTimeoutMs(project().config) / 60000);
      warn(`${task.id}: no output for ${minutes} min; resuming the session once with a warning`);
      return runAgent("implement", profile, null, {
        taskId: task.id,
        resumeId: error.sessionId,
        followUp: idlePrompt(minutes),
        ...permissions,
      });
    }
  };
  const fix = task.pendingFix;
  const review = task.pendingReview;
  const previous = task.session;
  if ((fix || review) && previous?.profile === profile && previous.id) {
    try {
      return await resumeIfIdle(() => runAgent("implement", profile, null, {
        taskId: task.id,
        resumeId: previous.id,
        followUp: fix ? fixPrompt(fix) : reviewFixPrompt(review!),
        ...permissions,
      }));
    } catch (error) {
      if (isUnavailableError(error)) throw error;
      assertSafe(task);
      warn(`Session resume failed, starting a fresh session: ${(error as Error).message}`);
    }
  }
  const resuming = resume || dirtyFiles() !== "";
  return resumeIfIdle(() => runAgent("implement", profile, implementPayload(task, resuming), { taskId: task.id, ...permissions }));
}

/** Keeps the last session's refusals on the task, for roadmap resume to offer them. */
function recordDenials(task: Task, denials: PermissionDenial[]): void {
  if (denials.length) task.permissionDenials = denials;
  else delete task.permissionDenials;
}

const denialHint = (task: Task): string =>
  task.permissionDenials?.length
    ? ` (${task.permissionDenials.length} permission refusal(s); roadmap resume offers to allow them)`
    : "";

/**
 * Undefined when the task was committed; `{ rescope }` when the implementer says the scope is wrong;
 * `{ reviewFixes }` when it was committed and its review's findings are to be planned as tasks.
 */
export type ExecuteOutcome = { rescope: string } | { reviewFixes: ReviewFixRequest } | undefined;

export async function executeTask(task: Task, queue: Queue, resume: boolean): Promise<ExecuteOutcome> {
  const { config } = project();

  if (!resume) {
    task.baseCommit = headCommit();
    task.attempts = {};
    task.findings = "";
    delete task.session;
    delete task.pendingFix;
    delete task.pendingReview;
    delete task.reviewRounds;
    const first = escalationLadder(task)[0];
    if (first) task.activeProfile = first;
    else delete task.activeProfile;
  }
  assertSafe(task);
  const attempts = (task.attempts ??= {});
  const attemptsOf = (profile: string) => attempts[profile] ?? 0;

  // Tasks interrupted by an older runner only recorded the attempt index of the active profile.
  if (resume && task.activeProfile && task.attemptIndex != null && !(task.activeProfile in attempts)) {
    attempts[task.activeProfile] = task.attemptIndex;
  }

  const ladder = escalationLadder(task);
  // A resumed task continues with the profile it was interrupted on.
  if (resume && task.activeProfile && ladder.includes(task.activeProfile)) {
    ladder.splice(ladder.indexOf(task.activeProfile), 1);
    ladder.unshift(task.activeProfile);
  }
  taskStart(task.id, task.title, ladder, resume ? ["RESUME"] : []);
  titleTask(task, queue);

  /** Profiles skipped for quota, with attempts left: the ones a quota wait waits for. */
  const quotaProfiles: string[] = [];

  for (const profile of ladder) {
    if (attemptsOf(profile) >= config.maxAttemptsPerProfile) continue;
    if (!(await isAvailable(profile))) {
      quotaProfiles.push(profile);
      continue;
    }

    let escalate = false;
    while (!escalate && attemptsOf(profile) < config.maxAttemptsPerProfile) {
      task.status = "running";
      task.activeProfile = profile;
      task.attemptIndex = attemptsOf(profile);
      saveQueue(queue);

      try {
        const session = await implementSession(task, queue, profile, resume);
        recordDenials(task, session.permissionDenials);
        delete task.pendingFix;
        delete task.pendingReview;
        if (session.sessionId) task.session = { profile, id: session.sessionId };
        else delete task.session;
        assertSafe(task);

        const result = session.result as ImplementResult;
        if (typeof result.summary !== "string" || !IMPLEMENT_STATUSES.includes(result.status)) {
          throw Error("Invalid agent result");
        }
        task.findings = result.summary;
        if (result.status === "done" && typeof result.commitMessage === "string") {
          task.commitMessage = result.commitMessage;
        }

        if (result.status === "blocked") {
          task.status = "blocked";
          saveQueue(queue);
          throw Error(result.summary + denialHint(task));
        }

        if (result.status === "rescope") {
          // Wrong scope or missing design decision: a stronger model would only widen the task by itself.
          attempts[profile] = attemptsOf(profile) + 1;
          saveQueue(queue);
          return { rescope: result.summary };
        }

        if (result.status === "done") {
          // Status views follow the checklists the agent ticked; validated and committed with the task.
          const synced = syncRoadmapStatus(queue, [task.id]);
          if (synced.length) {
            copyRoadmapsOut();
            detail(`status synced in ${synced.join(", ")}`);
          }
          const startedAt = Date.now();
          const failure = await validate(task);
          logUsage({
            kind: "validation",
            profile,
            task: task.id,
            durationMs: Date.now() - startedAt,
            outcome: failure ? "fail" : "pass",
          });
          if (!failure) {
            const review = await reviewTask(task);
            if (review.kind === "commit" || review.kind === "plan") {
              completeTask(task, queue);
              return review.kind === "plan" ? { reviewFixes: review.request } : undefined;
            }
            if (review.kind === "block") {
              task.status = "blocked";
              task.interruption = `The code review of ${task.id} found blocking problems:\n${review.findings}`;
              saveQueue(queue);
              throw Error(
                `${task.interruption}\nFix them and run roadmap recover, or give your decision with roadmap resume --note "…".`,
              );
            }
            // Fix round: the same profile gets the findings, like a validation failure, and it counts as an attempt.
            task.findings += `\nThe code review asked for changes:\n${review.findings}`;
            task.pendingReview = review.findings;
          } else {
            const tail = failure.tail.split("\n").slice(-30).join("\n");
            task.findings += `\nValidation failed: ${failure.command}\n${tail}\n(full log: ${failure.log})`;
            task.pendingFix = failure;
          }
        } else {
          // `escalate` moves straight to the next profile of the ladder.
          escalate = true;
        }

        attempts[profile] = attemptsOf(profile) + 1;
        saveQueue(queue);
      } catch (error) {
        if (error instanceof AgentError) recordDenials(task, error.permissionDenials);
        if (error instanceof AgentError && error.operatorEscalation) {
          // Footer key ^E: count the attempt and move to the next profile, keeping the work.
          task.findings = `${task.findings ? task.findings + "\n" : ""}The operator stopped the ${profile} session to escalate; continue from the worktree.`;
          if (error.sessionId) task.session = { profile, id: error.sessionId };
          attempts[profile] = attemptsOf(profile) + 1;
          escalate = true;
          saveQueue(queue);
          continue;
        }
        if (task.status === "running") {
          task.status = "interrupted";
          task.interruption = (error as Error).message;
          saveQueue(queue);
        }
        if (isUnavailableError(error)) {
          markUnavailable(profile, error);
          quotaProfiles.push(profile);
          warn(`Fallback: ${profile} unavailable (${error.message})`);
          break;
        }
        throw error;
      }
    }
  }

  const skippedForQuota = quotaProfiles.length > 0;
  task.status = skippedForQuota ? "interrupted" : "blocked";
  saveQueue(queue);
  if (skippedForQuota) throw new QuotaExhausted("Available attempts exhausted; resume after quota reset.", quotaProfiles);

  const withheld = withheldLastResorts(task);
  const hint = withheld.length
    ? ` (last-resort profiles not used: ${withheld.join(", ")}; rerun with --allow-last-resort or set allowLastResort)`
    : "";
  throw Error(`Escalation exhausted: ${task.id}${hint}`);
}

// roadmap doctor and roadmap dry: read-only checks of the environment and the queue.
import fs from "node:fs";
import path from "node:path";

import { describeReviews } from "../code-review.ts";
import { commitConvention, fallbackCommitMessage, followsConvention } from "../commits.ts";
import { git, run } from "../git.ts";
import { WORK_ROOT } from "../paths.ts";
import { commandFor, escalationLadder, providerOfProfile, tierOf } from "../profiles.ts";
import { project } from "../project.ts";
import { isInCooldown } from "../quotas.ts";
import { isClosed, readQueue, verifyQueue } from "../queue.ts";
import { milestonePattern, milestonesOf, projectRoadmaps } from "../roadmap-status.ts";
import { roadmapExcerpts } from "../roadmap.ts";
import type { Task } from "../types.ts";

export function doctor(): void {
  const { config, profiles } = project();

  for (const command of new Set(profiles.map(commandFor))) {
    const result = run(command, ["--version"]);
    console.log(command, result.stdout ?? "", result.error?.message ?? result.stderr ?? "");
  }
  console.log("Git root:", git("rev-parse", "--show-toplevel"));
  console.log("Validation:", config.validation);

  console.table(
    profiles.map((name) => {
      const profile = config.profiles[name]!;
      return {
        profile: name,
        provider: providerOfProfile(name),
        model: profile.model,
        effort: profile.effort ?? "",
        tier: tierOf(name),
        quota: isInCooldown(name) ? "cooldown" : "ok",
      };
    }),
  );

  for (const section of roadmapExcerpts()) {
    console.log("Context section", section.missing ? "MISSING:" : "ok:", section.file, "#", section.section);
  }
  console.log("Milestone pattern:", milestonePattern());
  for (const file of projectRoadmaps()) {
    const full = path.join(WORK_ROOT(), file);
    if (!fs.existsSync(full)) {
      console.log("Roadmap MISSING:", file);
      continue;
    }
    const ids = milestonesOf(fs.readFileSync(full, "utf8").split("\n")).map((m) => m.id);
    console.log(`Milestones in ${file}:`, ids.length ? ids.join(", ") : "none (check milestonePattern)");
  }
  for (const line of describeReviews()) console.log(line);
}

function ladderColumn(task: Task): string {
  if (!isClosed(task)) return escalationLadder(task).join(" > ");
  return task.replacedBy ? "→ " + task.replacedBy.join(", ") : "";
}

/** Subject of the task's commit, or null if unknown. */
function committedSubject(task: Task): string | null {
  if (!task.commit) return null;
  const result = run("git", ["log", "-1", "--format=%s", task.commit]);
  return result.status === 0 ? result.stdout!.trim() : null;
}

export function dryRun(): void {
  const queue = readQueue();
  verifyQueue(queue);
  console.table(
    queue.map((t) => ({
      id: t.id,
      status: t.status,
      ladder: ladderColumn(t),
      dependencies: t.dependsOn.join(", "),
    })),
  );

  console.log(
    "Commit messages (✓ follows the convention, ✖ does not; pending tasks: the agent proposes one, this is the fallback):",
  );
  for (const task of queue.filter((t) => t.status !== "replaced")) {
    const committed = committedSubject(task);
    const shown = committed ?? (task.commitMessage?.trim() || fallbackCommitMessage(task));
    const source = committed ? task.commit!.slice(0, 7) : task.commitMessage ? "proposed" : "fallback";
    console.log(`  ${followsConvention(shown) ? "✓" : "✖"} ${task.id.padEnd(12)} ${source.padEnd(8)} ${shown}`);
  }
  console.log("Convention: " + commitConvention());
  for (const line of describeReviews()) console.log(line);
}

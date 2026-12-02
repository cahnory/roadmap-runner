// Configuration checks, run before any command that uses the project.
import { reviewConfigIssues } from "./code-review.ts";
import { project } from "./project.ts";
import { providerOf } from "./providers/argv.ts";

export const plannerProfiles = (): string[] => {
  const { config } = project();
  return config.plannerProfiles ?? (config.planner ? [config.planner] : []);
};

const POSITIVE_INTEGER_KEYS = ["maxTasksPerRun", "maxNewTasksPerPlan", "maxAttemptsPerProfile"] as const;

export function verifyConfig(): void {
  const { config, profiles } = project();

  const planners = config.plannerProfiles ?? [config.planner];
  if (!profiles.length || !planners.length || !planners.every((p) => p != null && profiles.includes(p))) {
    throw Error("Invalid profile catalog or planner");
  }

  for (const [name, profile] of Object.entries(config.profiles)) {
    if (!profile.model || !["codex", "claude"].includes(providerOf(profile))) {
      throw Error("Missing model or unknown provider: " + name);
    }
    if (profile.tier != null && (!Number.isInteger(profile.tier) || profile.tier < 1)) {
      throw Error("Invalid tier: " + name);
    }
  }

  const reviewers = config.approvals?.reviewers ?? [];
  if (!Array.isArray(reviewers) || !reviewers.every((r) => profiles.includes(r))) {
    throw Error("Invalid config: approvals.reviewers must list profile names");
  }
  if (config.approvals?.investigate != null && typeof config.approvals.investigate !== "boolean") {
    throw Error("Invalid config: approvals.investigate must be true or false");
  }

  const reviewIssues = reviewConfigIssues();
  if (reviewIssues.length) throw Error("Invalid config: " + reviewIssues.join("; "));

  for (const key of POSITIVE_INTEGER_KEYS) {
    if (!Number.isInteger(config[key]) || config[key] <= 0) throw Error("Invalid config: " + key);
  }
  const maxWait = config.quotaPolicy?.maxWaitHours;
  if (maxWait != null && !(typeof maxWait === "number" && maxWait > 0)) throw Error("Invalid config: quotaPolicy.maxWaitHours");
  if (config.maxPlansPerRun != null && (!Number.isInteger(config.maxPlansPerRun) || config.maxPlansPerRun <= 0)) {
    throw Error("Invalid config: maxPlansPerRun");
  }
  if (!Number.isFinite(config.timeoutMinutes) || config.timeoutMinutes <= 0) {
    throw Error("Invalid config: timeoutMinutes");
  }
  if (
    config.idleTimeoutMinutes !== undefined &&
    (!Number.isFinite(config.idleTimeoutMinutes) || config.idleTimeoutMinutes < 0)
  ) {
    throw Error("Invalid config: idleTimeoutMinutes");
  }

  const validation = config.validation;
  const validValidation =
    Array.isArray(validation) &&
    validation.length > 0 &&
    validation.every((v) => Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string"));
  if (!validValidation) throw Error("Configure validation commands");

  const sections = config.contextSections;
  if (
    sections &&
    (!Array.isArray(sections) ||
      sections.some((s) => typeof s?.file !== "string" || typeof s?.section !== "string"))
  ) {
    throw Error("Invalid contextSections");
  }

  if (config.defaultProfile && !profiles.includes(config.defaultProfile)) throw Error("Unknown defaultProfile");
}

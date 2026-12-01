// Allow rules granted by the operator beyond one task (Claude only): for the current run (memory),
// for the project (projects/<name>/permissions.json) or for the runner (permissions.json, every
// project). Task grants live on the task (extraAllowedTools).
import fs from "node:fs";
import path from "node:path";

import { readJson, writeJsonAtomic } from "./json.ts";
import { DATA_DIR } from "./paths.ts";
import { project } from "./project.ts";

export type GrantScope = "task" | "run" | "project" | "runner";

export const GRANT_SCOPES: { value: GrantScope; label: string }[] = [
  { value: "task", label: "this task" },
  { value: "run", label: "this run" },
  { value: "project", label: "this project" },
  { value: "runner", label: "every project" },
];

interface PermissionsFile {
  allowedTools: string[];
}

const runRules: string[] = [];

const fileFor = (scope: "project" | "runner"): string =>
  scope === "runner" ? path.join(DATA_DIR, "permissions.json") : path.join(project().dir, "permissions.json");

function readRules(scope: "project" | "runner"): string[] {
  const file = fileFor(scope);
  if (!fs.existsSync(file)) return [];
  const rules = readJson<Partial<PermissionsFile>>(file).allowedTools;
  return Array.isArray(rules) ? rules.filter((r): r is string => typeof r === "string") : [];
}

/** Rules granted for the run, the project and the runner, added to every Claude implementation session. */
export const grantedRules = (): string[] => [...new Set([...readRules("runner"), ...readRules("project"), ...runRules])];

/** Records rules for a scope wider than the task (task grants are stored on the task by the caller). */
export function grant(scope: Exclude<GrantScope, "task">, rules: string[]): void {
  if (scope === "run") {
    runRules.push(...rules.filter((r) => !runRules.includes(r)));
    return;
  }
  const allowedTools = [...new Set([...readRules(scope), ...rules])];
  writeJsonAtomic(fileFor(scope), { allowedTools } satisfies PermissionsFile);
}

export const scopeLabel = (scope: GrantScope): string => GRANT_SCOPES.find((s) => s.value === scope)!.label;

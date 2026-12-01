// roadmap project new, roadmap project import, roadmap project switch, roadmap project rename, roadmap project list, roadmap project current
// (close and reopen are in worktrees.ts).
import fs from "node:fs";
import path from "node:path";

import { dirtyFiles, headCommit, stagedFiles } from "../git.ts";
import { readJson } from "../json.ts";
import { DATA_DIR, PROJECTS_DIR, REPO_ROOT } from "../paths.ts";
import {
  activeProjectName,
  createProject,
  listProjects,
  readProjectQueue,
  setActiveProject,
  validProjectName,
} from "../projects.ts";
import { isUnresolved } from "../queue.ts";
import { askSelect, interactive } from "../ui.ts";
import type { Config, Queue } from "../types.ts";

export type ProjectCommand = "new" | "import" | "switch" | "rename" | "list" | "current";

/**
 * Projects in the main checkout share HEAD and its files, so switching requires a clean checkout. The one exception:
 * the first import may carry over a dirty interrupted task, if HEAD still matches its baseCommit.
 */
function assertCanImportDirty(sourceDir: string): void {
  const liveQueue = path.join(sourceDir, "state", "queue.json");
  const queue = readJson<Queue>(fs.existsSync(liveQueue) ? liveQueue : path.join(sourceDir, "queue.json"));
  const active = queue.filter(isUnresolved);
  if (active.length !== 1 || active[0]!.baseCommit !== headCommit()) {
    throw Error("Dirty import requires one interrupted task with matching baseCommit");
  }
}

export async function runProjectCommand(op: ProjectCommand, operands: string[]): Promise<void> {
  if (op === "list") {
    const active = activeProjectName();
    console.table(
      listProjects().map((name) => {
        const queue = readProjectQueue(name);
        const closed = readJson<Partial<Config>>(path.join(PROJECTS_DIR, name, "config.json")).closed;
        return {
          name,
          active: name === active,
          closed: closed?.date ?? "",
          done: queue.filter((t) => t.status === "done").length,
          total: queue.length,
        };
      }),
    );
    return;
  }

  if (op === "current") {
    console.log(activeProjectName() ?? "No active project");
    return;
  }

  // Commands that change the active project. A project in the main checkout leaves its unfinished
  // work there, so switching away needs it clean; a project with its own worktree leaves it alone.
  const active = activeProjectName();
  const activeInMainCheckout = !active || !readJson<Partial<Config>>(path.join(PROJECTS_DIR, active, "config.json")).worktree;
  if (activeInMainCheckout && stagedFiles()) throw Error("Unstage changes before switching projects");
  if (activeInMainCheckout && dirtyFiles()) {
    if (op !== "import" || activeProjectName()) throw Error("Clean project worktree before switching projects");
    assertCanImportDirty(path.resolve(REPO_ROOT, operands[1] ?? DATA_DIR));
  }

  if (op === "switch" && !operands[0]) {
    const active = activeProjectName();
    const isClosed = (p: string) => Boolean(readJson<Partial<Config>>(path.join(PROJECTS_DIR, p, "config.json")).closed);
    const choices = listProjects()
      .filter((p) => !isClosed(p))
      .map((p) => ({ value: p, label: p, ...(p === active ? { hint: "active" } : {}) }));
    if (!choices.length) throw Error("No project yet; create one with roadmap project new");
    if (!interactive()) throw Error("Name the project: roadmap project switch <name>");
    operands = [await askSelect("Switch to project", choices)];
  }
  const name = validProjectName(operands[0]);

  if (op === "new") {
    // roadmap project new <name> [roadmap...]
    createProject(name, null, operands.slice(1));
  }

  if (op === "import") {
    // roadmap project import <name> [source dir] [roadmap...]
    createProject(name, path.resolve(REPO_ROOT, operands[1] ?? DATA_DIR), operands.slice(2));
  }

  if (op === "rename") {
    // roadmap project rename <name> <new name>
    const destination = validProjectName(operands[1]);
    if (listProjects().includes(destination)) throw Error("Destination exists");
    fs.renameSync(path.join(PROJECTS_DIR, name), path.join(PROJECTS_DIR, destination));
    if (activeProjectName() === name) setActiveProject(destination);
    return;
  }

  // new, import and switch all end by activating the project.
  if (!listProjects().includes(name)) throw Error("Unknown project");
  const closed = readJson<Partial<Config>>(path.join(PROJECTS_DIR, name, "config.json")).closed;
  if (closed) throw Error(`Project ${name} was closed on ${closed.date}; reopen it first with: roadmap project reopen ${name}`);
  setActiveProject(name);
  console.log("Active project:", name);
}

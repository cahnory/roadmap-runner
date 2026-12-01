// Project registry: each project lives in projects/<name> with its own config, prompts, queue and state.
import fs from "node:fs";
import path from "node:path";

import { readJson, writeJsonAtomic } from "./json.ts";
import { ACTIVE_PROJECT_FILE, PACKAGE_DIR, PROJECTS_DIR } from "./paths.ts";
import type { Queue } from "./types.ts";

export function validProjectName(name: string | undefined): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(name ?? "")) throw Error("Invalid project name");
  return name!;
}

export function listProjects(): string[] {
  fs.mkdirSync(PROJECTS_DIR, { recursive: true });
  return fs
    .readdirSync(PROJECTS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
}

export function activeProjectName(): string | null {
  if (!fs.existsSync(ACTIVE_PROJECT_FILE)) return null;
  return validProjectName(readJson<{ name: string }>(ACTIVE_PROJECT_FILE).name);
}

export function setActiveProject(name: string): void {
  writeJsonAtomic(ACTIVE_PROJECT_FILE, { name: validProjectName(name) });
}

/**
 * Creates a project. With `source`, copies its queue, state and prompts (import from a legacy runner folder);
 * otherwise starts from an empty queue and the template prompts.
 */
export function createProject(name: string, source: string | null, roadmaps: string[]): string {
  const destination = path.join(PROJECTS_DIR, validProjectName(name));

  if (source) {
    if (!fs.existsSync(path.join(source, "queue.json"))) throw Error("Missing source queue.json");
    if (fs.existsSync(path.join(source, "state", "lock"))) throw Error("Legacy lock exists; inspect first");
  }

  // Created atomically: `project new` without activation runs without the global lock.
  fs.mkdirSync(PROJECTS_DIR, { recursive: true });
  try {
    fs.mkdirSync(destination);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw Error("Project already exists: " + name);
    throw error;
  }
  if (source) {
    for (const entry of ["queue.json", "state", "prompts"]) {
      const from = path.join(source, entry);
      if (fs.existsSync(from)) fs.cpSync(from, path.join(destination, entry), { recursive: true });
    }
  } else {
    fs.cpSync(path.join(PACKAGE_DIR, "templates", "prompts"), path.join(destination, "prompts"), {
      recursive: true,
    });
  }
  writeJsonAtomic(path.join(destination, "config.json"), roadmaps.length ? { roadmaps } : {});
  return destination;
}

/**
 * The queue of the project in `projectDir`: the live one (state/queue.json) once the runner has saved it,
 * else the optional seed (queue.json, hand-written tasks to start with), else an empty queue.
 */
export function readQueueIn(projectDir: string): Queue {
  for (const file of [path.join(projectDir, "state", "queue.json"), path.join(projectDir, "queue.json")]) {
    if (fs.existsSync(file)) return readJson<Queue>(file);
  }
  return [];
}

export const readProjectQueue = (name: string): Queue => readQueueIn(path.join(PROJECTS_DIR, validProjectName(name)));

// The active project, once loaded: its directories and its merged configuration.
import os from "node:os";
import fs from "node:fs";
import path from "node:path";

import { readJson } from "./json.ts";
import { DATA_DIR, PROJECTS_DIR, setWorkRoot } from "./paths.ts";
import { activeProjectName } from "./projects.ts";
import type { Config } from "./types.ts";
import { dim } from "./view.ts";

let globalConfigCache: Config | null = null;

/** The repository's config.json in the data directory, read on first use. */
export function globalConfig(): Config {
  if (globalConfigCache) return globalConfigCache;
  const file = path.join(DATA_DIR, "config.json");
  if (!fs.existsSync(file)) {
    throw Error(`Missing ${file}: create the data directory and its config.json (see config.example.json in the package), or set ROADMAP_RUNNER_DIR`);
  }
  return (globalConfigCache = readJson<Config>(file));
}

export interface LoadedProject {
  name: string;
  dir: string;
  stateDir: string;
  /** Live queue (state/queue.json); the optional seed queue.json is read only until the first save. */
  queueFile: string;
  /** Global config shallowly overridden by the project's config.json. */
  config: Config;
  /** Profile names, in config order. */
  profiles: string[];
}

let loaded: LoadedProject | null = null;

export function loadProject(): LoadedProject {
  const name = activeProjectName();
  if (!name) throw Error("No active project; use roadmap project import or roadmap project new");

  const dir = path.join(PROJECTS_DIR, name);
  const stateDir = path.join(dir, "state");
  const config: Config = { ...globalConfig(), ...readJson<Partial<Config>>(path.join(dir, "config.json")) };
  if (config.closed) {
    throw Error(`Project ${name} was closed on ${config.closed.date}; reopen it with: roadmap project reopen ${name}, or switch to another project with: roadmap project switch`);
  }
  if (config.worktree) {
    if (!fs.existsSync(config.worktree.path)) {
      throw Error(`The worktree of project ${name} is missing (${config.worktree.path}); recreate it with: roadmap project worktree ${name}`);
    }
    setWorkRoot(config.worktree.path);
  }
  loaded = {
    name,
    dir,
    stateDir,
    queueFile: path.join(stateDir, "queue.json"),
    config,
    profiles: Object.keys(config.profiles),
  };
  console.log(dim(`Project: ${name}${config.worktree ? ` · ${config.worktree.branch} in ${config.worktree.path}` : ""}`));
  return loaded;
}

/** The loaded project; throws if loadProject() has not run. */
export function project(): LoadedProject {
  if (!loaded) throw Error("Project not loaded");
  return loaded;
}

export const loadedProject = (): LoadedProject | null => loaded;

/** Scratch space outside the repository (never committed); Claude gets it via --add-dir. */
export function scratchDir(): string {
  const dir = path.join(os.tmpdir(), "roadmap-runner", project().name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** The project's checkpoints (agent handoff notes); Claude gets it via --add-dir, as it may sit outside a worktree. */
export function checkpointsDir(): string {
  const dir = path.join(project().stateDir, "checkpoints");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

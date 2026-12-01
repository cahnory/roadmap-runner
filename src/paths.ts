import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The installed package (parent of src/ or dist/): schemas and prompt templates. */
export const PACKAGE_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/** Name of the per-repository data directory, at the repository root (like .git). */
export const DATA_DIR_NAME = ".roadmap-runner";

/**
 * The repository's data directory: ROADMAP_RUNNER_DIR when set, else `.roadmap-runner` at the root of
 * the main worktree of the repository containing the working directory (found through git's common
 * dir, so every worktree of a repository shares it), else in the working directory.
 */
function findDataDir(): string {
  const override = process.env.ROADMAP_RUNNER_DIR;
  if (override) return path.resolve(override);
  try {
    const commonDir = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return path.join(path.dirname(commonDir), DATA_DIR_NAME);
  } catch {
    return path.resolve(DATA_DIR_NAME);
  }
}

/** Runner data for this repository: config, projects, state, grants. Untracked. */
export const DATA_DIR = findDataDir();

/** The repository the runner works on. */
export const REPO_ROOT = path.dirname(DATA_DIR);

/** Global lock: one runner operation at a time. Holds the runner pid. */
export const LOCK_DIR = path.join(DATA_DIR, "state", "lock");

/** Quota cooldowns, shared by all projects. */
export const QUOTA_FILE = path.join(DATA_DIR, "state", "quotas.json");

export const PROJECTS_DIR = path.join(DATA_DIR, "projects");

export const ACTIVE_PROJECT_FILE = path.join(DATA_DIR, "active-project.json");

/**
 * Where agents work, git runs and validation checks: the main checkout (REPO_ROOT), or the active
 * project's own worktree once the project is loaded (project.ts).
 */
let workRoot = REPO_ROOT;
export const WORK_ROOT = (): string => workRoot;
export const setWorkRoot = (dir: string): void => {
  workRoot = dir;
};

/** Path relative to the work root for display and prompts; absolute when outside it (runner data seen from a worktree). */
export const relativeToRepo = (file: string): string => {
  const relative = path.relative(workRoot, file);
  return relative.startsWith("..") || path.isAbsolute(relative) ? file : relative;
};

// Synchronous process helpers and the git queries the runner relies on.
import { spawnSync, type SpawnSyncOptions } from "node:child_process";

import { REPO_ROOT } from "./paths.ts";

/** Runs a command from the repository root and captures its output as text. */
export function run(command: string, argv: string[], options: SpawnSyncOptions = {}) {
  return spawnSync(command, argv, {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 128 * 1024 * 1024,
    ...options,
  }) as ReturnType<typeof spawnSync> & { stdout: string | null; stderr: string | null };
}

/** Runs a command and returns its trimmed stdout; throws on a non-zero exit. */
export function checked(command: string, argv: string[], options: SpawnSyncOptions = {}): string {
  const result = run(command, argv, options);
  if (result.status !== 0) {
    throw Error(`${command} ${argv.join(" ")} failed: ${result.error ?? result.stderr ?? result.status}`);
  }
  return result.stdout?.trim() ?? "";
}

export const git = (...argv: string[]): string => checked("git", argv);

/** The project's files: the whole repository except the runner itself. */
const PROJECT_PATHS = [".", ":(top,exclude).roadmap-runner/**"];

/** Porcelain status of project files (empty when clean). */
export const dirtyFiles = (): string =>
  git("status", "--porcelain", "--untracked-files=all", "--", ...PROJECT_PATHS);

export const headCommit = (): string => git("rev-parse", "HEAD");

export const stagedFiles = (): string => git("diff", "--cached", "--name-only");

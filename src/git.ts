// Synchronous process helpers and the git queries the runner relies on.
import { spawnSync, type SpawnSyncOptions } from "node:child_process";

import { WORK_ROOT } from "./paths.ts";

/** Runs a command from the repository root and captures its output as text. */
export function run(command: string, argv: string[], options: SpawnSyncOptions = {}) {
  return spawnSync(command, argv, {
    cwd: WORK_ROOT(),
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

// Stashes ---------------------------------------------------------------------------------------
// refs/stash is shared by every worktree of a repository and by the user's own `git stash`, so the
// runner never relies on "the latest stash": it identifies its entry by hash.

interface StashEntry {
  hash: string;
  /** stash@{n}, valid until the stash list changes. */
  ref: string;
  /** Reflog subject, e.g. "On main: roadmap rescope: DIA-14-3". */
  subject: string;
}

const stashEntries = (): StashEntry[] =>
  git("stash", "list", "--format=%H%x09%gd%x09%gs")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [hash = "", ref = "", subject = ""] = line.split("\t");
      return { hash, ref, subject };
    });

/** Stashes the project's changes, untracked files included, and returns the stash commit. */
export function stashPush(message: string): string {
  git("stash", "push", "-u", "-m", message);
  if (dirtyFiles()) throw Error(`Project changes remain after stashing (${message}); inspect the worktree and git stash list.`);
  // Newest first: the first entry with this message is the one just pushed.
  const entry = stashEntries().find((e) => e.subject.endsWith(`: ${message}`));
  if (!entry) throw Error(`Stash "${message}" not found in git stash list`);
  return entry.hash;
}

/** Applies the stash `hash` (index included), then drops that entry; on conflict it stays in the list. */
export function stashRestore(hash: string): void {
  git("stash", "apply", "--index", hash);
  const entry = stashEntries().find((e) => e.hash === hash);
  if (entry) git("stash", "drop", entry.ref);
}

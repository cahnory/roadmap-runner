// Project worktrees: each project can work in its own Git worktree, on its own branch, so the main
// checkout stays free for the user and the project's commits are delivered when the user chooses.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { log } from "@clack/prompts";

import { checked } from "./git.ts";
import { readJson, writeJsonAtomic } from "./json.ts";
import { PROJECTS_DIR, REPO_ROOT } from "./paths.ts";
import { globalConfig } from "./project.ts";
import { readProjectQueue, validProjectName } from "./projects.ts";
import { isUnresolved } from "./queue.ts";
import { installCommand } from "./repository.ts";
import type { Config, ProjectWorktree } from "./types.ts";

const gitIn = (cwd: string, ...argv: string[]): string => checked("git", argv, { cwd });

const projectConfigFile = (name: string): string => path.join(PROJECTS_DIR, validProjectName(name), "config.json");

function projectConfig(name: string): Partial<Config> {
  const file = projectConfigFile(name);
  if (!fs.existsSync(file)) throw Error(`Unknown project: ${name}`);
  return readJson<Partial<Config>>(file);
}

/** Default location: a sibling of the repository, `<repo>.worktrees/<project>`. */
export const defaultWorktreePath = (name: string): string =>
  path.join(path.dirname(REPO_ROOT), `${path.basename(REPO_ROOT)}.worktrees`, name);

function assertNoUnresolvedTask(name: string, action: string): void {
  const task = readProjectQueue(name).find(isUnresolved);
  if (task) {
    throw Error(`Project ${name} has an unresolved task (${task.id}, ${task.status}); resume, retry or recover it before ${action}.`);
  }
}

/** Runs the setup commands in the worktree, showing their output. Returns false if one fails. */
function setUp(dir: string, config: Partial<Config>): boolean {
  const install = installCommand();
  const commands = config.worktreeSetup ?? globalConfig().worktreeSetup ?? (install ? [install] : []);
  for (const [command, ...args] of commands) {
    if (!command) continue;
    log.step(`Setup: ${[command, ...args].join(" ")}`);
    const result = spawnSync(command, args, { cwd: dir, stdio: "inherit" });
    if (result.status !== 0) {
      log.warn(`Setup command failed (${result.error?.message ?? `exit ${result.status}`}). Fix it in ${dir}, or set "worktreeSetup" in the project's config.json, then run this command again.`);
      return false;
    }
  }
  // A run needs a clean worktree: name what the setup left behind instead of failing later.
  const left = gitIn(dir, "status", "--porcelain", "--untracked-files=all");
  if (left) {
    log.warn(`Setup left changes in ${dir}; a run needs a clean worktree. Ignore these files in .gitignore, commit them, or adjust "worktreeSetup":\n${left}`);
    return false;
  }
  return true;
}

/**
 * Gives the project its own worktree on branch roadmap/<name>, started from `base` (default: the main
 * checkout's current branch), runs the setup, and records it in the project's config. Running it again
 * on a project that has one only reruns the setup.
 */
export function createProjectWorktree(name: string, base: string | undefined): ProjectWorktree {
  const config = projectConfig(name);
  if (config.worktree && fs.existsSync(config.worktree.path)) {
    log.info(`Project ${name} already works in ${config.worktree.path} (${config.worktree.branch}); running its setup again.`);
    setUp(config.worktree.path, config);
    return config.worktree;
  }
  // Without a worktree, the project's unfinished work would be in the main checkout.
  if (!config.worktree) assertNoUnresolvedTask(name, "moving it to a worktree");

  const branch = config.worktree?.branch ?? `roadmap/${name}`;
  const dir = config.worktree?.path ?? defaultWorktreePath(name);
  const startFrom = base ?? config.worktree?.base ?? currentBranch();
  if (fs.existsSync(dir)) throw Error(`${dir} already exists; move it away or choose another project name.`);

  const branchExists = spawnSync("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: REPO_ROOT }).status === 0;
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  if (branchExists) gitIn(REPO_ROOT, "worktree", "add", dir, branch);
  else gitIn(REPO_ROOT, "worktree", "add", "-b", branch, dir, startFrom);

  const worktree: ProjectWorktree = { path: dir, branch, base: startFrom };
  writeJsonAtomic(projectConfigFile(name), { ...config, worktree });
  log.success(`Project ${name} now works in ${dir}, on ${branch}${branchExists ? " (existing branch)" : ` (from ${startFrom})`}.`);
  setUp(dir, config);
  return worktree;
}

function currentBranch(): string {
  const branch = gitIn(REPO_ROOT, "rev-parse", "--abbrev-ref", "HEAD");
  if (branch === "HEAD") throw Error("The main checkout is on a detached HEAD; name the base branch with --base.");
  return branch;
}

/**
 * Merges the base branch into the project's branch, so the project sees your own commits and roadmap
 * edits. Needs a clean worktree and no task in progress; on conflict the merge is undone and the
 * conflicting files are listed.
 */
export function syncProjectWorktree(name: string): void {
  const { worktree } = projectConfig(name);
  if (!worktree) throw Error(`Project ${name} works in the main checkout; nothing to sync. Give it a worktree with: roadmap project worktree ${name}`);
  assertNoUnresolvedTask(name, "syncing");
  if (gitIn(worktree.path, "status", "--porcelain", "--untracked-files=all")) {
    throw Error(`The worktree ${worktree.path} has uncommitted changes; commit or stash them first.`);
  }
  const merge = spawnSync("git", ["merge", "--no-edit", worktree.base], { cwd: worktree.path, encoding: "utf8" });
  if (merge.status === 0) {
    log.success(`${worktree.branch}: ${merge.stdout.trim().split("\n")[0] || `merged ${worktree.base}`}`);
    return;
  }
  const conflicts = spawnSync("git", ["diff", "--name-only", "--diff-filter=U"], { cwd: worktree.path, encoding: "utf8" }).stdout.trim();
  spawnSync("git", ["merge", "--abort"], { cwd: worktree.path });
  throw Error(
    conflicts
      ? `Merging ${worktree.base} into ${worktree.branch} conflicts in:\n${conflicts}\nThe merge was undone. Merge by hand in ${worktree.path} (git merge ${worktree.base}), then run the runner again.`
      : `git merge ${worktree.base} failed in ${worktree.path}:\n${merge.stderr.trim()}`,
  );
}

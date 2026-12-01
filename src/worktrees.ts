// Project worktrees: each project can work in its own Git worktree, on its own branch, so the main
// checkout stays free for the user and the project's commits are delivered when the user chooses.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { log } from "@clack/prompts";

import { checked } from "./git.ts";
import { readJson, writeJsonAtomic } from "./json.ts";
import { ACTIVE_PROJECT_FILE, PROJECTS_DIR, REPO_ROOT } from "./paths.ts";
import { globalConfig } from "./project.ts";
import { activeProjectName, readProjectQueue, validProjectName } from "./projects.ts";
import { isUnresolved } from "./queue.ts";
import { installCommand } from "./repository.ts";
import type { Config, ProjectClosure, ProjectWorktree } from "./types.ts";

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

/** The upstream of `branch` (e.g. origin/main), or null. */
function upstreamOf(branch: string): string | null {
  const result = spawnSync("git", ["rev-parse", "--abbrev-ref", "--verify", "--quiet", `${branch}@{upstream}`], { cwd: REPO_ROOT, encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : null;
}

/**
 * True when `target` already contains everything `branch` changed: the branch is an ancestor (merge or
 * fast-forward), or merging it would leave the target's tree unchanged (squash or rebase merges).
 */
function isMergedInto(branch: string, target: string): boolean {
  const verify = spawnSync("git", ["rev-parse", "--verify", "--quiet", `${target}^{commit}`], { cwd: REPO_ROOT });
  if (verify.status !== 0) return false;
  if (spawnSync("git", ["merge-base", "--is-ancestor", branch, target], { cwd: REPO_ROOT }).status === 0) return true;
  const merge = spawnSync("git", ["merge-tree", "--write-tree", target, branch], { cwd: REPO_ROOT, encoding: "utf8" });
  return merge.status === 0 && merge.stdout.split("\n")[0]!.trim() === gitIn(REPO_ROOT, "rev-parse", `${target}^{tree}`);
}

/**
 * Closes a finished project: checks that its work is delivered (branch merged into its base or the base's
 * upstream, nothing uncommitted, no task left), removes its worktree and branch, records the closure in its
 * config and deactivates it. The project's data (queue, logs, stats) stays. `force` skips the checks.
 */
export function closeProject(name: string, force: boolean): void {
  const config = projectConfig(name);
  if (config.closed) throw Error(`Project ${name} is already closed (${config.closed.date}).`);
  assertNoUnresolvedTask(name, "closing it");
  const pending = readProjectQueue(name).filter((task) => task.status === "pending");
  if (pending.length && !force) {
    throw Error(`Project ${name} still has ${pending.length} pending task(s) (${pending.map((t) => t.id).join(", ")}); finish them, or close anyway with --force.`);
  }

  const closure: ProjectClosure = { date: new Date().toISOString().slice(0, 10) };
  const { worktree } = config;
  if (worktree) {
    const branchExists = spawnSync("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${worktree.branch}`], { cwd: REPO_ROOT }).status === 0;
    if (fs.existsSync(worktree.path)) {
      const changes = gitIn(worktree.path, "status", "--porcelain", "--untracked-files=all");
      if (changes && !force) {
        throw Error(`The worktree ${worktree.path} has uncommitted changes; commit, deliver or remove them, or close anyway with --force (they are lost):\n${changes}`);
      }
    }
    if (branchExists) {
      closure.branch = worktree.branch;
      closure.commit = gitIn(REPO_ROOT, "rev-parse", `refs/heads/${worktree.branch}`);
      const upstream = upstreamOf(worktree.base);
      if (upstream) {
        // A pull request merged on the server is only visible once its upstream is fetched.
        const [remote, ...rest] = upstream.split("/");
        const fetch = spawnSync("git", ["fetch", "--quiet", remote!, rest.join("/")], { cwd: REPO_ROOT, encoding: "utf8" });
        if (fetch.status !== 0) log.warn(`Could not fetch ${upstream} (${fetch.stderr.trim() || `exit ${fetch.status}`}); checking against the last fetched state.`);
      }
      const targets = [worktree.base, ...(upstream ? [upstream] : [])];
      const mergedInto = targets.find((target) => isMergedInto(worktree.branch, target));
      if (!mergedInto && !force) {
        throw Error(`${worktree.branch} is not merged into ${targets.join(" or ")}; deliver it first (push it and merge its pull request), or close anyway with --force (its last commit, ${closure.commit.slice(0, 10)}, is recorded in the project's config).`);
      }
      if (mergedInto) log.info(`${worktree.branch} is merged into ${mergedInto}.`);
    }
    if (fs.existsSync(worktree.path)) {
      gitIn(REPO_ROOT, "worktree", "remove", ...(force ? ["--force"] : []), worktree.path);
      log.success(`Removed the worktree ${worktree.path}.`);
    } else {
      gitIn(REPO_ROOT, "worktree", "prune");
    }
    if (branchExists) {
      // -D: a squash-merged branch is not an ancestor of its base, and the merge was checked above.
      gitIn(REPO_ROOT, "branch", "-D", worktree.branch);
      log.success(`Deleted the branch ${worktree.branch} (was ${closure.commit!.slice(0, 10)}).`);
      const remote = upstreamOf(worktree.base)?.split("/")[0] ?? "origin";
      const onRemote = spawnSync("git", ["rev-parse", "--verify", "--quiet", `refs/remotes/${remote}/${worktree.branch}`], { cwd: REPO_ROOT }).status === 0;
      if (onRemote) log.info(`The branch also exists on ${remote}; delete it there if you no longer need it: git push ${remote} --delete ${worktree.branch}`);
    }
  }

  const { worktree: _removed, ...rest } = config;
  writeJsonAtomic(projectConfigFile(name), { ...rest, closed: closure });
  if (activeProjectName() === name) {
    fs.rmSync(ACTIVE_PROJECT_FILE, { force: true });
    log.info("No project is active now; choose one with: roadmap project switch");
  }
  log.success(`Closed project ${name}. Its roadmap stays in the repository; its queue, logs and stats stay in ${path.join(PROJECTS_DIR, name)}.`);
}

/** Reopens a closed project. Its worktree is not recreated: use `roadmap project worktree` for that. */
export function reopenProject(name: string): void {
  const { closed, ...config } = projectConfig(name);
  if (!closed) throw Error(`Project ${name} is not closed.`);
  writeJsonAtomic(projectConfigFile(name), config);
  const recover = closed.branch && closed.commit ? ` Its branch was ${closed.branch} at ${closed.commit.slice(0, 10)} when it was closed (git branch ${closed.branch} ${closed.commit} brings it back).` : "";
  log.success(`Reopened project ${name}.${recover} Give it a worktree with: roadmap project worktree ${name}`);
}

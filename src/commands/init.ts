// roadmap init: give the repository its data directory (.roadmap-runner), a config.json fitted to it
// (validation command, available agent CLIs), the Git exclude line, and a first project with its roadmap.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { git } from "../git.ts";
import { readJson, writeJsonAtomic } from "../json.ts";
import { manifest, packageManager } from "../repository.ts";
import { DATA_DIR, DATA_DIR_NAME, PACKAGE_DIR, PROJECTS_DIR, REPO_ROOT } from "../paths.ts";
import { activeProjectName, createProject, listProjects, setActiveProject, validProjectName } from "../projects.ts";
import { providerOf } from "../providers/argv.ts";
import type { Config, ProviderName } from "../types.ts";

export interface InitResult {
  notes: string[];
  configFile: string;
  /** False when config.json already existed and was kept. */
  createdConfig: boolean;
  /** The project created by this call, if any. */
  project: string | null;
  /** Roadmap files created from the starter template. */
  starterRoadmaps: string[];
}

/**
 * Where `command` runs from: itself when it is an executable path or on PATH, else the default
 * install location of the native installers (~/.local/bin, used by Claude Code); null when missing.
 */
function locate(command: string): string | null {
  const executable = (file: string) => {
    try {
      fs.accessSync(file, fs.constants.X_OK);
      return fs.statSync(file).isFile();
    } catch {
      return false;
    }
  };
  if (command.includes("/")) return executable(command) ? command : null;
  if ((process.env.PATH ?? "").split(path.delimiter).some((dir) => dir && executable(path.join(dir, command)))) {
    return command;
  }
  const local = path.join(os.homedir(), ".local", "bin", command);
  return executable(local) ? local : null;
}

/** The validation command: the package's `check` script, else `test`; null when there is neither. */
function validationCommand(): string[] | null {
  const scripts = manifest()?.scripts;
  const script = ["check", "test"].find((name) => scripts?.[name]);
  return script ? [packageManager()!, "run", script] : null;
}

/** Keeps the profiles whose provider CLI is installed, and the planner and reviewer lists that use them. */
function keepAvailableProfiles(config: Config, notes: string[]): Config {
  const providers = { ...config.providers };
  const found = new Map<ProviderName, string | null>();
  for (const provider of new Set(Object.values(config.profiles).map(providerOf))) {
    const command = providers[provider]?.command ?? provider;
    const location = locate(command);
    found.set(provider, location);
    if (location && location !== command) {
      providers[provider] = { ...providers[provider], command: location };
      notes.push(`${command} is not on PATH; using ${location}.`);
    }
  }
  const missing = [...found].filter(([, location]) => !location).map(([provider]) => provider);
  const profiles = Object.fromEntries(Object.entries(config.profiles).filter(([, profile]) => found.get(providerOf(profile))));
  if (!Object.keys(profiles).length) {
    notes.push("Neither Claude Code (claude) nor Codex (codex) was found on PATH: install one, or set providers.<name>.command in config.json.");
    return config;
  }
  for (const provider of missing) notes.push(`${provider} was not found on PATH: its profiles were left out.`);
  const keep = (names: string[] | undefined) => names?.filter((name) => name in profiles);
  const plannerProfiles = keep(config.plannerProfiles);
  const reviewers = keep(config.approvals?.reviewers);
  const review = config.review ? { ...config.review } : config.review;
  if (review) {
    const codeReviewers = keep(review.profiles);
    // With no reviewer left, reviews fall back to the planner profiles.
    if (codeReviewers?.length) review.profiles = codeReviewers;
    else delete review.profiles;
  }
  return {
    ...config,
    profiles,
    providers,
    ...(plannerProfiles ? { plannerProfiles } : {}),
    ...(config.approvals ? { approvals: { ...config.approvals, ...(reviewers ? { reviewers } : {}) } } : {}),
    ...(review !== undefined ? { review } : {}),
  };
}

/** Adds the data directory to the repository's .git/info/exclude, once. */
function excludeDataDir(notes: string[]): void {
  const exclude = path.join(git("rev-parse", "--path-format=absolute", "--git-common-dir"), "info", "exclude");
  const line = `/${DATA_DIR_NAME}/`;
  const current = fs.existsSync(exclude) ? fs.readFileSync(exclude, "utf8") : "";
  if (current.split("\n").some((l) => l.trim() === line)) return;
  fs.mkdirSync(path.dirname(exclude), { recursive: true });
  fs.appendFileSync(exclude, `${current && !current.endsWith("\n") ? "\n" : ""}${line}\n`);
  notes.push(`Added ${line} to .git/info/exclude: the runner's data stays out of commits.`);
}

/**
 * Sets the repository up without stopping on what a new user can fix later: an existing config is
 * kept, a missing roadmap is created from the starter template, an existing project is left alone.
 * Only a repository without Git is refused, since the runner commits.
 */
/** The runner commits each task, so it needs a Git repository. */
export function assertGitRepository(): void {
  try {
    git("rev-parse", "--git-dir");
  } catch {
    throw Error("roadmap init needs a Git repository: the runner commits each task. Run `git init` first.");
  }
}

export function init(projectName: string, roadmaps: string[], worktree?: boolean): InitResult {
  assertGitRepository();
  const notes: string[] = [];
  const configFile = path.join(DATA_DIR, "config.json");
  const createdConfig = !fs.existsSync(configFile);
  if (createdConfig) {
    let config = keepAvailableProfiles(readJson<Config>(path.join(PACKAGE_DIR, "config.example.json")), notes);
    const validation = validationCommand();
    if (validation) {
      config = { ...config, validation: [validation] };
      notes.push(`Validation: ${validation.join(" ")} must pass before each commit.`);
    } else {
      notes.push('No check or test script found: set "validation" in config.json to the command that checks your code.');
    }
    if (worktree !== undefined) config = { ...config, worktreeByDefault: worktree };
    if (worktree) notes.push("Each project works in its own worktree and branch by default (worktreeByDefault).");
    writeJsonAtomic(configFile, config);
  } else {
    notes.push("config.json already exists: kept as it is.");
  }
  excludeDataDir(notes);

  // A repository that already has projects gets a new one only when roadmaps are named.
  const starterRoadmaps: string[] = [];
  let project: string | null = null;
  if (roadmaps.length || !listProjects().length) {
    if (!roadmaps.length) roadmaps = ["ROADMAP.md"];
    if (fs.existsSync(path.join(PROJECTS_DIR, validProjectName(projectName)))) {
      notes.push(`Project ${projectName} already exists: left as it is. Use --project <name> for another one.`);
    } else {
      for (const roadmap of roadmaps) {
        const file = path.join(REPO_ROOT, roadmap);
        if (fs.existsSync(file)) continue;
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.copyFileSync(path.join(PACKAGE_DIR, "templates", "roadmap.md"), file);
        starterRoadmaps.push(roadmap);
      }
      createProject(projectName, null, roadmaps);
      if (!activeProjectName()) setActiveProject(projectName);
      project = projectName;
    }
  }
  return { notes, configFile, createdConfig, project, starterRoadmaps };
}

// roadmap init: give the repository its data directory (.roadmap-runner), a config.json fitted to it
// (validation command, available agent CLIs), the Git exclude line, and optionally a first project.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { git } from "../git.ts";
import { readJson, writeJsonAtomic } from "../json.ts";
import { DATA_DIR, DATA_DIR_NAME, PACKAGE_DIR, REPO_ROOT } from "../paths.ts";
import { activeProjectName, createProject, setActiveProject } from "../projects.ts";
import { providerOf } from "../providers/argv.ts";
import type { Config, ProviderName } from "../types.ts";

export interface InitResult {
  notes: string[];
  project: string | null;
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

/** The repository's package manager, from package.json's packageManager or the lockfile. */
function packageManager(manifest: { packageManager?: string }): string {
  const declared = manifest.packageManager?.split("@")[0];
  if (declared) return declared;
  const lockfiles: [string, string][] = [
    ["pnpm-lock.yaml", "pnpm"],
    ["yarn.lock", "yarn"],
    ["bun.lock", "bun"],
    ["bun.lockb", "bun"],
  ];
  return lockfiles.find(([file]) => fs.existsSync(path.join(REPO_ROOT, file)))?.[1] ?? "npm";
}

/** The validation command: the package's `check` script, else `test`; null when there is neither. */
function validationCommand(): string[] | null {
  const file = path.join(REPO_ROOT, "package.json");
  if (!fs.existsSync(file)) return null;
  const manifest = readJson<{ packageManager?: string; scripts?: Record<string, string> }>(file);
  const script = ["check", "test"].find((name) => manifest.scripts?.[name]);
  return script ? [packageManager(manifest), "run", script] : null;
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
  return {
    ...config,
    profiles,
    providers,
    ...(plannerProfiles ? { plannerProfiles } : {}),
    ...(config.approvals ? { approvals: { ...config.approvals, ...(reviewers ? { reviewers } : {}) } } : {}),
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

export function init(projectName: string, roadmaps: string[]): InitResult {
  try {
    git("rev-parse", "--git-dir");
  } catch {
    throw Error("Run roadmap init inside a Git repository.");
  }
  const configFile = path.join(DATA_DIR, "config.json");
  if (fs.existsSync(configFile)) throw Error(`Already initialized: ${configFile} exists.`);

  // Named roadmaps must exist; without any, ROADMAP.md is used when there is one.
  for (const roadmap of roadmaps) {
    if (!fs.existsSync(path.join(REPO_ROOT, roadmap))) throw Error(`Missing roadmap: ${roadmap} (relative to the repository root)`);
  }
  if (!roadmaps.length && fs.existsSync(path.join(REPO_ROOT, "ROADMAP.md"))) roadmaps = ["ROADMAP.md"];

  const notes: string[] = [];
  let config = keepAvailableProfiles(readJson<Config>(path.join(PACKAGE_DIR, "config.example.json")), notes);
  const validation = validationCommand();
  if (validation) {
    config = { ...config, validation: [validation] };
    notes.push(`Validation: ${validation.join(" ")} must pass before each commit.`);
  } else {
    notes.push(`No check or test script found: set "validation" in ${path.relative(process.cwd(), configFile)} before running.`);
  }
  writeJsonAtomic(configFile, config);
  excludeDataDir(notes);

  let project: string | null = null;
  if (roadmaps.length) {
    createProject(projectName, null, roadmaps);
    if (!activeProjectName()) setActiveProject(projectName);
    project = projectName;
  }
  return { notes, project };
}

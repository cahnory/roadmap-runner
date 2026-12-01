// What the runner can tell about the repository it works on, from the main checkout.
import fs from "node:fs";
import path from "node:path";

import { readJson } from "./json.ts";
import { REPO_ROOT } from "./paths.ts";

interface Manifest {
  packageManager?: string;
  scripts?: Record<string, string>;
}

export function manifest(): Manifest | null {
  const file = path.join(REPO_ROOT, "package.json");
  return fs.existsSync(file) ? readJson<Manifest>(file) : null;
}

/** The package manager, from package.json's packageManager or the lockfile; null without package.json. */
export function packageManager(): string | null {
  const pkg = manifest();
  if (!pkg) return null;
  const declared = pkg.packageManager?.split("@")[0];
  if (declared) return declared;
  const lockfiles: [string, string][] = [
    ["pnpm-lock.yaml", "pnpm"],
    ["yarn.lock", "yarn"],
    ["bun.lock", "bun"],
    ["bun.lockb", "bun"],
  ];
  return lockfiles.find(([file]) => fs.existsSync(path.join(REPO_ROOT, file)))?.[1] ?? "npm";
}

/** The command that installs dependencies exactly as locked, for a fresh worktree; null when there is nothing to install. */
export function installCommand(): string[] | null {
  switch (packageManager()) {
    case null:
      return null;
    case "pnpm":
      return ["pnpm", "install", "--frozen-lockfile"];
    case "yarn":
      return ["yarn", "install", "--immutable"];
    case "bun":
      return ["bun", "install", "--frozen-lockfile"];
    default:
      return fs.existsSync(path.join(REPO_ROOT, "package-lock.json")) ? ["npm", "ci"] : ["npm", "install", "--no-package-lock"];
  }
}

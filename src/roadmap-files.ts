// Roadmaps that Git ignores live only in the main checkout. A project working in its own worktree gets
// a copy before each agent session (the ignore rules of .git/info/exclude apply to every worktree, so
// the copy stays out of commits) and the runner copies the agent's edits back afterwards. Tracked
// roadmaps need none of this: they are part of the project's branch. Tracking is the user's choice.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { run } from "./git.ts";
import { REPO_ROOT, WORK_ROOT } from "./paths.ts";
import { loadedProject } from "./project.ts";
import { warn } from "./view.ts";

const hash = (file: string): string => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

/** Main-checkout content hash of each roadmap copied in, as it was when copied. */
const copied = new Map<string, string>();

function roadmapFiles(): string[] {
  const config = loadedProject()?.config;
  if (!config) return [];
  const files = [...(config.roadmaps ?? ["ROADMAP.md"]), ...(config.contextSections ?? []).map((s) => s.file)];
  return [...new Set(files)];
}

const inWorktree = (): boolean => path.resolve(WORK_ROOT()) !== path.resolve(REPO_ROOT);
/** Whether Git tracks the file in the work root. */
export const isTracked = (file: string): boolean => run("git", ["ls-files", "--error-unmatch", "--", file]).status === 0;
const tracked = isTracked;
const ignored = (file: string): boolean => run("git", ["check-ignore", "-q", "--", file]).status === 0;

/** Copies the ignored roadmaps of the main checkout into the project's worktree. */
export function copyRoadmapsIn(): void {
  if (!inWorktree()) return;
  for (const file of roadmapFiles()) {
    const source = path.join(REPO_ROOT, file);
    if (tracked(file) || !fs.existsSync(source)) continue;
    if (!ignored(file)) {
      throw Error(`${file} is neither tracked nor ignored by Git, so it cannot follow the project into its worktree. Commit it, or ignore it (e.g. in .git/info/exclude).`);
    }
    const target = path.join(WORK_ROOT(), file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
    copied.set(file, hash(source));
  }
}

/**
 * Copies the agent's roadmap edits back to the main checkout. If the main copy changed meanwhile (you
 * edited it), it is kept and the agent's version is saved beside it, with a warning.
 */
export function copyRoadmapsOut(): void {
  if (!inWorktree()) return;
  for (const [file, before] of copied) {
    const work = path.join(WORK_ROOT(), file);
    const main = path.join(REPO_ROOT, file);
    if (!fs.existsSync(work) || !fs.existsSync(main)) continue;
    const edited = hash(work);
    const current = hash(main);
    if (edited === current) continue;
    if (current === before) {
      fs.copyFileSync(work, main);
    } else {
      const extension = path.extname(main);
      const aside = `${main.slice(0, main.length - extension.length)}.from-${loadedProject()?.name ?? "runner"}${extension}`;
      fs.copyFileSync(work, aside);
      warn(`${file} changed in your checkout while the agent edited it: yours is kept, the agent's version is in ${path.relative(REPO_ROOT, aside)}. Merge what you need by hand.`);
    }
    copied.set(file, hash(main));
  }
}

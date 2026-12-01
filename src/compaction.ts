// Roadmap compaction: every task of a milestone receives its section verbatim, so the status notes that
// accumulate there cost on every later task. When a milestone closes, or its section outgrows
// compactionThresholdChars, a short tool-less session rewrites the section shorter. The runner accepts
// the rewrite only if it keeps the heading, sub-headings, checklist lines, bold-label lines, links and
// task IDs, and is shorter; then validates it and commits it on its own (tracked roadmaps) or writes it
// back to your checkout (ignored roadmaps, which have no history: "manual" by default).
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { runAgent, runOnFirstAvailableSession } from "./agent.ts";
import { commitMessageFor } from "./commits.ts";
import { plannerProfiles } from "./config.ts";
import { dirtyFiles, git, headCommit } from "./git.ts";
import { readJson, writeJsonAtomic } from "./json.ts";
import { WORK_ROOT } from "./paths.ts";
import { project } from "./project.ts";
import { isUnavailableError } from "./providers/invoke.ts";
import { QuotaExhausted } from "./quotas.ts";
import { isUnresolved, readQueue } from "./queue.ts";
import { copyRoadmapsIn, copyRoadmapsOut, isTracked } from "./roadmap-files.ts";
import { milestonesOf, projectRoadmaps, type MilestoneState } from "./roadmap-status.ts";
import type { Queue, Task } from "./types.ts";
import { assertSafe, validate } from "./validation.ts";
import { detail, info, success, warn } from "./view.ts";

export type CompactionMode = "auto" | "manual" | "off";

export interface CompactResult {
  section: string;
  commitMessage: string;
  summary: string;
}

interface Section {
  file: string;
  id: string;
  state: MilestoneState;
  /** Line range of the section's content, trailing blank lines excluded. */
  start: number;
  end: number;
  text: string;
}

/** What the last compaction (or suggestion) saw, per `<file>#<milestone>`. */
interface Record_ {
  hash: string;
  length: number;
  state: MilestoneState;
}

/** "auto" when Git tracks every roadmap (a compaction is then a reviewable commit), else "manual". */
export function compactionMode(): CompactionMode {
  const { config } = project();
  if (config.compaction) return config.compaction;
  const existing = projectRoadmaps().filter((file) => fs.existsSync(path.join(WORK_ROOT(), file)));
  return existing.every(isTracked) ? "auto" : "manual";
}

export const compactionThreshold = (): number => {
  const { config } = project();
  return config.compactionThresholdChars ?? Math.round(0.4 * (config.maxExcerptChars ?? 24000));
};

const compactionProfiles = (): string[] => project().config.compactionProfiles ?? plannerProfiles();
const hashOf = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 16);
const recordsFile = (): string => path.join(project().stateDir, "compaction.json");
const readRecords = (): Record<string, Record_> => (fs.existsSync(recordsFile()) ? readJson(recordsFile()) : {});

/** Records what a compaction left (or what a suggestion saw, under `hint:`), so it is not redone. */
function remember(section: Section, text: string, hint = false): void {
  const records = readRecords();
  records[`${hint ? "hint:" : ""}${section.file}#${section.id}`] = { hash: hashOf(text), length: text.length, state: section.state };
  writeJsonAtomic(recordsFile(), records);
}

/** Milestone sections of the project's roadmaps, in the work root. */
function sections(queue: Queue): Section[] {
  const done = queue.filter((t) => t.status === "done").map((t) => t.id);
  return projectRoadmaps().flatMap((file) => {
    const full = path.join(WORK_ROOT(), file);
    if (!fs.existsSync(full)) return [];
    const lines = fs.readFileSync(full, "utf8").split("\n");
    return milestonesOf(lines, done).map((m) => {
      let end = m.end;
      while (end > m.start + 1 && !lines[end - 1]!.trim()) end--;
      return { file, id: m.id, state: m.state, start: m.start, end, text: lines.slice(m.start, end).join("\n") };
    });
  });
}

/**
 * Why a section calls for compaction, or null: it closed since it was last seen, or it is over the
 * threshold and grew by a quarter since (so a section that cannot get under it is not redone each task).
 */
function reasonFor(section: Section, hint = false): "closed" | "size" | null {
  const previous = readRecords()[`${hint ? "hint:" : ""}${section.file}#${section.id}`];
  if (previous?.hash === hashOf(section.text)) return null;
  if (section.state === "done" && previous?.state !== "done") return "closed";
  if (section.text.length > compactionThreshold() && section.text.length > (previous?.length ?? 0) * 1.25) return "size";
  return null;
}

const HEADING = /^#{1,6}\s/;
const CHECKBOX = /^[-*] \[[ xX]\] /;
const BOLD_LABEL = /^\*\*[^*]+\*\*/;

/** Reasons to reject a rewrite; empty when it keeps what it must keep and is shorter. */
export function compactionIssues(before: string, after: string, milestone: string): string[] {
  const issues: string[] = [];
  const a = before.split("\n");
  const b = after.split("\n");
  if (a[0] !== b[0]) issues.push(`the heading line must stay exactly: ${a[0]}`);
  const same = (pick: (lines: string[]) => string[], what: string) => {
    const x = pick(a);
    const y = pick(b);
    if (x.join("\n") !== y.join("\n")) {
      const missing = x.filter((line) => !y.includes(line));
      issues.push(`${what} must stay unchanged and in order${missing.length ? `; changed or missing: ${missing.slice(0, 5).join(" | ")}` : ""}`);
    }
  };
  same((lines) => lines.filter((l) => HEADING.test(l)), "sub-headings");
  same((lines) => lines.filter((l) => CHECKBOX.test(l)), "top-level checklist lines");
  const lostLabels = a.filter((l) => BOLD_LABEL.test(l) && !b.includes(l));
  if (lostLabels.length) issues.push(`lines starting with a bold label must stay verbatim; changed or missing: ${lostLabels.slice(0, 3).join(" | ")}`);
  const links = (text: string) => new Set([...text.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]!));
  const lostLinks = [...links(before)].filter((link) => !links(after).has(link));
  if (lostLinks.length) issues.push(`every link target must remain; missing: ${lostLinks.join(", ")}`);
  const escaped = milestone.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const ids = (text: string) => new Set(text.match(new RegExp(`\\b${escaped}-\\d+(?:-[a-z0-9]+)*\\b`, "g")) ?? []);
  const lostIds = [...ids(before)].filter((id) => !ids(after).has(id));
  if (lostIds.length) issues.push(`every task ID must remain at least once; missing: ${lostIds.join(", ")}`);
  if (after.trim().length >= before.trim().length) issues.push("the section must get shorter");
  return issues;
}

const correctionPrompt = (issues: string[]): string =>
  `The runner rejected your section:\n${issues.map((i) => "- " + i).join("\n")}\nReturn the result object again, fixed, with the same schema.\n`;

/** Compacts one section. True when the rewrite was applied (and committed, for a tracked roadmap). */
async function compactSection(section: Section, reason: string): Promise<boolean> {
  const label = `${section.id} (${section.file}, ${section.text.length} chars, ${reason})`;
  info(`🗜 compacting ${label}`);
  const payload = {
    roadmap: section.file,
    milestone: section.id,
    state: section.state,
    reason,
    thresholdChars: compactionThreshold(),
    section: section.text,
  };
  let { profile, session } = await runOnFirstAvailableSession("compact", compactionProfiles(), payload);
  let result = session.result as CompactResult;
  let issues = compactionIssues(section.text, result.section ?? "", section.id);
  if (issues.length && session.sessionId) {
    session = await runAgent("compact", profile, null, { resumeId: session.sessionId, followUp: correctionPrompt(issues) });
    result = session.result as CompactResult;
    issues = compactionIssues(section.text, result.section ?? "", section.id);
  }
  if (issues.length) {
    remember(section, section.text);
    warn(`Compaction of ${section.id} rejected, roadmap unchanged:\n${issues.map((i) => "  " + i).join("\n")}`);
    return false;
  }

  const full = path.join(WORK_ROOT(), section.file);
  const original = fs.readFileSync(full, "utf8");
  const lines = original.split("\n");
  const compacted = result.section.trim();
  lines.splice(section.start, section.end - section.start, ...compacted.split("\n"));
  fs.writeFileSync(full, lines.join("\n"));
  const saved = `${section.text.length} → ${compacted.length} chars`;

  if (!isTracked(section.file)) {
    copyRoadmapsOut();
    remember(section, compacted);
    success(`🗜 ${section.id} compacted (${saved}) in your checkout's ${section.file}; it is not versioned, so check it now.`);
    return true;
  }

  const task = {
    id: `${section.id}-compaction`,
    title: `Compact ${section.id} in the roadmap`,
    commitMessage: result.commitMessage,
    baseCommit: headCommit(),
  } as Task;
  const failure = await validate(task);
  if (failure) {
    fs.writeFileSync(full, original);
    remember(section, section.text);
    warn(`Compaction of ${section.id} failed validation (${failure.command}, log: ${failure.log}); roadmap unchanged.`);
    return false;
  }
  assertSafe(task);
  const message = commitMessageFor(task);
  git("add", "--", section.file);
  git("commit", "-m", message);
  remember(section, compacted);
  success(`🗜 ${section.id} compacted (${saved})  ${message}  ${headCommit().slice(0, 7)}`);
  if (result.summary) detail(result.summary);
  return true;
}

/** After a task is committed: compacts (auto) or suggests compacting (manual) its milestone's section. */
export async function compactAfterTask(task: Task, queue: Queue): Promise<void> {
  const mode = compactionMode();
  if (mode === "off") return;
  for (const section of sections(queue).filter((s) => task.id.startsWith(s.id + "-"))) {
    const reason = reasonFor(section, mode === "manual");
    if (!reason) continue;
    if (mode === "manual") {
      remember(section, section.text, true);
      info(`🗜 ${section.id} ${reason === "closed" ? "is closed" : `is ${section.text.length} chars`}; compact its section with: roadmap compact ${section.id}`);
      continue;
    }
    try {
      await compactSection(section, reason);
    } catch (error) {
      // A compaction never fails the run: the roadmap stays as it was.
      if (dirtyFiles() && isTracked(section.file)) git("checkout", "--", section.file);
      if (error instanceof QuotaExhausted || isUnavailableError(error)) warn(`Compaction of ${section.id} skipped: ${(error as Error).message}`);
      else warn(`Compaction of ${section.id} failed: ${(error as Error).message}`);
      remember(section, section.text);
    }
  }
}

/**
 * `roadmap compact [milestone]`: the named milestone, or every section that calls for it. Needs a
 * clean worktree and no unresolved task. Works whatever the mode.
 */
export async function compactCommand(milestone: string | undefined, list: boolean): Promise<void> {
  copyRoadmapsIn();
  const queue = readQueue();
  const all = sections(queue);
  if (list) {
    const threshold = compactionThreshold();
    console.log(`Compaction: ${compactionMode()} · threshold ${threshold} chars`);
    for (const s of all) {
      const reason = reasonFor(s);
      console.log(`  ${s.id.padEnd(10)} ${String(s.text.length).padStart(6)} chars  ${s.state.padEnd(7)} ${reason ? "→ " + reason : ""}`);
    }
    return;
  }
  const unresolved = queue.find(isUnresolved);
  if (unresolved) throw Error(`Task ${unresolved.id} is ${unresolved.status}; resume or recover it before compacting.`);
  if (dirtyFiles()) throw Error("The worktree has uncommitted changes; commit or stash them before compacting.");

  const targets = milestone
    ? all.filter((s) => s.id.toLowerCase() === milestone.toLowerCase())
    : all.flatMap((s) => {
        const reason = reasonFor(s);
        return reason ? [{ ...s, reason }] : [];
      });
  if (milestone && !targets.length) throw Error(`No milestone ${milestone} in ${projectRoadmaps().join(", ")}`);
  if (!targets.length) {
    info(`Nothing to compact (threshold ${compactionThreshold()} chars; roadmap compact --list shows the sections).`);
    return;
  }
  for (const target of targets) {
    await compactSection(target, "reason" in target ? (target.reason as string) : "requested");
  }
}

// Milestone status, derived in code from each milestone's checklist and the queue, then written to the
// roadmap's milestone table (its Status column) and to its Mermaid diagram (`class <nodes> done|active`
// lines, when the diagram defines those classes). Agents still tick checkboxes; this keeps the summary
// views consistent with them. Only structures the roadmap already has are updated.
import fs from "node:fs";
import path from "node:path";

import { WORK_ROOT } from "./paths.ts";
import { project } from "./project.ts";
import type { Queue } from "./types.ts";

export type MilestoneState = "done" | "active" | "pending";

export interface Milestone {
  id: string;
  /** Line index of the heading. */
  start: number;
  /** Line index after the section (next heading of the same or a higher level, or the end). */
  end: number;
  state: MilestoneState;
}

export const DEFAULT_STATUS_LABELS: Record<MilestoneState, string> = {
  done: "✅ Done",
  active: "🟡 In progress",
  pending: "Pending",
};

/** Default `milestonePattern`: a milestone ID such as `PGA-08`, `API-3`, `RM-01`. */
export const DEFAULT_MILESTONE_PATTERN = "[A-Z][A-Z0-9]*-\\d+";

/**
 * Matches a milestone ID at the start of a heading or label (the whole match is the ID). The ID must
 * not run on into a word character or a hyphen, so `PGA-08-api` (a task ID) is not a milestone.
 */
export const milestonePattern = (): string => project().config.milestonePattern ?? DEFAULT_MILESTONE_PATTERN;

export function milestoneIdRegExp(pattern = milestonePattern()): RegExp {
  try {
    return new RegExp(`^(?:${pattern})(?![\\w-])`);
  } catch (error) {
    throw new Error(`Invalid milestonePattern ${JSON.stringify(pattern)}: ${(error as Error).message}`);
  }
}

const milestoneIdOf = (text: string, regExp: RegExp): string | undefined => text.match(regExp)?.[0];
const CHECKBOX = /^[-*] \[([ xX])\] /;

const isFence = (line: string): boolean => /^\s*(```|~~~)/.test(line);

/** Milestone sections and their state. A task `<ID>-…` done in the queue makes its milestone active. */
export function milestonesOf(lines: string[], doneTaskIds: string[] = [], idRegExp = milestoneIdRegExp()): Milestone[] {
  const headings: { line: number; level: number; text: string }[] = [];
  let inFence = false;
  lines.forEach((line, index) => {
    if (isFence(line)) inFence = !inFence;
    else if (!inFence) {
      const match = line.match(/^(#{1,6})\s+(.*)$/);
      if (match) headings.push({ line: index, level: match[1]!.length, text: match[2]!.trim() });
    }
  });

  const milestones: Milestone[] = [];
  headings.forEach((heading, index) => {
    const id = milestoneIdOf(heading.text, idRegExp);
    if (!id || heading.level < 2) return;
    const end = headings.slice(index + 1).find((h) => h.level <= heading.level)?.line ?? lines.length;
    const boxes = lines.slice(heading.line + 1, end).flatMap((line) => line.match(CHECKBOX)?.[1] ?? []);
    const checked = boxes.filter((box) => box !== " ").length;
    const started = checked > 0 || doneTaskIds.some((task) => task.startsWith(id + "-"));
    const state: MilestoneState = boxes.length > 0 && checked === boxes.length ? "done" : started ? "active" : "pending";
    milestones.push({ id, start: heading.line, end, state });
  });
  return milestones;
}

/** Display width as Prettier-style formatters count it: emoji and East Asian wide characters take 2. */
export function displayWidth(text: string): number {
  let width = 0;
  for (const char of text) {
    const code = char.codePointAt(0)!;
    if (/[\p{Mn}\p{Me}‍︎️]/u.test(char)) continue;
    const wide =
      /\p{Emoji_Presentation}/u.test(char) ||
      (code >= 0x1100 && code <= 0x115f) ||
      (code >= 0x2e80 && code <= 0xa4cf) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe30 && code <= 0xfe4f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6) ||
      (code >= 0x20000 && code <= 0x3fffd);
    width += wide ? 2 : 1;
  }
  return width;
}

/** Cells of a table row, split on unescaped pipes outside code spans. */
function cells(row: string): string[] {
  const body = row.trim().replace(/^\|/, "").replace(/\|$/, "");
  const out: string[] = [];
  let current = "";
  let inCode = false;
  for (let i = 0; i < body.length; i++) {
    const char = body[i]!;
    if (char === "\\" && body[i + 1] === "|") {
      current += "\\|";
      i++;
    } else if (char === "`") {
      inCode = !inCode;
      current += char;
    } else if (char === "|" && !inCode) {
      out.push(current.trim());
      current = "";
    } else current += char;
  }
  out.push(current.trim());
  return out;
}

type Align = "left" | "right" | "center" | "none";

/** Rewrites a table the way Prettier-style formatters align it. */
function formatTable(rows: string[][], aligns: Align[]): string[] {
  const columns = Math.max(...rows.map((row) => row.length));
  const widths = Array.from({ length: columns }, (_, c) => Math.max(3, ...rows.map((row) => displayWidth(row[c] ?? ""))));
  const pad = (text: string, c: number) => {
    const gap = widths[c]! - displayWidth(text);
    if (aligns[c] === "right") return " ".repeat(gap) + text;
    if (aligns[c] === "center") return " ".repeat(Math.floor(gap / 2)) + text + " ".repeat(Math.ceil(gap / 2));
    return text + " ".repeat(gap);
  };
  const line = (row: string[]) => "| " + widths.map((_, c) => pad(row[c] ?? "", c)).join(" | ") + " |";
  const separator =
    "| " +
    widths
      .map((width, c) => {
        const align = aligns[c] ?? "none";
        if (align === "left") return ":" + "-".repeat(width - 1);
        if (align === "right") return "-".repeat(width - 1) + ":";
        if (align === "center") return ":" + "-".repeat(width - 2) + ":";
        return "-".repeat(width);
      })
      .join(" | ") +
    " |";
  return [line(rows[0]!), separator, ...rows.slice(1).map(line)];
}

const SEPARATOR_ROW = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

/**
 * Updates the Status cell of milestone rows in tables that have a Status column. A cell holding
 * something other than a known label (e.g. "Deferred") is the author's and is left alone.
 */
function syncTables(
  lines: string[],
  states: Map<string, MilestoneState>,
  labels: Record<MilestoneState, string>,
  idRegExp: RegExp,
): string[] {
  const known = new Set([...Object.values(labels), "done", "in progress", "pending", ""].map((l) => l.toLowerCase()));
  const out = [...lines];
  let inFence = false;
  for (let i = 0; i < out.length; i++) {
    if (isFence(out[i]!)) inFence = !inFence;
    if (inFence || !out[i]!.trimStart().startsWith("|") || !SEPARATOR_ROW.test(out[i + 1] ?? "")) continue;
    let end = i + 2;
    while (end < out.length && out[end]!.trimStart().startsWith("|")) end++;
    const header = cells(out[i]!);
    const status = header.findIndex((cell) => cell.toLowerCase() === "status");
    if (status >= 0) {
      const aligns: Align[] = cells(out[i + 1]!).map((cell) =>
        cell.startsWith(":") && cell.endsWith(":") ? "center" : cell.endsWith(":") ? "right" : cell.startsWith(":") ? "left" : "none",
      );
      const body = out.slice(i + 2, end).map(cells);
      let changed = false;
      for (const row of body) {
        const id = milestoneIdOf((row[0] ?? "").replace(/[`*[\]]/g, "").trim(), idRegExp);
        const state = id ? states.get(id) : undefined;
        if (!state || !known.has((row[status] ?? "").toLowerCase())) continue;
        if (row[status] !== labels[state]) {
          while (row.length <= status) row.push("");
          row[status] = labels[state];
          changed = true;
        }
      }
      if (changed) out.splice(i, end - i, ...formatTable([header, ...body], aligns));
    }
    i = end - 1;
  }
  return out;
}

/** Rewrites the `class … done|active` lines of Mermaid diagrams that define both classes. */
function syncDiagrams(lines: string[], states: Map<string, MilestoneState>, idRegExp: RegExp): string[] {
  const out = [...lines];
  for (let i = 0; i < out.length; i++) {
    if (!/^\s*```\s*mermaid\b/.test(out[i]!)) continue;
    let end = i + 1;
    while (end < out.length && !/^\s*```\s*$/.test(out[end]!)) end++;
    const body = out.slice(i + 1, end);
    const classDefs = body.flatMap((line, index) => (/^\s*classDef\s+(done|active)\b/.test(line) ? [index] : []));
    const defines = (name: string) => body.some((line) => new RegExp(`^\\s*classDef\\s+${name}\\b`).test(line));
    if (!defines("done") || !defines("active")) {
      i = end;
      continue;
    }
    // Node ids whose label starts with a milestone ID: `P1[PGA-01 Corpus]`, `D12(DIA-12 D1)`.
    const nodes: Record<"done" | "active", string[]> = { done: [], active: [] };
    const seen = new Set<string>();
    for (const line of body) {
      if (/^\s*(class|classDef)\b/.test(line)) continue;
      for (const match of line.matchAll(/([A-Za-z_][\w]*)\s*[[({]+"?([^\])}"]+)/g)) {
        const [, node, label] = match;
        const id = milestoneIdOf(label!.trim(), idRegExp);
        const state = id ? states.get(id) : undefined;
        if (!state || seen.has(node!)) continue;
        seen.add(node!);
        if (state !== "pending") nodes[state].push(node!);
      }
    }
    const indent = body[classDefs[classDefs.length - 1]!]!.match(/^\s*/)![0];
    const CLASS_LINE = /^\s*class\s+([\w,\s]+?)\s+(done|active)\s*;?\s*$/;
    // An existing line naming the same nodes is kept as written (no reordering churn).
    const existing = new Map<string, string>();
    for (const line of body) {
      const match = line.match(CLASS_LINE);
      if (match) existing.set(match[2]!, line);
    }
    const sameNodes = (line: string | undefined, list: string[]) =>
      line !== undefined && [...line.match(CLASS_LINE)![1]!.split(/[\s,]+/)].sort().join() === [...list].sort().join();
    const kept = body.filter((line) => !CLASS_LINE.test(line));
    const lastDef = kept.findLastIndex((line) => /^\s*classDef\s+(done|active)\b/.test(line));
    const natural = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true });
    const classLines = (["done", "active"] as const).flatMap((name) => {
      if (!nodes[name].length) return [];
      const previous = existing.get(name);
      return [sameNodes(previous, nodes[name]) ? previous! : `${indent}class ${[...nodes[name]].sort(natural).join(",")} ${name}`];
    });
    kept.splice(lastDef + 1, 0, ...classLines);
    out.splice(i + 1, end - i - 1, ...kept);
    i = i + kept.length + 1;
  }
  return out;
}

/** The roadmap text with its milestone table and diagram matching the milestones' state. */
export function syncStatusText(
  text: string,
  doneTaskIds: string[],
  labels = DEFAULT_STATUS_LABELS,
  idRegExp = milestoneIdRegExp(),
): string {
  const lines = text.split("\n");
  const states = new Map(milestonesOf(lines, doneTaskIds, idRegExp).map((m) => [m.id, m.state]));
  if (!states.size) return text;
  return syncDiagrams(syncTables(lines, states, labels, idRegExp), states, idRegExp).join("\n");
}

/** Roadmap files of the project, as configured. */
export const projectRoadmaps = (): string[] => project().config.roadmaps ?? ["ROADMAP.md"];

/**
 * Syncs the status views of every project roadmap in the work root. `alsoDone` counts as done in the
 * queue (the task being completed). Returns the files it changed.
 */
export function syncRoadmapStatus(queue: Queue, alsoDone: string[] = []): string[] {
  const { config } = project();
  if (config.statusSync === false) return [];
  const labels = { ...DEFAULT_STATUS_LABELS, ...config.statusLabels };
  const idRegExp = milestoneIdRegExp();
  const done = [...queue.filter((t) => t.status === "done").map((t) => t.id), ...alsoDone];
  const changed: string[] = [];
  for (const file of projectRoadmaps()) {
    const full = path.join(WORK_ROOT(), file);
    if (!fs.existsSync(full)) continue;
    const before = fs.readFileSync(full, "utf8");
    const after = syncStatusText(before, done, labels, idRegExp);
    if (after !== before) {
      fs.writeFileSync(full, after);
      changed.push(file);
    }
  }
  return changed;
}

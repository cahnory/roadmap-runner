// Usage accounting (state/usage.jsonl), roadmap stats, and pruning of run artifacts.
import fs from "node:fs";
import path from "node:path";

import { parseJsonLines } from "./json.ts";
import { PROJECTS_DIR } from "./paths.ts";
import { project } from "./project.ts";
import type { UsageRecord } from "./types.ts";

const usageFile = (): string => path.join(project().stateDir, "usage.jsonl");

/** Agent sessions and Claude cost recorded since `since` (ms). */
export function runCost(since: number): { sessions: number; costUsd: number } {
  if (!fs.existsSync(usageFile())) return { sessions: 0, costUsd: 0 };
  const records = parseJsonLines<UsageRecord>(fs.readFileSync(usageFile(), "utf8")).filter(
    (r) => r.kind !== "validation" && Date.parse(r.ts) >= since,
  );
  return { sessions: records.length, costUsd: records.reduce((sum, r) => sum + (r.usage?.costUsd ?? 0), 0) };
}

/** One profile's implementation record in this project, as shown to the planner. */
export interface ProfileHistory {
  sessions: number;
  done: number;
  escalated: number;
  rescoped: number;
  blocked: number;
  errors: number;
  /** Runner validations that failed after the profile reported done. */
  validationFailures: number;
  avgMinutesWhenDone?: number;
  avgCostUsd?: number;
}

/** Implementation record per profile, from usage.jsonl. */
export function profileHistory(): Record<string, ProfileHistory> {
  if (!fs.existsSync(usageFile())) return {};
  const history: Record<string, ProfileHistory & { doneMs: number; cost: number; costed: number }> = {};
  for (const record of parseJsonLines<UsageRecord>(fs.readFileSync(usageFile(), "utf8"))) {
    if (!record.profile || (record.kind !== "implement" && record.kind !== "validation")) continue;
    const h = (history[record.profile] ??= {
      sessions: 0,
      done: 0,
      escalated: 0,
      rescoped: 0,
      blocked: 0,
      errors: 0,
      validationFailures: 0,
      doneMs: 0,
      cost: 0,
      costed: 0,
    });
    if (record.kind === "validation") {
      if (record.outcome === "fail") h.validationFailures++;
      continue;
    }
    if (record.outcome === "unavailable") continue;
    h.sessions++;
    if (record.outcome === "done") {
      h.done++;
      h.doneMs += record.durationMs ?? 0;
    } else if (record.outcome === "escalate") h.escalated++;
    else if (record.outcome === "rescope") h.rescoped++;
    else if (record.outcome === "blocked") h.blocked++;
    else h.errors++;
    if (record.usage?.costUsd != null) {
      h.cost += record.usage.costUsd;
      h.costed++;
    }
  }
  return Object.fromEntries(
    Object.entries(history).map(([name, { doneMs, cost, costed, ...h }]) => [
      name,
      {
        ...h,
        ...(h.done ? { avgMinutesWhenDone: Math.round(doneMs / h.done / 6000) / 10 } : {}),
        ...(costed ? { avgCostUsd: Math.round((cost / costed) * 100) / 100 } : {}),
      },
    ]),
  );
}

export function logUsage(record: Omit<UsageRecord, "ts" | "project">): void {
  const line: UsageRecord = { ts: new Date().toISOString(), project: project().name, ...record };
  fs.appendFileSync(usageFile(), JSON.stringify(line) + "\n", { mode: 0o600 });
}

const millions = (n: number): string => (n / 1e6).toFixed(2);
const thousands = (n: number): string => (n / 1e3).toFixed(1);
const dollars = (n: number): string => (n ? n.toFixed(2) : "");

interface Totals {
  input: number;
  cached: number;
  output: number;
  cost: number;
}

const emptyTotals = (): Totals => ({ input: 0, cached: 0, output: 0, cost: 0 });

function addUsage(totals: Totals, record: UsageRecord): void {
  totals.input += record.usage?.input ?? 0;
  totals.cached += record.usage?.cached ?? 0;
  totals.output += record.usage?.output ?? 0;
  totals.cost += record.usage?.costUsd ?? 0;
}

/** Stats of the given projects (closed ones included), read straight from their usage.jsonl. */
export function printStats(names: string[]): void {
  const records = names.flatMap((name) => {
    const file = path.join(PROJECTS_DIR, name, "state", "usage.jsonl");
    return fs.existsSync(file) ? parseJsonLines<UsageRecord>(fs.readFileSync(file, "utf8")) : [];
  });
  if (!records.length) {
    console.log("No usage recorded yet for", names.join(", ") || "any project");
    return;
  }
  if (names.length > 1) console.log("Projects:", names.join(", "));
  printByProfile(records);
  printTotals(records);
  printMostExpensiveTasks(records);
}

function printByProfile(records: UsageRecord[]): void {
  const groups: Record<string, Totals & { runs: number; outcomes: Record<string, number>; ms: number }> = {};
  for (const record of records) {
    const key = `${record.kind} ${record.profile ?? ""}`.trim();
    const group = (groups[key] ??= { ...emptyTotals(), runs: 0, outcomes: {}, ms: 0 });
    group.runs++;
    group.outcomes[record.outcome] = (group.outcomes[record.outcome] ?? 0) + 1;
    group.ms += record.durationMs ?? 0;
    addUsage(group, record);
  }

  console.log("By kind and profile:");
  console.table(
    Object.entries(groups).map(([key, g]) => ({
      key,
      runs: g.runs,
      outcomes: Object.entries(g.outcomes)
        .map(([outcome, count]) => `${outcome}:${count}`)
        .join(" "),
      "input M": millions(g.input),
      "uncached M": millions(g.input - g.cached),
      "output k": thousands(g.output),
      "claude $": dollars(g.cost),
      "avg min": (g.ms / g.runs / 60000).toFixed(1),
    })),
  );
}

function printTotals(records: UsageRecord[]): void {
  const totals = emptyTotals();
  for (const record of records) addUsage(totals, record);
  const sessions = records.filter((r) => r.kind !== "validation").length;
  const completed = new Set(records.filter((r) => r.kind === "validation" && r.outcome === "pass").map((r) => r.task))
    .size;
  const uncached = totals.input - totals.cached;

  let line =
    `Total: ${sessions} agent sessions · input ${millions(totals.input)} M (uncached ${millions(uncached)} M)` +
    ` · output ${thousands(totals.output)}k · Claude $${totals.cost.toFixed(2)} · ${completed} tasks completed`;
  if (completed) {
    line += ` · per completed task, planning included: $${(totals.cost / completed).toFixed(2)}, ${millions(uncached / completed)} M uncached`;
  }
  console.log(line);
}

function printMostExpensiveTasks(records: UsageRecord[]): void {
  const tasks: Record<string, Totals & { sessions: number; profiles: Set<string>; last: string }> = {};
  for (const record of records) {
    if (!record.task) continue;
    const task = (tasks[record.task] ??= { ...emptyTotals(), sessions: 0, profiles: new Set(), last: "" });
    if (record.kind === "implement") {
      task.sessions++;
      task.profiles.add(record.profile + (record.resumed ? "(resumed)" : ""));
    }
    addUsage(task, record);
    task.last = record.outcome;
  }

  console.log("Most expensive tasks (uncached input):");
  console.table(
    Object.entries(tasks)
      .sort(([, a], [, b]) => b.input - b.cached - (a.input - a.cached))
      .slice(0, 15)
      .map(([task, t]) => ({
        task,
        sessions: t.sessions,
        profiles: [...t.profiles].join(" > "),
        "uncached M": millions(t.input - t.cached),
        "output k": thousands(t.output),
        "claude $": dollars(t.cost),
        last: t.last,
      })),
  );
}

/** Keeps the run artifacts (`<13-digit stamp>-*` files) of the last `keepLogs` stamps. */
export function pruneRunArtifacts(): void {
  const { config, stateDir } = project();
  const keep = config.keepLogs ?? 60;
  const files = fs.readdirSync(stateDir).filter((f) => /^\d{13}-/.test(f));
  const stamps = [...new Set(files.map((f) => f.slice(0, 13)))].sort();
  const dropped = new Set(stamps.slice(0, Math.max(0, stamps.length - keep)));
  for (const file of files) {
    if (dropped.has(file.slice(0, 13))) fs.rmSync(path.join(stateDir, file), { force: true });
  }
}

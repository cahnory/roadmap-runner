// roadmap report: what the current (or last) run did, details first and a short summary last.
// Read-only and lock-free, like roadmap status.
import fs from "node:fs";
import path from "node:path";

import { readReviews } from "./code-review.ts";
import { options } from "./options.ts";
import { readJson, parseJsonLines, writeJsonAtomic } from "./json.ts";
import { LOCK_DIR } from "./paths.ts";
import { runnerPid } from "./monitor.ts";
import { project } from "./project.ts";
import { formatDuration } from "./providers/events.ts";
import { readQueue } from "./queue.ts";
import type { PlanResult, Queue, Task, TaskStatus, UsageRecord } from "./types.ts";

/** state/run.json: written when a queue-changing run starts, completed when it ends. */
export interface RunRecord {
  startedAt: number;
  pid: number;
  command: string;
  /** Task statuses when the run started. */
  startQueue: { id: string; status: TaskStatus }[];
  endedAt?: number;
  error?: string;
}

const runFile = (): string => path.join(project().stateDir, "run.json");

/** After a reload (same pid, see reload.ts), the record keeps the start and starting statuses of the run before it. */
export function recordRunStart(command: string, queue: Queue, reloaded = false): void {
  const previous = reloaded ? readRunRecord() : null;
  const keep = previous && previous.pid === process.pid ? previous : null;
  const record: RunRecord = {
    startedAt: keep?.startedAt ?? Date.now(),
    pid: process.pid,
    command: keep ? `${keep.command} ↻ ${command}` : command,
    startQueue: keep?.startQueue ?? queue.map((t) => ({ id: t.id, status: t.status })),
  };
  writeJsonAtomic(runFile(), record);
}

export function recordRunEnd(error: Error | null): void {
  const record = readRunRecord();
  if (!record || record.pid !== process.pid || record.endedAt) return;
  writeJsonAtomic(runFile(), { ...record, endedAt: Date.now(), ...(error ? { error: error.message } : {}) });
}

function readRunRecord(): RunRecord | null {
  try {
    return readJson<RunRecord>(runFile());
  } catch {
    return null;
  }
}

interface RunWindow {
  startedAt: number;
  endedAt?: number;
  pid: number | null;
  command?: string;
  error?: string;
  /** Null when the run started before run.json was recorded (inferred from the lock). */
  startQueue: RunRecord["startQueue"] | null;
}

/** The active run (from run.json, or inferred from the lock), else the last recorded run. */
function currentRun(): RunWindow | null {
  const pid = runnerPid();
  const record = readRunRecord();
  if (record && (pid === null || record.pid === pid)) return { ...record, pid: pid ?? null };
  if (pid !== null) {
    return { startedAt: fs.statSync(path.join(LOCK_DIR, "pid")).mtimeMs, pid, startQueue: null };
  }
  return null;
}

const clock = (ms: number): string => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const dollars = (n: number): string => "$" + n.toFixed(2);
const humanDuration = (ms: number): string => {
  const minutes = Math.round(ms / 60000);
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}`;
};

/** Task ids added by planner calls made during the run, per call (rescope replans included). */
function plannedSince(start: number): { stamp: number; ids: string[] }[] {
  const { stateDir } = project();
  return fs
    .readdirSync(stateDir)
    .flatMap((file) => {
      const match = file.match(/^(\d{13})-plan-.+\.result\.json$/);
      if (!match || Number(match[1]) < start) return [];
      try {
        const result = readJson<PlanResult>(path.join(stateDir, file));
        return [{ stamp: Number(match[1]), ids: (result.tasks ?? []).map((t) => t.id) }];
      } catch {
        return [];
      }
    })
    .sort((a, b) => a.stamp - b.stamp);
}

function usageSince(start: number, end: number | undefined): UsageRecord[] {
  const file = path.join(project().stateDir, "usage.jsonl");
  if (!fs.existsSync(file)) return [];
  return parseJsonLines<UsageRecord>(fs.readFileSync(file, "utf8")).filter((r) => {
    const ts = Date.parse(r.ts);
    return ts >= start && (end === undefined || ts <= end + 5000);
  });
}

const isRunnable = (task: Task, queue: Queue): boolean =>
  task.status === "pending" && task.dependsOn.every((d) => queue.find((x) => x.id === d)?.status === "done");

interface TaskCost {
  sessions: number;
  profiles: string[];
  cost: number;
  ms: number;
  validationFailures: number;
}

function costByTask(records: UsageRecord[]): Map<string, TaskCost> {
  const tasks = new Map<string, TaskCost>();
  for (const record of records) {
    if (!record.task) continue;
    let entry = tasks.get(record.task);
    if (!entry) tasks.set(record.task, (entry = { sessions: 0, profiles: [], cost: 0, ms: 0, validationFailures: 0 }));
    entry.ms += record.durationMs ?? 0;
    entry.cost += record.usage?.costUsd ?? 0;
    if (record.kind === "implement") {
      entry.sessions++;
      if (record.profile && entry.profiles.at(-1) !== record.profile) entry.profiles.push(record.profile);
    }
    if (record.kind === "validation" && record.outcome !== "pass") entry.validationFailures++;
  }
  return tasks;
}

export function printReport(): void {
  const short = options().short;
  const { config, name } = project();
  const run = currentRun();
  if (!run) {
    console.log("No active run, and no run recorded yet (run.json is written from the next run on).");
    return;
  }

  const queue = readQueue();
  const byId = new Map(queue.map((t) => [t.id, t]));
  const active = run.pid !== null && !run.endedAt;
  const end = active ? Date.now() : (run.endedAt ?? Date.now());
  const records = usageSince(run.startedAt, run.endedAt);
  const perTask = costByTask(records);
  const plans = plannedSince(run.startedAt).filter((p) => !run.endedAt || p.stamp <= run.endedAt);

  const startStatus = new Map(run.startQueue?.map((t) => [t.id, t.status]));
  const passed = new Set(records.filter((r) => r.kind === "validation" && r.outcome === "pass").map((r) => r.task));
  const doneThisRun = queue.filter(
    (t) => t.status === "done" && (passed.has(t.id) || (run.startQueue && startStatus.get(t.id) !== "done")),
  );
  const added = run.startQueue
    ? queue.filter((t) => !startStatus.has(t.id))
    : [...new Set(plans.flatMap((p) => p.ids))].flatMap((id) => byId.get(id) ?? []);
  const replacedThisRun = queue.filter(
    (t) => t.status === "replaced" && (run.startQueue ? startStatus.get(t.id) !== "replaced" : t.replacedBy?.some((id) => added.some((a) => a.id === id))),
  );
  const replacementIds = new Set(replacedThisRun.flatMap((t) => t.replacedBy ?? []));
  const plannerCalls = plans.filter((p) => !p.ids.some((id) => replacementIds.has(id))).length;
  const pending = queue.filter((t) => t.status === "pending");
  const runnable = pending.filter((t) => isRunnable(t, queue));
  const unresolved = queue.filter((t) => ["running", "interrupted", "blocked"].includes(t.status));
  const started = new Set(records.filter((r) => r.kind === "implement").map((r) => r.task)).size;

  const sessions = records.filter((r) => r.kind !== "validation");
  const cost = records.reduce((total, r) => total + (r.usage?.costUsd ?? 0), 0);
  const validations = records.filter((r) => r.kind === "validation");
  const failedValidations = validations.filter((r) => r.outcome !== "pass").length;
  const escalations = sessions.filter((r) => r.kind === "implement" && r.outcome === "escalate").length;
  const errors = sessions.filter((r) => ["error", "unavailable"].includes(r.outcome)).length;

  const reviews = readReviews().filter((r) => {
    const at = Date.parse(r.at);
    return at >= run.startedAt && (run.endedAt === undefined || at <= run.endedAt + 5000);
  });
  const reviewChanges = reviews.filter((r) => r.verdict === "changes").length;

  const fitTitle = (title: string): string => (title.length > 70 ? title.slice(0, 69) + "…" : title.padEnd(70));
  const line = (t: Task, extra = ""): string => `  ${t.id.padEnd(12)} ${fitTitle(t.title)}${extra}`;

  if (!short) {
    console.log(`\n═══ Run report · ${name} ═══`);
    if (run.command) console.log(`Command: ${run.command}`);
    if (!run.startQueue) console.log("(run started before run tracking: start inferred from the lock, added tasks from planner results)");

    console.log(`\n✓ Done this run (${doneThisRun.length})`);
    for (const t of doneThisRun) {
      const c = perTask.get(t.id);
      const details = c
        ? ` · ${c.profiles.join(" > ")}${c.sessions > 1 ? ` ×${c.sessions}` : ""} · ${humanDuration(c.ms)}` +
          (c.cost ? ` · ${dollars(c.cost)}` : "") +
          (c.validationFailures ? ` · ${c.validationFailures} validation fail` : "")
        : "";
      console.log(line(t, `  [${t.commit?.slice(0, 7) ?? "no commit"}${details}]`));
    }

    console.log(`\n+ Added this run (${added.length}, ${plannerCalls} plan${plannerCalls === 1 ? "" : "s"}${replacedThisRun.length ? `, ${replacedThisRun.length} rescope` : ""})`);
    for (const t of added) console.log(line(t, `  [${t.status}]`));

    if (replacedThisRun.length) {
      console.log(`\n↺ Replaced this run (${replacedThisRun.length})`);
      for (const t of replacedThisRun) console.log(line(t, `  → ${(t.replacedBy ?? []).join(", ")}`));
    }

    if (reviews.length) {
      console.log(`\n🔍 Reviews this run (${reviews.length}, ${reviewChanges} with blocking findings)`);
      for (const r of reviews) {
        const blocking = r.findings.filter((f) => f.severity === "blocking");
        const notes = r.findings.length - blocking.length;
        const target = r.scope === "milestone" ? r.target.split("#").pop()! : r.target;
        const counts = [blocking.length && `${blocking.length} blocking`, notes && `${notes} note${notes > 1 ? "s" : ""}`].filter(Boolean).join(", ");
        console.log(`  ${r.scope.padEnd(9)} ${target.padEnd(12)} ${r.verdict}${r.action !== "none" ? " → " + r.action : ""}${counts ? ` (${counts})` : ""} · ${r.profile}`);
        for (const f of r.findings) console.log(`               [${f.severity}] ${f.location}: ${f.summary.split("\n")[0]!.slice(0, 110)}`);
      }
    }

    if (unresolved.length) {
      console.log(`\n▶ In progress / needs attention (${unresolved.length})`);
      for (const t of unresolved) {
        const c = perTask.get(t.id);
        const attempts = Object.entries(t.attempts ?? {}).map(([p, n]) => `${p}:${n}`).join(" ");
        console.log(line(t, `  [${t.status}${t.activeProfile ? " on " + t.activeProfile : ""}${attempts ? " · " + attempts : ""}${c?.cost ? " · " + dollars(c.cost) + " so far" : ""}]`));
        if (t.interruption) console.log(`               ${t.interruption.split("\n")[0]!.slice(0, 100)}`);
      }
    }

    console.log(`\n… Remaining (${pending.length} pending, ${runnable.length} runnable)`);
    for (const t of pending) {
      const waiting = t.dependsOn.filter((d) => byId.get(d)?.status !== "done");
      console.log(line(t, waiting.length ? `  (waits on ${waiting.join(", ")})` : "  (runnable)"));
    }

    console.log(`\n$ Sessions`);
    const groups = new Map<string, { n: number; cost: number; outcomes: Map<string, number> }>();
    for (const r of sessions) {
      const key = `${r.kind} ${r.profile ?? ""}`;
      let g = groups.get(key);
      if (!g) groups.set(key, (g = { n: 0, cost: 0, outcomes: new Map() }));
      g.n++;
      g.cost += r.usage?.costUsd ?? 0;
      g.outcomes.set(r.outcome, (g.outcomes.get(r.outcome) ?? 0) + 1);
    }
    for (const [key, g] of groups) {
      const outcomes = [...g.outcomes].map(([o, n]) => `${o}:${n}`).join(" ");
      console.log(`  ${key.padEnd(30)} ${String(g.n).padStart(3)}  ${dollars(g.cost).padStart(8)}  ${outcomes}`);
    }
    const validationMs = validations.reduce((total, r) => total + (r.durationMs ?? 0), 0);
    console.log(`  ${"validation".padEnd(30)} ${String(validations.length).padStart(3)}  ${humanDuration(validationMs).padStart(8)}  pass:${validations.length - failedValidations} fail:${failedValidations}`);
  }

  // Summary last, so it is what the terminal shows.
  const queueDone = queue.filter((t) => t.status === "done").length;
  const current = queue.find((t) => t.status === "running");
  const state = active
    ? `active (pid ${run.pid})`
    : run.error
      ? `stopped: ${run.error.split("\n")[0]!.slice(0, 80)}`
      : run.endedAt
        ? `finished ${clock(run.endedAt)}`
        : "not running (ended without record)";
  console.log(`\n── Run summary · ${name} ──`);
  console.log(`Run        ${state} · since ${clock(run.startedAt)} · ${humanDuration(end - run.startedAt)}`);
  console.log(`Done       ${doneThisRun.length}${doneThisRun.length ? "  " + (doneThisRun.length > 8 ? "… " : "") + doneThisRun.slice(-8).map((t) => t.id).join(" ") : ""}`);
  console.log(`Added      ${added.length}  (${plannerCalls} plan${plannerCalls === 1 ? "" : "s"}${replacedThisRun.length ? `, ${replacedThisRun.length} replaced by rescope` : ""})`);
  console.log(`Remaining  ${pending.length} pending (${runnable.length} runnable)${unresolved.length ? ` · ${unresolved.length} ${unresolved.map((t) => t.status).join("/")}` : ""}`);
  if (current) {
    const c = perTask.get(current.id);
    console.log(`Current    ${current.id} on ${current.activeProfile ?? "?"}${c?.sessions ? ` (${c.sessions} session${c.sessions > 1 ? "s" : ""} done)` : ""} · ${current.title.slice(0, 60)}`);
  }
  if (reviews.length) console.log(`Reviews    ${reviews.length} · ${reviewChanges} with blocking findings`);
  console.log(`Cost       ${dollars(cost)} · ${sessions.length} sessions · ${escalations} escalations · ${failedValidations} failed validations${errors ? ` · ${errors} errors` : ""}`);
  console.log(`Limits     ${started}/${config.maxTasksPerRun} tasks · ${plannerCalls}/${config.maxPlansPerRun ?? 1} plans · queue ${queueDone}/${queue.length} done`);
}

// roadmap status and roadmap watch: read-only views that work while a run holds the lock.
import fs from "node:fs";
import path from "node:path";

import { parseJsonLines } from "./json.ts";
import { LOCK_DIR, WORK_ROOT, relativeToRepo } from "./paths.ts";
import { isKnownProfile, preferredProfiles, providerOfProfile } from "./profiles.ts";
import { project } from "./project.ts";
import { checkpointFile } from "./prompts.ts";
import { describeEvent, formatDuration } from "./providers/events.ts";
import { grantedRules } from "./grants.ts";
import { styleStep } from "./view.ts";
import { activeCooldowns } from "./quotas.ts";
import { readQueue } from "./queue.ts";
import type { AgentKind, ProviderName, Task } from "./types.ts";

const SESSION_LOG = /^(\d{13})-(plan|implement)-(.+)\.jsonl$/;

interface SessionLog {
  file: string;
  started: number;
  kind: AgentKind;
  profile: string;
  provider: ProviderName;
}

/** Agent session logs of the project, oldest first. */
function sessionLogs(): string[] {
  const { stateDir } = project();
  if (!fs.existsSync(stateDir)) return [];
  return fs
    .readdirSync(stateDir)
    .filter((f) => SESSION_LOG.test(f))
    .sort();
}

function sessionInfo(file: string): SessionLog {
  const [, started, kind, profile = ""] = file.match(SESSION_LOG)!;
  return {
    file,
    started: Number(started),
    kind: kind as AgentKind,
    profile,
    provider: isKnownProfile(profile) ? providerOfProfile(profile) : "codex",
  };
}

/** The pid of the runner holding the lock, if it is alive. */
export function runnerPid(): number | null {
  try {
    const pid = Number(fs.readFileSync(path.join(LOCK_DIR, "pid"), "utf8"));
    process.kill(pid, 0);
    return pid;
  } catch {
    return null;
  }
}

function profileColumn(task: Task): string {
  if (task.status === "done") return "";
  if (task.status === "replaced") return "→ " + (task.replacedBy ?? []).join(", ");
  return task.activeProfile ?? preferredProfiles(task)[0] ?? "";
}

export function printStatus(): void {
  const { stateDir } = project();
  const pid = runnerPid();
  console.log(pid ? `Runner: active (pid ${pid})` : "Runner: not running");

  const queue = readQueue();
  const done = queue.filter((t) => t.status === "done").length;
  console.log(`Queue: ${done}/${queue.length} done`);
  console.table(
    queue.map((t) => ({
      id: t.id,
      status: t.status,
      profile: profileColumn(t),
      attempts: Object.entries(t.attempts ?? {})
        .map(([profile, count]) => `${profile}:${count}`)
        .join(" "),
      commit: t.commit?.slice(0, 7) ?? "",
      title: t.title.slice(0, 60),
    })),
  );

  for (const task of queue.filter((t) => t.permissionDenials?.length)) {
    console.log(`\n⛔ ${task.id}: permission refusals in its last session (roadmap resume offers to allow them)`);
    for (const denial of task.permissionDenials!) console.log(`  ${denial.tool}: ${denial.detail}  → ${denial.rules.join(", ")}`);
  }
  const saved = grantedRules();
  if (saved.length) console.log(`🔓 allowed for this project or every project: ${saved.join(", ")}`);
  for (const task of queue.filter((t) => t.extraAllowedTools?.length && t.status !== "done")) {
    console.log(`🔓 ${task.id} allowed: ${task.extraAllowedTools!.join(", ")}`);
  }

  for (const [key, cooldown] of activeCooldowns()) {
    console.log(`Quota cooldown ${key} until ${new Date(cooldown.until).toLocaleString()} (${cooldown.reason})`);
  }

  const latest = sessionLogs().at(-1);
  if (!latest) return;

  const info = sessionInfo(latest);
  const logPath = path.join(stateDir, latest);
  const steps = parseJsonLines(fs.readFileSync(logPath, "utf8")).flatMap((e) =>
    describeEvent(info.provider, e, WORK_ROOT()),
  );
  const modifiedAt = fs.statSync(logPath).mtimeMs;
  const elapsed = formatDuration((pid ? Date.now() : modifiedAt) - info.started);
  console.log(
    `\nLatest session: ${info.kind} ${info.profile} · started ${new Date(info.started).toLocaleTimeString()}` +
      ` · ${elapsed} · ${steps.length} steps · last activity ${formatDuration(Date.now() - modifiedAt)} ago`,
  );
  for (const step of steps.slice(-12)) console.log("  " + styleStep(step));

  const running = queue.find((t) => t.status === "running");
  const checkpoint = running && checkpointFile(running);
  if (checkpoint && fs.existsSync(checkpoint)) {
    const note = fs
      .readFileSync(checkpoint, "utf8")
      .trim()
      .split("\n")
      .map((line) => "  " + line)
      .join("\n");
    console.log(`\nCheckpoint (${relativeToRepo(checkpoint)}):\n` + note);
  }
}

/** Follows the latest session log (and announces validations) until the runner stops. */
export async function watch(): Promise<void> {
  const { stateDir } = project();
  console.log("\nWatching (Ctrl-C to stop)…");

  let followed: SessionLog | null = null;
  let offset = 0;
  let pending = "";
  let lastValidation: string | null = null;
  let lastActivityAt = Date.now();

  for (;;) {
    const latest = sessionLogs().at(-1);
    if (latest && latest !== followed?.file) {
      // The session already running when watch starts is shown from its current end (status printed its tail).
      const isFirst = followed === null;
      followed = sessionInfo(latest);
      offset = isFirst ? fs.statSync(path.join(stateDir, latest)).size : 0;
      pending = "";
      console.log(`\n── ${followed.kind} ${followed.profile} (${new Date(followed.started).toLocaleTimeString()})`);
    }

    if (followed) {
      const file = path.join(stateDir, followed.file);
      const size = fs.statSync(file).size;
      if (size > offset) {
        const fd = fs.openSync(file, "r");
        const buffer = Buffer.alloc(size - offset);
        fs.readSync(fd, buffer, 0, buffer.length, offset);
        fs.closeSync(fd);
        offset = size;
        pending += buffer.toString("utf8");

        let newline: number;
        while ((newline = pending.indexOf("\n")) >= 0) {
          const line = pending.slice(0, newline);
          pending = pending.slice(newline + 1);
          let event;
          try {
            event = JSON.parse(line);
          } catch {
            continue;
          }
          for (const step of describeEvent(followed.provider, event, WORK_ROOT())) {
            console.log("  " + styleStep(`[${formatDuration(Date.now() - followed.started)}] ${step}`));
          }
        }
        lastActivityAt = Date.now();
      }
    }

    const validation = fs.existsSync(stateDir)
      ? fs
          .readdirSync(stateDir)
          .filter((f) => /-validation-\d+\.log$/.test(f))
          .sort()
          .at(-1)
      : undefined;
    if (validation && validation !== lastValidation) {
      const isNew = lastValidation !== null || Date.now() - Number(validation.slice(0, 13)) < 5000;
      if (isNew) console.log(`\n🧪 validation running (${relativeToRepo(path.join(stateDir, validation))})`);
      lastValidation = validation;
    }

    if (!runnerPid() && Date.now() - lastActivityAt > 3000) {
      console.log("\nRunner is not running.");
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

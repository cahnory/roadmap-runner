// Validation commands (config.validation) and the git safeguards around them.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { headCommit, stagedFiles } from "./git.ts";
import { WORK_ROOT, relativeToRepo } from "./paths.ts";
import { project } from "./project.ts";
import { validationLabel } from "./prompts.ts";
import type { Task, ValidationFailure } from "./types.ts";
import { titlePhase } from "./title.ts";
import { detail, dim, progress } from "./view.ts";

interface CommandOutcome {
  status: number | null;
  signal: NodeJS.Signals | null;
  error?: Error;
}

/** Runs a command into a log file without blocking the event loop (the spinner keeps turning). */
function runLogged(executable: string, argv: string[], fd: number, timeoutMs: number): Promise<CommandOutcome> {
  return new Promise((resolve) => {
    const child = spawn(executable, argv, { cwd: WORK_ROOT(), stdio: ["ignore", fd, fd], detached: true });
    // The command leads its own process group: stop it with everything it started.
    const killGroup = (signal: NodeJS.Signals) => {
      try {
        process.kill(-child.pid!, signal);
      } catch {}
    };
    const onSignal = () => killGroup("SIGTERM");
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
    const timer = setTimeout(() => killGroup("SIGTERM"), timeoutMs);
    const finish = (outcome: CommandOutcome) => {
      clearTimeout(timer);
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      resolve(outcome);
    };
    child.on("error", (error) => finish({ status: null, signal: null, error }));
    child.on("close", (status, signal) => finish({ status, signal }));
  });
}

/** Last lines of a log, without ANSI codes, capped by validationTailLines / validationTailChars. */
function tailOf(text: string): string {
  const { config } = project();
  const lines = text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").split("\n");
  const tail = lines.slice(-(config.validationTailLines ?? 150)).join("\n");
  const max = config.validationTailChars ?? 12000;
  return tail.length > max ? tail.slice(-max) : tail;
}

/** The worktree must still be where the task started, with nothing staged. */
export function assertSafe(task: Task): void {
  if (headCommit() !== task.baseCommit) {
    throw Error("HEAD differs from task baseCommit; inspect manually (a commit may already have succeeded).");
  }
  if (stagedFiles()) throw Error("Unexpected staged changes; inspect and unstage before recovery.");
}

/** Runs every validation command in order. Returns null when green, or the first failure. */
export async function validate(task: Task): Promise<ValidationFailure | null> {
  const { config, stateDir } = project();
  const stamp = Date.now();

  for (const [index, command] of config.validation.entries()) {
    const [executable, ...argv] = command as [string, ...string[]];
    const label = validationLabel(command);
    const logFile = path.join(stateDir, `${stamp}-validation-${index}.log`);
    const spin = progress(`🧪 ${label}  ${dim(relativeToRepo(logFile))}`);
    const endTitle = titlePhase("🧪", label);

    const fd = fs.openSync(logFile, "w", 0o600);
    let result;
    try {
      result = await runLogged(executable, argv, fd, config.timeoutMinutes * 60000);
    } finally {
      fs.closeSync(fd);
      endTitle();
    }
    if (result.status === 0) spin.stop(`🧪 ${label} passed`);
    else if (result.signal || result.error) spin.fail(`🧪 ${label} interrupted`);
    else spin.fail(`🧪 ${label} failed  ${dim(relativeToRepo(logFile))}`);

    assertSafe(task);
    if (result.error || result.signal) {
      throw Error(`Validation interrupted: ${executable} (${result.error ?? result.signal})`);
    }
    if (result.status !== 0) {
      const tail = tailOf(fs.readFileSync(logFile, "utf8"));
      detail(tail.split("\n").slice(-15).join("\n"));
      return { command: label, tail, log: relativeToRepo(logFile) };
    }
  }

  return null;
}

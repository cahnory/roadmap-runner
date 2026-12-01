// Runs a provider CLI asynchronously, streaming its JSONL to a log file and a one-line
// summary of each step to the console.
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";

import type { ProviderName } from "../types.ts";
import { setEscalateHandler } from "../controls.ts";
import { emit } from "../view.ts";
import { describeEvent, formatDuration } from "./events.ts";

export interface SpawnRequest {
  provider: ProviderName;
  command: string;
  argv: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  prompt: string;
  logFile: string;
  stderrFile: string;
  timeoutMs: number;
  /** Stops the session when it emits no event for this long (0 or absent: never). */
  idleTimeoutMs?: number;
  /** While true (e.g. the runner is answering a tool call of the session), silence is expected. */
  isBusy?: () => boolean;
  heartbeatMs?: number;
  /** Receives each step line (default: plain live output). */
  onStep?: (line: string) => void;
  /** Receives each parsed JSONL event. */
  onEvent?: (event: Record<string, any>) => void;
  /** The operator can stop it to escalate (footer key e); it then fails with code EOPERATOR. */
  escalatable?: boolean;
}

export interface SpawnOutcome {
  status: number | null;
  signal?: NodeJS.Signals | null;
  error?: (Error & { code?: string }) | undefined;
}

export function spawnLive(request: SpawnRequest): Promise<SpawnOutcome> {
  const { provider, command, argv, cwd, env, prompt, logFile, stderrFile, timeoutMs } = request;
  const heartbeatMs = request.heartbeatMs ?? 60000;

  return new Promise((resolve) => {
    const logFd = fs.openSync(logFile, "w", 0o600);
    const stderrFd = fs.openSync(stderrFile, "w", 0o600);
    const startedAt = Date.now();
    let pending = "";
    let steps = 0;
    let lastOutputAt = Date.now();
    // Last provider event: unlike lastOutputAt, heartbeat lines do not move it.
    let lastEventAt = Date.now();
    let timedOut = false;
    let idle = false;
    let settled = false;
    let child: ChildProcess;

    const say = (message: string) => {
      (request.onStep ?? emit)(`[${formatDuration(Date.now() - startedAt)}] ${message}`);
      lastOutputAt = Date.now();
    };

    // The child leads its own process group: killing the group also stops the shells and test runs it started.
    const killGroup = (signal: NodeJS.Signals) => {
      try {
        process.kill(-child.pid!, signal);
      } catch {
        try {
          child.kill(signal);
        } catch {}
      }
    };

    // Do not leave an agent running if the runner itself is interrupted (Ctrl-C).
    const onSignal = () => killGroup("SIGTERM");
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);

    try {
      child = spawn(command, argv, { cwd, env, stdio: ["pipe", "pipe", stderrFd], detached: true });
    } catch (error) {
      fs.closeSync(logFd);
      fs.closeSync(stderrFd);
      resolve({ status: null, error: error as Error });
      return;
    }

    const idleTimeoutMs = request.idleTimeoutMs ?? 0;
    const heartbeat = setInterval(
      () => {
        if (request.isBusy?.()) lastEventAt = Date.now();
        if (idleTimeoutMs > 0 && !idle && !timedOut && Date.now() - lastEventAt >= idleTimeoutMs) {
          idle = true;
          say(`✖ no output for ${formatDuration(idleTimeoutMs)}, stopping`);
          killGroup("SIGTERM");
          setTimeout(() => killGroup("SIGKILL"), 10000).unref();
          return;
        }
        if (Date.now() - lastOutputAt >= heartbeatMs) say(`… still running (${steps} steps)`);
      },
      Math.min(heartbeatMs, 15000),
    );

    const timer = setTimeout(() => {
      timedOut = true;
      say(`✖ timeout after ${formatDuration(timeoutMs)}, stopping`);
      killGroup("SIGTERM");
      setTimeout(() => killGroup("SIGKILL"), 10000).unref();
    }, timeoutMs);

    let stoppedByOperator = false;
    if (request.escalatable) {
      setEscalateHandler(() => {
        stoppedByOperator = true;
        say("⏭ stopped by the operator, escalating");
        killGroup("SIGTERM");
        setTimeout(() => killGroup("SIGKILL"), 10000).unref();
      });
    }

    const finish = (outcome: SpawnOutcome) => {
      if (settled) return;
      settled = true;
      if (request.escalatable) setEscalateHandler(null);
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      clearInterval(heartbeat);
      clearTimeout(timer);
      fs.closeSync(logFd);
      fs.closeSync(stderrFd);
      resolve(outcome);
    };

    child.stdout!.on("data", (chunk: Buffer) => {
      lastEventAt = Date.now();
      fs.writeSync(logFd, chunk);
      pending += chunk;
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
        request.onEvent?.(event);
        for (const step of describeEvent(provider, event, cwd)) {
          steps++;
          say(step);
        }
      }
    });

    child.stdin!.on("error", () => {});
    child.stdin!.end(prompt);

    child.on("error", (error) => finish({ status: null, error }));
    child.on("close", (status, signal) =>
      finish({
        status,
        signal,
        error: stoppedByOperator
          ? Object.assign(Error("EOPERATOR"), { code: "EOPERATOR" })
          : timedOut
            ? Object.assign(Error("ETIMEDOUT"), { code: "ETIMEDOUT" })
            : idle
              ? Object.assign(Error("EIDLE"), { code: "EIDLE" })
              : undefined,
      }),
    );
  });
}

// Reads Codex rate limits through `codex app-server` (JSON-RPC over stdio), without any model call.
import { spawn } from "node:child_process";

const PROBE_TIMEOUT_MS = 8000;

export interface RateLimitWindow {
  usedPercent?: number;
  /** Seconds since epoch. */
  resetsAt?: number;
}

export interface RateLimitBucket {
  primary?: RateLimitWindow;
  secondary?: RateLimitWindow;
}

export interface RateLimitSnapshot {
  rateLimits?: RateLimitBucket;
  rateLimitsByLimitId?: Record<string, RateLimitBucket>;
}

/** Resolves to the snapshot, or null when anything goes wrong (an unknown result never blocks a run). */
export function probeCodexRateLimits(command: string, cwd: string): Promise<RateLimitSnapshot | null> {
  return new Promise((resolve) => {
    const child = spawn(command, ["app-server"], { cwd, stdio: ["pipe", "pipe", "ignore"] });
    let pending = "";
    let finished = false;

    const finish = (snapshot: RateLimitSnapshot | null) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      child.kill();
      resolve(snapshot);
    };
    const timer = setTimeout(() => finish(null), PROBE_TIMEOUT_MS);
    const send = (message: object) => child.stdin.write(JSON.stringify(message) + "\n");

    child.on("error", () => finish(null));
    child.on("exit", () => finish(null));
    child.stdin.on("error", () => finish(null));

    child.stdout.on("data", (chunk: Buffer) => {
      pending += chunk;
      let newline: number;
      while ((newline = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (message.id === 1) {
          if (message.error) return finish(null);
          send({ method: "initialized" });
          send({ id: 2, method: "account/rateLimits/read" });
        }
        if (message.id === 2) return finish(message.result ?? null);
      }
    });

    send({ id: 1, method: "initialize", params: { clientInfo: { name: "roadmap_runner", version: "3.1.0" } } });
  });
}

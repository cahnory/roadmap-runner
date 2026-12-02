// Reload (key r): once the current task (or plan) is finished, the runner replaces itself with a
// fresh `roadmap run` (execve: same PID, same terminal, no nested process), so edited sources and
// config.json take effect. The new process starts a new run: maxTasksPerRun and maxPlansPerRun count
// from the reload. What is carried over: the run's start (report, i, run.json) and the toggles u, n, d, a.
//
// From another terminal (tmux, ssh), `roadmap reload [--cancel]` asks the same through a request file
// addressed to the runner's pid, picked up within 2 s by a run or resume.
//
// Before replacing itself, the runner checks the new code and config with `roadmap dry` in a child
// process. On failure it keeps going with the code it has, so a typo cannot end an unattended night.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";

import { adoptAwake, awakeHelper } from "./awake.ts";
import { controls } from "./controls.ts";
import { notify } from "./notify.ts";
import { options } from "./options.ts";
import { readJson, writeJsonAtomic } from "./json.ts";
import { runnerPid } from "./monitor.ts";
import { DATA_DIR } from "./paths.ts";
import { restoreTitle } from "./title.ts";
import { warn } from "./view.ts";

/** The entry script of this process (the roadmap bin), executed again on reload. */
const MAIN = process.argv[1]!;
const ENV_KEY = "ROADMAP_RELOAD";

/** State handed to the next process through the environment. */
export interface Carried {
  /** Start of the run before the first reload. */
  startedAt: number;
  /** Reloads so far. */
  count: number;
  controls: { unattended: boolean; muted: boolean; detail: boolean };
  /** Keep-awake helper (awake.ts), adopted by the next process. */
  awakePid?: number | null;
}

/** Set when this process was started by a reload. Removed from the environment so agents do not inherit it. */
export const carried: Carried | null = (() => {
  const raw = process.env[ENV_KEY];
  delete process.env[ENV_KEY];
  if (!raw) return null;
  try {
    return JSON.parse(raw) as Carried;
  } catch {
    return null;
  }
})();

/** Restores the toggles of the process that reloaded. */
export function restoreControls(): void {
  if (!carried) return;
  Object.assign(controls, carried.controls);
  adoptAwake(carried.awakePid);
}

const REQUEST_FILE = path.join(DATA_DIR, "state", "reload-request.json");

/** roadmap reload: addresses the request to the running runner. Returns its pid. */
export function requestReload(on: boolean): number {
  const pid = runnerPid();
  if (pid === null) throw Error("No runner is running.");
  writeJsonAtomic(REQUEST_FILE, { pid, reload: on });
  return pid;
}

/** In the runner: the requested state when a request is addressed to this process (then removed), else null. */
export function takeReloadRequest(): boolean | null {
  let request: { pid: number; reload: boolean };
  try {
    request = readJson(REQUEST_FILE);
  } catch {
    return null;
  }
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  if (request.pid === process.pid || !alive(request.pid)) fs.rmSync(REQUEST_FILE, { force: true });
  return request.pid === process.pid ? request.reload === true : null;
}

let checked = false;

/**
 * True when the reload can go ahead: the new code loads and `roadmap dry` accepts the config and the
 * queue. On failure, the reload is cancelled (with a warning and a notification) and the run goes on.
 */
export function reloadReady(): boolean {
  if (!controls.reload) return false;
  if (checked) return true;
  const result = spawnSync(process.execPath, [...process.execArgv, MAIN, "dry"], {
    cwd: process.cwd(),
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, ROADMAP_PLAIN: "1" },
  });
  if (result.status === 0) {
    checked = true;
    return true;
  }
  const output = stripVTControlCharacters(`${result.stdout ?? ""}\n${result.stderr ?? ""}`)
    .split("\n")
    // Stack frames and Node's version footer hide the message.
    .filter((line) => line.trim() && !/^\s+at |^Node\.js v/.test(line))
    .slice(-6)
    .join("\n");
  controls.reload = false;
  warn(`↻ Reload cancelled: the new code or config does not load (roadmap dry failed). Going on with the current ones.\n${output || result.error?.message || ""}`);
  notify("run", { subtitle: "↻ Reload annulé", message: (output.split("\n").at(-1) ?? "roadmap dry failed").slice(0, 200) });
  return false;
}

/** Replaces this process with `roadmap run` (the lock must be released and the screen restored). */
export function relaunch(startedAt: number): never {
  const next: Carried = {
    startedAt: carried?.startedAt ?? startedAt,
    count: (carried?.count ?? 0) + 1,
    controls: { unattended: controls.unattended, muted: controls.muted, detail: controls.detail },
    awakePid: awakeHelper(),
  };
  const args = ["run", ...(options().allowLastResort ? ["--allow-last-resort"] : [])];
  // Show the cursor and leave raw mode, in case something left them changed.
  if (process.stdout.isTTY) process.stdout.write("\x1b[?25h");
  if (process.stdin.isTTY) process.stdin.setRawMode(false);
  // execve skips exit handlers: give the saved title back, the new process saves it again.
  restoreTitle();
  process.execve!(process.execPath, [process.execPath, ...process.execArgv, MAIN, ...args], {
    ...process.env,
    [ENV_KEY]: JSON.stringify(next),
  });
  throw Error("unreachable");
}

// Keep awake (key a): prevents the machine from sleeping while the runner lives.
//   macOS  caffeinate -i -s -w <runner pid>   (idle and, on AC power, system sleep; a closed lid still sleeps)
//   Linux  systemd-inhibit --what=idle:sleep … tail --pid=<runner pid> -f /dev/null
// The helper watches the runner's pid, so it ends with the runner even if the runner is killed. A
// reload keeps the pid (execve): the helper is adopted by the new process (its pid is carried).
import { spawn } from "node:child_process";

import { emit } from "./view.ts";

let helper: number | null = null;

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

function command(): [string, string[]] | null {
  const pid = String(process.pid);
  if (process.platform === "darwin") return ["caffeinate", ["-i", "-s", "-w", pid]];
  if (process.platform === "linux") {
    return [
      "systemd-inhibit",
      ["--what=idle:sleep", "--who=roadmap runner", "--why=roadmap run in progress", "--mode=block", "tail", `--pid=${pid}`, "-f", "/dev/null"],
    ];
  }
  return null;
}

export const isAwake = (): boolean => helper !== null && alive(helper);

/** Pid of the running helper, carried across a reload. */
export const awakeHelper = (): number | null => (isAwake() ? helper : null);

/** After a reload: takes over the helper started by the previous process. */
export function adoptAwake(pid: number | null | undefined): void {
  if (pid && alive(pid)) helper = pid;
}

export function setAwake(on: boolean): void {
  if (!on) {
    if (isAwake()) process.kill(helper!, "SIGTERM");
    helper = null;
    emit("😴 the machine may sleep again");
    return;
  }
  if (isAwake()) return;
  const cmd = command();
  if (!cmd) return void emit("☕ keep awake is not available on this platform");
  // Own process group: Ctrl-C on the runner does not reach it (it ends with the runner's pid anyway).
  const child = spawn(cmd[0], cmd[1], { stdio: "ignore", detached: true });
  child.unref();
  child.once("error", (error) => {
    helper = null;
    emit(`☕ keep awake failed: ${cmd[0]} ${(error as NodeJS.ErrnoException).code === "ENOENT" ? "not found" : error.message}`);
  });
  helper = child.pid ?? null;
  emit(
    process.platform === "darwin"
      ? "☕ the Mac stays awake while the runner runs (keep it plugged in; a closed lid still sleeps)"
      : "☕ the machine stays awake while the runner runs",
  );
}

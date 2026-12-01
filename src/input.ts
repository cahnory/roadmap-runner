// Keyboard guard for live runs: while no prompt is on screen, keys go to the footer's shortcuts
// (keys.ts) instead of being echoed into clack's redraws. Ctrl-C still stops the run (raw mode turns
// it into a plain byte, so it is re-raised as SIGINT). Prompts suspend the guard and resume it when
// they close.
import { dispatchKey } from "./keys.ts";

let active = false;
let suspended = 0;

const tty = (): boolean => Boolean(process.stdin.isTTY);

function swallow(chunk: Buffer): void {
  if (chunk.includes(0x03)) {
    // Ctrl-C: give the terminal back first, so it is usable even if the run dies on the signal.
    stopInputGuard();
    process.kill(process.pid, "SIGINT");
    return;
  }
  // Escape sequences (arrows, function keys) are ignored; plain characters may be shortcuts.
  if (chunk[0] === 0x1b) return;
  for (const char of chunk.toString("utf8")) dispatchKey(char);
}

function attach(): void {
  process.stdin.setRawMode(true);
  process.stdin.on("data", swallow);
  process.stdin.resume();
}

function detach(): void {
  process.stdin.off("data", swallow);
  process.stdin.setRawMode(false);
  process.stdin.pause();
}

const restoreOnExit = () => {
  if (active && tty()) process.stdin.setRawMode(false);
};

export function startInputGuard(): void {
  if (active || !tty()) return;
  active = true;
  suspended = 0;
  process.once("exit", restoreOnExit);
  attach();
}

export function stopInputGuard(): void {
  if (!active) return;
  active = false;
  process.off("exit", restoreOnExit);
  if (suspended === 0) detach();
}

/** Runs a prompt with the guard lifted (prompts read keys themselves). */
export async function withInput<T>(body: () => Promise<T>): Promise<T> {
  if (!active) return body();
  if (suspended++ === 0) detach();
  try {
    return await body();
  } finally {
    if (--suspended === 0 && active) attach();
  }
}

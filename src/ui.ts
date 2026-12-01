// Interactive prompts (clack). Every prompt has a non-interactive fallback: the caller decides what
// to do when the terminal is not interactive (CI, pipes, the runner started from a script).
import { confirm, isCancel, isCI, multiselect, select, text } from "@clack/prompts";

import { withInput } from "./input.ts";

export const interactive = (): boolean => Boolean(process.stdin.isTTY && process.stdout.isTTY) && !isCI();

function answered<T>(value: T | symbol): T {
  if (isCancel(value)) throw Error("Cancelled.");
  return value as T;
}

export async function askText(message: string, placeholder?: string): Promise<string> {
  const value = answered<string>(
    await withInput(() => text({
      message,
      ...(placeholder ? { placeholder } : {}),
      validate: (v) => (v?.trim() ? undefined : "Required"),
    })),
  );
  return value.trim();
}

/** Empty answer allowed; returns "". */
export async function askOptionalText(message: string, placeholder?: string): Promise<string> {
  return (answered<string | undefined>(await withInput(() => text({ message, ...(placeholder ? { placeholder } : {}) }))) ?? "").trim();
}

export async function askConfirm(message: string): Promise<boolean> {
  return answered<boolean>(await withInput(() => confirm({ message, initialValue: false })));
}

export async function askSelect<T extends string>(
  message: string,
  choices: { value: T; label: string; hint?: string }[],
): Promise<T> {
  return answered(await withInput(() => select({ message, options: choices as never }))) as T;
}

export async function askMultiselect(
  message: string,
  choices: { value: string; label: string; hint?: string }[],
): Promise<string[]> {
  return answered<string[]>(await withInput(() => multiselect({ message, options: choices as never, required: false })));
}

/**
 * A select that picks `fallback` by itself after `timeoutMs`, as if typed, so the prompt closes
 * showing the answer. Any key press stops the countdown, so an operator who is reading is never
 * cut off. Ctrl-C returns null.
 */
export async function askSelectWithTimeout<T extends string>(
  message: string,
  choices: { value: T; label: string; hint?: string }[],
  timeoutMs: number,
  fallback: T,
): Promise<{ value: T | null; timedOut: boolean }> {
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    const steps = Math.max(0, choices.findIndex((c) => c.value === fallback));
    for (let i = 0; i < steps; i++) process.stdin.emit("keypress", undefined, { name: "down" });
    process.stdin.emit("keypress", "\r", { name: "return" });
  }, timeoutMs);
  const stopCountdown = () => clearTimeout(timer);
  try {
    const value = await withInput(() => {
      process.stdin.once("data", stopCountdown);
      return select({ message, options: choices as never });
    });
    return { value: isCancel(value) ? null : (value as T), timedOut };
  } finally {
    clearTimeout(timer);
    process.stdin.off("data", stopCountdown);
  }
}

// Operator controls of the current run, toggled from the footer (keys.ts) and read by the modules
// they affect. All start off at each run.

export const controls = {
  /** s: stop once the current task (or plan) is finished. */
  stop: false,
  /** r: once the current task is finished, restart as a fresh `roadmap run` (new code and config). Excludes stop. */
  reload: false,
  /** p: wait for p (or s) once the current task is finished. */
  pause: false,
  /** u: nobody is watching: permission questions are denied at once (reviewers still decide). */
  unattended: false,
  /** n: no notifications or sounds. */
  muted: false,
  /** d: keep every agent step on screen instead of the last few. */
  detail: false,
};

/** Stops the running implementation session so the task moves to the next profile (e). */
let escalateHandler: (() => void) | null = null;

export function setEscalateHandler(handler: (() => void) | null): void {
  escalateHandler = handler;
}

/** False when no implementation session is running. */
export function escalateNow(): boolean {
  if (!escalateHandler) return false;
  escalateHandler();
  return true;
}

/** Resolves when `p` is released or a stop or reload is requested (polled: keys arrive between ticks anyway). */
export function waitWhilePaused(): Promise<void> {
  return new Promise((resolve) => {
    const timer = setInterval(() => {
      if (!controls.pause || controls.stop || controls.reload) {
        clearInterval(timer);
        resolve();
      }
    }, 200);
  });
}

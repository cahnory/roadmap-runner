// Quota wait: when every profile that could run a task (or plan) is cooling down, the run waits for
// the first reset and tries again, instead of ending with "resume after quota reset". A task is
// resumed (work and attempt counters kept), like roadmap resume. Disable with
// quotaPolicy.wait = false; quotaPolicy.maxWaitHours (default 12) caps the total wait of a process.
//
// During the wait, s or Ctrl-C ends the run (the task stays interrupted, for roadmap resume; the lock
// is released) and r reloads.
// The clock is polled, so a machine that slept through the reset retries as soon as it wakes.
import { controls } from "./controls.ts";
import { notify } from "./notify.ts";
import { project } from "./project.ts";
import { nextAvailableAt, QuotaExhausted } from "./quotas.ts";
import { reloadReady } from "./reload.ts";
import { titlePhase } from "./title.ts";
import { progress } from "./view.ts";

/** Returned instead of a result when the operator asked for a reload during a wait. */
export const RELOAD = Symbol("reload");

/** Margin after the announced reset, so the first retry does not hit the quota again. */
const MARGIN_MS = 60_000;
let waitedMs = 0;

const clock = (time: number): string => {
  const date = new Date(time);
  const hhmm = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return date.toDateString() === new Date().toDateString() ? hhmm : `${date.toLocaleDateString()} ${hhmm}`;
};

/** Waits for the first reset among the error's profiles. Rethrows it when waiting is off, over budget or stopped. */
async function waitForQuota(error: QuotaExhausted): Promise<"retry" | typeof RELOAD> {
  const policy = project().config.quotaPolicy ?? {};
  if (policy.wait === false) throw error;
  const until = nextAvailableAt(error.profiles) + MARGIN_MS;
  const budget = (policy.maxWaitHours ?? 12) * 3_600_000;
  if (waitedMs + (until - Date.now()) > budget) {
    throw Error(`${error.message} The next reset (${clock(until)}) is beyond quotaPolicy.maxWaitHours.`);
  }

  const who = [...new Set(error.profiles)].join(", ");
  notify("run", { subtitle: "⏳ Quota épuisé", message: `Reprise vers ${clock(until)} (${who})` });
  const shown = progress(`⏳ Quota exhausted (${who}): waiting until ${clock(until)} · s ends the run, r reloads`);
  const endTitle = titlePhase("⏳", `quota exhausted, resumes at ${clock(until)}`);
  const startedAt = Date.now();
  const outcome = await new Promise<"retry" | "stop" | typeof RELOAD>((resolve) => {
    const end = (value: "retry" | "stop" | typeof RELOAD) => {
      clearInterval(timer);
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      resolve(value);
    };
    // No agent is running: without this, a signal would kill the runner and leave the lock behind.
    const onSignal = () => end("stop");
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
    const timer = setInterval(() => {
      if (controls.stop) end("stop");
      // reloadReady runs the preflight; on failure it cancels the reload and the wait goes on.
      else if (controls.reload && reloadReady()) end(RELOAD);
      else if (Date.now() >= until) end("retry");
    }, 1000);
  });
  endTitle();
  waitedMs += Date.now() - startedAt;
  if (outcome === "stop") {
    shown.fail("Quota wait stopped");
    throw error;
  }
  shown.stop(outcome === RELOAD ? "Quota wait ended for the reload" : "Quota reset: trying again");
  return outcome === RELOAD ? RELOAD : "retry";
}

/**
 * Runs `attempt` (retry = false the first time), waiting for the quota reset and trying again as long
 * as it fails with QuotaExhausted. RELOAD when a reload was requested during a wait.
 */
export async function withQuotaWait<T>(attempt: (retry: boolean) => Promise<T>): Promise<T | typeof RELOAD> {
  for (let retry = false; ; retry = true) {
    try {
      return await attempt(retry);
    } catch (error) {
      if (!(error instanceof QuotaExhausted)) throw error;
      if ((await waitForQuota(error)) === RELOAD) return RELOAD;
    }
  }
}

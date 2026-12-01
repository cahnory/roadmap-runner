// Options of the current invocation, set once by the command-line parser (main.ts).

export interface RunnerOptions {
  /** The invocation, recorded in run.json (e.g. "resume --note …"). */
  command: string;
  /** Allow last-resort profiles in escalation ladders for this run. */
  allowLastResort: boolean;
  /** Operator decision handed to the next attempt (resume, retry). */
  note: string | undefined;
  /** Allow rules granted to the unresolved task (resume, retry --allow). */
  allow: string[];
  /** Skip confirmations (retry, recover). */
  yes: boolean;
  /** Compact report. */
  short: boolean;
}

let current: RunnerOptions = { command: "", allowLastResort: false, note: undefined, allow: [], yes: false, short: false };

export const options = (): RunnerOptions => current;

export function setOptions(update: Partial<RunnerOptions>): void {
  current = { ...current, ...update };
}

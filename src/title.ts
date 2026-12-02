// The terminal's title during a run: what the runner is doing, readable at a glance from a tab or the
// window bar (instead of the command lines of the processes it starts), e.g.
//   🔨 DIA-03-10 implement · sonnet · task 4/12 · Parse dialect headers — dialects
// Set with the OSC 0 escape; the previous title is saved on the terminal's title stack and restored
// when the runner exits (terminals without a stack fall back to their default title).
import { isCI } from "@clack/prompts";

import type { Queue, Task } from "./types.ts";

/** `🔨` + `implement · sonnet`: the glyph leads, the task ID goes between them. */
export interface Phase {
  glyph: string;
  text: string;
}

interface State {
  project: string;
  done: number;
  total: number;
  task: { id: string; title: string } | null;
  /** Innermost last: a validation inside a task, an approval prompt inside a session. */
  phases: Phase[];
}

const state: State = { project: "", done: 0, total: 0, task: null, phases: [] };
let started = false;
let shown = "";

const enabled = (): boolean => Boolean(process.stdout.isTTY) && !isCI() && !process.env.ROADMAP_PLAIN;

// Task titles come from agents: no escape sequence may reach the terminal through them.
const clean = (text: string): string => text.replace(/[\x00-\x1f\x7f-\x9f]/g, " ").replace(/\s+/g, " ").trim();
const shorten = (text: string, max: number): string => (text.length > max ? text.slice(0, max - 1).trimEnd() + "…" : text);

function compose(): string {
  const phase = state.phases.at(-1);
  const { task } = state;
  const progress = task ? `task ${Math.min(state.done + 1, state.total)}/${state.total}` : `${state.done}/${state.total} done`;
  // Most telling first: tabs cut the end.
  const head = [phase?.glyph ?? "▶", task?.id, phase?.text ?? (task ? "" : "run")].filter(Boolean).join(" ");
  const parts = [head, progress, task ? shorten(task.title, 60) : ""].filter(Boolean);
  return parts.join(" · ") + (state.project ? ` — ${state.project}` : "");
}

function render(): void {
  if (!started || !enabled()) return;
  const title = clean(compose());
  if (title === shown) return;
  shown = title;
  process.stdout.write(`\x1b]0;${title}\x07`);
}

/** Empties the title, then pops the one saved at the start (both, as terminals support one or the other). */
export function restoreTitle(): void {
  if (!started) return;
  started = false;
  shown = "";
  if (enabled()) process.stdout.write("\x1b]0;\x07\x1b[23;0t");
}

const counts = (queue: Queue) => ({ done: queue.filter((t) => t.status === "done").length, total: queue.length });

/** Starts showing the run in the title (saves the current one, restored on exit). */
export function titleRun(project: string, queue: Queue): void {
  Object.assign(state, { project, ...counts(queue), task: null, phases: [] });
  if (!started && enabled()) {
    process.stdout.write("\x1b[22;0t");
    process.once("exit", restoreTitle);
  }
  started = true;
  render();
}

/** The task being worked on (null between tasks, e.g. while planning), with the queue's progress. */
export function titleTask(task: Pick<Task, "id" | "title"> | null, queue: Queue): void {
  Object.assign(state, counts(queue), { task: task && { id: task.id, title: task.title } });
  render();
}

/** Shows what the runner is doing until the returned function is called (which restores the previous phase). */
export function titlePhase(glyph: string, text: string): () => void {
  const phase: Phase = { glyph, text };
  state.phases.push(phase);
  render();
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    const index = state.phases.indexOf(phase);
    if (index >= 0) state.phases.splice(index, 1);
    render();
  };
}

const SESSION_GLYPHS: Record<string, string> = {
  implement: "🔨",
  plan: "🗺",
  review: "🔍",
  audit: "🔍",
  investigate: "🔍",
  compact: "🗜",
};

/** `🔨 … implement · sonnet` while an agent session runs. */
export const titleSession = (kind: string, profile: string): (() => void) =>
  titlePhase(SESSION_GLYPHS[kind] ?? "🤖", `${kind} · ${profile.replace(/^claude-/, "")}`);

// How a run looks in the terminal: clack's rail, collapsible agent sessions, a validation spinner and
// colored chips. Outside a terminal (or with ROADMAP_PLAIN=1) everything degrades to plain lines, so
// `nohup … > run.log` stays readable.
import { stripVTControlCharacters, styleText } from "node:util";

import { cancel, intro, isCI, log, outro, taskLog } from "@clack/prompts";
import { wrapAnsi } from "fast-wrap-ansi";

import { startInputGuard, stopInputGuard } from "./input.ts";
import { controls } from "./controls.ts";
import { hideFooter, showFooter } from "./keys.ts";

import { formatDuration } from "./providers/events.ts";
import type { Usage } from "./types.ts";

type Style = Parameters<typeof styleText>[0];

// Clack's redraws need a known terminal width.
export const fancy = (): boolean =>
  Boolean(process.stdout.isTTY) && (process.stdout.columns ?? 0) > 0 && !isCI() && !process.env.ROADMAP_PLAIN;

const paint = (format: Style, text: string): string => styleText(format, text);

// Clack prefixes each line with the rail ("│  ") but does not wrap: fit text to the space left.
const railWidth = (): number => Math.max(20, (process.stdout.columns || 80) - 3);

/** Wraps every line to the rail's width (word boundaries first, colors preserved). */
const fit = (text: string): string =>
  text
    .split("\n")
    .map((line) =>
      wrapAnsi(line, railWidth(), { hard: true, trim: false })
        .split("\n")
        // A wrapped line does not start with the space it was cut at (color codes kept).
        .map((part, i) => (i === 0 ? part : part.replace(/^((?:\x1b\[[\d;]*m)*) +/, "$1")))
        .join("\n"),
    )
    .join("\n");

/** The closing line (└) has no rail below it: indent its continuation lines instead. */
const fitClosing = (text: string): string => fit(text).replaceAll("\n", "\n   ");

/** Keeps one line within the rail's width, ending with … when cut. */
function clip(text: string): string {
  const lines = wrapAnsi(text, railWidth() - 1, { hard: true, trim: false }).split("\n");
  return lines.length === 1 ? text : lines[0]!.trimEnd() + "…";
}
export const dim = (text: string): string => paint("dim", text);
export const bold = (text: string): string => paint("bold", text);

// Chips ---------------------------------------------------------------------------------------

/** A label on a colored background, e.g. ` sonnet `. */
export const chip = (text: string, background: Style = "bgWhite", foreground: Style = "black"): string =>
  paint([background, foreground] as Style, ` ${text} `);

const PROFILE_COLORS: [RegExp, Style][] = [
  [/haiku/, "bgGreen"],
  [/sonnet/, "bgBlue"],
  [/opus/, "bgMagenta"],
  [/fable/, "bgRed"],
  [/codex|gpt|sol/, "bgCyan"],
];

/** Profile chip without the provider prefix (`claude-sonnet-high` → ` sonnet-high `). */
export function profileChip(profile: string): string {
  const color = PROFILE_COLORS.find(([pattern]) => pattern.test(profile))?.[1] ?? "bgWhite";
  return chip(profile.replace(/^claude-/, ""), color, color === "bgBlue" || color === "bgMagenta" || color === "bgRed" ? "white" : "black");
}

export const flagChip = (text: string): string => chip(text, "bgYellow");

// Formatting ----------------------------------------------------------------------------------

const compact = (n: number): string =>
  n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1e3 ? Math.round(n / 1e3) + "k" : String(n);

/** `$0.38` (`~$0.38` when estimated from a session without a final result). */
export const costLabel = (usage: Usage | null | undefined): string =>
  usage?.costUsd != null ? `${usage.partial ? "~" : ""}$${usage.costUsd.toFixed(2)}` : "";

const OUTCOME_STYLES: Record<string, Style> = {
  done: "green",
  escalate: "magenta",
  rescope: "cyan",
  blocked: "red",
};

/** An outcome word in its color (`done` green, `escalate` magenta, …). */
export const outcome = (word: string): string => paint(OUTCOME_STYLES[word] ?? "white", word);

/** `1.2M in (94% cached) · 12k out · 41 turns · $0.38` */
export function usageSummary(usage: Usage | null | undefined): string {
  if (!usage) return "";
  const cached = usage.input ? Math.round((usage.cached / usage.input) * 100) : 0;
  return [
    `${compact(usage.input)} in (${cached}% cached)`,
    `${compact(usage.output)} out`,
    usage.turns ? `${usage.turns} turns` : "",
    usage.costUsd != null ? `${usage.partial ? "~" : ""}$${usage.costUsd.toFixed(2)}` : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

/** Colors one agent step line (as produced by describeEvent) by its leading glyph. */
export function styleStep(line: string): string {
  const match = /^(\[[\d:]+\] )?(.*)$/s.exec(line)!;
  const time = match[1] ? dim(match[1]) : "";
  const body = match[2]!;
  const styled = body.startsWith("$ ")
    ? paint("cyan", "$ ") + body.slice(2)
    : body.startsWith("✎")
      ? paint("yellow", body)
      : body.startsWith("⛔") || body.startsWith("✖")
        ? paint("red", body)
        : body.startsWith("💬")
          ? paint("italic", body)
          : body.startsWith("👁") || body.startsWith("🔎") || body.startsWith("…")
            ? dim(body)
            : body;
  return time + styled;
}

// Output that a prompt must not interleave with ------------------------------------------------

let held: string[] | null = null;
let liveSession: SessionView | null = null;
/** Clears the spinner's line so a message can be printed; the spinner redraws on its next tick. */
let clearSpinner: (() => void) | null = null;

/** A plain line of live output (held while a prompt is on screen). */
export function emit(line: string): void {
  if (held) held.push(line);
  else if (liveSession) liveSession.step(line);
  else if (fancy()) {
    clearSpinner?.();
    log.message(fit(line), { spacing: 0 });
  }
  else console.log(line);
}

/** Runs a prompt with live output held, then flushes what arrived meanwhile. */
export async function withHeldOutput<T>(body: () => Promise<T>): Promise<T> {
  liveSession?.pause();
  held = [];
  try {
    return await body();
  } finally {
    const lines = held;
    held = null;
    for (const line of lines) (liveSession ? liveSession.step(line) : emit(line));
  }
}

// Run and tasks -------------------------------------------------------------------------------

let runOpen = false;

export function runStart(title: string): void {
  runOpen = true;
  if (!fancy()) return void console.log(`\n== ${title}`);
  intro(clip(bold(title)));
  startInputGuard();
  showFooter();
}

/** Closes the rail opened by runStart. False when no run was opened (the caller reports the error). */
export function runEnd(message: string, failed: boolean): boolean {
  if (!runOpen) return false;
  runOpen = false;
  hideFooter();
  stopInputGuard();
  if (!fancy()) console.log(failed ? `✖ ${message}` : `== ${message}`);
  else if (failed) cancel(fitClosing(message));
  else outro(fitClosing(message));
  return true;
}

export function taskStart(id: string, title: string, ladder: string[], flags: string[] = []): void {
  const chips = flags.map(flagChip).join(" ");
  const head = `${bold(id)}  ${title}${chips ? "  " + chips : ""}`;
  const sub = `ladder  ${ladder.map(profileChip).join(dim(" › "))}`;
  if (fancy()) log.step(fit(`${head}\n${sub}`));
  else console.log(`\n▶ ${id} — ${title}${flags.length ? " [" + flags.join(", ").toLowerCase() + "]" : ""}\n  ladder: ${ladder.join(" > ")}`);
}

export const info = (message: string): void => (fancy() ? log.info(fit(message)) : console.log(message));
export const success = (message: string): void => (fancy() ? log.success(fit(message)) : console.log(message));
export const warn = (message: string): void => (fancy() ? log.warn(fit(message)) : console.log(message));
export const error = (message: string): void => (fancy() ? log.error(fit(message)) : console.log(message));
/** A block printed for good, even during a session (its live steps collapse first). */
export function note(message: string): void {
  liveSession?.pause();
  if (!fancy()) return void console.log(message);
  clearSpinner?.();
  log.info(fit(message));
}

/** Indented detail under the previous line. */
export const detail = (message: string): void =>
  fancy() ? log.message(fit(dim(message)), { spacing: 0 }) : console.log("  " + message);

// Agent sessions ------------------------------------------------------------------------------

export interface SessionView {
  step(line: string): void;
  /** Collapses what is shown so far, so a prompt can be drawn below it. */
  pause(): void;
  done(summary: string): void;
  fail(summary: string): void;
}

/**
 * Live steps of one agent session: the last lines scroll under the header and collapse into a
 * summary line on success; on failure the steps stay visible.
 */
export function sessionView(header: string): SessionView {
  let steps = 0;
  if (!fancy()) {
    console.log(header);
    return {
      step: (line) => {
        steps++;
        console.log("  " + line);
      },
      pause() {},
      done: (summary) => console.log(`  ${steps} steps · ${summary}`),
      fail: (summary) => console.log("  ✖ " + summary),
    };
  }

  let log_: ReturnType<typeof taskLog> | null = null;
  // Steps are cut to one line each: the scrolling window counts lines to redraw.
  const open = () => (log_ ??= taskLog({ title: clip(header), limit: 8, retainLog: true }));
  const view: SessionView = {
    step(line) {
      if (held) return void held.push(line);
      steps++;
      if (controls.detail) {
        // Every step stays: no scrolling window.
        view.pause();
        log.message(clip(styleStep(line)), { spacing: 0 });
      } else open().message(clip(styleStep(line)));
    },
    pause() {
      if (!log_) return;
      log_.success(fit(`${header}  ${dim(`· ${steps} steps so far`)}`));
      log_ = null;
    },
    done(summary) {
      // The first word is the outcome: colored, the rest dimmed.
      const [word = "", ...rest] = summary.split(" · ");
      open().success(fit(`${header}  ${outcome(word)}${dim([` · ${steps} steps`, ...rest].join(" · "))}`));
      log_ = null;
      liveSession = null;
    },
    fail(summary) {
      open().error(fit(`${header}  ${paint("red", summary)}`), { showLog: true });
      log_ = null;
      liveSession = null;
    },
  };
  liveSession = view;
  return view;
}

// Validation ----------------------------------------------------------------------------------

export interface Progress {
  stop(message: string): void;
  fail(message: string): void;
}

const SPINNER_FRAMES = ["◒", "◐", "◓", "◑"];

/**
 * A spinner with elapsed time; a start line and an end line outside a terminal. Not clack's spinner:
 * that one takes over stdin, turns echo back on when it stops and exits the process on Ctrl-C,
 * which would leave the validation command running.
 */
export function progress(message: string): Progress {
  if (!fancy()) {
    console.log(message);
    const startedAt = Date.now();
    return {
      stop: (m) => console.log(`  ✓ ${m} (${duration(startedAt)})`),
      fail: (m) => console.log(`  ✖ ${m} (${duration(startedAt)})`),
    };
  }
  const startedAt = Date.now();
  const elapsed = () => dim(`[${Math.round((Date.now() - startedAt) / 1000)}s]`);
  let frame = 0;
  // The whole line must fit the terminal (frame, message, timer), or each redraw wraps and piles up.
  const draw = () => {
    const timer = elapsed();
    const room = Math.max(10, (process.stdout.columns || 80) - 1 - 3 - 1 - stripVTControlCharacters(timer).length);
    const lines = wrapAnsi(message, room, { hard: true, trim: false }).split("\n");
    const text = lines.length === 1 ? message : lines[0]!.trimEnd() + "…";
    process.stdout.write(`\r\x1b[2K${paint("magenta", SPINNER_FRAMES[frame++ % 4]!)}  ${text} ${timer}`);
  };
  const showCursor = () => process.stdout.write("\x1b[?25h");
  process.stdout.write(`${paint("gray", "│")}\n\x1b[?25l`);
  process.once("exit", showCursor);
  draw();
  const timer = setInterval(draw, 120);
  clearSpinner = () => process.stdout.write("\r\x1b[2K");
  const end = (write: (text: string) => void, m: string) => {
    clearInterval(timer);
    clearSpinner = null;
    process.off("exit", showCursor);
    process.stdout.write("\r\x1b[2K\x1b[?25h");
    write(clip(`${m} ${elapsed()}`));
  };
  return {
    stop: (m) => end((text) => log.step(text, { spacing: 0 }), m),
    fail: (m) => end((text) => log.error(text, { spacing: 0 }), m),
  };
}

export const duration = (startedAt: number): string => formatDuration(Date.now() - startedAt);

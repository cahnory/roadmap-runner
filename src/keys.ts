// Keyboard shortcuts during a live run, listed in a footer pinned to the terminal's last line. The
// footer uses a scroll region (DECSTBM): everything else scrolls above it, clack's redraws included.
//
// Three kinds of shortcuts:
//   toggle  `◻ s: stop`, clack's checkbox (◼ green when on); pressing again reverts it
//   action  `i: info`, immediate and harmless
//   danger  `^E: escalate` with a red key, irreversible: it needs Ctrl, like ^C, so a stray key
//           cannot trigger it; the plain key only prints a hint
import { stripVTControlCharacters, styleText } from "node:util";

import { S_CHECKBOX_INACTIVE, S_CHECKBOX_SELECTED } from "@clack/prompts";
import { wrapAnsi } from "fast-wrap-ansi";

type Style = Parameters<typeof styleText>[0];

export interface KeyAction {
  key: string;
  label: string;
  kind: "toggle" | "action" | "danger";
  /** Toggles: current state. */
  checked?: () => boolean;
  run: () => void;
  /** Danger actions: called when the key is pressed without Ctrl (e.g. to print a hint). */
  onPlainKey?: () => void;
}

const actions: KeyAction[] = [];
let footerOn = false;

const paint = (format: Style, text: string): string => styleText(format, text);

export function registerKey(action: KeyAction): void {
  const existing = actions.findIndex((a) => a.key === action.key);
  if (existing >= 0) actions[existing] = action;
  else actions.push(action);
  drawFooter();
}

/** Ctrl+letter arrives as a control byte (Ctrl+E is 0x05): the letter it stands for, else null. */
function ctrlLetter(key: string): string | null {
  const code = key.charCodeAt(0);
  return key.length === 1 && code >= 1 && code <= 26 ? String.fromCharCode(code + 96) : null;
}

/** Runs the action bound to a key typed while no prompt is on screen. True when one ran. */
export function dispatchKey(key: string): boolean {
  const letter = ctrlLetter(key);
  if (letter) {
    // Only danger actions answer to Ctrl (Tab, Enter and other control bytes stay ignored).
    const action = actions.find((a) => a.kind === "danger" && a.key === letter);
    if (!action) return false;
    action.run();
    drawFooter();
    return true;
  }
  const action = actions.find((a) => a.key === key.toLowerCase());
  if (!action) return false;
  if (action.kind === "danger") {
    action.onPlainKey?.();
    return true;
  }
  action.run();
  drawFooter();
  return true;
}

/** `◼ s: stop` for toggles (clack's checkbox first), `i: info` for actions, red `^E:` for danger. */
function item(action: KeyAction): string {
  const key =
    action.kind === "danger" ? paint(["red", "bold"], `^${action.key.toUpperCase()}:`) : paint("bold", action.key + ":");
  if (action.kind !== "toggle") return `${key} ${paint("dim", action.label)}`;
  const on = action.checked?.() ?? false;
  const box = on ? paint("green", S_CHECKBOX_SELECTED) : paint("gray", S_CHECKBOX_INACTIVE);
  return `${box} ${key} ${on ? action.label : paint("dim", action.label)}`;
}

const MAX_FOOTER_LINES = 3;

/** Footer lines: entries wrap whole onto the next line (two spaces apart; "│" before the actions). */
function footerLines(): string[] {
  const toggles = actions.filter((a) => a.kind === "toggle").map(item);
  const others = actions.filter((a) => a.kind !== "toggle").map(item);
  others.push(`${paint(["red", "bold"], "^C:")} ${paint("dim", "quit")}`);
  const width = Math.max(10, (process.stdout.columns || 80) - 1);
  const visible = (text: string) => stripVTControlCharacters(text).length;

  const lines: string[] = [];
  let current = "";
  const add = (entry: string, joiner: string) => {
    if (current && visible(current + joiner + entry) <= width) current += joiner + entry;
    else {
      if (current) lines.push(current);
      current = " " + entry;
    }
  };
  for (const entry of toggles) add(entry, "  ");
  others.forEach((entry, i) => add(entry, i === 0 ? paint("gray", "  │  ") : "  "));
  if (current) lines.push(current);
  // A very narrow terminal: keep the first lines, each cut to the width.
  return lines
    .slice(0, MAX_FOOTER_LINES)
    .map((line) => (visible(line) <= width ? line : wrapAnsi(line, width, { hard: true, trim: false }).split("\n")[0]!));
}

const rows = (): number => process.stdout.rows || 0;
/** Lines currently reserved below the scroll region. */
let reserved = 0;

export function drawFooter(): void {
  if (!footerOn) return;
  const lines = footerLines();
  if (lines.length !== reserved) return setRegion(lines);
  // Save the cursor, draw below the scroll region, restore.
  const top = rows() - lines.length + 1;
  const body = lines.map((line, i) => `\x1b[${top + i};1H\x1b[2K${line}`).join("");
  process.stdout.write(`\x1b7${body}\x1b8`);
}

/** Reserves as many bottom lines as the footer needs, then draws it. */
function setRegion(lines = footerLines()): void {
  const grow = lines.length - reserved;
  // Clear the old footer area first (lines that return to the scroll region must be blank).
  let clear = "";
  for (let row = rows() - reserved + 1; row <= rows(); row++) clear += `\x1b[${row};1H\x1b[2K`;
  if (clear) process.stdout.write(`\x1b7${clear}\x1b8`);
  // Growing: scroll the content up so the cursor stays above the new footer.
  if (grow > 0) process.stdout.write("\n".repeat(grow) + `\x1b[${grow}A`);
  reserved = lines.length;
  // Setting the region moves the cursor home: save and restore around it.
  process.stdout.write(`\x1b7\x1b[1;${rows() - reserved}r\x1b8`);
  drawFooter();
}

// Resizing: wait until it settles, then clear what the terminal reflowed from the old footer (it
// wraps it into the lines above) and draw again.
let resizeTimer: NodeJS.Timeout | null = null;
function onResize(): void {
  if (resizeTimer) clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    resizeTimer = null;
    if (!footerOn) return;
    const lines = footerLines();
    let clear = "";
    for (let row = Math.max(1, rows() - lines.length - MAX_FOOTER_LINES); row <= rows(); row++) {
      clear += `\x1b[${row};1H\x1b[2K`;
    }
    process.stdout.write(`\x1b7${clear}\x1b8`);
    reserved = lines.length;
    process.stdout.write(`\x1b7\x1b[1;${rows() - reserved}r\x1b8`);
    drawFooter();
  }, 150);
}

// Clack redraws its prompts by erasing down to the end of the screen (ESC[J), footer included:
// redraw the footer after any such write.
const originalWrite = process.stdout.write.bind(process.stdout);
let redrawQueued = false;
function watchedWrite(chunk: unknown, ...rest: unknown[]): boolean {
  const result = (originalWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
  const text = typeof chunk === "string" ? chunk : Buffer.isBuffer(chunk) ? chunk.toString() : "";
  if (footerOn && !redrawQueued && /\x1b\[[02]?J/.test(text)) {
    redrawQueued = true;
    setImmediate(() => {
      redrawQueued = false;
      drawFooter();
    });
  }
  return result;
}

export function showFooter(): void {
  if (footerOn || !process.stdout.isTTY || rows() < 8) return;
  footerOn = true;
  reserved = 0;
  process.stdout.write = watchedWrite as typeof process.stdout.write;
  setRegion();
  process.stdout.on("resize", onResize);
  process.once("exit", hideFooter);
}

export function hideFooter(): void {
  if (!footerOn) return;
  footerOn = false;
  process.stdout.write = originalWrite as typeof process.stdout.write;
  if (resizeTimer) clearTimeout(resizeTimer);
  process.stdout.off("resize", onResize);
  process.off("exit", hideFooter);
  // Clear the footer, then give the whole screen back to scrolling (resetting the region moves the
  // cursor home, so save it again: some terminals forget a position once restored).
  let clear = "";
  for (let row = rows() - reserved + 1; row <= rows(); row++) clear += `\x1b[${row};1H\x1b[2K`;
  reserved = 0;
  process.stdout.write(`\x1b7${clear}\x1b8\x1b7\x1b[r\x1b8`);
}

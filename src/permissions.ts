// Claude permission rules: what a refused tool use was, and which allow rules would permit it.
// The matching is a close approximation of Claude Code's (prefix rules `Bash(cmd *)`, path globs),
// used only to suggest rules and to auto-approve repeats of a rule the operator granted.
import path from "node:path";

import type { PermissionDenial } from "./types.ts";

const FILE_READ_TOOLS = new Set(["Read", "Glob", "Grep", "LS"]);
const FILE_EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

const clip = (text: string, max = 200) => (text.length > max ? text.slice(0, max - 1) + "…" : text);

/** The parts of a shell command run as separate commands (split on ; && || | and newlines outside quotes). */
export function commandSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (let i = 0; i < command.length; i++) {
    const char = command[i]!;
    if (quote) {
      if (char === "\\" && quote === '"' && i + 1 < command.length) current += char + command[++i];
      else {
        if (char === quote) quote = null;
        current += char;
      }
    } else if (char === "\\" && i + 1 < command.length) {
      current += char + command[++i];
    } else if (char === "'" || char === '"') {
      quote = char;
      current += char;
    } else if (char === ";" || char === "\n" || (char === "|" && command[i - 1] !== ">") || (char === "&" && command[i + 1] === "&")) {
      // `|` after `>` is a redirection (>|); `&&` and `||` consume their second character.
      if ((char === "&" || char === "|") && command[i + 1] === char) i++;
      segments.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  segments.push(current);
  return segments.map((s) => s.trim()).filter(Boolean);
}

function inputPath(input: Record<string, unknown>): string | undefined {
  const value = input.file_path ?? input.path ?? input.notebook_path;
  return typeof value === "string" ? value : undefined;
}

export function describeToolUse(tool: string, input: Record<string, unknown>): string {
  if (tool === "Bash") return clip(String(input.command ?? ""));
  if (tool === "WebFetch") return clip(String(input.url ?? ""));
  if (tool === "WebSearch") return clip(String(input.query ?? ""));
  const file = inputPath(input);
  if (file) return clip(file + (typeof input.pattern === "string" ? ` (${input.pattern})` : ""));
  return clip(JSON.stringify(input));
}

/** Path globs: `*` stays within a directory, `**` crosses them. Command globs (`anyChar`): `*` matches anything. */
function globToRegExp(glob: string, anyChar = false): RegExp {
  const escaped = glob
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\0")
    .replace(/\*/g, anyChar ? ".*" : "[^/]*");
  return new RegExp("^" + escaped.replace(/\0/g, ".*") + "$");
}

/** True when `rule` permits this use of `tool` (for Bash: every segment of the command). */
export function ruleAllows(rule: string, tool: string, input: Record<string, unknown>): boolean {
  const match = /^([A-Za-z]+)(?:\((.*)\))?$/s.exec(rule.trim());
  if (!match) return false;
  const [, ruleTool, spec] = match;
  const sameFamily =
    ruleTool === tool ||
    (ruleTool === "Read" && FILE_READ_TOOLS.has(tool)) ||
    (ruleTool === "Edit" && FILE_EDIT_TOOLS.has(tool));
  if (!sameFamily) return false;
  if (spec === undefined) return true;

  if (tool === "Bash") {
    const segments = commandSegments(String(input.command ?? ""));
    const allows = (segment: string) =>
      spec.endsWith(" *")
        ? segment === spec.slice(0, -2) || segment.startsWith(spec.slice(0, -1))
        : spec.includes("*")
          ? globToRegExp(spec, true).test(segment)
          : segment === spec;
    return segments.length > 0 && segments.every(allows);
  }
  if (tool === "WebFetch") {
    const domain = spec.startsWith("domain:") ? spec.slice(7) : null;
    try {
      return domain !== null && new URL(String(input.url)).hostname === domain;
    } catch {
      return false;
    }
  }
  const file = inputPath(input);
  if (!file) return false;
  // `//abs/**` is an absolute path in Claude rules.
  const pattern = spec.startsWith("//") ? spec.slice(1) : spec;
  return globToRegExp(pattern).test(file) || globToRegExp(pattern).test(file + "/");
}

/** Narrow allow rules that would permit this use, skipping parts already allowed by `allowed`. */
export function suggestRules(tool: string, input: Record<string, unknown>, allowed: string[] = []): string[] {
  if (tool === "Bash") {
    const command = String(input.command ?? "").trim();
    const rules = commandSegments(command)
      .filter((segment) => !allowed.some((rule) => ruleAllows(rule, "Bash", { command: segment })))
      .map((segment) => {
        // Keep leading variable assignments (`env A=1`, `A=1`) with the command word.
        const words = segment.split(/\s+/);
        const prefix: string[] = [];
        while (words.length > 1 && (words[0] === "env" || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]!))) {
          prefix.push(words.shift()!);
        }
        return `Bash(${[...prefix, words[0]].join(" ")} *)`;
      });
    // Every command is allowed, so the refusal came from something else (e.g. a path outside the
    // project): only the exact command can be suggested.
    return rules.length ? [...new Set(rules)] : [`Bash(${command})`];
  }
  if (tool === "WebFetch") {
    try {
      return [`WebFetch(domain:${new URL(String(input.url)).hostname})`];
    } catch {
      return ["WebFetch"];
    }
  }
  if (tool === "WebSearch") return ["WebSearch"];
  const file = inputPath(input);
  if (file && path.isAbsolute(file) && (FILE_READ_TOOLS.has(tool) || FILE_EDIT_TOOLS.has(tool))) {
    const directory = tool === "Glob" || tool === "Grep" || tool === "LS" ? file : path.dirname(file);
    return [`${FILE_READ_TOOLS.has(tool) ? "Read" : "Edit"}(/${directory.replace(/\/$/, "")}/**)`];
  }
  return [tool];
}

/**
 * The shell's working directory after `command` ran from `cwd`: Claude's Bash tool keeps it between
 * commands, and resets it to the repository root when a command leaves the allowed directories.
 */
export function cwdAfter(command: string, cwd: string, root: string, allowed: string[]): string {
  let current = cwd;
  for (const segment of commandSegments(command)) {
    const match = /^cd(?:\s+(.+))?$/.exec(segment);
    if (!match) continue;
    const target = (match[1] ?? "~").trim().replace(/^(['"])(.*)\1$/, "$2");
    current = target.startsWith("~") ? "" : path.resolve(current, target);
  }
  const inside = (dir: string) => [root, ...allowed].some((base) => dir === base || dir.startsWith(base + path.sep));
  return current && inside(current) ? current : root;
}

/** Refusals recorded in a Claude result event (`permission_denials`), deduplicated. */
export function denialsFrom(
  raw: { tool_name?: string; tool_input?: Record<string, unknown> }[] | undefined,
  allowed: string[],
): PermissionDenial[] {
  const denials = new Map<string, PermissionDenial>();
  for (const entry of raw ?? []) {
    const tool = String(entry.tool_name ?? "");
    const input = entry.tool_input ?? {};
    const detail = describeToolUse(tool, input);
    if (!tool || denials.has(tool + detail)) continue;
    denials.set(tool + detail, { tool, detail, rules: suggestRules(tool, input, allowed) });
  }
  return [...denials.values()];
}

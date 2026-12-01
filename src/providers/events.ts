// Human-readable one-liners for provider JSONL events (live output, roadmap status and roadmap watch).
import type { ProviderName } from "../types.ts";

/** A raw JSONL event emitted by a provider CLI. Its shape depends on the provider and version. */
export type ProviderEvent = Record<string, any>;

/** Formats milliseconds as m:ss or h:mm:ss. */
export function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const head = hours ? hours + ":" + String(minutes).padStart(2, "0") : String(minutes);
  return head + ":" + String(seconds).padStart(2, "0");
}

/** Collapses whitespace and truncates to `max` characters. */
function clip(value: unknown, max = 110): string {
  const text = String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > max ? text.slice(0, max - 1) + "…" : text;
}

/** Strips the `/bin/zsh -lc '…'` wrapper codex puts around shell commands. */
function unwrapShell(command: unknown): string {
  return String(command ?? "")
    .replace(/^\/bin\/(ba|z)?sh -l?c\s+/, "")
    .replace(/^(['"])(.*)\1$/s, "$2");
}

export function describeEvent(provider: ProviderName, event: ProviderEvent, root = ""): string[] {
  const relative = (file: unknown): string => {
    const text = String(file ?? "");
    return root && text.startsWith(root + "/") ? text.slice(root.length + 1) : text;
  };
  return provider === "claude"
    ? describeClaudeEvent(event, relative)
    : describeCodexEvent(event, relative);
}

function describeClaudeEvent(e: ProviderEvent, relative: (file: unknown) => string): string[] {
  const lines: string[] = [];

  if (e.type === "assistant") {
    for (const content of e.message?.content ?? []) {
      if (content.type === "text" && content.text?.trim()) lines.push("💬 " + clip(content.text, 140));
      if (content.type !== "tool_use") continue;

      const input = content.input ?? {};
      const tool: string = content.name;
      if (tool === "Bash") {
        lines.push("$ " + clip(input.command) + (input.run_in_background ? " (background)" : ""));
      } else if (["Read", "Write", "Edit", "NotebookEdit"].includes(tool)) {
        const icon = tool === "Read" ? "👁" : "✎";
        lines.push(`${icon} ${tool} ${relative(input.file_path ?? input.notebook_path)}`);
      } else if (["Grep", "Glob"].includes(tool)) {
        lines.push(`🔎 ${tool} ${clip(input.pattern, 80)}`);
      } else if (tool === "StructuredOutput") {
        lines.push(`■ result: ${input.status ?? ""} ${clip(input.summary, 90)}`);
      } else {
        lines.push(`⚙ ${tool} ${clip(JSON.stringify(input), 80)}`);
      }
    }
  } else if (e.type === "system" && e.subtype === "permission_denied") {
    lines.push(`⛔ denied ${e.tool_name}: ${clip(e.decision_reason ?? e.message, 90)}`);
  } else if (e.type === "system" && e.subtype === "task_started") {
    lines.push(`⏳ task: ${clip(e.description, 90)}`);
  } else if (e.type === "rate_limit_event" && e.rate_limit_info?.status !== "allowed") {
    lines.push(`⚠ rate limit: ${e.rate_limit_info?.status}`);
  } else if (e.type === "result") {
    const cost = e.total_cost_usd != null ? ", $" + e.total_cost_usd.toFixed(2) : "";
    const error = e.is_error ? ", error" : "";
    lines.push(`■ session turn ended (${e.num_turns ?? "?"} turns${cost}${error})`);
  }

  return lines;
}

function describeCodexEvent(e: ProviderEvent, relative: (file: unknown) => string): string[] {
  const item = e.item ?? {};

  if (e.type === "item.started" && item.type === "command_execution") {
    return ["$ " + clip(unwrapShell(item.command))];
  }
  if (e.type === "item.completed" && item.type === "command_execution" && item.exit_code) {
    return [`  ↳ exit ${item.exit_code}`];
  }
  if (e.type === "item.completed" && item.type === "file_change") {
    const changes = (item.changes ?? []).map(
      (change: ProviderEvent) => `${change.kind ?? ""} ${relative(change.path)}`,
    );
    return ["✎ " + clip(changes.join(", "))];
  }
  if (e.type === "item.completed" && item.type === "agent_message") {
    return ["💬 " + clip(item.text, 140)];
  }
  if (e.type === "item.started" && item.type === "web_search") {
    return ["🌐 search " + clip(item.query, 90)];
  }
  if (e.type === "turn.completed") return ["■ turn completed"];
  if (e.type === "turn.failed" || e.type === "error") {
    return ["✖ " + clip(JSON.stringify(e.error ?? e), 120)];
  }
  return [];
}

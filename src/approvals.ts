// Live permission approvals (Claude only, in a terminal). Claude Code calls the approval MCP server
// (providers/approval-server.ts) when a tool use is outside the allow list; the server asks this
// broker over a Unix socket, and the operator answers here. Unanswered requests are denied after
// a timeout so an unattended run never hangs.
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { controls } from "./controls.ts";
import { grant, scopeLabel, type GrantScope } from "./grants.ts";
import { notify } from "./notify.ts";
import { reviewAction, type Review } from "./review.ts";
import { cwdAfter, describeToolUse, ruleAllows, suggestRules } from "./permissions.ts";
import { WORK_ROOT } from "./paths.ts";
import { checkpointsDir, scratchDir } from "./project.ts";
import { titlePhase } from "./title.ts";
import { askSelectWithTimeout, askText, interactive } from "./ui.ts";
import { detail as detailLine, emit, warn, withHeldOutput } from "./view.ts";

const SERVER_NAME = "runner";
export const APPROVAL_TOOL_NAME = `mcp__${SERVER_NAME}__approve`;
const SERVER_SCRIPT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "providers",
  "approval-server" + path.extname(fileURLToPath(import.meta.url)),
);

const DEFAULT_TIMEOUT_SECONDS = 120;

export interface ApprovalSession {
  /** Arguments for the claude CLI. */
  argv: string[];
  /** Rules the operator granted (any scope) during this session. */
  granted: string[];
  /** Feeds the session's events, to remember its recent shell commands for the reviewer. */
  observe(event: Record<string, any>): void;
  /** True while a request of the session waits for its answer (reviewer or operator). */
  busy(): boolean;
  close(): void;
}

interface Answer {
  behavior: "allow" | "deny";
  message?: string;
}

export interface ApprovalSettings {
  taskId: string;
  taskTitle: string;
  /** Reviewer profiles, in fallback order (approvals.reviewers). */
  reviewers: string[];
  /** Investigate the reviewers' ask with file access before asking the operator (approvals.investigate). */
  investigate: boolean;
  /** Ask the operator (in a terminal) when no reviewer allows or denies. */
  human: boolean;
  /** Rules already allowed (defaults + task grants): used to keep suggestions narrow. */
  allowed: string[];
  timeoutSeconds?: number | undefined;
  /** Called when the operator grants rules for the task, to store them on it (wider scopes go to grants.ts). */
  onGrant: (rules: string[]) => void;
}

export const approvalsSupported = (): boolean => interactive();

export async function startApprovals(settings: ApprovalSettings): Promise<ApprovalSession> {
  const timeoutMs = (settings.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS) * 1000;
  const granted: string[] = [];
  // Reviewer verdicts by exact action, for the session (agents often retry the same command).
  const reviewed = new Map<string, Review>();
  // Shell commands of the session (the reviewer keeps the last ones and earlier setup commands), and
  // the shell's working directory: the Bash tool keeps it between calls. A command's cd applies once
  // its result arrives, unless it was refused.
  const commands: string[] = [];
  const MAX_COMMANDS = 60;
  const pendingCommands = new Map<string, string>();
  let shellCwd = WORK_ROOT();
  let pending = 0;
  // Unix socket paths are limited to ~104 bytes: keep it in the system temp directory.
  const socketPath = path.join(os.tmpdir(), `roadmap-runner-${process.pid}.sock`);
  fs.rmSync(socketPath, { force: true });

  // Requests are answered one at a time.
  let chain: Promise<unknown> = Promise.resolve();
  const decide = (tool: string, input: Record<string, unknown>): Promise<Answer> => {
    const next = chain.then(() => ask(tool, input));
    chain = next.catch(() => {});
    return next;
  };

  async function ask(tool: string, input: Record<string, unknown>): Promise<Answer> {
    const detail = describeToolUse(tool, input);
    // Claude normally applies the allow list itself; this covers its edge cases and this session's grants.
    if ([...settings.allowed, ...granted].some((rule) => ruleAllows(rule, tool, input))) {
      emit(`🔓 allowed by rule: ${tool} ${detail}`);
      return { behavior: "allow" };
    }
    const rules = suggestRules(tool, input, [...settings.allowed, ...granted]);

    // Reviewer agents first: their allow or deny settles it; ask (or no answer) goes to the operator.
    let review: Review | null = null;
    if (settings.reviewers.length) {
      const key = tool + "\0" + JSON.stringify(input);
      // The pending command is usually already in the events: leave it out of the history.
      review =
        reviewed.get(key) ??
        (await reviewAction(
          settings.reviewers,
          {
            taskId: settings.taskId,
            taskTitle: settings.taskTitle,
            tool,
            input,
            commands: commands.filter((c) => c !== input.command),
            cwd: shellCwd,
          },
          settings.investigate,
        ));
      if (review && review.decision !== "ask") reviewed.set(key, review);
      const by = review?.investigated ? "🔎" : "🤖";
      if (review?.decision === "allow") {
        emit(`${by} allowed: ${tool} ${detail} (${review.reason})`);
        return { behavior: "allow" };
      }
      if (review?.decision === "deny") {
        emit(`${by} denied: ${tool} ${detail} (${review.reason})`);
        return {
          behavior: "deny",
          message: `The runner's reviewer denied this action: ${review.reason} Find another way within the rules, or finish what you can and return blocked naming the exact command needed.`,
        };
      }
    }
    if (!settings.human || controls.unattended) {
      emit(`⛔ denied (${controls.unattended ? "unattended" : "no operator"}): ${tool} ${detail}`);
      return {
        behavior: "deny",
        message:
          "No operator is available to approve this action; it was not run. Continue without it if you can; otherwise finish what you can and return blocked, naming the exact command or access needed.",
      };
    }
    notify("step", { subtitle: `🔐 ${settings.taskId}: permission requested`, message: `${tool}: ${detail}` });

    const endTitle = titlePhase("🔐", `waiting for you: ${tool}`);
    return withHeldOutput(async (): Promise<Answer> => {
      const reviewNote = review
        ? `\n${review.investigated ? "investigator" : "reviewer"} (${review.profile}): ${review.reason}`
        : "";
      warn(`🔐 ${settings.taskId} asks to run ${tool}:\n${detail}\nrule: ${rules.join(", ")}${reviewNote}`);
      const { value: choice, timedOut } = await askSelectWithTimeout(
        `Allow it? (denied automatically in ${Math.round(timeoutMs / 1000)} s; any key stops the countdown)`,
        [
          { value: "once", label: "Allow once" },
          { value: "task", label: "Allow for this task" },
          { value: "run", label: "Allow for this run" },
          { value: "project", label: "Allow for this project", hint: "saved" },
          { value: "runner", label: "Allow for every project", hint: "saved" },
          { value: "deny", label: "Deny" },
          { value: "explain", label: "Deny with a message to the agent" },
        ],
        timeoutMs,
        "deny",
      );
      if (timedOut || choice === null) {
        detailLine(timedOut ? "⏱ no answer: denied" : "cancelled: denied");
        return {
          behavior: "deny",
          message:
            "No operator answered; the action was not run. Continue without it if you can; otherwise finish what you can and return blocked, naming the exact command or access needed.",
        };
      }
      if (choice === "once") return { behavior: "allow" };
      if (choice === "task" || choice === "run" || choice === "project" || choice === "runner") {
        granted.push(...rules);
        if (choice === "task") settings.onGrant(rules);
        else grant(choice, rules);
        detailLine(`🔓 ${rules.join(", ")} allowed for ${scopeLabel(choice as GrantScope)}`);
        return { behavior: "allow" };
      }
      if (choice === "explain") {
        return { behavior: "deny", message: "The operator denied this action: " + (await askText("Message to the agent")) };
      }
      return { behavior: "deny", message: "The operator denied this action." };
    }).finally(endTitle);
  }

  const server = net.createServer((socket) => {
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      let request: { tool_name?: string; input?: Record<string, unknown> };
      try {
        request = JSON.parse(buffer.slice(0, newline));
      } catch {
        socket.end(JSON.stringify({ behavior: "deny", message: "Invalid request." }) + "\n");
        return;
      }
      pending++;
      decide(String(request.tool_name ?? ""), request.input ?? {})
        .catch((): Answer => ({ behavior: "deny", message: "The approval prompt failed; the action was not run." }))
        .then((answer) => socket.end(JSON.stringify(answer) + "\n"))
        .finally(() => pending--);
    });
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve());
  });

  const mcpConfig = {
    mcpServers: {
      [SERVER_NAME]: { command: process.execPath, args: [SERVER_SCRIPT], env: { ROADMAP_APPROVAL_SOCKET: socketPath } },
    },
  };
  return {
    argv: ["--mcp-config", JSON.stringify(mcpConfig), "--permission-prompt-tool", APPROVAL_TOOL_NAME],
    granted,
    observe(event) {
      for (const content of event.message?.content ?? []) {
        if (event.type === "assistant" && content.type === "tool_use" && content.name === "Bash") {
          if (typeof content.input?.command !== "string") continue;
          pendingCommands.set(content.id, content.input.command);
        } else if (event.type === "user" && content.type === "tool_result" && pendingCommands.has(content.tool_use_id)) {
          const command = pendingCommands.get(content.tool_use_id)!;
          pendingCommands.delete(content.tool_use_id);
          const text = JSON.stringify(content.content ?? "");
          if (content.is_error && /requires approval|permission|denied|not allowed/i.test(text)) continue;
          commands.push(command);
          if (commands.length > MAX_COMMANDS) commands.shift();
          shellCwd = cwdAfter(command, shellCwd, WORK_ROOT(), [scratchDir(), checkpointsDir()]);
        }
      }
    },
    busy: () => pending > 0,
    close() {
      server.close();
      fs.rmSync(socketPath, { force: true });
    },
  };
}

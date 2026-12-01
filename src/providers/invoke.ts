// One agent session: spawn the provider CLI, then turn its output into a result or an AgentError.
import fs from "node:fs";

import { parseJsonLines } from "../json.ts";
import { denialsFrom } from "../permissions.ts";
import type { AgentKind, PermissionDenial, Profile, ProviderConfig, Usage } from "../types.ts";
import { buildArgv, CLAUDE_HEADLESS_ENV, claudeAllowedTools, providerOf } from "./argv.ts";
import type { ProviderEvent } from "./events.ts";
import { detectQuota, findSessionId, normalizeUsage } from "./results.ts";
import { spawnLive } from "./spawn.ts";

export class AgentError extends Error {
  readonly usage: Usage | null;
  readonly sessionId: string | null;
  /** The provider cannot be used right now (quota, rate limit, missing CLI): fall back to another one. */
  readonly unavailable: boolean;
  /** When the provider becomes available again, in ms; null when unknown. */
  readonly until: number | null;
  readonly permissionDenials: PermissionDenial[];
  /** The operator stopped the session to move to the next profile (footer key e). */
  readonly operatorEscalation: boolean;
  /** The runner stopped the session after idleTimeoutMinutes without output. */
  readonly idle: boolean;

  constructor(
    message: string,
    details: {
      usage: Usage | null;
      sessionId: string | null;
      unavailable?: boolean;
      until?: number | null;
      permissionDenials?: PermissionDenial[];
      operatorEscalation?: boolean;
      idle?: boolean;
    },
  ) {
    super(message);
    this.idle = details.idle ?? false;
    this.permissionDenials = details.permissionDenials ?? [];
    this.operatorEscalation = details.operatorEscalation ?? false;
    this.usage = details.usage;
    this.sessionId = details.sessionId;
    this.unavailable = details.unavailable ?? false;
    this.until = details.until ?? null;
  }
}

export const isUnavailableError = (error: unknown): error is AgentError =>
  error instanceof AgentError && error.unavailable;

export interface InvokeRequest {
  kind: AgentKind;
  profile: Profile;
  providerConfig?: ProviderConfig | undefined;
  command: string;
  cwd: string;
  prompt: string;
  schema: object;
  schemaPath: string;
  outputFile: string;
  logFile: string;
  stderrFile: string;
  timeoutMs: number;
  idleTimeoutMs?: number;
  isBusy?: () => boolean;
  resumeId?: string | undefined;
  addDirs?: string[];
  extraAllowedTools?: string[];
  approvalArgv?: string[];
  onStep?: (line: string) => void;
  onEvent?: (event: Record<string, any>) => void;
}

export interface InvokeResult {
  result: unknown;
  usage: Usage | null;
  sessionId: string | null;
  /** Claude only: tool uses refused during the session. */
  permissionDenials: PermissionDenial[];
}

export async function invoke(request: InvokeRequest): Promise<InvokeResult> {
  const { kind, profile, providerConfig = {}, command, cwd, prompt, outputFile, logFile, stderrFile } = request;
  const provider = providerOf(profile);
  const argv = buildArgv({
    kind,
    profile,
    providerConfig,
    schema: request.schema,
    schemaPath: request.schemaPath,
    outputFile,
    resumeId: request.resumeId,
    addDirs: request.addDirs ?? [],
    extraAllowedTools: request.extraAllowedTools ?? [],
    approvalArgv: request.approvalArgv ?? [],
  });
  const env = {
    ...process.env,
    ...(provider === "claude" ? CLAUDE_HEADLESS_ENV : {}),
    // The approval tool waits for the operator: do not let Claude time the MCP call out first.
    ...(request.approvalArgv?.length ? { MCP_TOOL_TIMEOUT: String(24 * 3600 * 1000) } : {}),
    ...(providerConfig.env ?? {}),
  };

  const outcome = await spawnLive({
    provider,
    command,
    argv,
    cwd,
    env,
    prompt,
    logFile,
    stderrFile,
    timeoutMs: request.timeoutMs,
    ...(request.idleTimeoutMs ? { idleTimeoutMs: request.idleTimeoutMs } : {}),
    ...(request.isBusy ? { isBusy: request.isBusy } : {}),
    ...(request.onStep ? { onStep: request.onStep } : {}),
    ...(request.onEvent ? { onEvent: request.onEvent } : {}),
    escalatable: kind === "implement",
  });

  const events = parseJsonLines<ProviderEvent>(fs.readFileSync(logFile, "utf8"));
  // A session can emit several results (e.g. after background work); the structured one is authoritative.
  const results = events.filter((e) => e.type === "result");
  const result = results.filter((e) => e.structured_output).at(-1) ?? results.at(-1);
  const usage = normalizeUsage(provider, events, result);
  const sessionId = findSessionId(provider, events, result);
  const permissionDenials =
    provider === "claude"
      ? denialsFrom(result?.permission_denials, claudeAllowedTools(providerConfig, request.extraAllowedTools))
      : [];

  const failed =
    outcome.status !== 0 ||
    outcome.error ||
    events.some((e) => e.type === "turn.failed") ||
    (provider === "claude" && (!result || result.is_error || result.subtype !== "success"));

  if (outcome.error?.code === "EOPERATOR") {
    throw new AgentError("Stopped by the operator to escalate", {
      usage,
      sessionId,
      permissionDenials,
      operatorEscalation: true,
    });
  }

  if (outcome.error?.code === "EIDLE") {
    throw new AgentError(`${provider} produced no output for ${Math.round((request.idleTimeoutMs ?? 0) / 60000)} min and was stopped; inspect ${logFile}`, {
      usage,
      sessionId,
      permissionDenials,
      idle: true,
    });
  }

  if (failed) {
    const quota = detectQuota(events, fs.readFileSync(stderrFile, "utf8"));
    if (quota || outcome.error?.code === "ENOENT") {
      throw new AgentError(quota?.reason ?? "CLI not installed", {
        usage,
        sessionId,
        unavailable: true,
        until: quota?.until ?? null,
        permissionDenials,
      });
    }
    const detail = String(outcome.error ?? outcome.status) + (result?.subtype ? ", " + result.subtype : "");
    throw new AgentError(`${provider} interrupted or failed (${detail}); inspect ${logFile}`, {
      usage,
      sessionId,
      permissionDenials,
    });
  }

  // Codex writes the final message itself (--output-last-message); Claude's lives in the result event.
  if (provider === "claude") {
    if (!result!.structured_output) {
      throw new AgentError("Claude structured output missing", { usage, sessionId, permissionDenials });
    }
    fs.writeFileSync(outputFile, JSON.stringify(result!.structured_output));
  }

  return { result: JSON.parse(fs.readFileSync(outputFile, "utf8")), usage, sessionId, permissionDenials };
}

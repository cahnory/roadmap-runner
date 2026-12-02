// Agent sessions as the runner sees them: logged, accounted, and routed across providers.
import fs from "node:fs";
import path from "node:path";

import { approvalsSupported, startApprovals, type ApprovalSession } from "./approvals.ts";
import { grantedRules } from "./grants.ts";
import { writeJsonAtomic } from "./json.ts";
import { WORK_ROOT, relativeToRepo } from "./paths.ts";
import { commandFor, profileConfig } from "./profiles.ts";
import { checkpointsDir, project, scratchDir } from "./project.ts";
import { copyRoadmapsIn, copyRoadmapsOut } from "./roadmap-files.ts";
import { buildPrompt, schemaFor } from "./prompts.ts";
import { claudeAllowedTools, providerOf } from "./providers/argv.ts";
import { AgentError, invoke, isUnavailableError, type InvokeResult } from "./providers/invoke.ts";
import { isAvailable, markUnavailable, QuotaExhausted } from "./quotas.ts";
import type { AgentKind, Config } from "./types.ts";
import { titleSession } from "./title.ts";
import { logUsage } from "./usage.ts";
import { costLabel, dim, duration, flagChip, profileChip, sessionView, warn, type SessionView } from "./view.ts";

export interface AgentOptions {
  taskId?: string;
  /** Continue this provider session instead of starting a fresh one. */
  resumeId?: string;
  /** Prompt to send instead of the full template + rules + payload (used with resumeId). */
  followUp?: string;
  /** Claude implementation only: allow rules granted to the task. */
  extraAllowedTools?: string[];
  /** Claude implementation only, in a terminal: persists rules the operator grants live. */
  onGrant?: (rules: string[]) => void;
  /** Shown to the reviewer of tool uses (approvals.reviewers). */
  taskTitle?: string;
  /** No live output (used by reviews, which run inside another session's display). */
  quiet?: boolean;
  /** Defaults to timeoutMinutes. */
  timeoutMs?: number;
}

/** Default idleTimeoutMinutes: above the Bash tool's 10-minute ceiling, so only a stuck session trips it. */
const DEFAULT_IDLE_MINUTES = 15;

/** Silence after which a session is stopped, in ms (0: never). */
export const idleTimeoutMs = (config: Config): number => (config.idleTimeoutMinutes ?? DEFAULT_IDLE_MINUTES) * 60000;

export async function runAgent(
  kind: AgentKind,
  profileName: string,
  payload: unknown,
  options: AgentOptions = {},
): Promise<InvokeResult> {
  const { config, stateDir } = project();
  const profile = profileConfig(profileName);
  const provider = providerOf(profile);
  const stamp = `${Date.now()}-${kind}-${profileName}`;
  const logFile = path.join(stateDir, stamp + ".jsonl");

  const schema = schemaFor(kind);
  const schemaPath = path.join(stateDir, "schemas", kind + ".json");
  writeJsonAtomic(schemaPath, schema);
  if (kind === "implement") fs.mkdirSync(path.join(stateDir, "checkpoints"), { recursive: true });

  const prompt = options.followUp ?? buildPrompt(kind, payload);

  const model = `${profile.model}${profile.effort ? "/" + profile.effort : ""}`;
  const header =
    `${profileChip(profileName)} ${kind}` +
    (options.resumeId ? " " + flagChip("FIX") : "") +
    "  " +
    dim(model);

  const record = {
    kind,
    profile: profileName,
    provider,
    model: profile.model,
    effort: profile.effort,
    task: options.taskId,
    resumed: !!options.resumeId,
  };
  const providerConfig = config.providers?.[provider];
  // Rules granted to the task, plus those granted for the run, the project or every project.
  const extraAllowedTools =
    kind === "implement" ? [...new Set([...grantedRules(), ...(options.extraAllowedTools ?? [])])] : [];
  // Approvals: the operator in a terminal (approvals.prompt), and/or reviewer agents (approvals.reviewers).
  const reviewers = config.approvals?.reviewers ?? [];
  const human = config.approvals?.prompt !== false && approvalsSupported();
  let approvals: ApprovalSession | null = null;
  if (provider === "claude" && kind === "implement" && (human || reviewers.length)) {
    approvals = await startApprovals({
      taskId: options.taskId ?? "",
      taskTitle: options.taskTitle ?? "",
      reviewers,
      investigate: config.approvals?.investigate !== false,
      human,
      allowed: claudeAllowedTools(providerConfig, extraAllowedTools),
      timeoutSeconds: config.approvals?.timeoutSeconds,
      onGrant: options.onGrant ?? (() => {}),
    });
  }

  const session: SessionView = options.quiet
    ? { step() {}, pause() {}, done() {}, fail() {} }
    : sessionView(header);
  const endTitle = options.quiet ? () => {} : titleSession(kind, profileName);
  const startedAt = Date.now();
  // Ignored roadmaps follow a project into its worktree, and the implementer's edits come back.
  const roadmapSession = kind === "plan" || kind === "implement" || kind === "audit";
  if (roadmapSession) copyRoadmapsIn();
  try {
    const result = await invoke({
      kind,
      profile,
      providerConfig,
      command: commandFor(profileName),
      cwd: WORK_ROOT(),
      addDirs: [scratchDir(), checkpointsDir()],
      prompt,
      schema,
      schemaPath,
      outputFile: path.join(stateDir, stamp + ".result.json"),
      logFile,
      stderrFile: path.join(stateDir, stamp + ".stderr"),
      timeoutMs: options.timeoutMs ?? config.timeoutMinutes * 60000,
      // Reviews and investigations are short and bounded by their own timeout.
      ...(kind === "implement" || kind === "plan" || kind === "audit" ? { idleTimeoutMs: idleTimeoutMs(config) } : {}),
      ...(approvals ? { isBusy: () => approvals!.busy() } : {}),
      resumeId: options.resumeId,
      extraAllowedTools,
      approvalArgv: approvals?.argv ?? [],
      onStep: (line) => session.step(line),
      // The reviewer sees the session's recent shell commands (the Bash tool keeps its directory).
      ...(approvals ? { onEvent: (event) => approvals!.observe(event) } : {}),
    });
    const r = result.result as { tasks?: unknown[]; status?: string; decision?: string; verdict?: string };
    const outcome =
      kind === "plan"
        ? `planned(${r.tasks?.length ?? 0})`
        : kind === "review" || kind === "investigate"
          ? String(r.decision)
          : kind === "compact"
            ? "compacted"
            : kind === "audit"
              ? String(r.verdict)
              : String(r.status);
    const label = kind === "plan" ? `done · ${r.tasks?.length ?? 0} tasks planned` : outcome;
    session.done([label, duration(startedAt), costLabel(result.usage)].filter(Boolean).join(" · "));
    logUsage({ ...record, durationMs: Date.now() - startedAt, usage: result.usage, outcome });
    return result;
  } catch (error) {
    const usage = error instanceof AgentError ? costLabel(error.usage) : "";
    if (error instanceof AgentError && error.operatorEscalation) {
      session.done(["escalate", "by the operator", duration(startedAt), usage].filter(Boolean).join(" · "));
    } else {
      const reason = String((error as Error).message).split("\n")[0]!.replaceAll(WORK_ROOT() + "/", "");
      session.fail([reason, duration(startedAt), usage].filter(Boolean).join(" · "));
    }
    logUsage({
      ...record,
      durationMs: Date.now() - startedAt,
      usage: error instanceof AgentError ? error.usage : undefined,
      outcome: isUnavailableError(error)
        ? "unavailable"
        : error instanceof AgentError && error.operatorEscalation
          ? "escalate"
          : error instanceof AgentError && error.idle
            ? "idle"
            : "error",
    });
    throw error;
  } finally {
    endTitle();
    approvals?.close();
    if (kind === "implement") {
      try {
        copyRoadmapsOut();
      } catch (error) {
        warn(`Could not copy the roadmap edits back to your checkout: ${(error as Error).message}`);
      }
    }
  }
}

/** Runs on the first available profile of the list, falling back to the next one on quota errors. */
export async function runOnFirstAvailable<T>(kind: AgentKind, profiles: string[], payload: unknown): Promise<T> {
  return (await runOnFirstAvailableSession(kind, profiles, payload)).session.result as T;
}

/** Same as runOnFirstAvailable, also returning the profile used and its session (to send a follow-up). */
export async function runOnFirstAvailableSession(
  kind: AgentKind,
  profiles: string[],
  payload: unknown,
): Promise<{ profile: string; session: InvokeResult }> {
  for (const profile of profiles) {
    if (!(await isAvailable(profile))) continue;
    try {
      return { profile, session: await runAgent(kind, profile, payload) };
    } catch (error) {
      if (!isUnavailableError(error)) throw error;
      markUnavailable(profile, error);
      warn(`Fallback: ${profile} unavailable (${error.message})`);
    }
  }
  throw new QuotaExhausted("All selected providers unavailable; run again after quota reset.", profiles);
}

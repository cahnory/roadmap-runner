// Command lines for each provider CLI, and the defaults that make headless runs safe and cheap.
import type { AgentKind, Profile, ProviderConfig, ProviderName } from "../types.ts";

export const providerOf = (profile: Profile): ProviderName => profile.provider ?? "codex";

/** Headless runs must finish in one session: no background shells, no scheduled wake-ups. */
export const CLAUDE_HEADLESS_ENV: Record<string, string> = {
  CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
  CLAUDE_CODE_DISABLE_CRON: "1",
};

const DEFAULT_CLAUDE_IMPLEMENT_TOOLS = "Bash,Read,Edit,Write,Glob,Grep";

/** Token hygiene for headless runs: no user MCP servers, skills or per-machine prompt sections. */
const DEFAULT_EXTRA_ARGS: Record<ProviderName, string[]> = {
  codex: [],
  claude: [
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--exclude-dynamic-system-prompt-sections",
  ],
};

/** Claude implementation runs in acceptEdits mode: shell commands need explicit allow rules in print mode. */
const DEFAULT_CLAUDE_ALLOWED_TOOLS = [
  // Toolchain
  "Bash(pnpm *)",
  "Bash(node *)",
  "Bash(npx *)",
  "Bash(tsc *)",
  // Read-only git
  "Bash(git status)",
  "Bash(git status *)",
  "Bash(git diff)",
  "Bash(git diff *)",
  "Bash(git log *)",
  "Bash(git show *)",
  "Bash(git stash show *)",
  "Bash(git stash list)",
  "Bash(git grep *)",
  "Bash(git ls-files *)",
  "Bash(git blame *)",
  "Bash(git rev-parse *)",
  "Bash(git check-ignore *)",
  // Navigation and reading
  "Bash(cd *)",
  "Bash(pwd)",
  "Bash(ls)",
  "Bash(ls *)",
  "Bash(cat *)",
  "Bash(head *)",
  "Bash(tail *)",
  "Bash(wc *)",
  "Bash(rg *)",
  "Bash(grep *)",
  "Bash(find *)",
  // Text processing
  "Bash(sort *)",
  "Bash(uniq *)",
  "Bash(cut *)",
  "Bash(tr *)",
  "Bash(awk *)",
  "Bash(sed *)",
  "Bash(diff *)",
  "Bash(jq *)",
  // Misc
  "Bash(echo *)",
  "Bash(printf *)",
  "Bash(test *)",
  "Bash(which *)",
  "Bash(ps *)",
  "Bash(time *)",
  "Bash(/usr/bin/time *)",
  "Bash(mkdir *)",
  // Network downloads (archives, checksums); the prompt keeps temporary files in the scratch directory.
  "Bash(curl *)",
  // Read-only inspection: checksums, archive listings, platform, processes, npm registry metadata
  "Bash(md5 *)",
  "Bash(md5sum *)",
  "Bash(shasum *)",
  "Bash(sha256sum *)",
  "Bash(tar -tf *)",
  "Bash(tar -tzf *)",
  "Bash(uname *)",
  "Bash(sw_vers *)",
  "Bash(pgrep *)",
  "Bash(npm view *)",
];

/** Allow rules for a Claude implementation session: the provider's list (or the defaults) plus the task's grants. */
export const claudeAllowedTools = (providerConfig: ProviderConfig = {}, extra: string[] = []): string[] => [
  ...new Set([...(providerConfig.allowedTools ?? DEFAULT_CLAUDE_ALLOWED_TOOLS), ...extra]),
];

/** Code reviews read: files, read-only Git and search. Anything else is refused (print mode never asks). */
const AUDIT_ALLOWED_TOOLS = [
  "Skill",
  "Bash(git status)",
  "Bash(git status *)",
  "Bash(git diff)",
  "Bash(git diff *)",
  "Bash(git log *)",
  "Bash(git show *)",
  "Bash(git grep *)",
  "Bash(git ls-files *)",
  "Bash(git blame *)",
  "Bash(git rev-parse *)",
  "Bash(ls)",
  "Bash(ls *)",
  "Bash(cat *)",
  "Bash(head *)",
  "Bash(tail *)",
  "Bash(wc *)",
  "Bash(rg *)",
  "Bash(grep *)",
];

/** Investigations check one fact: a few reads, then the answer. */
const INVESTIGATE_MAX_TURNS = 8;

export interface ArgvRequest {
  kind: AgentKind;
  profile: Profile;
  providerConfig?: ProviderConfig | undefined;
  schema: object;
  schemaPath: string;
  outputFile: string;
  resumeId?: string | undefined;
  addDirs?: string[];
  /** Claude only: extra allow rules granted to the task. */
  extraAllowedTools?: string[];
  /** Claude only: arguments that route permission prompts to the runner (approvals.ts). */
  approvalArgv?: string[];
}

export function buildArgv(request: ArgvRequest): string[] {
  const provider = providerOf(request.profile);
  if (provider === "codex") return codexArgv(request);
  if (provider === "claude") return claudeArgv(request);
  throw Error("Unknown provider " + provider);
}

function codexArgv({ kind, profile, providerConfig = {}, schemaPath, outputFile, resumeId }: ArgvRequest): string[] {
  const extra = providerConfig.extraArgs ?? DEFAULT_EXTRA_ARGS.codex;
  const effort = profile.effort ? ["-c", `model_reasoning_effort=${JSON.stringify(profile.effort)}`] : [];
  const sandbox = kind === "implement" ? "workspace-write" : "read-only";
  const output = ["--json", "--output-schema", schemaPath, "--output-last-message", outputFile];

  if (resumeId) {
    // `exec resume` has no --sandbox flag; the config key sets the same policy.
    return [
      "exec",
      "resume",
      "--model",
      profile.model,
      ...effort,
      "-c",
      `sandbox_mode=${JSON.stringify(sandbox)}`,
      ...extra,
      ...output,
      resumeId,
      "-",
    ];
  }
  return ["exec", "--model", profile.model, ...effort, "--sandbox", sandbox, ...extra, ...output, "-"];
}

function claudeArgv({
  kind,
  profile,
  providerConfig = {},
  schema,
  resumeId,
  addDirs = [],
  extraAllowedTools = [],
  approvalArgv = [],
}: ArgvRequest): string[] {
  // A review prompt may name a skill: code reviews keep skills and slash commands.
  const extra =
    providerConfig.extraArgs ??
    (kind === "audit" ? DEFAULT_EXTRA_ARGS.claude.filter((a) => a !== "--disable-slash-commands") : DEFAULT_EXTRA_ARGS.claude);
  const effort = profile.effort ? ["--effort", profile.effort] : [];
  const planning = kind !== "implement";

  let tools: string[];
  if (kind === "review" || kind === "compact") {
    // The reviewer judges the action from its description only.
    tools = ["--tools", ""];
  } else if (kind === "audit") {
    // No edit tools; Bash only for the read-only rules (the runner also checks the worktree is unchanged).
    tools = ["--tools", "Read,Grep,Glob,Bash,Skill", "--allowedTools", ...AUDIT_ALLOWED_TOOLS];
  } else if (kind === "investigate") {
    // Second pass of a review: a few targeted reads (the scratch directory included), then an answer.
    tools = ["--tools", "Read,Grep,Glob", "--max-turns", String(INVESTIGATE_MAX_TURNS)];
  } else if (planning) {
    tools = ["--tools", "Read,Grep,Glob"];
  } else {
    const allowed = claudeAllowedTools(providerConfig, extraAllowedTools);
    tools = [
      "--tools",
      providerConfig.tools ?? DEFAULT_CLAUDE_IMPLEMENT_TOOLS,
      ...(allowed.length ? ["--allowedTools", ...allowed] : []),
    ];
  }

  return [
    "-p",
    "--model",
    profile.model,
    ...effort,
    "--permission-mode",
    kind === "audit" ? "default" : planning ? "plan" : "acceptEdits",
    ...tools,
    ...extra,
    ...(planning ? [] : approvalArgv),
    ...((!planning || kind === "investigate") && addDirs.length ? ["--add-dir", ...addDirs] : []),
    ...(resumeId ? ["--resume", resumeId] : []),
    ...(profile.maxBudgetUsd ? ["--max-budget-usd", String(profile.maxBudgetUsd)] : []),
    "--output-format",
    "stream-json",
    "--verbose",
    "--json-schema",
    JSON.stringify(schema),
  ];
}

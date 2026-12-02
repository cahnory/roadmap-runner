// Shapes of the runner's configuration, queue and agent results.

export type ProviderName = "codex" | "claude";

/**
 * `review`: automatic review of a tool use outside the allow list (approvals.reviewers);
 * `investigate`: its second pass, with read-only file access, after a review answered ask;
 * `audit`: code review of a task, a milestone or the whole roadmap (config.review).
 */
export type AgentKind = "plan" | "implement" | "review" | "investigate" | "compact" | "audit";

/** What a code review covers: one task before its commit, a closed milestone, or the finished roadmap. */
export type ReviewScope = "task" | "milestone" | "roadmap";

/**
 * What the runner does with blocking findings: `fix` (the implementer fixes them before the commit;
 * task reviews only), `tasks` (the planner turns them into tasks), `note` (recorded, nothing blocks),
 * `block` (the run stops for the operator).
 */
export type ReviewAction = "fix" | "tasks" | "note" | "block";

export interface ReviewOptions {
  /** Reviewer profiles, in fallback order (default: plannerProfiles). */
  profiles?: string[];
  /** A prompt file (ends in .md, or names an existing file) or inline text; default: the built-in prompt of the scope. */
  prompt?: string;
  /** Review-and-fix rounds before blocking findings are only recorded as notes (default 1). */
  maxRounds?: number;
  /** Default: fix for task reviews, tasks for milestone and roadmap reviews. */
  onFindings?: ReviewAction;
}

/** Top-level options are defaults for every scope; a scope is off (false or absent), on (true) or on with overrides. */
export interface ReviewConfig extends ReviewOptions {
  task?: boolean | ReviewOptions;
  milestone?: boolean | ReviewOptions;
  roadmap?: boolean | ReviewOptions;
}

export interface Profile {
  /** Defaults to codex (backward compatible). */
  provider?: ProviderName;
  model: string;
  effort?: string;
  /** Relative cost/capability within its provider, 1 = cheapest. Defaults to config order. */
  tier?: number;
  description?: string;
  /** Quota bucket shared by profiles of the same provider. */
  quotaBucket?: string;
  /** Claude only: passed as --max-budget-usd. */
  maxBudgetUsd?: number;
  /** Never offered to the planner; reached by escalation only when explicitly allowed. */
  lastResort?: boolean;
  /** Never offered to the planner; reached only by escalation from a lower tier. */
  escalationOnly?: boolean;
}

export interface ProviderConfig {
  command?: string;
  env?: Record<string, string>;
  extraArgs?: string[];
  /** Claude only: implementation tools (--tools). */
  tools?: string;
  /** Claude only: shell allow rules (--allowedTools). */
  allowedTools?: string[];
}

/** One tool use refused by the permission filter during the task's last session (Claude only). */
export interface PermissionDenial {
  tool: string;
  /** Short description: the command, path or URL. */
  detail: string;
  /** Suggested allow rules that would have permitted it. */
  rules: string[];
}

export interface RoadmapRef {
  file: string;
  section: string;
}

export interface Config {
  profiles: Record<string, Profile>;
  plannerProfiles?: string[];
  /** Legacy single planner. */
  planner?: string;
  defaultProfile?: string;
  validation: string[][];
  maxTasksPerRun: number;
  maxNewTasksPerPlan: number;
  /** Planner calls allowed in one run, each when no task is runnable. Defaults to 1. */
  maxPlansPerRun?: number;
  maxAttemptsPerProfile: number;
  timeoutMinutes: number;
  /** Stop an agent session that emits nothing for this long (default 15; 0 disables). An implementation session is then resumed once. */
  idleTimeoutMinutes?: number;
  validationTailLines?: number;
  validationTailChars?: number;
  maxExcerptChars?: number;
  keepLogs?: number;
  providers?: Partial<Record<ProviderName, ProviderConfig>>;
  /** Legacy codex command. */
  codex?: string;
  /** wait (default true): wait for the quota reset instead of ending the run, at most maxWaitHours (default 12) per process. */
  quotaPolicy?: { preflight?: boolean; unknownCooldownMinutes?: number; wait?: boolean; maxWaitHours?: number };
  allowLastResort?: boolean;
  onRescope?: "replan" | "stop";
  maxRescopeDepth?: number;
  roadmaps?: string[];
  contextSections?: RoadmapRef[];
  commitConvention?: string;
  commitPattern?: string;
  commitScope?: string;
  /** The project's own Git worktree, set by `roadmap project worktree`: agents work and commit there. */
  worktree?: ProjectWorktree;
  /**
   * Regular expression for a milestone ID at the start of a heading, table row or diagram label
   * (default `[A-Z][A-Z0-9]*-\d+`: `API-03`). The ID must not be followed by a word character or `-`.
   */
  milestonePattern?: string;
  /** Keep the milestone table's Status column and the diagram's classes in sync with the checklists (default true). */
  statusSync?: boolean;
  /** Status column values; defaults: "✅ Done", "🟡 In progress", "Pending". */
  statusLabels?: Partial<Record<"done" | "active" | "pending", string>>;
  /**
   * Roadmap compaction: "auto" compacts a milestone's section when it closes or outgrows
   * compactionThresholdChars; "manual" only suggests `roadmap compact`; "off" never. Default: "auto"
   * when Git tracks the roadmaps (the rewrite is a reviewable commit), else "manual".
   */
  compaction?: "auto" | "manual" | "off";
  /** Section size that calls for compaction (default: 40% of maxExcerptChars). */
  compactionThresholdChars?: number;
  /** Profiles for compaction sessions, in fallback order (default: plannerProfiles). */
  compactionProfiles?: string[];
  /** Set by `roadmap project close`: the project is finished and no longer runs until reopened. */
  closed?: ProjectClosure;
  /** New projects get their own worktree unless created with --no-worktree. */
  worktreeByDefault?: boolean;
  /** Commands run in a new worktree before its first task; default: the package manager's locked install. */
  worktreeSetup?: string[][];
  /**
   * Claude only, in a terminal: ask the operator when an agent needs a permission outside the allow
   * list. Unanswered after timeoutSeconds (default 120; any key stops the countdown), it is denied.
   */
  approvals?: {
    prompt?: boolean;
    timeoutSeconds?: number;
    /** Profiles that review a tool use before the operator is asked, in fallback order; empty or absent: no review. */
    reviewers?: string[];
    /** When a reviewer answers ask, check its doubt with read-only file access before asking the operator (default true). */
    investigate?: boolean;
  };
  /** Code reviews by a read-only agent session; off unless a scope is enabled. */
  review?: false | ReviewConfig;
  sounds?: false | { step?: string; run?: string };
  /** App focused when a notification is clicked (bundle id; default: the app running the runner), or false. Needs terminal-notifier. */
  notificationApp?: string | false;
  notifications?: boolean;
}

export type TaskStatus = "pending" | "running" | "interrupted" | "blocked" | "done" | "replaced";

export const TASK_STATUSES: readonly TaskStatus[] = [
  "pending",
  "done",
  "running",
  "interrupted",
  "blocked",
  "replaced",
];

export interface ValidationFailure {
  command: string;
  tail: string;
  log: string;
}

export interface Task {
  id: string;
  title: string;
  instructions: string;
  dependsOn: string[];
  status: TaskStatus;
  /** Preferred profiles, one per provider, in preference order. */
  profiles?: string[];
  /** Legacy single profile. */
  profile?: string;
  acceptance?: string[];
  files?: string[];
  roadmapRefs?: RoadmapRef[];

  // Execution bookkeeping
  baseCommit?: string;
  attempts?: Record<string, number>;
  activeProfile?: string;
  attemptIndex?: number;
  findings?: string;
  session?: { profile: string; id: string };
  pendingFix?: ValidationFailure;
  /** Blocking findings of the task's code review, for the next implementation session to fix. */
  pendingReview?: string;
  /** Code reviews of this task that sent it back for fixes. */
  reviewRounds?: number;
  interruption?: string;
  commitMessage?: string;
  commit?: string;

  // Rescoping
  /** Human decision for the next attempt (roadmap resume/retry --note); cleared on completion. */
  operatorNote?: string;
  /** Stash holding the work in progress when a rescoped task was replaced. */
  rescopeStash?: string;
  rescopeDepth?: number;
  replacedBy?: string[];

  // Permissions
  /** Allow rules granted by the operator for this task (Claude only), added to --allowedTools. */
  extraAllowedTools?: string[];
  /** Refusals in the last session, offered for approval by roadmap resume. */
  permissionDenials?: PermissionDenial[];
}

export type Queue = Task[];

/** Token usage normalized across providers: `input` includes cached reads and cache writes. */
export interface Usage {
  input: number;
  cached: number;
  cacheWrite: number;
  output: number;
  reasoning?: number;
  turns?: number;
  costUsd?: number;
  /** True when the session ended without a final result (timeout, crash, Ctrl-C): summed from per-response usage, cost estimated. */
  partial?: boolean;
}

export interface PlannedTask {
  id: string;
  title: string;
  profiles: string[];
  dependsOn: string[];
  instructions: string;
  acceptance: string[];
  files: string[];
  roadmapRefs: RoadmapRef[];
}

export interface PlanResult {
  tasks: PlannedTask[];
  reason: string;
}

export type ImplementStatus = "done" | "escalate" | "rescope" | "blocked";

export interface ImplementResult {
  status: ImplementStatus;
  summary: string;
  commitMessage?: string;
}

/** One line of state/usage.jsonl. */
export interface UsageRecord {
  ts: string;
  project: string;
  kind: AgentKind | "validation";
  profile?: string;
  provider?: ProviderName;
  model?: string;
  effort?: string | undefined;
  task?: string | undefined;
  resumed?: boolean;
  durationMs?: number;
  usage?: Usage | null | undefined;
  outcome: string;
}

export type Quotas = Record<string, { until: number; reason: string }>;

export interface ProjectClosure {
  /** ISO date of the closure. */
  date: string;
  /** The project's branch and its last commit, kept so the branch can be recreated (git branch <branch> <commit>). */
  branch?: string;
  commit?: string;
}

export interface ProjectWorktree {
  /** Absolute path of the worktree. */
  path: string;
  /** Branch checked out there, e.g. roadmap/<project>. */
  branch: string;
  /** Branch the worktree started from, merged in by `roadmap project sync`. */
  base: string;
}

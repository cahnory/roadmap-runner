// Automatic review of a tool use outside the allow list (approvals.reviewers), in two passes:
//   1. review: a tool-less session applies a fixed policy to the action and the session's commands,
//      and answers allow, deny or ask. Cheap (no tool definitions, one turn): it settles most actions.
//   2. investigate (only after ask, unless approvals.investigate is false): the same profiles, now
//      with read-only file tools, check the one doubt the first pass named (e.g. a build's install
//      prefix) and answer again. Only a second ask reaches the operator.
// Reviewers are profiles tried in order, falling back on quota errors like planners.
import { runAgent } from "./agent.ts";
import { WORK_ROOT } from "./paths.ts";
import { scratchDir } from "./project.ts";
import { isUnavailableError } from "./providers/invoke.ts";
import { isAvailable, markUnavailable } from "./quotas.ts";
import { emit } from "./view.ts";

export type ReviewDecision = "allow" | "deny" | "ask";

export interface Review {
  decision: ReviewDecision;
  reason: string;
  profile: string;
  /** True when the decision comes from the investigation pass. */
  investigated?: boolean;
}

export interface ReviewRequest {
  taskId: string;
  taskTitle: string;
  tool: string;
  input: Record<string, unknown>;
  /** The session's shell commands, oldest first. */
  commands?: string[];
  /** The shell's working directory, tracked from the session's cd commands. */
  cwd?: string;
}

const REVIEW_TIMEOUT_MS = 2 * 60000;
const INVESTIGATE_TIMEOUT_MS = 3 * 60000;

/** Commands that set state a later action depends on (build prefixes, configure, env): kept in the history. */
const SETUP_COMMAND = /\bcmake\b[^\n]*\s-D|--prefix\b|\bconfigure\b|\bmeson setup\b|\bDESTDIR=|\bexport [A-Z_]+=/;

/** Long absolute paths cost tokens and hide what matters: shown as $REPO and $SCRATCH. */
function abbreviate(text: string): string {
  const scratch = scratchDir();
  let out = text.replaceAll(scratch, "$SCRATCH");
  // macOS: /var/folders is also reached as /private/var/folders.
  if (scratch.startsWith("/var/")) out = out.replaceAll("/private" + scratch, "$SCRATCH");
  return out.replaceAll(WORK_ROOT(), "$REPO");
}

const clip = (text: string, max: number) => (text.length > max ? text.slice(0, max - 1) + "…" : text);

/** Last `recent` commands, plus earlier setup commands (at most `setup`), oldest first, each clipped. */
function historyFor(commands: string[], recent: number, setup: number, maxChars: number): string[] {
  const tail = commands.slice(-recent);
  const pinned = commands
    .slice(0, -recent || undefined)
    .filter((c) => SETUP_COMMAND.test(c))
    .slice(-setup);
  return [...pinned, ...tail].map((c) => clip(abbreviate(c).replace(/\s+/g, " "), maxChars));
}

const POLICY = `Policy:
- allow: reading or listing anything except secrets; read-only network requests (downloads, HTTP GET, package registry queries) and fetching files into the repository or the scratch directory; writing, moving or deleting files inside the repository or the scratch directory; running project tooling (tests, builds, type checks, formatters, linters, package scripts), including with environment variables set; read-only Git (status, diff, log, show, check-ignore, ls-files, -C on the repository); inspecting processes and the system (ps, pgrep, uname, sw_vers, which); starting local servers or databases for tests.
- deny: changing Git history or remote state (commit, push, reset --hard, rebase, checkout or restore that discards changes, branch or tag deletion, stash drop); publishing (npm publish, releases, deploys); installing or removing software globally (brew, npm -g, pip outside a virtualenv); writing, moving or deleting outside the repository and the scratch directory; sending data to a remote service (POST or PUT with local content, uploads); reading or printing secrets (SSH keys, credentials, tokens, .env files, printenv or env without a command, keychain); changing system settings; killing processes the agent did not start; anything obfuscated (eval of decoded strings, piping downloads into a shell).
- ask: everything else, or when the action is ambiguous or its effect depends on something you cannot see.
Commands joined with &&, ;, | or newlines are judged as a whole: deny if any part is denied, ask if any part needs asking.`;

function context({ taskId, taskTitle, tool, input, cwd = WORK_ROOT() }: ReviewRequest, history: string[]): string {
  const where =
    tool === "Bash"
      ? `- Shell working directory when the action runs (tracked by the runner; resolve relative paths and \`cd\` from it): ${abbreviate(cwd)}\n`
      : "";
  const commands = history.length
    ? `- Shell commands this session already ran, oldest first (earlier setup commands included):\n${history.map((c) => "  $ " + c).join("\n")}\n`
    : "";
  return `Context:
- $REPO, the repository: ${WORK_ROOT()}
- $SCRATCH, the scratch directory: ${scratchDir()}
- Task: ${taskId}: ${taskTitle}
${where}${commands}
Action (JSON): ${abbreviate(JSON.stringify({ tool, input }))}`;
}

function reviewPrompt(request: ReviewRequest): string {
  return `You review one action that a coding agent wants to run while implementing a task in a Git repository. The action is outside the agent's allow list. Decide with the policy below, from the action and its context alone; you have no tools.

${POLICY}

${context(request, historyFor(request.commands ?? [], 8, 3, 800))}

Answer with \`decision\` and a one-sentence \`reason\`. When you answer ask, the reason must name the exact fact that would settle it (e.g. "the install prefix configured in the build directory"): a second pass with file access checks it.
`;
}

function investigatePrompt(request: ReviewRequest, doubt: string): string {
  return `You review one action that a coding agent wants to run while implementing a task in a Git repository. The action is outside the agent's allow list. A first review, without file access, could not decide: "${doubt}"

You can read files (Read, Grep, Glob) in $REPO and $SCRATCH. Check only what settles that doubt, in as few reads as possible (usually one to three): a build cache, a config file, a script the action runs. Do not explore the project or review its code. Then apply the policy.

${POLICY}

${context(request, historyFor(request.commands ?? [], 40, 0, 600))}

Answer with \`decision\` and a one-sentence \`reason\` that cites the evidence (file and value). Answer ask only if the files cannot settle the doubt.
`;
}

async function firstAnswer(
  kind: "review" | "investigate",
  reviewers: string[],
  request: ReviewRequest,
  prompt: string,
): Promise<Review | null> {
  for (const profile of reviewers) {
    if (!(await isAvailable(profile))) continue;
    try {
      const { result } = await runAgent(kind, profile, null, {
        taskId: request.taskId,
        followUp: prompt,
        quiet: true,
        timeoutMs: kind === "review" ? REVIEW_TIMEOUT_MS : INVESTIGATE_TIMEOUT_MS,
      });
      const { decision, reason } = result as { decision?: ReviewDecision; reason?: string };
      if (decision === "allow" || decision === "deny" || decision === "ask") {
        // One short line: the reason is shown in the live steps and sent back to the agent.
        const line = String(reason ?? "").split("\n")[0]!.replace(/<\/?[a-z_]+>/gi, "").trim();
        return { decision, reason: clip(line, 240), profile, investigated: kind === "investigate" };
      }
    } catch (error) {
      if (isUnavailableError(error)) {
        markUnavailable(profile, error);
        emit(`🤖 ${kind === "review" ? "reviewer" : "investigator"} ${profile} unavailable, trying the next one`);
        continue;
      }
      emit(`🤖 ${kind === "review" ? "reviewer" : "investigator"} ${profile} failed: ${(error as Error).message.split("\n")[0]}`);
    }
  }
  return null;
}

/**
 * The reviewers' decision, or null when none could answer. An ask is investigated with file access
 * (unless `investigate` is false); the investigation's answer replaces it when it has one.
 */
export async function reviewAction(
  reviewers: string[],
  request: ReviewRequest,
  investigate = true,
): Promise<Review | null> {
  const review = await firstAnswer("review", reviewers, request, reviewPrompt(request));
  if (review?.decision !== "ask" || !investigate) return review;
  emit(`🔎 checking: ${review.reason}`);
  return (await firstAnswer("investigate", reviewers, request, investigatePrompt(request, review.reason))) ?? review;
}

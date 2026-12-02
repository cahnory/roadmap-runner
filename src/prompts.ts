// Prompt construction. Order: the project's template, the fixed runner rules, then the dynamic
// JSON input last, so the prompt prefix stays stable (cache-friendly).
import fs from "node:fs";
import path from "node:path";

import { commitConvention } from "./commits.ts";
import { readJson } from "./json.ts";
import { PACKAGE_DIR, relativeToRepo } from "./paths.ts";
import { plannableProfiles, providersInUse } from "./profiles.ts";
import { checkpointsDir, project, scratchDir } from "./project.ts";
import { TASK_ID_PATTERN } from "./queue.ts";
import { roadmapExcerpts } from "./roadmap.ts";
import type { AgentKind, Task, ValidationFailure } from "./types.ts";

export const validationLabel = (command: string[]): string => command.join(" ");

function planningRules(): string {
  return `Runner rules (planning):
- Return \`profiles\` for each task: exactly one profile per provider (${providersInUse().join(", ")}), ordered by preference, names from profileCatalog only. Never list two profiles of the same provider (e.g. two claude-* profiles): the runner rejects the plan. To give a task more capability, pick a higher tier of that provider instead. \`tier\` is relative cost and capability within a provider (1 = cheapest). Pick the lowest tier that should finish the task reliably in one session: the runner escalates automatically to higher tiers of the same provider after \`escalate\` or a failed validation, so do not over-provision. Put first the provider whose chosen profile is cheaper for equal reliability. \`profileCatalog[].history\` is each profile's record in this project (implementation sessions and outcomes, runner validations failed after \`done\`, average minutes and cost): calibrate on it, preferring the cheaper profile wherever its record shows it finishes comparable tasks, and keep a higher tier for tasks clearly harder than those the cheaper profile has handled. A tier-1 profile is the right choice whenever \`instructions\` name the files and the changes precisely and no investigation, design judgement or non-trivial debugging is needed; a failure there costs little because escalation is automatic.
- Each task runs in a fresh session that does NOT read the roadmaps. Make every task self-contained: \`instructions\` say what to change and why, including the roadmap constraints that apply; \`acceptance\` lists concrete verifiable criteria; \`files\` lists files or directories most likely touched (best effort, may be empty); \`roadmapRefs\` cites roadmap sections the implementer must see verbatim (file path + exact heading text without leading #), usually the task's milestone heading. Keep refs narrow: whole-roadmap headings waste tokens.
- Size tasks so each fits one session and ends with green validation. Every task pays a fixed cost (exploration, full validation, commit): merge adjacent mechanical changes, split only at natural validation boundaries or where a cheaper tier can handle part of the work.
- Scope check before fixing \`files\`: follow the dependency closure of the change (types and functions it must touch, callers whose signatures change, generic parameters that propagate, shared helpers). If the closure is large, create prerequisite tasks first. If the task needs a design decision that the roadmap or an ADR has not made, create a design task (document or ADR update) before the implementation task.
- knownTasks lists existing task IDs: never reuse them.
- If \`rescope\` is present, an implementer reported that this task cannot be done as scoped; \`rescope.findings\` explains why. If \`rescope.stash\` is present, the implementer's partial work is saved in that git stash: tell the replacement tasks to reuse it where sound (\`git stash show -p --include-untracked <ref>\`). Return only the tasks that replace it (new IDs such as <id>-a, <id>-b), including the prerequisites and design tasks the findings call for, with dependencies among them or on done tasks; tasks that depended on the replaced task will depend on all replacements. If a human decision is required first, return no tasks and state the decision and its options in \`reason\`.
- If \`review\` is present, a code review of committed work (\`review.scope\`: task, milestone or roadmap; \`review.reviewedTasks\`) found the blocking problems in \`review.findings\`. Plan only the tasks that fix them, nothing else from the roadmap: fold related findings into one task, and give each task the reviewed tasks it fixes in \`dependsOn\`. When \`review.milestone\` is present, start every new ID with \`<milestone>-\` so the tasks belong to that milestone. Return no tasks, and say why in \`reason\`, when a finding needs a human decision or is not a real problem.`;
}

function implementationRules(): string {
  const checks = project()
    .config.validation.map((v) => "`" + validationLabel(v) + "`")
    .join(", ");
  return `Runner rules (implementation):
- \`task\` and \`roadmapExcerpts\` define your scope and are normally sufficient. Do not read whole roadmap files: open a roadmap only to update this task's status (locate it with a search, edit in place) or when the excerpts are missing or insufficient (then read only the relevant section).
- Do not run the full validation (${checks}) yourself: after you report done, the runner runs it, and on failure resumes this session with the output tail. Run targeted checks only, with concise output (\`| tail -n 80\`): tests of the files or packages you changed, type checks of the packages you changed and of their direct dependents when you change a public API, and lint/format on changed files only (apply the formatter rather than only checking).
- Every turn re-sends the whole conversation, so the number of turns drives cost. Batch: issue independent reads, searches and checks as parallel tool calls in one turn. Do not re-read a file you already read unless it changed since; locate code with Grep, then read only the relevant lines (offset/limit) of large files. Prefer one larger Edit over many small ones in the same region.
- Do not use web search unless the task needs external facts.
- Shell commands run from the repository root under a permission filter. Keep them simple so they are not refused: one plain command or a short pipeline of standard tools (rg, grep, sed, awk, find, sort, head, tail, wc, git read-only, pnpm, node). Do not prefix with cd to the repository root, and avoid $VAR, $(...), $?, for/while loops, brace expansions and heredocs. Change files with the Edit/Write tools, not python or shell scripts. Put temporary files only in ${scratchDir()} (never in the repository or elsewhere in /tmp). If a needed action is refused (network access, a command outside the allow list), do not work around it with other tools: finish what you can, then return \`blocked\` naming the exact command or access needed; the operator can allow it and resume.
- Finish within this session: never run commands in the background, schedule wake-ups or wait for later turns. For long-running measurements (benchmarks, large inputs), run a reduced configuration that completes in a few minutes and document how to run the full one.
- \`checkpoint\` is the only runner file you may write: a concise handoff note (state, remaining steps, decisions) updated at meaningful milestones. Read it first if it exists. Never stage or commit it. If it conflicts with the repository, trust the files.
- If \`resuming\` is true or \`previousFindings\` is present, start from git status, git diff, untracked files, the checkpoint and the findings; reuse sound existing work and verify whether it is already complete instead of re-exploring.
- \`operatorNote\`, when present, is a decision by the human operator after reading the previous findings. Follow it; it overrides \`task\` and the findings where they conflict.
- \`commitMessage\`: the commit subject for your changes (the runner commits; you never do). Convention: ${commitConvention()}
- Status: \`escalate\` only when the scope is right but the work needs a more capable model, and only after a genuine attempt: implement what you can, run the relevant checks, and say in \`summary\` what you tried, what works and the specific obstacle, so the next profile starts from your work instead of from scratch. Escalating after reading alone wastes the session; if the obstacle is scope or an undecided design rather than difficulty, return \`rescope\`. \`rescope\` when the task cannot be done as specified: substantial required changes outside its files or area, a missing prerequisite task, or a design decision that the roadmap or ADR has not made. Decide before editing files when you can. If you find the problem after editing, do not revert (the runner keeps or stashes your changes): say in \`summary\` what is done, what is not, and list the blockers, the prerequisites and the options. \`blocked\` is for external blockers only.
- \`summary\`: at most 10 lines (what changed, checks run and their results, open issues). It is handed to the next attempt if any.`;
}

/** Built-in prompt of compaction sessions; a project may replace it with prompts/compact.md. */
function compactionPrompt(): string {
  return `You compact one milestone section of a project roadmap. Agents receive this section verbatim with every task of the milestone, so its length costs on every task; progress details belong in the records it links to (design records, docs), which stay. Rewrite the section shorter without losing what a later task needs.

Keep exactly, character for character: the heading line, every sub-heading, every top-level checklist line (\`- [ ]\` or \`- [x]\` at the start of a line), and every line that starts with a bold label (\`**Acceptance:**\`, \`**Design:**\`, ...).
Keep every link target and every task ID of the milestone (\`<milestone>-<n>...\`) at least once.
Condense the rest, mainly the nested status notes under checklist items and loose notes: one short line per finished task (what now exists, with its record link), measurements and implementation details dropped when a linked record holds them, "Remaining" notes merged into one line per item, statements that later notes supersede dropped. For a closed milestone (\`state\` done), the outcome of each item is enough.
Do not add information, change checkbox states or reorder items. Keep the file's Markdown style (list markers, indentation, one line per list item).
Return \`section\`: the whole new section, starting with its heading line; \`commitMessage\`: the commit subject (convention: ${commitConvention()}); \`summary\`: one line on what you condensed.`;
}

export function buildPrompt(kind: AgentKind, payload: unknown): string {
  const custom = path.join(project().dir, "prompts", kind + ".md");
  if (kind === "compact") {
    const template = fs.existsSync(custom) ? fs.readFileSync(custom, "utf8").trim() : compactionPrompt();
    return `${template}\n\nInput (JSON):\n${JSON.stringify(payload)}\n`;
  }
  const template = fs.readFileSync(custom, "utf8").trim();
  const rules = kind === "plan" ? planningRules() : implementationRules();
  return `${template}\n\n${rules}\n\nInput (JSON):\n${JSON.stringify(payload)}\n`;
}

/** Output schema, completed at runtime: profile enum for the planner, commitMessage for the implementer. */
export function schemaFor(kind: AgentKind): any {
  const schema = readJson<any>(path.join(PACKAGE_DIR, "schemas", kind + ".json"));
  if (kind === "plan") {
    const item = schema.properties.tasks.items;
    item.properties.profiles.items.enum = plannableProfiles();
    item.properties.id.pattern = TASK_ID_PATTERN;
  }
  if (kind === "implement" && !schema.properties.commitMessage) {
    schema.properties.commitMessage = { type: "string" };
    schema.required.push("commitMessage");
  }
  return schema;
}

export const checkpointFile = (task: Task): string => path.join(checkpointsDir(), task.id + ".md");

export function implementPayload(task: Task, resuming: boolean) {
  const { id, title, instructions, acceptance, files, dependsOn } = task;
  return {
    task: { id, title, instructions, acceptance, files, dependsOn },
    roadmapExcerpts: roadmapExcerpts(task.roadmapRefs ?? []),
    checkpoint: relativeToRepo(checkpointFile(task)),
    resuming,
    ...(task.operatorNote ? { operatorNote: task.operatorNote } : {}),
    ...(task.findings ? { previousFindings: task.findings } : {}),
  };
}

/** Follow-up sent to the same session after the runner stopped it for silence. */
export function idlePrompt(minutes: number): string {
  return `The runner stopped this session because it produced no output for ${minutes} minutes: a command probably hung (waiting for input, a server or watcher that never exits, a deadlock) or ran far longer than expected.
Do not rerun that command as it was. Check git status and your checkpoint, then continue the task with commands that finish on their own (narrower test selections, reduced inputs, no interactive or watch modes), and return the result object with the same schema. If the work needs that command, return blocked and name it.\n`;
}

/** Follow-up sent to the same session after the code review asked for changes. */
export function reviewFixPrompt(findings: string): string {
  return `The runner's code review of your changes found blocking problems:
${findings}

Fix them with focused changes (keep sound existing work), rerun the relevant targeted checks with concise output, then return the result object again with the same schema. If a finding is wrong, change nothing for it and explain why in \`summary\`: the reviewer reads it. Return escalate if the fixes need materially more complex work.\n`;
}

/** Follow-up sent to the same session after a validation failure. */
export function fixPrompt(failure: ValidationFailure): string {
  return `The runner's validation failed after you reported done.
Command: ${failure.command}
Output tail (full log: ${failure.log}):
${failure.tail}

Fix the cause with minimal focused changes (keep sound existing work), rerun the failing checks with concise output, then return the result object again with the same schema. Return escalate if the fix needs materially more complex work.\n`;
}

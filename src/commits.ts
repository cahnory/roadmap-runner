// Commit messages: the implementer proposes one; the runner checks it and falls back to the task title.
import { project } from "./project.ts";
import { milestonePattern } from "./roadmap-status.ts";
import type { Task } from "./types.ts";
import { warn } from "./view.ts";

const COMMIT_MAX = 72;

const DEFAULT_CONVENTION =
  '"<scope>: <Summary>" on one line, at most 72 characters. <scope> is the main area changed, in lowercase: ' +
  "a package or top-level directory name (e.g. api, cli, docs); " +
  "use roadmap only when nothing but roadmap files changed. <Summary> starts with a capitalized imperative " +
  "verb (Add, Fix, Measure, Document...), describes the change rather than the task, has no task ID and no trailing period.";

// One scope prefix: a colon in the summary is allowed (node:test, http://, 10:30) unless it starts a
// second prefix ("core: Sqlite: Add").
const DEFAULT_PATTERN = "^[a-z][a-z0-9./-]*: [A-Z](?:[^:]|:(?!\\s))*$";

/** Words a truncated subject must not end with. */
const DANGLING_END = /(?:[,;:]|\s(?:and|or|with|of|the|a|an|for|to|in|on|by))$/i;

export const commitConvention = (): string => project().config.commitConvention ?? DEFAULT_CONVENTION;

export function followsConvention(message: string | undefined): message is string {
  return (
    typeof message === "string" &&
    !/[\r\n]/.test(message) &&
    message.length <= COMMIT_MAX &&
    new RegExp(project().config.commitPattern ?? DEFAULT_PATTERN).test(message) &&
    !/[.\s]$/.test(message)
  );
}

/** `<commitScope or project>: <task title>` without the task ID, truncated at a word boundary. */
export function fallbackCommitMessage(task: Task): string {
  const { config, name } = project();
  // A leading task ID (`<milestone ID>-<n>…`) and its separator: "API-03-2: Add cursor" → "Add cursor".
  const taskId = new RegExp(`^(?:${milestonePattern()})(?:-[a-z0-9]+)*\\s*[:—–-]\\s*`);
  let title = task.title
    .replace(taskId, "")
    .trim()
    .replace(/\s*:\s+/g, " - ");
  title = title.charAt(0).toUpperCase() + title.slice(1);

  let message = `${config.commitScope ?? name}: ${title}`.replace(/[.\s]+$/, "");
  if (message.length > COMMIT_MAX) {
    message = message.slice(0, COMMIT_MAX + 1).replace(/\s+\S*$/, "");
    while (DANGLING_END.test(message)) message = message.replace(DANGLING_END, "").trimEnd();
  }
  return message;
}

export function commitMessageFor(task: Task): string {
  const proposed = task.commitMessage?.trim();
  if (followsConvention(proposed)) return proposed;
  if (proposed) warn(`Commit message rejected (convention), using fallback. Proposed: ${proposed}`);
  return fallbackCommitMessage(task);
}

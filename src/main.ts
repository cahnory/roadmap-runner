// Roadmap runner entry point: `roadmap <command> [options]` (`--help` lists the commands), started
// by bin/roadmap.js.
import fs from "node:fs";
import path from "node:path";

import { log } from "@clack/prompts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, Result } from "effect";
import { Argument, Command, Flag } from "effect/cli";

import { assertGitRepository, init } from "./commands/init.ts";
import { doctor, dryRun } from "./commands/inspect.ts";
import { runProjectCommand, type ProjectCommand } from "./commands/projects.ts";
import { compactCommand } from "./compaction.ts";
import { closeProject, createProjectWorktree, reopenProject, syncProjectWorktree } from "./worktrees.ts";
import { runRoadmap, runStartedAt, type RunMode } from "./commands/run.ts";
import { verifyConfig } from "./config.ts";
import { controls } from "./controls.ts";
import { readJson } from "./json.ts";
import { printStatus, watch } from "./monitor.ts";
import { notify } from "./notify.ts";
import { setOptions } from "./options.ts";
import { DATA_DIR, LOCK_DIR, PACKAGE_DIR, WORK_ROOT } from "./paths.ts";
import { globalConfig, loadedProject, loadProject } from "./project.ts";
import { relaunch, reloadReady, requestReload } from "./reload.ts";
import { copyRoadmapsIn } from "./roadmap-files.ts";
import { activeProjectName, createProject, listProjects } from "./projects.ts";
import { printReport, recordRunEnd } from "./report.ts";
import type { Queue } from "./types.ts";
import { printStats } from "./usage.ts";
import { askYesNo } from "./ui.ts";
import { runEnd } from "./view.ts";

/** Runs `body` while holding the global lock (a directory, created atomically). */
async function withLock(body: () => Promise<void>): Promise<void> {
  fs.mkdirSync(path.dirname(LOCK_DIR), { recursive: true });
  try {
    fs.mkdirSync(LOCK_DIR);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw Error("Runner lock exists; verify no child is active before removing state/lock");
    }
    throw error;
  }
  try {
    fs.writeFileSync(path.join(LOCK_DIR, "pid"), String(process.pid));
    await body();
  } finally {
    fs.rmSync(LOCK_DIR, { recursive: true, force: true });
  }
}

/** Loads the active project and checks the configuration (and the roadmaps, except for stats). */
function openProject(checkRoadmaps = true): void {
  const { config } = loadProject();
  verifyConfig();
  if (!checkRoadmaps) return;
  copyRoadmapsIn();
  for (const roadmap of config.roadmaps ?? ["ROADMAP.md"]) {
    if (!fs.existsSync(path.join(WORK_ROOT(), roadmap))) throw Error("Missing roadmap: " + roadmap);
  }
}

/**
 * Runs that change the queue take the lock and end with a notification and the run record. A reload
 * requested with r (reload.ts) replaces the process with `roadmap run` once the lock is released,
 * whenever the run ends without error: also when it reached maxTasksPerRun or ran out of tasks.
 */
async function queueRun(mode: RunMode): Promise<void> {
  // Runs rely on POSIX process groups (stopping an agent with everything it started), a Unix socket
  // for approvals, and spawning provider CLIs without a shell (they are .cmd shims on Windows).
  if (process.platform === "win32") {
    throw Error("Runs need a POSIX system (macOS or Linux); on Windows, run the runner inside WSL.");
  }
  let failure: Error | null = null;
  let reload = false;
  try {
    await withLock(async () => {
      openProject();
      await runRoadmap(mode);
      reload = reloadReady();
    });
  } catch (error) {
    failure = error as Error;
  }

  if (reload) {
    runEnd("Run finished · ↻ reloading code and config", false);
    relaunch(runStartedAt ?? Date.now());
  }
  try {
    if (loadedProject()) recordRunEnd(failure);
  } catch {}
  let progress = "";
  let done = "";
  try {
    const queue = readJson<Queue>(loadedProject()!.queueFile);
    const count = queue.filter((t) => t.status === "done").length;
    progress = `${count}/${queue.length} tâches faites`;
    done = ` · ${count}/${queue.length} done`;
  } catch {}
  // The error closes the run's rail; then it is not printed a second time.
  const cancelled = failure && controls.reload ? " (reload cancelled: the run stopped on an error)" : "";
  if (runEnd(failure ? failure.message + cancelled : `Run finished${done}`, failure !== null) && failure) {
    (failure as Error & { reported?: boolean }).reported = true;
  }
  notify(
    "run",
    failure
      ? { subtitle: "⛔ Run arrêté", message: failure.message.slice(0, 200) }
      : { subtitle: "🏁 Run terminé", message: progress || "Terminé" },
  );
  if (failure) throw failure;
}

const action = (body: () => Promise<void> | void) =>
  Effect.tryPromise({ try: async () => body(), catch: (error) => error as Error });

// Options -------------------------------------------------------------------------------------

const allowLastResort = Flag.Boolean("allow-last-resort").pipe(
  Flag.withDescription("Allow last-resort profiles (lastResort: true, e.g. claude-fable) at the end of escalation."),
  Flag.withDefault(false),
);
const note = Flag.String("note").pipe(
  Flag.withDescription("Your decision for the next attempt, passed to the agent as operatorNote."),
  Flag.withDefault(undefined),
);
const allow = Flag.String("allow").pipe(
  Flag.withDescription(
    'Allow rule granted to the unresolved task (Claude only, repeatable), e.g. --allow "Bash(curl *)". In a terminal, the last session\'s refusals are also offered.',
  ),
  Flag.atLeast(0),
);
const yes = Flag.Boolean("yes").pipe(
  Flag.withAlias("y"),
  Flag.withDescription("Confirm without asking (required outside a terminal)."),
  Flag.withDefault(false),
);

const runCommand = (
  name: RunMode,
  description: string,
  flags: { allowLastResort?: boolean; note?: boolean; allow?: boolean; yes?: boolean },
) =>
  Command.make(
    name,
    {
      ...(flags.allowLastResort ? { allowLastResort } : {}),
      ...(flags.note ? { note } : {}),
      ...(flags.allow ? { allow } : {}),
      ...(flags.yes ? { yes } : {}),
    },
    (input: { allowLastResort?: boolean; note?: string | undefined; allow?: readonly string[]; yes?: boolean }) =>
      action(() => {
        setOptions({
          command: [name, ...process.argv.slice(3)].join(" "),
          allowLastResort: input.allowLastResort ?? false,
          note: input.note,
          allow: [...(input.allow ?? [])],
          yes: input.yes ?? false,
        });
        return queueRun(name);
      }),
  ).pipe(Command.withDescription(description));

// Commands ------------------------------------------------------------------------------------

const run = runCommand(
  "run",
  "Run pending tasks; when none is runnable, plan new ones from the roadmap. Stops on an unresolved task.",
  { allowLastResort: true },
).pipe(Command.withExamples([{ command: "roadmap run" }, { command: "roadmap run --allow-last-resort" }]));

const resume = runCommand(
  "resume",
  "Continue the interrupted task, keeping its work and attempt counters. A blocked task is unblocked by --note or --allow (both asked for in a terminal).",
  { allowLastResort: true, note: true, allow: true },
).pipe(
  Command.withExamples([
    { command: 'roadmap resume --note "Option b: keep the ceiling, move the test to DIA-03-10"' },
    { command: 'roadmap resume --allow "Bash(curl *)" --allow "Bash(shasum *)"' },
  ]),
);

const retry = runCommand(
  "retry",
  "Restart the unresolved task from scratch; its work in progress is stashed (roadmap backup: <id>).",
  { note: true, allow: true, yes: true },
);

const recover = runCommand(
  "recover",
  "You assert the unresolved task is complete: validate the worktree, then commit it.",
  { yes: true },
);

const replan = runCommand(
  "replan",
  "Back up the queue and keep only done tasks; the next run plans again.",
  {},
);

const compact = Command.make(
  "compact",
  {
    milestone: Argument.String("milestone").pipe(
      Argument.withDescription("Milestone ID to compact (default: every section that calls for it)."),
      Argument.withDefault(undefined),
    ),
    list: Flag.Boolean("list").pipe(
      Flag.withDescription("Show each milestone section's size and whether it calls for compaction, without changing anything."),
      Flag.withDefault(false),
    ),
  },
  ({ milestone, list }) =>
    list
      ? action(async () => {
          openProject();
          await compactCommand(undefined, true);
        })
      : action(() =>
          withLock(async () => {
            openProject();
            await compactCommand(milestone, false);
          }),
        ),
).pipe(
  Command.withDescription(
    "Rewrite a milestone's roadmap section shorter (its status notes condensed, links and checklists kept), then validate and commit it. Runs automatically when a milestone closes or its section outgrows compactionThresholdChars, unless compaction is manual or off.",
  ),
  Command.withExamples([{ command: "roadmap compact PGA-08" }, { command: "roadmap compact --list" }]),
);

const dry = Command.make("dry", {}, () =>
  action(() => {
    openProject();
    dryRun();
  }),
).pipe(
  Command.withDescription("Preview without running: queue, escalation ladders and commit messages. No lock."),
  Command.withAlias("dry-run"),
);

const doctor_ = Command.make("doctor", {}, () =>
  action(async () => {
    openProject();
    await doctor();
  }),
).pipe(Command.withDescription("Check CLIs, profiles, quotas and roadmap context sections. No lock."));

const stats = Command.make(
  "stats",
  {
    name: Argument.String("project").pipe(
      Argument.withDescription("Project to report on (default: the active project, or every project when none is active)."),
      Argument.withDefault(undefined),
    ),
    all: Flag.Boolean("all").pipe(Flag.withDescription("Every project of the repository, closed ones included."), Flag.withDefault(false)),
  },
  ({ name, all }) =>
    action(() => {
      const projects = listProjects();
      if (name && !projects.includes(name)) throw Error(`Unknown project ${name}; projects: ${projects.join(", ")}`);
      const active = activeProjectName();
      printStats(all ? projects : name ? [name] : active ? [active] : projects);
    }),
).pipe(Command.withDescription("Tokens, cost and duration by kind, profile and task, for one project or all of them. No lock."));

const status = Command.make("status", {}, () =>
  action(() => {
    loadProject();
    printStatus();
  }),
).pipe(Command.withDescription("Queue, quota cooldowns, last steps of the latest session and the checkpoint. No lock."));

const watch_ = Command.make("watch", {}, () =>
  action(async () => {
    loadProject();
    printStatus();
    await watch();
  }),
).pipe(Command.withDescription("Status, then follow the running session live until the runner stops. No lock."));

const reload_ = Command.make(
  "reload",
  {
    cancel: Flag.Boolean("cancel").pipe(Flag.withDescription("Withdraw a requested reload."), Flag.withDefault(false)),
  },
  ({ cancel }) =>
    action(() => {
      const pid = requestReload(!cancel);
      log.info(
        `${cancel ? "Reload withdrawn" : "Reload requested"} (runner pid ${pid}); a run or resume takes it within 2 s, like key r.`,
      );
    }),
).pipe(
  Command.withDescription(
    "Ask the running run (or resume) to reload its code and config after the current task, like key r. No lock.",
  ),
);

const report = Command.make(
  "report",
  {
    short: Flag.Boolean("short").pipe(Flag.withDescription("Compact report."), Flag.withDefault(false)),
  },
  ({ short }) =>
    action(() => {
      setOptions({ short });
      loadProject();
      printReport();
    }),
).pipe(Command.withDescription("Report of the current or latest run. No lock."));

const init_ = Command.make(
  "init",
  {
    roadmaps: Argument.String("roadmap").pipe(
      Argument.withDescription("Roadmap files of the first project, relative to the repository root (default: ROADMAP.md). Missing files are created from a starter template."),
      Argument.variadic(),
    ),
    project: Flag.String("project").pipe(Flag.withDescription("Name of the first project."), Flag.withDefault("main")),
    worktree: Flag.Boolean("worktree").pipe(
      Flag.withDescription(
        "Work in a separate worktree and branch per project, as this repository's default (worktreeByDefault); --no-worktree works in this checkout. Asked when omitted and not set in config.json yet.",
      ),
      Flag.withDefault(undefined),
    ),
  },
  ({ roadmaps, project: name, worktree }) =>
    action(async () => {
      assertGitRepository();
      const choice = await worktreeChoice(worktree);
      const result = init(name, [...roadmaps], choice);
      for (const note of result.notes) log.info(note);
      if (result.createdConfig) {
        log.success(`Created ${result.configFile}`);
        log.message(
          [
            "Open it to adjust the runner to this repository:",
            "  validation       the commands that must pass before each commit",
            "  profiles         the models the runner may use, cheapest first",
            "  plannerProfiles  the models that plan tasks",
            "  maxTasksPerRun   how many tasks one run may do",
          ].join("\n"),
        );
      }
      if (result.project) {
        const active = activeProjectName();
        log.success(
          active === result.project
            ? `Created project ${result.project}`
            : `Created project ${result.project} (${active} stays active; switch with: roadmap project switch ${result.project})`,
        );
        if (choice ?? wantsWorktree(undefined)) {
          createProjectWorktree(result.project, undefined);
          // A new roadmap is neither tracked nor ignored yet, so it cannot reach the worktree.
          if (result.starterRoadmaps.length) {
            log.warn(
              `The project works in its own worktree: commit ${result.starterRoadmaps.join(", ")}, or ignore it (for example in .git/info/exclude), before running.`,
            );
          }
        }
      }
      const next = result.starterRoadmaps.length
        ? [
            `Write your roadmap in ${result.starterRoadmaps.join(", ")} (a starter template; the prepare-roadmap agent skill can help), then:`,
            "  roadmap dry      preview the plan",
            "  roadmap run",
          ]
        : ["Then:", "  roadmap doctor   check the setup", "  roadmap dry      preview the plan", "  roadmap run"];
      log.message(next.join("\n"));
    }),
).pipe(
  Command.withDescription("Set up the runner in this repository: data directory, config.json, Git exclude, and a first project with its roadmap. Safe to run again: it only adds what is missing."),
  Command.withExamples([{ command: "roadmap init" }, { command: "roadmap init ROADMAP.backend.md --project backend" }]),
);

// project <command> ----------------------------------------------------------------------------

const projectName = (description: string) => Argument.String("name").pipe(Argument.withDescription(description));
const roadmaps = Argument.String("roadmap").pipe(
  Argument.withDescription("Roadmap files, relative to the repository root (default ROADMAP.md)."),
  Argument.variadic(),
);
const worktreeFlag = Flag.Boolean("worktree").pipe(
  Flag.withDescription(
    "Give the project its own Git worktree and branch (see roadmap project worktree); --no-worktree keeps it in this checkout. Default: worktreeByDefault in config.json.",
  ),
  Flag.withDefault(undefined),
);
/**
 * Whether `roadmap init` sets the repository up with worktrees: the flag, else what config.json already
 * says (shown, not asked), else the user's answer.
 */
async function worktreeChoice(flag: boolean | undefined): Promise<boolean | undefined> {
  if (flag !== undefined) {
    log.step(`Worktrees: ${flag ? "yes" : "no"} (set by --${flag ? "" : "no-"}worktree)`);
    return flag;
  }
  if (fs.existsSync(path.join(DATA_DIR, "config.json"))) {
    const current = globalConfig().worktreeByDefault ?? false;
    log.step(`Worktrees: ${current ? "yes" : "no"} (already set in config.json, worktreeByDefault)`);
    return undefined;
  }
  log.message(
    [
      "The runner can work in a separate Git worktree and branch for each project (<repo>.worktrees/<project>),",
      "so this checkout stays free for you and you deliver its work by merging the branch or opening a pull request.",
      "Without it, the runner commits on the branch checked out here.",
    ].join("\n"),
  );
  return askYesNo("Work in a separate worktree and branch for each project?", false);
}

/** The --worktree / --no-worktree choice, else the repository's worktreeByDefault. */
const wantsWorktree = (flag: boolean | undefined): boolean => flag ?? globalConfig().worktreeByDefault ?? false;

const projectOrActive = (name: string | undefined): string => {
  const resolved = name ?? activeProjectName();
  if (!resolved) throw Error("No active project; name one.");
  return resolved;
};
const projectAction = (op: ProjectCommand, operands: (string | undefined)[]) =>
  action(() => withLock(() => runProjectCommand(op, operands.filter((o): o is string => o != null))));

const project = Command.make("project").pipe(
  Command.withDescription("Manage projects: one roadmap (or set of roadmaps) each, with its own prompts, queue and state."),
  Command.withSubcommands([
    Command.make("list", {}, () => projectAction("list", [])).pipe(
      Command.withDescription("List projects with their progress."),
    ),
    Command.make("current", {}, () => projectAction("current", [])).pipe(
      Command.withDescription("Print the active project."),
    ),
    Command.make(
      "new",
      {
        name: projectName("New project name."),
        roadmaps,
        activate: Flag.Boolean("activate").pipe(
          Flag.withDescription("Make it the active project even if another one is active (needs the lock and a clean worktree)."),
          Flag.withDefault(false),
        ),
        worktree: worktreeFlag,
      },
      ({ name, roadmaps, activate, worktree }) =>
        activate || !activeProjectName()
          ? action(() =>
              withLock(async () => {
                await runProjectCommand("new", [name, ...roadmaps]);
                if (wantsWorktree(worktree)) createProjectWorktree(name, undefined);
              }),
            )
          : // Creating a project that is not activated touches only projects/<name>: no lock, safe during a run.
            action(() => {
              createProject(name, null, [...roadmaps]);
              log.info(`Created project ${name} (not active; activate with: roadmap project switch ${name})`);
              if (wantsWorktree(worktree)) createProjectWorktree(name, undefined);
            }),
    ).pipe(
      Command.withDescription(
        "Create a project from templates/prompts. It becomes active only when no project is active, or with --activate.",
      ),
      Command.withExamples([{ command: "roadmap project new api ROADMAP.api.md" }]),
    ),
    Command.make(
      "import",
      {
        name: projectName("New project name."),
        source: Argument.String("source").pipe(
          Argument.withDescription("Legacy runner folder to copy (default: .roadmap-runner)."),
          Argument.withDefault(undefined),
        ),
        roadmaps,
      },
      ({ name, source, roadmaps }) => projectAction("import", [name, source ?? ".roadmap-runner", ...roadmaps]),
    ).pipe(Command.withDescription("Copy a legacy runner folder (prompts, queue, state) into a new project.")),
    Command.make(
      "switch",
      {
        name: projectName("Project to activate (asked for in a terminal when omitted).").pipe(
          Argument.withDefault(undefined),
        ),
      },
      ({ name }) => projectAction("switch", [name]),
    ).pipe(Command.withDescription("Activate a project. Requires a clean worktree.")),
    Command.make(
      "worktree",
      {
        name: projectName("Project (default: the active one).").pipe(Argument.withDefault(undefined)),
        base: Flag.String("base").pipe(
          Flag.withDescription("Branch to start from (default: the main checkout's current branch)."),
          Flag.withDefault(undefined),
        ),
      },
      ({ name, base }) =>
        action(() => withLock(async () => void createProjectWorktree(projectOrActive(name), base))),
    ).pipe(
      Command.withDescription(
        "Give a project its own Git worktree (<repo>.worktrees/<name>) on branch roadmap/<name>, and install its dependencies there. The main checkout stays yours; deliver the branch when you choose.",
      ),
    ),
    Command.make(
      "sync",
      { name: projectName("Project (default: the active one).").pipe(Argument.withDefault(undefined)) },
      ({ name }) => action(() => withLock(async () => syncProjectWorktree(projectOrActive(name)))),
    ).pipe(
      Command.withDescription(
        "Merge the base branch into the project's branch, so it sees your own commits and roadmap edits. Needs no task in progress.",
      ),
    ),
    Command.make(
      "close",
      {
        name: projectName("Project (default: the active one).").pipe(Argument.withDefault(undefined)),
        force: Flag.Boolean("force").pipe(
          Flag.withDescription("Close even with pending tasks, uncommitted changes in the worktree (lost) or an unmerged branch (its last commit is recorded)."),
          Flag.withDefault(false),
        ),
      },
      ({ name, force }) => action(() => withLock(async () => closeProject(projectOrActive(name), force))),
    ).pipe(
      Command.withDescription(
        "Close a finished project once its branch is merged: remove its worktree and branch, and stop it from running. Its roadmap stays in the repository, and its queue, logs and stats stay in the data directory.",
      ),
      Command.withExamples([{ command: "roadmap project close dialects" }]),
    ),
    Command.make(
      "reopen",
      { name: projectName("Closed project.") },
      ({ name }) => action(() => withLock(async () => reopenProject(name))),
    ).pipe(Command.withDescription("Reopen a closed project. Give it a worktree again with roadmap project worktree.")),
    Command.make(
      "rename",
      { name: projectName("Current name."), to: Argument.String("new-name").pipe(Argument.withDescription("New name.")) },
      ({ name, to }) => projectAction("rename", [name, to]),
    ).pipe(Command.withDescription("Rename a project.")),
  ]),
);

const roadmap = Command.make("roadmap").pipe(
  Command.withDescription(
    "Roadmap runner: plans tasks from a roadmap, has an agent (Claude Code or Codex) implement each one with the cheapest suitable model, validates and commits it.",
  ),
  Command.withSubcommands([init_, run, resume, retry, recover, replan, reload_, status, watch_, report, dry, compact, stats, doctor_, project]),
);

// Entry ---------------------------------------------------------------------------------------

const result = await Effect.runPromise(
  Effect.result(Command.runWith(roadmap, { version: readJson<{ version: string }>(path.join(PACKAGE_DIR, "package.json")).version })(process.argv.slice(2))).pipe(
    Effect.provide(NodeServices.layer),
  ),
);
if (Result.isFailure(result)) {
  const error = result.failure as { message?: string; _tag?: string; reported?: boolean };
  // Effect CLI has already printed usage errors with the help.
  if (!error.reported && !String(error._tag ?? "").match(/^(ShowHelp|InvalidValue|MissingOption|UnrecognizedOption|MissingArgument|DuplicateOption|UnknownSubcommand)$/)) {
    log.error(error.message ?? String(error));
  }
  process.exitCode = 1;
}

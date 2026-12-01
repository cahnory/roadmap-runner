---
name: prepare-roadmap
description: Write, restructure or review a Markdown roadmap so that roadmap-runner (the `roadmap` command) can plan and implement it well. Use when the user wants to create a roadmap for the runner, prepare or clean up an existing ROADMAP.md before `roadmap run`, add a milestone, or understand why the runner plans a roadmap badly (vague tasks, invented scope, missing context, rescoped or blocked tasks).
---

# Prepare a roadmap for roadmap-runner

roadmap-runner turns a Markdown roadmap into commits. A planner agent reads the whole roadmap and returns small tasks. Each task names the roadmap headings it relies on, and the implementing agent receives **only those sections**, not the whole file. Every task must pass the repository's validation command before it is committed. A good roadmap is written for that reading pattern.

## How the runner reads a roadmap

- **Sections are cut at headings.** A reference to a heading copies everything from that heading to the next heading of the same or a higher level, sub-headings included. The match is exact first, then by substring, so `DIA-14` matches `### DIA-14 — DuckDB`.
- **Excerpts have a budget.** All the sections a task receives share about 24,000 characters (`maxExcerptChars`). A section larger than that is truncated.
- **Some sections go to every task.** The project's `contextSections` setting (in `.roadmap-runner/projects/<name>/config.json`) lists sections that every task receives, such as architectural rules.
- **The planner does not invent scope.** It plans only what the roadmap asks for, returns no task when it is blocked or done, and plans a design task first when an implementation needs a decision the roadmap or a design record has not made.
- **Agents update the roadmap.** Each task ticks its checkbox and adds one or two sentences of status, with a link to any detailed record.

## Where the roadmap lives

Version the roadmap in Git, ideally with the project's other roadmaps in one folder (for example `docs/roadmaps/`, next to design records in `docs/adr/`). A versioned roadmap travels with the project's branch, and every status update and restructuring has a history you can review and revert. The runner also supports a roadmap that Git ignores (it copies it into the project's worktree and back), but such a file has no history: a bad edit by an agent, or by you, cannot be undone.

## What a runner-ready roadmap contains

1. **Goal and scope**: what the roadmap delivers and why, in a few paragraphs.
2. **Rules that every task must respect** (for example "Architectural invariants"): numbered, short, testable where possible. Register this section in `contextSections`.
3. **Milestones**, each under its own heading with a stable, unique ID prefix: `### API-03 — Pagination`. Each milestone has:
   - a checklist of deliverables (`- [ ] …`);
   - **Acceptance:** criteria that the validation command or a named check can verify, not impressions ("all list endpoints accept `cursor` and the contract tests cover it", not "pagination works well");
   - **Depends on:** the milestone IDs it needs;
   - **Design:** links to the design records (ADRs, specs) it follows, or an explicit "Undecided: …" for each open question, so the planner schedules a design task instead of letting an implementer guess.
4. **Planning rules**: order, priorities, what can run in parallel, what is opportunistic, the entry milestone.
5. **Out of scope**: what must not be done, even when it looks related.
6. **References**: links to docs, specifications and related roadmaps.

A milestone overview table (ID, dependencies, deliverable, `Status`) at the top of the milestones helps both the planner and you. The runner keeps its `Status` column in step with the checklists, and also the `class … done` / `class … active` lines of a Mermaid dependency diagram that defines `classDef done` and `classDef active`, with node labels starting with the milestone ID (`P1[PGA-01 Corpus]`). When a milestone closes or its section grows long, the runner compacts the section (condensed notes, details left to linked records): keep detailed progress in records such as a `docs/` file and link to them.

## Writing rules

- **Make each milestone section self-contained.** The implementer sees the milestone, the context sections and nothing else from the roadmap. Link to files and design records by repository path rather than relying on another section.
- **Size milestones for green steps.** Each task is committed only if validation passes, so a milestone must be reachable through steps that each leave the repository working. Say so when a change needs a transition (a flag, a parallel implementation, a migration step).
- **Keep status short.** Long progress logs eat the excerpt budget of every later task. One or two sentences per finished task, with details in a linked record (for example a `docs/` file).
- **Prefer facts to intentions.** Name files, packages, commands, versions and limits. Avoid "consider", "maybe", "if possible": the planner either plans it or not.
- **Mark decisions explicitly.** Write "Decided: …" or "Undecided: …"; an implicit choice becomes a rescoped or blocked task later.
- **Do not address the agents in the roadmap.** Repository-wide instructions belong in AGENTS.md, CLAUDE.md or CONTRIBUTING.md; the runner's own prompts are in `.roadmap-runner/projects/<name>/prompts/`.

## Procedure

1. **Read what exists**: the roadmap (or the user's notes), the repository's contributor guidance, and `.roadmap-runner/config.json` plus the project's `config.json` when present (roadmap files, `contextSections`, `validation`).
2. **Ask before inventing.** Where the goal, the scope, an acceptance criterion or a design choice is unclear, ask the user, or record it as "Undecided" rather than choosing silently.
3. **Restructure** into the shape above, keeping the user's content, decisions and IDs. Do not renumber existing milestone IDs: the runner's queue refers to them.
4. **Check the result**:
   - every milestone heading is unique and carries its ID;
   - dependencies refer to existing IDs and have no cycle;
   - every milestone has verifiable acceptance criteria and states its open questions;
   - no milestone section is close to the excerpt budget (`wc -c` on the section);
   - the context sections are listed in the project's `contextSections`.
5. **Verify with the runner** when it is set up: `roadmap doctor` reports context sections that do not resolve, and `roadmap dry` shows the queue. If no project uses this roadmap yet, suggest `roadmap project new <name> <file>` (or `roadmap init <file>` in a repository without `.roadmap-runner/`).
6. **Report** what changed and the questions left for the user.

## Template

```markdown
# <Project> roadmap

## Goal and scope

<What this roadmap delivers, for whom, and why. What it builds on.>

## Architectural invariants

1. <A rule every change must respect.>
2. <…>

## Milestones

| ID     | Depends on | Deliverable | Status  |
| ------ | ---------- | ----------- | ------- |
| ABC-01 | —          | <…>         | Pending |
| ABC-02 | ABC-01     | <…>         | Pending |

### ABC-01 — <Title>

- [ ] <Deliverable>
- [ ] <Deliverable>

**Acceptance:** <verifiable criteria>

**Depends on:** —

**Design:** <link to a design record, or "Undecided: …">

### ABC-02 — <Title>

…

## Planning rules

<Order, priorities, parallel work, entry milestone.>

## Out of scope

- <…>

## References

- <…>
```

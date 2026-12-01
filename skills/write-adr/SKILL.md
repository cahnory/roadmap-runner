---
name: write-adr
description: Write an architecture decision record (ADR) or design document that settles an open design question, so roadmap-runner can plan and implement the work without guessing. Use when a roadmap milestone has an "Undecided" point, when the runner's planner scheduled a design task, when a task was rescoped or blocked on a design decision, or when the user wants to record a technical decision.
---

# Write a decision record for roadmap-runner

The runner's planner plans a design task before any implementation that needs an undecided choice, and implementers stop (rescope) when they meet one. A decision record closes the question: it states the decision precisely enough that later tasks implement it without inventing anything.

## Before writing

1. Find the repository's conventions: an existing ADR folder (`docs/adr/`, `docs/decisions/`, files named `adr-NNNN-*.md`), its numbering and template, and how roadmaps link to ADRs. Follow them; otherwise use the template below.
2. Gather the question from its source: the roadmap's "Undecided" line, the task's findings or the blocked task's reason (`roadmap status`).
3. Establish facts before deciding. Read the code involved; when behavior is uncertain (a library, a database, a platform), run a small experiment and record the result. Mark what is verified and what is assumed.
4. If the decision is the user's (a product choice, a trade-off without a clear winner), present the options with their consequences and ask. Do not decide silently.

## What the record must contain

- **Context**: the problem and the constraints, with links to the roadmap milestone and the code.
- **Decision**: numbered decisions, each one testable or checkable. Name types, files, packages, versions, error names and limits.
- **Alternatives considered**: each with the reason it was rejected.
- **Consequences**: what becomes easier or harder, what is now out of scope, what follow-up decisions remain (as "Undecided" items, not vague intentions).
- **Verification**: the facts established and how (experiments, probes, references).
- **Implementation slices**: an ordered list of steps, each small enough for one task and leaving the repository working, with what each one proves. The planner turns these into tasks.

## After writing

- Link the record from the roadmap milestone's **Design** line and replace the "Undecided" item with the decision.
- Keep the record the source of truth: if implementation proves a fact wrong, revise the record (a dated revision note) rather than letting code and record diverge.

## Template

```markdown
# ADR NNNN: <Decision title>

Status: Accepted · Date: <YYYY-MM-DD> · Roadmap: <milestone link>

## Context

## Decision

1. <…>

## Alternatives considered

## Consequences

## Verification

## Implementation slices

1. <Slice: what changes, what it proves>
```

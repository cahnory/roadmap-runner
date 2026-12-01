// Roadmap excerpts: the sections a task references, copied verbatim into the implementer's input.
import fs from "node:fs";
import path from "node:path";

import { WORK_ROOT } from "./paths.ts";
import { project } from "./project.ts";
import type { RoadmapRef } from "./types.ts";

export interface Excerpt extends RoadmapRef {
  text?: string;
  missing?: true;
}

interface Heading {
  line: number;
  level: number;
  text: string;
}

/** Markdown headings outside fenced code blocks, lowercased. */
function headings(lines: string[]): Heading[] {
  const found: Heading[] = [];
  let inFence = false;
  lines.forEach((line, index) => {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      return;
    }
    if (inFence) return;
    const match = line.match(/^(#{1,6})\s+(.*)$/);
    if (match) found.push({ line: index, level: match[1]!.length, text: match[2]!.trim().toLowerCase() });
  });
  return found;
}

/**
 * Resolves the project's contextSections plus the given refs. A heading matches exactly first,
 * then by substring (`GEN-12` matches `GEN-12 — Effect SQL model generator`). The section runs
 * until the next heading of the same or a higher level. Total size is capped by maxExcerptChars.
 */
export function roadmapExcerpts(refs: RoadmapRef[] = []): Excerpt[] {
  const { config } = project();
  const wanted = [...(config.contextSections ?? []), ...refs];
  const seen = new Set<string>();
  const excerpts: Excerpt[] = [];
  let budget = config.maxExcerptChars ?? 24000;

  for (const { file, section } of wanted) {
    const key = file + "#" + section.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    const fullPath = path.join(WORK_ROOT(), file);
    if (!fs.existsSync(fullPath)) {
      excerpts.push({ file, section, missing: true });
      continue;
    }

    const lines = fs.readFileSync(fullPath, "utf8").split("\n");
    const all = headings(lines);
    const target = section.replace(/^#+\s*/, "").trim().toLowerCase();
    const exact = all.findIndex((h) => h.text === target);
    const index = exact >= 0 ? exact : all.findIndex((h) => h.text.includes(target));
    const heading = all[index];
    if (!heading) {
      excerpts.push({ file, section, missing: true });
      continue;
    }

    const end = all.slice(index + 1).find((h) => h.level <= heading.level)?.line ?? lines.length;
    let text = lines.slice(heading.line, end).join("\n").trim();
    if (text.length > budget) text = text.slice(0, Math.max(0, budget)) + "\n...[truncated]";
    budget -= text.length;
    excerpts.push({ file, section, text });
    if (budget <= 0) break;
  }

  return excerpts;
}

/** Refs of the given list that could not be resolved. */
export function unresolvedRefs(refs: RoadmapRef[]): Excerpt[] {
  return roadmapExcerpts(refs).filter(
    (excerpt) => excerpt.missing && refs.some((r) => r.file === excerpt.file && r.section === excerpt.section),
  );
}

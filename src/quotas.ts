// Quota cooldowns, cached in state/quotas.json and shared by all projects.
import fs from "node:fs";

import { readJson, writeJsonAtomic } from "./json.ts";
import { QUOTA_FILE, WORK_ROOT } from "./paths.ts";
import { commandFor, profileConfig, providerOfProfile } from "./profiles.ts";
import { project } from "./project.ts";
import { probeCodexRateLimits } from "./providers/codex-probe.ts";
import type { Quotas } from "./types.ts";

let cache: Quotas | null = null;

function quotas(): Quotas {
  cache ??= fs.existsSync(QUOTA_FILE) ? readJson<Quotas>(QUOTA_FILE) : {};
  return cache;
}

/** Profiles of one provider share a quota, unless they name a distinct bucket. */
const quotaKey = (name: string): string =>
  providerOfProfile(name) + ":" + (profileConfig(name).quotaBucket ?? "default");

export const isInCooldown = (name: string): boolean => (quotas()[quotaKey(name)]?.until ?? 0) > Date.now();

export function markUnavailable(name: string, cause: { message: string; until?: number | null }): void {
  const cooldownMinutes = project().config.quotaPolicy?.unknownCooldownMinutes ?? 30;
  quotas()[quotaKey(name)] = {
    until: cause.until ?? Date.now() + cooldownMinutes * 60000,
    reason: cause.message,
  };
  writeJsonAtomic(QUOTA_FILE, quotas());
}

/** Every profile that could run is cooling down; `profiles` are the ones to wait for. */
export class QuotaExhausted extends Error {
  readonly profiles: string[];
  constructor(message: string, profiles: string[]) {
    super(message);
    this.profiles = profiles;
  }
}

/** When the first of these profiles leaves its cooldown (now if none is cooling down). */
export function nextAvailableAt(profiles: string[]): number {
  const ends = profiles.map((name) => quotas()[quotaKey(name)]?.until ?? 0);
  return Math.max(Date.now(), ends.length ? Math.min(...ends) : 0);
}

export const activeCooldowns = (): [string, { until: number; reason: string }][] =>
  Object.entries(quotas()).filter(([, cooldown]) => cooldown.until > Date.now());

/**
 * False when the profile is cooling down, or when the Codex preflight shows a full quota window.
 * Claude quotas are detected reactively, when a session fails.
 */
export async function isAvailable(name: string): Promise<boolean> {
  if (isInCooldown(name)) return false;

  const profile = profileConfig(name);
  if (providerOfProfile(name) !== "codex" || project().config.quotaPolicy?.preflight === false) return true;

  const snapshot = await probeCodexRateLimits(commandFor(name), WORK_ROOT());
  const bucketId = profile.quotaBucket ?? "codex";
  const bucket = snapshot?.rateLimitsByLimitId?.[bucketId] ?? (bucketId === "codex" ? snapshot?.rateLimits : null);
  const full = [bucket?.primary, bucket?.secondary].filter((window) => (window?.usedPercent ?? 0) >= 100);
  if (!full.length) return true;

  const resets = full.map((window) => window!.resetsAt).filter((t): t is number => Number.isFinite(t));
  markUnavailable(name, {
    message: "Codex quota exhausted",
    until: resets.length === full.length ? Math.max(...resets) * 1000 : null,
  });
  return false;
}

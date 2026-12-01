// Profiles, tiers and the escalation ladder.
import { options } from "./options.ts";
import { project } from "./project.ts";
import { providerOf } from "./providers/argv.ts";
import type { Profile, ProviderName, Task } from "./types.ts";

export function profileConfig(name: string): Profile {
  const profile = project().config.profiles[name];
  if (!profile) throw Error("Unknown profile: " + name);
  return profile;
}

export const isKnownProfile = (name: string | undefined): boolean =>
  name != null && project().config.profiles[name] != null;

export const providerOfProfile = (name: string): ProviderName => providerOf(profileConfig(name));

export const providersInUse = (): ProviderName[] => [...new Set(project().profiles.map(providerOfProfile))];

/** CLI command for a profile's provider. */
export function commandFor(name: string): string {
  const { config } = project();
  const provider = providerOfProfile(name);
  return config.providers?.[provider]?.command ?? (provider === "codex" ? (config.codex ?? "codex") : "claude");
}

/** Relative cost/capability within a provider; defaults to config order within that provider. */
export function tierOf(name: string): number {
  const { profiles } = project();
  const provider = providerOfProfile(name);
  return profileConfig(name).tier ?? profiles.filter((p) => providerOfProfile(p) === provider).indexOf(name) + 1;
}

export const isLastResort = (name: string): boolean => project().config.profiles[name]?.lastResort === true;

export const lastResortAllowed = (): boolean =>
  project().config.allowLastResort === true || options().allowLastResort;

export const isEscalationOnly = (name: string): boolean =>
  project().config.profiles[name]?.escalationOnly === true;

/** Profiles the planner may choose: last-resort and escalation-only profiles are only reached through escalation. */
export const plannableProfiles = (): string[] =>
  project().profiles.filter((p) => !isLastResort(p) && !isEscalationOnly(p));

/**
 * A task's preferred profiles, in order. Legacy tasks with a single `profile` fall back to the
 * first configured profile of every other provider.
 */
export function preferredProfiles(task: Task): string[] {
  if (task.profiles) return task.profiles;
  const legacy = task.profile;
  if (!legacy) return [];
  if (!isKnownProfile(legacy)) return [legacy];

  const seen = new Set([providerOfProfile(legacy)]);
  const fallbacks = project().profiles.filter((p) => {
    const provider = providerOfProfile(p);
    if (seen.has(provider)) return false;
    seen.add(provider);
    return true;
  });
  return [legacy, ...fallbacks];
}

/**
 * Escalation ladder: each preferred profile, followed by the higher tiers of the same provider,
 * before moving to the next preferred profile. Last-resort profiles are dropped unless allowed.
 */
export function escalationLadder(task: Task): string[] {
  const { profiles } = project();
  const ladder: string[] = [];
  for (const preferred of preferredProfiles(task)) {
    if (!isKnownProfile(preferred)) continue;
    const provider = providerOfProfile(preferred);
    const higherTiers = profiles
      .filter((p) => providerOfProfile(p) === provider && tierOf(p) > tierOf(preferred))
      .sort((a, b) => tierOf(a) - tierOf(b) || profiles.indexOf(a) - profiles.indexOf(b));
    ladder.push(preferred, ...higherTiers);
  }
  return [...new Set(ladder)].filter((p) => !isLastResort(p) || lastResortAllowed());
}

/** Last-resort profiles the ladder skipped for this task's providers (for the "exhausted" error). */
export function withheldLastResorts(task: Task): string[] {
  if (lastResortAllowed()) return [];
  const preferred = preferredProfiles(task).filter(isKnownProfile);
  return project().profiles.filter(
    (p) => isLastResort(p) && preferred.some((c) => providerOfProfile(c) === providerOfProfile(p)),
  );
}

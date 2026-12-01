// Desktop feedback: a notification that carries a sound, on platforms where the tools for it are found.
//   config.notifications = false  → sound only
//   config.sounds = { step, run } → platform sound names (see below), or false to disable sounds
//   config.notificationApp        → macOS: app focused when a notification is clicked (bundle id), or false
//
// macOS: with terminal-notifier installed (brew install terminal-notifier), a click focuses the app
// that runs the runner (macOS sets __CFBundleIdentifier, e.g. com.microsoft.VSCode for its terminal),
// or does nothing. Without it, notifications go through osascript, which macOS attributes to Script
// Editor: a click opens Script Editor. Sounds are names from /System/Library/Sounds.
//
// Linux: notifications go through notify-send (libnotify). Sounds are freedesktop sound theme ids
// (e.g. complete, bell), played with canberra-gtk-play, or with paplay from
// /usr/share/sounds/freedesktop/stereo. A missing tool skips that part silently.
//
// Other platforms (Windows included): no notifications or sounds.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { controls } from "./controls.ts";
import { globalConfig, loadedProject } from "./project.ts";
import type { Config } from "./types.ts";

const DEFAULT_SOUNDS: Partial<Record<NodeJS.Platform, Record<NotifyEvent, string>>> = {
  darwin: { step: "Funk", run: "Glass" },
  linux: { step: "complete", run: "message-new-instant" },
};

/** `step`: a task was committed. `run`: a run/resume/retry/recover/replan ended. */
export type NotifyEvent = "step" | "run";

// Values go through argv, so no AppleScript escaping is needed.
const NOTIFICATION_SCRIPT = [
  "on run argv",
  'if item 4 of argv is "" then',
  "display notification (item 1 of argv) with title (item 2 of argv) subtitle (item 3 of argv)",
  "else",
  "display notification (item 1 of argv) with title (item 2 of argv) subtitle (item 3 of argv) sound name (item 4 of argv)",
  "end if",
  "end run",
];

/** Directories searched after PATH (Homebrew, when the runner starts without a login shell). */
const EXTRA_DIRS: Partial<Record<NodeJS.Platform, string[]>> = { darwin: ["/opt/homebrew/bin", "/usr/local/bin"] };
const FREEDESKTOP_SOUNDS = "/usr/share/sounds/freedesktop/stereo";

const found = new Map<string, string | null>();

/** Absolute path of an executable on PATH (cached), or null. */
function which(name: string): string | null {
  if (found.has(name)) return found.get(name)!;
  const dirs = [...(process.env.PATH ?? "").split(path.delimiter), ...(EXTRA_DIRS[process.platform] ?? [])];
  const file =
    dirs
      .filter(Boolean)
      .map((dir) => path.join(dir, name))
      .find((candidate) => {
        try {
          fs.accessSync(candidate, fs.constants.X_OK);
          return fs.statSync(candidate).isFile();
        } catch {
          return false;
        }
      }) ?? null;
  found.set(name, file);
  return file;
}

function spawnDetached(command: string, argv: string[]): void {
  try {
    const child = spawn(command, argv, { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
  } catch {}
}

interface Notification {
  title: string;
  subtitle: string;
  message: string;
  /** Platform sound name, or "" for none. */
  sound: string;
  /** Show the notification (false: sound only). */
  show: boolean;
  app: string | false | undefined;
}

function notifyMac({ title, subtitle, message, sound, show, app }: Notification): void {
  if (!show) {
    const afplay = which("afplay");
    if (sound && afplay) spawnDetached(afplay, [`/System/Library/Sounds/${sound}.aiff`]);
    return;
  }
  const notifier = which("terminal-notifier");
  if (notifier) {
    const activate = app === false ? undefined : (app ?? process.env.__CFBundleIdentifier);
    // A leading "-" or "[" would be read as an option.
    const text = (message || " ").replace(/^([-[])/, "\\$1");
    spawnDetached(notifier, [
      ...["-title", title, "-subtitle", subtitle, "-message", text],
      ...(sound ? ["-sound", sound] : []),
      ...(activate ? ["-activate", activate] : []),
    ]);
    return;
  }
  const osascript = which("osascript");
  if (!osascript) return;
  const scriptArgs = NOTIFICATION_SCRIPT.flatMap((line) => ["-e", line]);
  spawnDetached(osascript, [...scriptArgs, message || " ", title, subtitle, sound]);
}

function playLinuxSound(sound: string): void {
  const canberra = which("canberra-gtk-play");
  if (canberra) {
    spawnDetached(canberra, ["-i", sound]);
    return;
  }
  const paplay = which("paplay");
  if (!paplay) return;
  const file = [".oga", ".ogg", ".wav"].map((ext) => path.join(FREEDESKTOP_SOUNDS, sound + ext)).find((f) => fs.existsSync(f));
  if (file) spawnDetached(paplay, [file]);
}

function notifyLinux({ title, subtitle, message, sound, show }: Notification): void {
  if (sound) playLinuxSound(sound);
  const notifySend = which("notify-send");
  if (!show || !notifySend) return;
  const body = [subtitle, message].filter(Boolean).join("\n");
  // "--" ends the options: a summary or body starting with "-" is not read as one.
  spawnDetached(notifySend, ["--app-name=Roadmap runner", "--", title, body]);
}

const BACKENDS: Partial<Record<NodeJS.Platform, (notification: Notification) => void>> = {
  darwin: notifyMac,
  linux: notifyLinux,
};

export function notify(event: NotifyEvent, { subtitle = "", message = "" } = {}): void {
  const backend = BACKENDS[process.platform];
  if (!backend || controls.muted) return;

  const loaded = loadedProject();
  let config: Partial<Config>;
  try {
    config = loaded?.config ?? globalConfig();
  } catch {
    // No config (e.g. a run that failed before loading it): default sounds and notifications.
    config = {};
  }
  const sounds = config.sounds === false ? {} : { ...DEFAULT_SOUNDS[process.platform], ...(config.sounds ?? {}) };
  backend({
    title: `Roadmap runner${loaded ? " · " + loaded.name : ""}`,
    subtitle,
    message,
    sound: sounds[event] ?? "",
    show: config.notifications !== false,
    app: config.notificationApp,
  });
}

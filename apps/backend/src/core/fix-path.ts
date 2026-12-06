import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { createLogger } from "@orkestrator/protocol/logger";

const log = createLogger("host");

/**
 * Directories where CLI tools (docker, git, gh, bun, node, …) commonly live but
 * which are NOT present in the minimal PATH that macOS/Linux give to GUI apps
 * launched from Finder/Dock/Applications.
 */
function commonBinDirs(): string[] {
  const home = os.homedir();
  return [
    "/opt/homebrew/bin", // Homebrew (Apple Silicon)
    "/opt/homebrew/sbin",
    "/usr/local/bin", // Homebrew (Intel) + Docker Desktop CLI symlink
    "/usr/local/sbin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
    path.join(home, ".docker/bin"), // Docker Desktop (newer versions)
    path.join(home, ".local/bin"),
    path.join(home, ".bun/bin"),
    path.join(home, ".cargo/bin"),
  ];
}

/** How long a login shell may take to print its PATH before it is abandoned. */
export const LOGIN_SHELL_TIMEOUT_MS = 5_000;

/**
 * Ask the user's login shell for its PATH. GUI apps don't run the user's shell
 * profile, so this recovers entries added by .zshrc/.bashrc (nvm, asdf, custom
 * Docker installs, etc.). Best-effort: returns null on any failure.
 */
function loginShellPath(timeoutMs: number): string | null {
  const shell = process.env.SHELL;
  if (!shell) return null;
  try {
    const output = execFileSync(
      shell,
      ["-ilc", 'command -v node >/dev/null 2>&1; printf %s "$PATH"'],
      {
        encoding: "utf8",
        timeout: timeoutMs,
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    const value = output.trim();
    return value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

/**
 * Repair process.env.PATH so that child processes spawned by the backend can
 * find CLI tools when the app is launched as a packaged GUI app (where the
 * inherited PATH is just /usr/bin:/bin:/usr/sbin:/sbin).
 *
 * No-op on Windows, where GUI apps inherit the full system PATH.
 */
export function fixPath(
  options: {
    /** Tests replace the login-shell deadline; the backend uses the default. */
    loginShellTimeoutMs?: number;
  } = {},
): void {
  if (process.platform === "win32") return;

  const separator = path.delimiter;
  const existing = (process.env.PATH ?? "").split(separator).filter(Boolean);
  const loginShellStartedAt = performance.now();
  const loginPath = loginShellPath(options.loginShellTimeoutMs ?? LOGIN_SHELL_TIMEOUT_MS);
  const loginShellMs = Math.round(performance.now() - loginShellStartedAt);
  const fromShell = (loginPath ?? "").split(separator).filter(Boolean);

  const merged: string[] = [];
  const seen = new Set<string>();
  for (const dir of [...fromShell, ...existing, ...commonBinDirs()]) {
    if (!seen.has(dir)) {
      seen.add(dir);
      merged.push(dir);
    }
  }

  process.env.PATH = merged.join(separator);
  // Content-free startup evidence: paths themselves can contain usernames or
  // private directory names, but the source/count metadata is enough to tell
  // whether an updater relaunch lost the login-shell environment.
  log.info("path.discovered", {
    version: process.env.ORKESTRATOR_VERSION?.trim() || "unknown",
    platform: process.platform,
    shellSet: Boolean(process.env.SHELL?.trim()),
    loginShellPathResolved: loginPath !== null,
    loginShellMs,
    inheritedPathEntries: existing.length,
    loginShellPathEntries: fromShell.length,
    mergedPathEntries: merged.length,
  });
}

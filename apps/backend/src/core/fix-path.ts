import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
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
type SpawnLoginShell = (shell: string, args: string[], options: SpawnOptions) => ChildProcess;

/** A login shell's PATH is one line; anything this large is not one. */
const MAX_LOGIN_SHELL_OUTPUT_BYTES = 1024 * 1024;

/**
 * Ask the user's login shell for its PATH. GUI apps don't run the user's shell
 * profile, so this recovers entries added by .zshrc/.bashrc (nvm, asdf, custom
 * Docker installs, etc.). Best-effort: resolves null on any failure.
 *
 * Asynchronous, so the rest of startup runs while the profile does (plan item
 * 3001, D-2). The deadline is the parent's own timer rather than the child's
 * exit: a profile that leaves a background process holding stdout open would
 * otherwise keep the pipe, and so this promise, open past it.
 */
function loginShellPath(
  timeoutMs: number,
  signal: AbortSignal | undefined,
  spawnShell: SpawnLoginShell,
): Promise<string | null> {
  const shell = process.env.SHELL;
  if (!shell || signal?.aborted) return Promise.resolve(null);
  return new Promise((resolve) => {
    let settled = false;
    let output = "";
    let bytes = 0;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      signal?.removeEventListener("abort", abandon);
      child?.stdout?.destroy();
      resolve(value);
    };
    let child: ChildProcess | undefined;
    const abandon = () => {
      try {
        if (child?.pid !== undefined) process.kill(-child.pid, "SIGTERM");
      } catch {
        // Already gone.
      }
      finish(null);
    };
    try {
      // In a process group of its own, so giving up on it also stops whatever
      // the profile started; this is the only group signalled here.
      child = spawnShell(shell, ["-ilc", 'command -v node >/dev/null 2>&1; printf %s "$PATH"'], {
        stdio: ["ignore", "pipe", "ignore"],
        detached: true,
      });
    } catch {
      finish(null);
      return;
    }
    deadline = setTimeout(abandon, timeoutMs);
    signal?.addEventListener("abort", abandon, { once: true });
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > MAX_LOGIN_SHELL_OUTPUT_BYTES) {
        abandon();
        return;
      }
      output += chunk;
    });
    child.once("error", () => finish(null));
    child.once("close", (code) => {
      const value = output.trim();
      finish(code === 0 && value.length > 0 ? value : null);
    });
  });
}

/**
 * Repair process.env.PATH so that child processes spawned by the backend can
 * find CLI tools when the app is launched as a packaged GUI app (where the
 * inherited PATH is just /usr/bin:/bin:/usr/sbin:/sbin).
 *
 * Resolves once PATH is final; it never rejects. The backend starts this
 * first and awaits it just before the first step that can spawn a child that
 * looks a program up on PATH (`main.ts`), so the login shell runs alongside
 * the startup steps before that one. No-op on Windows, where GUI apps inherit
 * the full system PATH.
 */
export async function fixPath(
  options: {
    /** Tests replace the login-shell deadline; the backend uses the default. */
    loginShellTimeoutMs?: number;
    signal?: AbortSignal;
    spawnForTests?: SpawnLoginShell;
  } = {},
): Promise<void> {
  if (process.platform === "win32") return;

  const separator = path.delimiter;
  const loginShellStartedAt = performance.now();
  const loginPath = await loginShellPath(
    options.loginShellTimeoutMs ?? LOGIN_SHELL_TIMEOUT_MS,
    options.signal,
    options.spawnForTests ?? spawn,
  );
  const loginShellMs = Math.round(performance.now() - loginShellStartedAt);
  const fromShell = (loginPath ?? "").split(separator).filter(Boolean);
  // Read after the shell: nothing else may change PATH meanwhile, but if it
  // did, its entries are kept rather than overwritten by a stale copy.
  const existing = (process.env.PATH ?? "").split(separator).filter(Boolean);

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

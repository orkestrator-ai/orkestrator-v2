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

interface PathDiscoveryOptions {
  /** Tests replace the login-shell deadline; the backend uses the default. */
  loginShellTimeoutMs?: number;
  signal?: AbortSignal;
  spawnForTests?: SpawnLoginShell;
}

/** A login shell's PATH is one line; anything this large is not one. */
const MAX_LOGIN_SHELL_OUTPUT_BYTES = 1024 * 1024;

/**
 * The longest PATH taken from a login shell. Linux refuses to start any program
 * with one environment string over 128 KiB, and this is joined to the PATH the
 * backend started with.
 */
const MAX_LOGIN_SHELL_PATH_LENGTH = 32 * 1024;

/** Around the PATH in the shell's output: a profile may print text of its own. */
const PATH_START = "__ORKESTRATOR_PATH_START__";
const PATH_END = "__ORKESTRATOR_PATH_END__";
const PRINT_PATH_COMMAND = `command -v node >/dev/null 2>&1; printf '%s%s%s' '${PATH_START}' "$PATH" '${PATH_END}'`;

/** The PATH between the markers, or null when there is no usable one. */
function pathFromShellOutput(output: string): string | null {
  const start = output.lastIndexOf(PATH_START);
  if (start < 0) return null;
  const from = start + PATH_START.length;
  const end = output.indexOf(PATH_END, from);
  if (end < 0) return null;
  const value = output.slice(from, end);
  if (!value || value.length > MAX_LOGIN_SHELL_PATH_LENGTH || /\p{Cc}/u.test(value)) return null;
  return value;
}

/**
 * Ask the user's login shell for its PATH. GUI apps don't run the user's shell
 * profile, so this recovers entries added by .zshrc/.bashrc (nvm, asdf, custom
 * Docker installs, etc.). Best-effort: resolves null on any failure. The shell
 * starts from `inheritedPath`, so asking again repeats the startup question
 * instead of feeding the shell its own earlier answers.
 *
 * Asynchronous, so the rest of startup runs while the profile does (plan item
 * 3001, D-2). The deadline is the parent's own timer rather than the child's
 * exit: a profile that leaves a background process holding stdout open would
 * otherwise keep the pipe, and so this promise, open past it.
 */
function loginShellPath(
  options: PathDiscoveryOptions,
  inheritedPath: string | undefined,
): Promise<string | null> {
  const { signal } = options;
  const spawnShell = options.spawnForTests ?? spawn;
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
      child = spawnShell(shell, ["-ilc", PRINT_PATH_COMMAND], {
        env: { ...process.env, PATH: inheritedPath },
        stdio: ["ignore", "pipe", "ignore"],
        detached: true,
      });
    } catch {
      finish(null);
      return;
    }
    deadline = setTimeout(abandon, options.loginShellTimeoutMs ?? LOGIN_SHELL_TIMEOUT_MS);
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
      finish(code === 0 ? pathFromShellOutput(output) : null);
    });
  });
}

const splitPath = (value: string): string[] => value.split(path.delimiter).filter(Boolean);

/**
 * Asks the login shell and puts its directories before the ones `kept` names.
 * Resolves whether the shell answered.
 */
async function discoverPath(
  options: PathDiscoveryOptions,
  inheritedPath: string | undefined,
  kept: () => string[],
  startup: boolean,
): Promise<boolean> {
  const loginShellStartedAt = performance.now();
  const loginPath = await loginShellPath(options, inheritedPath);
  const loginShellMs = Math.round(performance.now() - loginShellStartedAt);
  // Without a new answer the last one stands.
  if (loginPath === null && !startup) return false;
  const fromShell = splitPath(loginPath ?? "");
  const existing = kept();
  const merged = [...new Set([...fromShell, ...existing, ...commonBinDirs()])];

  const value = merged.join(path.delimiter);
  const changed = value !== process.env.PATH;
  process.env.PATH = value;
  // Content-free evidence: paths themselves can contain usernames or private
  // directory names, but the source/count metadata is enough to tell whether an
  // updater relaunch lost the login-shell environment. A repeat that found
  // nothing new is not worth a line.
  if (startup || changed) {
    log.info("path.discovered", {
      version: process.env.ORKESTRATOR_VERSION?.trim() || "unknown",
      platform: process.platform,
      startup,
      shellSet: Boolean(process.env.SHELL?.trim()),
      loginShellPathResolved: loginPath !== null,
      loginShellMs,
      inheritedPathEntries: existing.length,
      loginShellPathEntries: fromShell.length,
      mergedPathEntries: merged.length,
    });
  }
  return loginPath !== null;
}

/**
 * How long the login shell's answer stands before a missing tool has it asked
 * again. Below the window's 60-second Docker poll, so the first poll that
 * misses asks, and a burst of probes does not.
 */
export const PATH_REDISCOVERY_INTERVAL_MS = 45_000;

/**
 * Where that interval stops growing. It doubles with every repeat, because a
 * machine without Docker misses on every poll for as long as the backend runs,
 * and each repeat runs the user's whole profile with its side effects.
 */
export const MAX_PATH_REDISCOVERY_INTERVAL_MS = 60 * 60_000;

/**
 * What the startup discovery used and found, once it has run. PATH belongs to
 * the process, and so does this. `null` in a process that never ran `fixPath`
 * (unit tests, fixtures), where nothing may start a login shell.
 */
let discovery: {
  options: PathDiscoveryOptions;
  /** PATH before the startup discovery. */
  inheritedPath: string | undefined;
  /** PATH after it: every later one is this plus the shell's latest answer. */
  startupPath: string;
} | null = null;
/** When the login shell was last asked; `null` while it never answered at startup. */
let lastAskedAt: number | null = null;
let rediscoveryIntervalMs = PATH_REDISCOVERY_INTERVAL_MS;
let rediscovering: Promise<void> | null = null;

/**
 * Repair process.env.PATH so that child processes spawned by the backend can
 * find CLI tools when the app is launched as a packaged GUI app (where the
 * inherited PATH is just /usr/bin:/bin:/usr/sbin:/sbin).
 *
 * Resolves once PATH is final for startup; it never rejects. The backend starts
 * this first and awaits it just before the first step that can spawn a child
 * that looks a program up on PATH (`main.ts`), so the login shell runs alongside
 * the startup steps before that one. No-op on Windows, where GUI apps inherit
 * the full system PATH.
 */
export async function fixPath(options: PathDiscoveryOptions = {}): Promise<void> {
  if (process.platform === "win32") return;
  const inheritedPath = process.env.PATH;
  // Read after the shell: nothing else may change PATH meanwhile, but if it
  // did, its entries are kept rather than overwritten by a stale copy.
  const current = () => splitPath(process.env.PATH ?? "");
  const answered = await discoverPath(options, inheritedPath, current, true);
  discovery = { options, inheritedPath, startupPath: process.env.PATH ?? "" };
  lastAskedAt = answered ? performance.now() : null;
  rediscoveryIntervalMs = PATH_REDISCOVERY_INTERVAL_MS;
}

/**
 * Asks the login shell for its PATH again because a tool was not found on the
 * current one. Without it, a tool whose directory the profile names only since
 * startup, or whose profile missed the startup deadline on a busy machine,
 * stays missing until the backend restarts.
 *
 * PATH becomes the startup one plus the shell's latest answer. Answers do not
 * pile up: a profile that names a new directory in every shell (fnm does) would
 * otherwise lengthen PATH with each repeat.
 *
 * It waits `PATH_REDISCOVERY_INTERVAL_MS` after the startup answer and twice as
 * long after each repeat, up to `MAX_PATH_REDISCOVERY_INTERVAL_MS`. A startup
 * discovery the shell did not answer is repeated at once. A changed PATH does
 * not shorten the wait, since with such a profile it always changes. `force`,
 * for a user who asks, skips the wait and starts it over.
 *
 * Concurrent callers share one run. It never rejects, and the backend's stop
 * aborts it through the signal `fixPath` was given.
 */
export async function refreshPathForMissingTool({
  force = false,
  now = () => performance.now(),
}: { force?: boolean; now?: () => number } = {}): Promise<void> {
  if (!discovery || discovery.options.signal?.aborted) return;
  if (rediscovering) return rediscovering;
  if (!force && lastAskedAt !== null && now() - lastAskedAt < rediscoveryIntervalMs) return;
  const { options, inheritedPath, startupPath } = discovery;
  rediscovering = discoverPath(options, inheritedPath, () => splitPath(startupPath), false).then(
    () => {
      lastAskedAt = now();
      rediscoveryIntervalMs = force
        ? PATH_REDISCOVERY_INTERVAL_MS
        : Math.min(rediscoveryIntervalMs * 2, MAX_PATH_REDISCOVERY_INTERVAL_MS);
      rediscovering = null;
    },
  );
  return rediscovering;
}

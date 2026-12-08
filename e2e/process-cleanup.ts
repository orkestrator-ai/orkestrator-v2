import { execFile, spawnSync, type ChildProcess } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

/** Preserve the journey failure and every cleanup failure, while attempting all cleanups. */
export async function withCleanup(work: () => Promise<void>, cleanups: Array<() => Promise<void>>) {
  const errors: unknown[] = [];
  try {
    await work();
  } catch (error) {
    errors.push(error);
  }
  for (const cleanup of cleanups) {
    try {
      await cleanup();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, "Journey and cleanup failures");
}

function isLiveGroupMember(state: string | undefined): boolean {
  return !!state && !state.startsWith("Z");
}

export function processAlive(pid: number): boolean {
  if (pid < 0) {
    // Group existence alone does not prove a live member remains. Enumerate
    // members, excluding zombies which cannot use the profile.
    const result = spawnSync("ps", ["-axo", "pgid=,stat="], { encoding: "utf8", timeout: 5_000 });
    if (result.status !== 0) throw new Error("Could not enumerate owned process group");
    return result.stdout.split("\n").some((line) => {
      const [group, state] = line.trim().split(/\s+/);
      return Number(group) === -pid && isLiveGroupMember(state);
    });
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

/** Most survivor rows a timeout message lists; the rest are counted. */
const MAX_SURVIVOR_ROWS = 20;

/**
 * The owned processes still alive, one `pid ppid stat executable` row each,
 * for a timeout message (flake 1131 never captured which process outlived a
 * quit). A negative id stands for its whole group. Only the executable name is
 * read, never the arguments, which can carry tokens.
 */
export async function describeSurvivors(pids: number[]): Promise<string> {
  if (process.platform === "win32") return "process table not read on Windows";
  const stdout = await new Promise<string | undefined>((resolve) => {
    execFile(
      "ps",
      ["-axo", "pid=,ppid=,pgid=,stat=,comm="],
      { encoding: "utf8", timeout: 500, maxBuffer: 1024 * 1024, killSignal: "SIGKILL" },
      (error, output) => resolve(error ? undefined : output),
    );
  });
  if (stdout === undefined) return "process table unavailable";
  const owned = new Set(pids.filter((pid) => pid > 0));
  const groups = new Set(pids.filter((pid) => pid < 0).map((pid) => -pid));
  const rows = stdout
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter(
      ([pid, , group, state]) =>
        owned.has(Number(pid)) || (groups.has(Number(group)) && isLiveGroupMember(state)),
    )
    .map(([pid, parent, , state, ...name]) => `${pid} ${parent} ${state} ${name.join(" ")}`);
  if (!rows.length) return "none found in the process table";
  const shown = rows.slice(0, MAX_SURVIVOR_ROWS);
  if (rows.length > shown.length) shown.push(`and ${rows.length - shown.length} more`);
  return shown.join("; ");
}

/** Poll through a grace period before escalation, without collecting diagnostics. */
export async function waitForExit(pids: number[], timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (pids.some(processAlive)) {
    if (Date.now() >= deadline) return false;
    await delay(25);
  }
  return true;
}

export async function waitForStopped(pids: number[], timeoutMs: number): Promise<void> {
  if (!(await waitForExit(pids, timeoutMs))) {
    throw await ownedProcessTimeout(pids);
  }
}

export async function ownedProcessTimeout(pids: number[]): Promise<Error> {
  const survivors = await describeSurvivors(pids).catch(() => "process table unavailable");
  return new Error(
    `Owned processes did not exit (pid ppid stat executable: ${survivors}). Waited for IDs: ${pids.join(", ")}`,
  );
}

export function signalProcess(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
    if (pid < 0 && (error as NodeJS.ErrnoException).code === "EPERM" && !processAlive(pid)) return;
    throw new Error(`Could not send ${signal} to owned process ${pid}`, { cause: error });
  }
}

/**
 * Detached process groups this process still has to stop. A spec's own
 * `finally` cannot be relied on: when a test times out Playwright abandons the
 * test body, so its `finally` never runs and a detached group keeps its port.
 */
const ownedGroups = new Set<ChildProcess>();
let exitHookInstalled = false;

function leaderExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/** Resolves once `child` has exited, or after `timeoutMs`. */
function leaderExitWithin(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (leaderExited(child)) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, timeoutMs);
    function done() {
      clearTimeout(timer);
      child.off("exit", done);
      resolve();
    }
    child.once("exit", done);
  });
}

/**
 * Only for children spawned with detached:true. Also handles an already-exited
 * leader. Ownership recorded by {@link ownProcessGroup} ends once the group is
 * confirmed stopped; a group that could not be stopped stays owned.
 *
 * SIGTERM goes to the leader alone first, and reaches the rest of the group
 * only once the leader has exited. When the leader is Electron or Chrome, its
 * group holds Chromium's zygotes and GPU process: a SIGTERM to the whole group
 * kills them under a browser that is still running, every GPU relaunch then
 * fails, and with `--disable-gpu` the browser dies on `LOG(FATAL) "GPU process
 * isn't usable. Goodbye."` with SIGTRAP and a core dump. The dev launcher stops
 * Electron the same way (`signalsProcessGroup` in
 * `apps/desktop/scripts/dev/lifecycle.ts`). A leader that does not exit within
 * `timeoutMs` gets SIGKILL with its group, which never dumps core.
 */
export async function stopProcessGroup(child: ChildProcess, timeoutMs = 5_000): Promise<void> {
  if (!child.pid) return;
  const group = -child.pid;
  if (processAlive(group)) {
    if (!leaderExited(child)) {
      signalProcess(child.pid, "SIGTERM");
      await leaderExitWithin(child, timeoutMs);
    }
    // The leader is gone, so nothing is left that a helper's death can crash:
    // let whatever it left behind exit on SIGTERM. A leader still running
    // ignored SIGTERM; a group SIGTERM now would recreate the race above.
    if (leaderExited(child) && processAlive(group)) {
      signalProcess(group, "SIGTERM");
      await waitForExit([group], timeoutMs).catch(() => undefined);
    }
    if (processAlive(group)) {
      signalProcess(group, "SIGKILL");
      await waitForStopped([group], timeoutMs);
    }
  }
  // Let the runtime reap the leader as well as observing the group's live members.
  await waitForStopped([child.pid], timeoutMs);
  ownedGroups.delete(child);
}

/**
 * Record a child spawned with `detached: true` as owned until
 * {@link stopProcessGroup} has stopped it. Whatever is still owned is stopped
 * by {@link stopOwnedProcessGroups} (the Electron specs' worker fixture) and,
 * as a last resort, killed synchronously when this process exits.
 */
export function ownProcessGroup<T extends ChildProcess>(child: T): T {
  if (!child.pid) return child;
  ownedGroups.add(child);
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.on("exit", killOwnedProcessGroupsSync);
  }
  return child;
}

/** Process ids of the owned groups' leaders, in ownership order. */
export function ownedProcessGroupLeaders(): number[] {
  return [...ownedGroups].map((child) => child.pid!);
}

/**
 * SIGKILL every owned group. Synchronous because `exit` listeners cannot wait;
 * there is no graceful phase left at that point.
 */
export function killOwnedProcessGroupsSync(): void {
  for (const child of ownedGroups) {
    try {
      process.kill(-child.pid!, "SIGKILL");
    } catch {
      // Already gone: nothing left to stop.
    }
  }
  ownedGroups.clear();
}

/** Stop every owned group, attempting all of them and reporting each failure. */
export async function stopOwnedProcessGroups(timeoutMs = 5_000): Promise<void> {
  const errors: unknown[] = [];
  // Deleting the entry being visited (a stopped group) is safe during iteration.
  for (const child of ownedGroups) {
    try {
      await stopProcessGroup(child, timeoutMs);
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, "Owned process groups did not stop");
}

import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import type { ElectronApplication } from "playwright";
import {
  ownedProcessTimeout,
  processAlive,
  signalProcess,
  waitForExit,
  waitForStopped,
  withCleanup,
} from "../process-cleanup";

/** Snapshot exact owned descendants before quitting, while parent links still exist. */
export function electronProcessTree(
  app: Pick<ElectronApplication, "process">,
  platform: NodeJS.Platform = process.platform,
  enumerate: (
    command: string,
    args: string[],
    options: { encoding: "utf8"; timeout?: number },
  ) => Pick<SpawnSyncReturns<string>, "status" | "stdout"> = spawnSync,
): number[] {
  let root: number | undefined;
  try {
    root = app.process().pid;
  } catch {
    // Playwright disposes the handle once Electron has exited (a caller that
    // quit it first, as the service-preview spec's relaunch does): nothing to own.
    return [];
  }
  if (!root) return [];
  const rows = processTable(platform, enumerate);
  const started = new Map(rows.map(([pid, , start]) => [pid, start]));
  const pids = [root];
  for (let index = 0; index < pids.length; index++) {
    for (const [pid, parent, start] of rows) {
      if (parent !== pids[index] || !pid || pids.includes(pid)) continue;
      // Windows keeps a dead parent's id on its children, and reuses ids: a
      // process older than its parent belonged to an earlier owner of the id.
      const parentStart = started.get(parent);
      // Without both creation dates Windows cannot prove this parent link
      // belongs to the current owner of the PID. Never signal that subtree.
      if (platform === "win32" && (start === undefined || parentStart === undefined)) continue;
      if (start !== undefined && parentStart !== undefined && start < parentStart) continue;
      pids.push(pid);
    }
    if (pids.length > 512) throw new Error("Electron process tree exceeds cleanup bound");
  }
  return pids;
}

/** `[pid, ppid, start]` rows; the start time is only read on Windows. */
function processTable(
  platform: NodeJS.Platform,
  enumerate: NonNullable<Parameters<typeof electronProcessTree>[2]>,
): [number, number, number?][] {
  if (platform !== "win32") {
    const processes = enumerate("ps", ["-axo", "pid=,ppid="], {
      encoding: "utf8",
    });
    if (processes.status !== 0) throw new Error("Could not enumerate Electron descendants");
    return processes.stdout.split("\n").map((line) => {
      const [pid, parent] = line.trim().split(/\s+/).map(Number);
      return [pid!, parent!];
    });
  }
  // Git Bash's ps has no -o; read the parent links from WMI instead.
  const processes = enumerate(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      // The System Idle Process has no creation date.
      "$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'; " +
        "Get-CimInstance Win32_Process | ForEach-Object { " +
        "$start = if ($_.CreationDate) { $_.CreationDate.ToFileTimeUtc() } else { 0 }; " +
        '"$($_.ProcessId) $($_.ParentProcessId) $start" }',
    ],
    { encoding: "utf8", timeout: 30_000 },
  );
  if (processes.status !== 0) throw new Error("Could not enumerate Electron descendants");
  return processes.stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [pid, parent, start] = line.trim().split(/\s+/).map(Number);
      return [pid!, parent!, start && Number.isFinite(start) ? start : undefined];
    });
}

async function bounded(work: Promise<unknown>, timeoutMs: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([work, new Promise((resolve) => (timer = setTimeout(resolve, timeoutMs)))]);
  } finally {
    clearTimeout(timer);
  }
}

/** Failed graceful shutdown fails qualification, even when forced cleanup succeeds. */
export async function closeElectron(
  app: Pick<ElectronApplication, "evaluate" | "close">,
  owned: number[],
  timeoutMs = 30_000,
): Promise<void> {
  const grace = Math.min(5_000, timeoutMs);
  let forcedCleanup: Promise<void> | undefined;
  await withCleanup(async () => {
    // Quitting can disconnect evaluate before its response is delivered.
    await bounded(
      app.evaluate(({ app: electronApp }) => electronApp.quit()).catch(() => undefined),
      grace,
    );
    if (!(await waitForExit(owned, timeoutMs))) {
      const timeout = ownedProcessTimeout(owned);
      forcedCleanup = forceStopElectron(owned, grace);
      // withCleanup observes this result after the graceful timeout is reported.
      void forcedCleanup.catch(() => undefined);
      throw await timeout;
    }
  }, [
    () => forcedCleanup ?? forceStopElectron(owned, grace),
    // Playwright may have already lost the connection after app.quit().
    () =>
      bounded(
        app.close().catch(() => undefined),
        Math.min(10_000, timeoutMs),
      ),
  ]);
}

async function forceStopElectron(owned: number[], grace: number): Promise<void> {
  // `owned[0]` is Electron's top process. While it runs, SIGTERM goes to it
  // alone: killing its GPU process and zygote under a live browser makes
  // it die on `LOG(FATAL) "GPU process isn't usable"` with a core dump (see
  // `stopProcessGroup`). Its helpers get SIGTERM only once it has gone.
  const [root] = owned;
  if (root !== undefined && processAlive(root)) {
    signalProcess(root, "SIGTERM");
    await waitForExit([root], grace).catch(() => undefined);
  }
  const remaining = owned.filter(processAlive);
  if (root === undefined || !processAlive(root)) {
    for (const pid of remaining) signalProcess(pid, "SIGTERM");
    await waitForExit(remaining, grace).catch(() => undefined);
  }
  for (const pid of remaining.filter(processAlive)) signalProcess(pid, "SIGKILL");
  await waitForStopped(remaining, grace);
}

/** How long Electron's descendants may take to follow its browser process out after `close()`. */
const CLOSED_HELPER_EXIT_GRACE_MS = 2_000;

/**
 * Close Playwright's Electron handle, waiting at most `timeoutMs`.
 *
 * `ElectronApplication.close()` can hang (a wedged quit, a lost connection),
 * and an unbounded wait in a cleanup path holds everything after it, such as
 * stopping the spec's Vite group. When `close()` does not finish in time, or
 * returns with Electron still running, the Electron process tree is killed.
 */
export async function closeElectronWithin(
  app: Pick<ElectronApplication, "close" | "process"> | null | undefined,
  timeoutMs = 20_000,
): Promise<"closed" | "killed"> {
  if (!app) return "closed";
  // Preserve ownership while parent links and the Playwright handle still exist.
  const owned = electronProcessTree(app);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settled = await Promise.race([
    // A rejected close is settled too; whether Electron still runs is checked below.
    app.close().then(
      () => true,
      () => true,
    ),
    new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), timeoutMs))),
  ]).finally(() => clearTimeout(timer));
  if (!owned.length && !settled) {
    throw new Error("Electron did not close and exposes no process to stop");
  }
  // `close()` resolves when the browser process exits; its helpers (zygote,
  // GPU, utility, a child backend) notice and leave a moment later. Checking
  // them at once counted a clean code-0 exit on Linux CI as "killed". Give
  // them a bounded grace, only after a settled close; a timed-out close is
  // still killed at once, and a descendant that outlives the grace still is.
  if (settled) {
    await waitForExit(owned, CLOSED_HELPER_EXIT_GRACE_MS).catch(() => undefined);
  }
  if (!owned.some(processAlive)) return "closed";
  for (const pid of owned.filter(processAlive)) signalProcess(pid, "SIGKILL");
  await waitForStopped(owned, 5_000);
  return "killed";
}

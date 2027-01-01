import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import type { IntervalTimers } from "@orkestrator/protocol/timers";
import type { RuntimeStatusManifest } from "../../electron/runtime-profile.js";
import { processIdentity, processMatches, processStartTime } from "./profile-io.js";

/**
 * What ends an agent-test profile when nobody is left to stop it.
 *
 * A launcher stops its own Electron, backend and Vite, but only when it is
 * asked to. Deleting an environment can kill the runner that would ask, delete
 * the checkout that `mise run dev:stop` runs from, or kill the launcher itself.
 * So the launcher watches its runner and its checkout (`watchProfileOwnership`),
 * and a guardian process watches the launcher (`profile-guardian.ts`). The
 * guardian stops what the status file names, so a child runs nothing until it
 * is recorded there (`spawnUntilRecorded`).
 */

/** The process a launcher belongs to; set by the isolated runner for the launchers it starts. */
export const AGENT_TEST_OWNER_ENV = "ORKESTRATOR_AGENT_TEST_OWNER";

export interface ProfileOwner {
  pid: number;
  startTime: number;
  /** The exact Linux identity; see `processMatches`. */
  identity?: string;
}

/** This process, or `pid`, as an owner record. */
export function profileOwner(pid = process.pid): ProfileOwner {
  const identity = processIdentity(pid);
  return {
    pid,
    startTime: processStartTime(pid) ?? Date.now(),
    ...(identity ? { identity } : {}),
  };
}

/** The owner in {@link AGENT_TEST_OWNER_ENV}, or null for none or one that cannot be read. */
export function parseProfileOwner(value: string | undefined): ProfileOwner | null {
  if (!value) return null;
  try {
    const { pid, startTime, identity } = JSON.parse(value) as Partial<ProfileOwner>;
    if (!Number.isSafeInteger(pid) || pid! <= 1 || typeof startTime !== "number") return null;
    return { pid: pid!, startTime, ...(typeof identity === "string" ? { identity } : {}) };
  } catch {
    return null;
  }
}

/** What a checkout has in its root; either one shows that it is still there. */
const CHECKOUT_MARKERS = [".git", "mise.toml"];
/** Where every agent-test suite writes, and so what one that outlives its checkout creates again. */
const SUITE_OUTPUT = path.join("output", "agent-testing");

/**
 * Whether the checkout is gone: the one rule for stopping a profile and for
 * removing its data. It is gone when its folder does not exist, and also when
 * the folder has {@link SUITE_OUTPUT} but neither {@link CHECKOUT_MARKERS marker},
 * because a suite still writing its output creates the folder again. Anything
 * else is not proof: an unmounted disk can leave a folder that is empty or holds
 * a stray file, and a path that cannot be read may still have its checkout.
 */
export function checkoutIsGone(root: string): boolean {
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
  if (CHECKOUT_MARKERS.some((marker) => entries.includes(marker))) return false;
  return existsSync(path.join(root, SUITE_OUTPUT));
}

export const OWNERSHIP_POLL_MS = 2_000;
/** Checks that must fail in a row, so one unreadable answer never stops a run. */
const OWNERSHIP_MISSES = 2;

const runtimeIntervals: IntervalTimers = {
  setInterval: (callback, ms) => setInterval(callback, ms),
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
};

/**
 * Calls `onLost` once, with the reason, when the owner has exited or the
 * checkout is gone. Returns the function that stops watching.
 */
export function watchProfileOwnership(options: {
  owner: ProfileOwner | null;
  checkout: string;
  onLost: (reason: string) => void;
  intervalMs?: number;
  timers?: IntervalTimers;
}): () => void {
  const { owner, checkout, onLost, timers = runtimeIntervals } = options;
  let misses = 0;
  const timer = timers.setInterval(() => {
    const reason = checkoutIsGone(checkout)
      ? "The profile's checkout was deleted"
      : owner && !processMatches(owner.pid, owner.startTime, owner.identity)
        ? "The runner that started the profile has exited"
        : null;
    misses = reason ? misses + 1 : 0;
    if (!reason || misses < OWNERSHIP_MISSES) return;
    timers.clearInterval(timer);
    onLost(reason);
  }, options.intervalMs ?? OWNERSHIP_POLL_MS);
  return () => timers.clearInterval(timer);
}

/**
 * Runs `onStop` for every SIGINT and SIGTERM until disposed. The listeners stay
 * on: `mise run` forwards a signal that its whole group already received, so a
 * launcher gets each one twice, and with `process.once` the second one killed
 * it before it had stopped anything.
 */
export function onStopSignals(
  onStop: (signal: "SIGINT" | "SIGTERM") => void,
  target: Pick<NodeJS.Process, "on" | "off"> = process,
): () => void {
  const interrupt = () => onStop("SIGINT");
  const terminate = () => onStop("SIGTERM");
  target.on("SIGINT", interrupt);
  target.on("SIGTERM", terminate);
  return () => {
    target.off("SIGINT", interrupt);
    target.off("SIGTERM", terminate);
  };
}

/**
 * Whether `status` was written by this launcher. Its start is compared exactly,
 * because both come from the launcher's one record of itself; without a Linux
 * identity (macOS) it is all that tells a later launcher with the same PID apart.
 */
export function isLaunchersStatus(
  { pids, processStartTimes }: Pick<RuntimeStatusManifest, "pids" | "processStartTimes">,
  launcher: ProfileOwner,
): boolean {
  return (
    pids.launcher === launcher.pid &&
    processStartTimes.launcher === launcher.startTime &&
    processStartTimes.linuxIdentities?.launcher === launcher.identity
  );
}

/** Waits for one line, then becomes the command; exits if the pipe closes without one. */
const START_GATE = 'read -r _ || exit 1; exec "$@" </dev/null';

/**
 * `spawn` for a child the guardian must know: the command starts only once
 * {@link startRecorded} is called, after the child is in the status file. The
 * PID and start time are already the command's own, as the shell becomes it. A
 * launcher killed before that closes the pipe, and the child exits by itself.
 */
export const spawnUntilRecorded = ((
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => {
  const child = spawn("/bin/sh", ["-c", START_GATE, "start-gate", command, ...args], {
    ...options,
    stdio: ["pipe", "pipe", "pipe"],
  });
  // The child can be stopped before it is let through.
  child.stdin?.on("error", () => undefined);
  return child;
}) as unknown as typeof spawn;

/** Lets a child of {@link spawnUntilRecorded} run; does nothing for one that already does. */
export function startRecorded(child: ChildProcess): void {
  child.stdin?.end("recorded\n");
}

/**
 * Starts the process that stops this profile if its launcher dies without doing
 * so. It holds the read end of a pipe whose write end only this launcher has,
 * so it learns of the launcher's end however that comes. Returns its dismissal,
 * after which it still stops a child that outlived the launcher's own stop.
 */
export function startProfileGuardian(statusPath: string, launcher: ProfileOwner): () => void {
  const guardian = spawn(
    process.execPath,
    [path.join(import.meta.dir, "profile-guardian.ts"), statusPath, JSON.stringify(launcher)],
    // Its own group and no checkout as working directory: what removes either must not end it.
    { cwd: path.dirname(statusPath), detached: true, stdio: ["pipe", "ignore", "ignore"] },
  );
  guardian.on("error", (error) =>
    console.warn(`Could not start the profile's guardian: ${error.message}`),
  );
  guardian.stdin?.on("error", () => undefined);
  guardian.unref();
  return () => guardian.stdin?.end();
}

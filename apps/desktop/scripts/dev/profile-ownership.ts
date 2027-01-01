import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { processIdentity, processMatches, processStartTime } from "./profile-io.js";

/**
 * What ends an agent-test profile when nobody is left to stop it.
 *
 * A launcher stops its own Electron, backend and Vite, but only when it is
 * asked to. Deleting an environment can kill the runner that would ask, delete
 * the checkout that `mise run dev:stop` runs from, or kill the launcher itself.
 * So the launcher watches its runner and its checkout (`watchProfileOwnership`),
 * and a guardian process watches the launcher (`profile-guardian.ts`).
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

/**
 * Whether the checkout is gone. Asks for a file every checkout has and not for
 * the folder: a process still writing its output can create the folder again.
 */
export function checkoutIsGone(root: string): boolean {
  return !existsSync(path.join(root, "mise.toml"));
}

export const OWNERSHIP_POLL_MS = 2_000;
/** Checks that must fail in a row, so one unreadable answer never stops a run. */
const OWNERSHIP_MISSES = 2;

/**
 * Calls `onLost` once, with the reason, when the owner has exited or the
 * checkout is gone. Returns the function that stops watching.
 */
export function watchProfileOwnership(options: {
  owner: ProfileOwner | null;
  checkout: string;
  onLost: (reason: string) => void;
  intervalMs?: number;
}): () => void {
  const { owner, checkout, onLost } = options;
  let misses = 0;
  const timer = setInterval(() => {
    const reason = checkoutIsGone(checkout)
      ? "The profile's checkout was deleted"
      : owner && !processMatches(owner.pid, owner.startTime, owner.identity)
        ? "The runner that started the profile has exited"
        : null;
    misses = reason ? misses + 1 : 0;
    if (!reason || misses < OWNERSHIP_MISSES) return;
    clearInterval(timer);
    onLost(reason);
  }, options.intervalMs ?? OWNERSHIP_POLL_MS);
  return () => clearInterval(timer);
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
 * Starts the process that stops this profile if its launcher dies without doing
 * so. It holds the read end of a pipe whose write end only this launcher has,
 * so it learns of the launcher's end however that comes. Returns its dismissal.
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

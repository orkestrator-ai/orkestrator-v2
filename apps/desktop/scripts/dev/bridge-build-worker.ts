import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

import { createBoundedLogWriter } from "./bounded-log.js";
import { prepareProfileBridgeBuilds, runTurbo } from "./bridge-builds.js";
import { ownerAbortSignal } from "./owner-supervisor.js";

function buildGroupIsIdle(): boolean {
  const processes = spawnSync("ps", ["-axo", "pid=,pgid=,stat="], {
    encoding: "utf8",
    timeout: 5_000,
  });
  if (processes.status !== 0) return false;
  return !processes.stdout.split("\n").some((line) => {
    const [pid, group, state] = line.trim().split(/\s+/);
    // ps runs in this group as well. Zombies have already stopped writing.
    return (
      Number(group) === process.pid &&
      Number(pid) !== process.pid &&
      Number(pid) !== processes.pid &&
      !state?.startsWith("Z")
    );
  });
}

const [repositoryRoot, statusPath, logPath] = process.argv.slice(2);
const owner = ownerAbortSignal();
try {
  if (!repositoryRoot || !statusPath || !logPath) {
    throw new Error("Bridge build supervisor requires a checkout, status path and log path");
  }
  const checkGroup = process.platform !== "win32";
  if (checkGroup && !buildGroupIsIdle()) {
    throw new Error("Could not verify the bridge build supervisor's process group");
  }
  await prepareProfileBridgeBuilds({
    repositoryRoot,
    statusPath,
    logPath,
    run: runTurbo,
    lock: { signal: owner.signal },
    writeLog: async (output) => {
      // The detached supervisor outlives its launcher. Turbo normally waits
      // for its tasks, but a failed command can leave a writer in the group.
      // Keep holding the lock until those processes exit, even on owner abort.
      while (checkGroup && !buildGroupIsIdle()) await delay(250);
      owner.signal.throwIfAborted();
      await createBoundedLogWriter(logPath).write(output);
    },
  });
} catch (error) {
  if (!owner.signal.aborted) console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  owner.release();
}

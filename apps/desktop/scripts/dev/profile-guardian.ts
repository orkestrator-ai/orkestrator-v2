import { installFatalRejectionGuard } from "@orkestrator/protocol/fatal-rejections";
import { stoppedRuntimeStatusIfUnchanged, stopTrackedRuntimeProcesses } from "./lifecycle.js";
import { atomicWriteJson, readStatus } from "./profile-io.js";
import { isLaunchersStatus, parseProfileOwner } from "./profile-ownership.js";

/**
 * Started by a profile's launcher (`startProfileGuardian`). Waits for the
 * launcher to end, then stops whatever of the profile still runs. Everything it
 * needs is loaded before it waits, because the checkout may be gone by then.
 *
 * Arguments: the profile's status file and the launcher's owner record.
 */
installFatalRejectionGuard({ label: "[profile-guardian]" });

// Whoever stops the launcher may signal this process too. It has to outlast the
// launcher, and ends by itself right after it.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => undefined);

const [statusPath, record] = process.argv.slice(2);
const launcher = parseProfileOwner(record);
if (!statusPath || !launcher)
  throw new Error("Usage: profile-guardian.ts <status file> <launcher>");

for await (const _ of Bun.stdin.stream()) {
  // The launcher writes nothing; the pipe closing is the message.
}

const status = await readStatus(statusPath);
// A profile started again since then has its own launcher and guardian.
if (status && isLaunchersStatus(status, launcher)) {
  // Never the launcher: it is dead, or it dismissed this process and is exiting
  // with its own code, which a signal would replace.
  const { launcher: _launcher, ...pids } = status.pids;
  const survivors = await stopTrackedRuntimeProcesses({ ...status, pids });
  const stopped = stoppedRuntimeStatusIfUnchanged(status, await readStatus(statusPath));
  if (
    stopped &&
    survivors.length === 0 &&
    status.status !== "stopped" &&
    status.status !== "failed"
  )
    await atomicWriteJson(statusPath, {
      ...stopped,
      status: "failed",
      error: "The profile's launcher ended without stopping it",
    });
}
process.exit(0);

import type { HostUpdateJob } from "@orkestrator/protocol/host-maintenance";
import { summarizeUpdateError } from "./host-update-errors";

// Apart from the Settings panel so the window's update banner can describe a
// job without loading the panel with the shell (plan item 2003).

/**
 * One line about a host update job. `host` names the machine being updated
 * ("mini"); without it the text says "the host", for places where the
 * machine is already clear from the surrounding row or page.
 */
export function describeHostUpdateJob(
  job: HostUpdateJob,
  secondsLeft: number | null,
  host?: string,
): string {
  const target = job.targetVersion ?? job.requestedVersion ?? "the newest release";
  const on = host ?? "the host";
  const On = host ?? "The host";
  const byHelper = job.helper ? describeHelperUpdateJob(job, secondsLeft, host) : null;
  if (byHelper) return byHelper;
  switch (job.state) {
    case "requested":
      return `Starting the update to ${target}…`;
    case "downloading":
      return `Downloading ${target}${job.progressPercent !== null ? ` (${job.progressPercent}%)` : ""}…`;
    case "waiting-for-idle":
      return `${target} is ready. Waiting until nothing is running on ${on}${
        job.idleDeadline
          ? ` (at most until ${new Date(job.idleDeadline).toLocaleTimeString()})`
          : ""
      }.`;
    case "awaiting-restart":
      return secondsLeft !== null && secondsLeft > 0
        ? `${target} is ready. ${On} restarts in ${secondsLeft} s unless someone there postpones it.`
        : `${target} is ready. ${On} is restarting…`;
    case "restarting":
      return `Restarting ${on} to install ${target}. This page reconnects when it is back.`;
    case "succeeded":
      return `Updated from ${job.fromVersion} to ${job.targetVersion ?? target}.`;
    case "postponed":
      return `Postponed on ${on}. ${target} installs the next time Orkestrator quits there.`;
    case "cancelled":
      return "The update was canceled.";
    case "failed":
      return `The update failed: ${job.error ? summarizeUpdateError(job.error) : "unknown error"}`;
  }
}

/** Where an update by a worker's update helper differs. It replaces the container too. */
function describeHelperUpdateJob(
  job: HostUpdateJob,
  secondsLeft: number | null,
  host?: string,
): string | null {
  switch (job.state) {
    case "downloading":
      return "The update helper is downloading and checking the new worker…";
    case "awaiting-restart":
      return secondsLeft !== null && secondsLeft > 0
        ? `${job.targetVersion} is ready. The worker is replaced in ${secondsLeft} s.`
        : null;
    case "restarting":
      return `Replacing the worker on ${host ?? "the host"} to install ${job.targetVersion}. This page reconnects when it is back.`;
    case "succeeded": {
      const container = job.containerVersion ?? job.targetVersion;
      let done = `Updated the container, backend and ork-worker command from ${job.fromVersion} to ${job.targetVersion}.`;
      if (container !== job.targetVersion) {
        done = `Updated the worker container and ork-worker command to ${container}. The backend is on ${job.targetVersion}.`;
      } else if (job.targetVersion === job.fromVersion) {
        done = `Updated the worker container to ${container}.`;
      }
      return job.note ? `${done} ${job.note}` : done;
    }
    default:
      return null;
  }
}

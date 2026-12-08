import { toast } from "sonner";

/**
 * Why a container action cannot run yet. `pending` is Docker's first answer
 * still out (UI-performance item 2002, LA-1): the window no longer waits
 * behind an overlay for it, so every action that needs the daemon refuses
 * with this "not yet" notice, as it refuses with `unavailable` once Docker is
 * known to be down.
 */
export type DockerNotReadyState = "pending" | "unavailable";

/** The daemon state an action sees: `true`, `false`, or `null` (not known yet). */
export function dockerNotReadyState(available: boolean | null): DockerNotReadyState | null {
  if (available === true) return null;
  return available === null ? "pending" : "unavailable";
}

/** The same, from the window's Docker context (`available`, `ready`). */
export function dockerContextNotReadyState(
  available: boolean,
  ready: boolean,
): DockerNotReadyState | null {
  if (available) return null;
  return ready ? "unavailable" : "pending";
}

export const DOCKER_PENDING_TITLE = "Docker is still being checked";

/**
 * Shows the refusal. `unavailableDescription` is the action's own advice for
 * a daemon that is down; a pending answer gets one shared line.
 */
export function warnDockerNotReady(
  state: DockerNotReadyState,
  unavailableDescription: string,
): void {
  if (state === "pending") {
    toast.warning(DOCKER_PENDING_TITLE, {
      description: "Try again in a moment, once Docker has answered.",
    });
    return;
  }
  toast.warning("Docker is not running", { description: unavailableDescription });
}

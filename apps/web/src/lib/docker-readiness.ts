import { toast } from "sonner";

export type DockerNotReadyState = "pending" | "unavailable" | "check-failed";

export function dockerNotReadyState(
  available: boolean | null,
  checkFailed = false,
): DockerNotReadyState | null {
  if (available === true) return null;
  if (available === false) return "unavailable";
  return checkFailed ? "check-failed" : "pending";
}

export function dockerContextNotReadyState(
  available: boolean,
  ready: boolean,
  checkFailed = false,
): DockerNotReadyState | null {
  return dockerNotReadyState(available ? true : ready && !checkFailed ? false : null, checkFailed);
}

export const DOCKER_PENDING_TITLE = "Docker is still being checked";
export const DOCKER_CHECK_FAILED_TITLE = "Could not check Docker availability";

export function dockerReadinessHint(state: DockerNotReadyState | null, unavailable: string) {
  if (state === "pending") return DOCKER_PENDING_TITLE;
  if (state === "check-failed") return DOCKER_CHECK_FAILED_TITLE;
  return state === "unavailable" ? unavailable : undefined;
}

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
  if (state === "check-failed") {
    toast.warning(DOCKER_CHECK_FAILED_TITLE, {
      description: "Check Docker again, then retry this action.",
    });
    return;
  }
  toast.warning("Docker is not running", { description: unavailableDescription });
}

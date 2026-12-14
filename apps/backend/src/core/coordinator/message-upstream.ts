/**
 * Typed main messages own the full check and fast-forward at dispatch.
 * Older clients still use check_coordinator_upstream_merge for the offer.
 * Only a fetch may outlive the wait. Both paths can merge local refs when
 * the remote is slow or unavailable.
 */
import {
  decideUpstreamMergeOffer,
  type CoordinatorUpstreamMergeCheck,
} from "@orkestrator/protocol/coordinator-upstream-merge";
import type { CoordinatorWorkspace, ProjectGitStatus } from "@orkestrator/protocol/coordinator";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import type { ProjectGitService } from "../project-git-service.js";

const log = createLogger("coordinator");

/**
 * How long the check waits for the fetch. Below the legacy panel's five-second
 * bound, so a fast-forward to the fetched upstream still answers in time.
 */
export const COORDINATOR_MESSAGE_FETCH_TIMEOUT_MS = 3_000;

export type CoordinatorMessageGit = Pick<
  ProjectGitService,
  "isCheckoutBusy" | "fetch" | "fastForwardToFetchedUpstream"
>;

/** Whether a fetch result reflects the remote, rather than a failed or stale read. */
export function fetchedFromRemote(status: ProjectGitStatus | null): status is ProjectGitStatus {
  return Boolean(
    status && status.remoteState !== "stale" && status.lastError?.operation !== "fetch",
  );
}

export async function checkUpstreamBeforeMessage(
  git: CoordinatorMessageGit,
  projectId: string,
  options: {
    timeoutMs?: number;
    now?: () => number;
    onFetch?: (fetch: NonNullable<CoordinatorWorkspace["lastMessageSync"]>["fetch"]) => void;
  } = {},
): Promise<CoordinatorUpstreamMergeCheck> {
  const now = options.now ?? Date.now;
  const started = now();
  let fetch: "skipped" | "fetched" | "failed" | "timed-out" = "skipped";
  const answer = (check: CoordinatorUpstreamMergeCheck) => {
    options.onFetch?.(fetch);
    log.info("checkout.message-check", {
      projectId,
      outcome: check.offer ? "offer" : check.reason,
      fetch,
      durationMs: now() - started,
    });
    return check;
  };
  // The backend refuses to change the checkout under a running turn, so there
  // is nothing to offer; and no fetch is started for it either.
  if (await git.isCheckoutBusy(projectId)) {
    return answer({ offer: false, reason: "turn-running", status: null });
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pending = git.fetch(projectId).catch(() => null);
  const fetched = await Promise.race([
    pending,
    new Promise<"timed-out">((resolve) => {
      timer = setTimeout(
        () => resolve("timed-out"),
        options.timeoutMs ?? COORDINATOR_MESSAGE_FETCH_TIMEOUT_MS,
      );
    }),
  ]).finally(() => clearTimeout(timer));
  if (fetched !== "timed-out" && fetchedFromRemote(fetched)) {
    fetch = "fetched";
    return answer(decideUpstreamMergeOffer(fetched));
  }
  fetch = fetched === "timed-out" ? "timed-out" : "failed";
  try {
    const local = await git.fastForwardToFetchedUpstream(projectId);
    if (local.outcome === "busy") {
      return answer({ offer: false, reason: "turn-running", status: null });
    }
    if (local.outcome === "fast-forwarded") {
      return answer({ offer: false, reason: "fast-forwarded", status: local.status });
    }
    return answer({ offer: false, reason: local.outcome, status: local.status });
  } catch (error) {
    log.warn("checkout.message-check-failed", { projectId, error: formatLogError(error) });
    return answer({
      offer: false,
      reason: "no-status",
      status: fetched === "timed-out" ? null : fetched,
    });
  }
}

/** The fetch may outlive the wait. Only this continuation may move HEAD,
 * under the service's turn fence, using the exact fetched commit. */
export async function syncBeforeCoordinatorMessage(
  git: CoordinatorMessageGit,
  projectId: string,
  timeoutMs?: number,
): Promise<NonNullable<CoordinatorWorkspace["lastMessageSync"]>> {
  const result: NonNullable<CoordinatorWorkspace["lastMessageSync"]> = {
    outcome: "failed",
    fetch: "skipped",
    checkedAt: new Date().toISOString(),
  };
  try {
    const check = await checkUpstreamBeforeMessage(git, projectId, {
      timeoutMs,
      onFetch: (fetch) => {
        result.fetch = fetch;
      },
    });
    if (check.offer) {
      const local = await git.fastForwardToFetchedUpstream(projectId);
      result.outcome = local.outcome === "busy" ? "turn-running" : local.outcome;
    } else result.outcome = check.reason;
  } catch (error) {
    log.warn("checkout.message-check-failed", { projectId, error: formatLogError(error) });
  }
  return result;
}

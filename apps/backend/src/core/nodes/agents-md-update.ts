/**
 * Carries out an approved `update-agents-md` request from the node that holds
 * it: open the pull request on the node that owns the project copy, then merge
 * it when the user approved that too.
 *
 * Both steps can run again. The pull request is stored on the request before
 * the first merge attempt, so a restart, a lost connection or checks that
 * still run continue with that pull request and never open a second one. The
 * request stays approved meanwhile, and the coordinator hears once, at the end.
 */
import { incompatibility } from "@orkestrator/protocol/contract/errors";
import type { AgentsMdMergeResult } from "../agents-md-merge.js";
import { agentsMdBranchName, agentsMdRequestKey, type AgentsMdPrResult } from "../agents-md-pr.js";
import {
  AGENTS_MD_NOT_MERGED,
  type ApprovedPullRequest,
  type NodeActionApproval,
  type NodeActionExecutor,
  type NodeActionExecutorHooks,
  type NodeActionRequest,
} from "./node-action-requests.js";
import { NodeUnavailableError } from "./node-link.js";

/** How long an approved merge waits for GitHub's checks before it gives up. */
export const AGENTS_MD_CHECKS_WAIT_MS = 24 * 60 * 60_000;
/** How long it keeps asking while GitHub or the project copy gives no answer. */
export const AGENTS_MD_UNANSWERED_WAIT_MS = 60 * 60_000;
/** Asked at every pass of the recovery timer this long after opening, then less often. */
const EAGER_MS = 10 * 60_000;
const RETRY_MS = 2 * 60_000;

/** `code` of a finished request's result, which clients and the mail read. */
export const AGENTS_MD_MERGED = "pr-merged";
/** Somebody closed it, so nothing was saved and nothing is left to merge. */
export const AGENTS_MD_CLOSED = "pr-closed";
/** Somebody merged it with something other than the approved change. */
export const AGENTS_MD_MERGED_OTHER = "pr-merged-other";

type Outcome = Awaited<ReturnType<NodeActionExecutor>>;

export interface AgentsMdUpdateDependencies {
  /** Runs an idempotent command on the node that owns the project copy. */
  onTargetNode<T>(
    nodeId: string,
    command: string,
    args: Record<string, unknown>,
    requestKey: string,
    previousRequestKey?: string,
  ): Promise<{ outcome: "ok"; result: T } | { outcome: "unknown" }>;
  now?: () => number;
}

export async function executeAgentsMdUpdate(
  request: NodeActionRequest,
  approval: NodeActionApproval,
  hooks: Pick<NodeActionExecutorHooks, "pullRequest">,
  deps: AgentsMdUpdateDependencies,
): Promise<Outcome> {
  const [target] = request.targets;
  if (!target?.projectId || request.targets.length !== 1 || !request.agentsMd)
    throw new Error("The request names one project.");
  const { nodeId, nodeName, projectId } = target;
  const merge = approval.merge === true;
  const changes = approval.changes ?? request.agentsMd.changes;
  const key = agentsMdRequestKey(request.requestId);
  const now = deps.now ?? Date.now;
  let pullRequest = request.pullRequest;

  if (!pullRequest) {
    const opened = await deps.onTargetNode<AgentsMdPrResult>(
      nodeId,
      "open_project_agents_md_pr",
      {
        projectId,
        requestKey: key,
        changes,
        reason: request.reason ?? "Approved in Orkestrator",
        nodeName,
        ...(merge ? { merge } : {}),
      },
      `agents-md:${key}`,
      `agents-md:${request.requestId}`,
    );
    if (opened.outcome === "unknown") {
      // The next pass finds what this one left, so nothing has to be checked by hand.
      if (merge) throw new NodeUnavailableError(`${nodeName} did not answer.`);
      return {
        code: "outcome-unknown",
        message: `The connection to ${nodeName} was lost while it opened the pull request. Check GitHub for branch ${agentsMdBranchName(key)} before proposing again.`,
        outcomeUnknown: true,
      };
    }
    const pr = opened.result;
    if (pr.status === "unchanged")
      return {
        code: "unchanged",
        message: `AGENTS.md on ${pr.baseBranch} already has these entries; no pull request was needed.`,
      };
    if (!merge || !pr.url)
      return {
        code: pr.status === "existing" ? "pr-existing" : "pr-opened",
        message: `${pr.status === "existing" ? "The pull request was already open" : "Opened a pull request"} for the ## Orkestrator section of AGENTS.md: ${pr.url}. It was not merged: the approval covers opening it only.`,
        ...(pr.url ? { url: pr.url } : {}),
      };
    pullRequest = {
      url: pr.url,
      ...(pr.headSha ? { headSha: pr.headSha } : {}),
      baseBranch: pr.baseBranch,
      openedAt: new Date(now()).toISOString(),
    };
    await hooks.pullRequest(pullRequest);
  }

  const answer = await attemptMerge(
    deps,
    { nodeId, nodeName, projectId, key, changes },
    pullRequest,
  );
  if (answer.status === "merged") return mergedOutcome(pullRequest.url);
  if (answer.status === "refused")
    return notMerged(pullRequest.url, answer.reason, answer.pullRequest);

  const unanswered = answer.waitingFor !== "checks";
  const { unansweredSince: _answered, ...known } = pullRequest;
  const next: ApprovedPullRequest = {
    ...known,
    ...((pullRequest.headSha ?? answer.headSha)
      ? { headSha: pullRequest.headSha ?? answer.headSha }
      : {}),
    ...(unanswered
      ? { unansweredSince: pullRequest.unansweredSince ?? new Date(now()).toISOString() }
      : {}),
  };
  if (next.headSha !== pullRequest.headSha || next.unansweredSince !== pullRequest.unansweredSince)
    await hooks.pullRequest(next);
  const age = now() - Date.parse(next.openedAt);
  if (
    next.unansweredSince
      ? now() - Date.parse(next.unansweredSince) >= AGENTS_MD_UNANSWERED_WAIT_MS
      : age >= AGENTS_MD_CHECKS_WAIT_MS
  )
    return notMerged(
      next.url,
      `${answer.reason ?? "GitHub gave no answer."} Orkestrator stopped waiting after ${unanswered ? "an hour" : "24 hours"}.`,
      unanswered ? undefined : "open",
    );
  return {
    code: "pr-waiting",
    message: `Opened the pull request for the ## Orkestrator section of AGENTS.md: ${next.url}. Not merged yet: ${answer.reason ?? "GitHub has not answered."} It merges by itself when it can.`,
    url: next.url,
    retryAfterMs: age < EAGER_MS ? 0 : RETRY_MS,
  };
}

async function attemptMerge(
  deps: AgentsMdUpdateDependencies,
  at: {
    nodeId: string;
    nodeName: string;
    projectId: string;
    key: string;
    changes: NonNullable<NodeActionApproval["changes"]>;
  },
  pullRequest: ApprovedPullRequest,
): Promise<AgentsMdMergeResult> {
  const command = "merge_project_agents_md_pr";
  try {
    const answered = await deps.onTargetNode<AgentsMdMergeResult>(
      at.nodeId,
      command,
      {
        projectId: at.projectId,
        requestKey: at.key,
        url: pullRequest.url,
        changes: at.changes,
        ...(pullRequest.headSha ? { headSha: pullRequest.headSha } : {}),
        ...(pullRequest.baseBranch ? { baseBranch: pullRequest.baseBranch } : {}),
      },
      `agents-md-merge:${at.key}`,
    );
    if (answered.outcome === "ok") return answered.result;
  } catch (error) {
    // Offline: the request stays approved and goes on when that node is back.
    if (error instanceof NodeUnavailableError) throw error;
    return {
      status: "refused",
      reason:
        incompatibility(error, command)?.code === "unknown-command"
          ? `${at.nodeName} runs an older Orkestrator that cannot merge it.`
          : error instanceof Error
            ? error.message
            : String(error),
    };
  }
  throw new NodeUnavailableError(`${at.nodeName} did not answer.`);
}

function mergedOutcome(url: string): Outcome {
  return {
    code: AGENTS_MD_MERGED,
    message: `The change to the ## Orkestrator section of AGENTS.md is merged: ${url}`,
    url,
  };
}

/** `state` is what GitHub said about the pull request; without it none is claimed. */
function notMerged(
  url: string,
  reason = "GitHub did not say why.",
  state?: AgentsMdMergeResult["pullRequest"],
): Outcome {
  const [code, became] =
    state === "closed"
      ? [AGENTS_MD_CLOSED, "was closed, so nothing was saved"]
      : state === "merged"
        ? [AGENTS_MD_MERGED_OTHER, "was merged, but not as you approved it"]
        : [AGENTS_MD_NOT_MERGED, state === "open" ? "is open, not merged" : "was not merged"];
  return {
    code,
    message:
      `The pull request for the ## Orkestrator section of AGENTS.md ${became}: ${url}. ${reason}`.slice(
        0,
        1_000,
      ),
    url,
  };
}

/** What the requesting coordinator does next, for the mail that ends its wait. */
export function agentsMdFollowUp(request: NodeActionRequest): string {
  if (request.state === "rejected")
    return " Do not propose these AGENTS.md entries again in this conversation unless the user asks.";
  if (request.state !== "executed") return "";
  switch (request.result?.code) {
    case AGENTS_MD_MERGED:
      return " Nothing is left to do: do not merge it or ask the user to.";
    case AGENTS_MD_NOT_MERGED:
      return " Tell the user the reason once, with the link. Do not promise to merge it: only under Autonomous merge may you, with github_write kind merge, once the reason is gone and while it still holds exactly the approved commit. Otherwise the user merges it.";
    case AGENTS_MD_CLOSED:
      return " Tell the user once, with the link, that the change was not saved. Do not reopen or merge it, and propose these entries again only if the user asks.";
    case AGENTS_MD_MERGED_OTHER:
      return " Do not say the decision was saved. Tell the user once, with the link and the reason, and read AGENTS.md on the base branch for what it says now. Propose these entries again only if the user asks.";
    case "pr-opened":
    case "pr-existing":
      return " Do not merge it on your own, under Autonomous merge either: the user merges it, or asks you to directly.";
    default:
      return "";
  }
}

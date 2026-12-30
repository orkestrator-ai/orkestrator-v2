/**
 * How a user's merge request stands after their message: it waits while
 * Orkestrator tests first, follows Orkestrator's own update of the branch, and
 * ends when somebody else changed the pull request. Nothing here creates one;
 * only an admitted user turn does (`merge-request.ts`).
 */
import type { CoordinatorMergeRequest } from "@orkestrator/protocol/coordinator";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import { parseRelayedPrPipelineResult } from "@orkestrator/protocol/pr-merge-readiness";
import type { CommandContext } from "../commands/index.js";
import { sameMergeUrl, standingMergeRequests } from "../merge-requests.js";
import type { StorageService } from "../storage/index.js";
import { actionHash, type CoordinatorCaller } from "./action-scope.js";
import { prKeyTag } from "./pr-status.js";

const log = createLogger("coordinator");

/** Changes one standing request, or ends it with null. False when it no longer stands. */
async function changeMergeRequest(
  storage: Pick<StorageService, "coordinators">,
  caller: CoordinatorCaller,
  url: string,
  change: (request: CoordinatorMergeRequest) => CoordinatorMergeRequest | null,
): Promise<boolean> {
  let found = false;
  await storage.coordinators.mutateCoordinatorWorkspace(caller.projectId, (workspace) => {
    if (workspace?.id !== caller.coordinatorId) return workspace;
    const conversations = workspace.conversations.map((conversation) => {
      if (conversation.id !== caller.conversationId) return conversation;
      const requestedMerges = standingMergeRequests(conversation, Date.now()).flatMap((item) => {
        if (!sameMergeUrl(item.url, url)) return [item];
        found = true;
        return change(item) ?? [];
      });
      return { ...conversation, requestedMerges };
    });
    return found ? { ...workspace, conversations } : workspace;
  });
  return found;
}

/** Ends the user's request for one pull request. True when there was one. */
export async function dropMergeRequest(
  storage: Pick<StorageService, "coordinators">,
  caller: CoordinatorCaller,
  url: string,
): Promise<boolean> {
  const dropped = await changeMergeRequest(storage, caller, url, () => null);
  if (dropped) log.info("pr.merge-request-ended", { ...caller });
  return dropped;
}

/** Where the environment of the pull request is, as far as this machine knows. */
export interface MergeRequestPlace {
  environmentId: string;
  nodeId?: string;
}

/**
 * Keeps the request while Orkestrator tests first, and makes sure the
 * coordinator is woken afterwards. False when the user's request ended meanwhile.
 */
export async function keepMergeRequest(
  context: CommandContext,
  caller: CoordinatorCaller,
  url: string,
  { environmentId, nodeId }: MergeRequestPlace,
): Promise<boolean> {
  let requestedAt = "";
  const kept = await changeMergeRequest(context.storage, caller, url, (request) => {
    ({ requestedAt } = request);
    return { ...request, waiting: true };
  });
  if (!kept) return false;
  try {
    await context.storage.coordinators.followCoordinatorPullRequest({
      ...caller,
      environmentId,
      ...(nodeId ? { nodeId } : {}),
      prUrl: url,
      requestId: `merge-wait:${actionHash({ url, requestedAt })}`,
      source: "create-pr",
      // The coordinator knows that it is open.
      seedNoticeKey: `open:${prKeyTag(url)}`,
    });
    context.coordinators?.statusWakes.notePullRequestFollowed(environmentId, nodeId);
  } catch (error) {
    log.warn("pr.merge-wait-unfollowed", { error: formatLogError(error) });
  }
  return true;
}

/** Whether Orkestrator itself moved the pull request from one commit to the other. */
async function ownUpdate(
  context: CommandContext,
  caller: CoordinatorCaller,
  url: string,
  from: string,
  to: string,
): Promise<boolean | "unknown"> {
  const local = (await context.storage.loadEnvironments()).find(
    (environment) =>
      environment.projectId === caller.projectId && sameMergeUrl(environment.prUrl, url),
  );
  if (local) {
    const check = context.storage.mergeChecks.getMergeCheck(local.id);
    return (
      !!check &&
      sameMergeUrl(check.prUrl, url) &&
      ((check.mergedFrom === from && check.headSha === to) ||
        (check.headSha === from && check.createdMerge === to))
    );
  }
  const follow = (
    await context.storage.coordinators.listCoordinatorWorkflowAssociations(caller.projectId)
  ).find((item) => item.nodeId && sameMergeUrl(item.pullRequest?.prUrl, url));
  if (!follow?.nodeId) return false;
  const summaries = await context.nodePortal?.summaries([follow.nodeId]).catch(() => null);
  const row = summaries?.nodes
    .find((node) => node.nodeId === follow.nodeId && node.available)
    ?.environments.find((item) => item.ref.environmentId === follow.resourceId);
  if (!row) return "unknown";
  const result = parseRelayedPrPipelineResult(row.prPipelineResult);
  if (result?.mergedFrom === from && result.headSha === to) return true;
  // That machine may have pushed its update and not have said so yet.
  return result?.source === "merge-check" && (result.status === "running" || result.held)
    ? "unknown"
    : false;
}

/**
 * Refuses a pull request that is not what the user asked to merge any more, and
 * ends that request. Orkestrator's own update with the target branch is no
 * change of that kind: the request then covers the new commit.
 */
export async function assertRequestedPull(
  context: CommandContext,
  caller: CoordinatorCaller,
  request: CoordinatorMergeRequest,
  pull: { expectedHeadSha: string; expectedBaseRef: string },
): Promise<void> {
  const { url, headSha, baseBranch } = request;
  const ended = async (why: string): Promise<never> => {
    await dropMergeRequest(context.storage, caller, url);
    throw new Error(
      `${why} The user's request ended with that. Tell them and wait for a new direct user message.`,
    );
  };
  if (pull.expectedBaseRef !== baseBranch)
    return ended("This pull request merges into another branch than when the user asked.");
  if (pull.expectedHeadSha === headSha) return;
  const own = await ownUpdate(context, caller, url, headSha, pull.expectedHeadSha);
  if (own === "unknown")
    throw new Error(
      "Not merged yet: the machine its environment is on did not say whether Orkestrator made the pull request's newest commit. Try again in a few minutes. The user's request stays.",
    );
  if (!own) return ended("Somebody changed this pull request's commits after the user asked.");
  const moved = await changeMergeRequest(context.storage, caller, url, (item) => ({
    ...item,
    headSha: pull.expectedHeadSha,
  }));
  if (!moved) return ended("The request was taken back.");
}

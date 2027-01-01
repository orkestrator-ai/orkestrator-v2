/**
 * How a user's merge request stands after their message: it waits while
 * Orkestrator tests first, follows Orkestrator's own update of the branch, and
 * ends when somebody else changed the pull request. Nothing here creates one;
 * only a message the user sent does (`merge-request.ts`, `sent-merges.ts`).
 */
import {
  coordinatorRuntimeId,
  type CoordinatorConversation,
  type CoordinatorMergeRequest,
} from "@orkestrator/protocol/coordinator";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import { parseRelayedPrPipelineResult } from "@orkestrator/protocol/pr-merge-readiness";
import type { CommandContext } from "../commands/index.js";
import {
  MERGE_REQUEST_MAX_AGE_MS,
  mergeRequestRules,
  sameMergeRequest,
  sameMergeUrl,
  standingMergeRequests,
} from "../merge-requests.js";
import type { StorageService } from "../storage/index.js";
import { actionHash, type CoordinatorCaller } from "./action-scope.js";
import { MERGE_TAKEN_BACK } from "./merge-request.js";
import { prKeyTag } from "./pr-status.js";
import { withdrawSentMerge } from "./sent-merges.js";

const log = createLogger("coordinator");

type MergeRequestStorage = Pick<StorageService, "coordinators" | "mergeRequestEpoch">;

const runtimeIdOf = ({ coordinatorId, conversationId }: CoordinatorCaller): string =>
  coordinatorRuntimeId(coordinatorId, conversationId);

/**
 * Reads and changes the standing requests as one step of the coordinator store,
 * so nothing ends or replaces one in between. Without `next` they stay as they
 * are. Answers undefined when the coordinator is gone.
 */
async function changeMergeRequests<T>(
  storage: MergeRequestStorage,
  caller: CoordinatorCaller,
  change: (standing: CoordinatorMergeRequest[]) => {
    result: T;
    next?: CoordinatorMergeRequest[];
  },
): Promise<T | undefined> {
  const rules = await mergeRequestRules(storage, caller, Date.now());
  const results: T[] = [];
  await storage.coordinators.mutateCoordinatorWorkspace(caller.projectId, (workspace) => {
    if (workspace?.id !== caller.coordinatorId) return workspace;
    const own = (conversation: CoordinatorConversation) =>
      conversation.id === caller.conversationId;
    const { result, next } = change(
      standingMergeRequests(workspace.conversations.find(own), rules),
    );
    results.push(result);
    if (!next) return workspace;
    return {
      ...workspace,
      conversations: workspace.conversations.map((conversation) =>
        own(conversation) ? { ...conversation, requestedMerges: next } : conversation,
      ),
    };
  });
  return results[0];
}

/**
 * Changes exactly the request the caller read, or ends it with null. False when
 * it no longer stands: it ended, or the user has asked again since, and an
 * answer about the earlier request says nothing about the new one.
 */
async function changeMergeRequest(
  storage: MergeRequestStorage,
  caller: CoordinatorCaller,
  request: CoordinatorMergeRequest,
  next: CoordinatorMergeRequest | null,
): Promise<boolean> {
  const changed = await changeMergeRequests(storage, caller, (standing) =>
    standing.some((item) => sameMergeRequest(item, request))
      ? {
          result: true,
          next: standing.flatMap((item) =>
            sameMergeRequest(item, request) ? (next ?? []) : [item],
          ),
        }
      : { result: false },
  );
  return changed === true;
}

/** Ends this request, and no later one for the same pull request. True when it still stood. */
export async function endMergeRequest(
  storage: MergeRequestStorage,
  caller: CoordinatorCaller,
  request: CoordinatorMergeRequest,
): Promise<boolean> {
  const ended = await changeMergeRequest(storage, caller, request, null);
  if (ended) log.info("pr.merge-request-ended", { ...caller });
  return ended;
}

/**
 * The user takes back whichever request stands for the pull request, and one
 * that a message in this turn is about to make. True when there was one. Refused
 * once the merge is on its way to GitHub: saying that it ended would be wrong.
 */
export async function cancelMergeRequest(
  storage: MergeRequestStorage,
  caller: CoordinatorCaller,
  url: string,
): Promise<boolean> {
  const withdrawn = await withdrawSentMerge(storage, caller, url);
  const result = await changeMergeRequests<"none" | "sending" | "ended">(
    storage,
    caller,
    (standing) => {
      if (storage.coordinators.mergeActivity.isSending(runtimeIdOf(caller), url))
        return { result: "sending" };
      const next = standing.filter((item) => !sameMergeUrl(item.url, url));
      return next.length < standing.length ? { result: "ended", next } : { result: "none" };
    },
  );
  if (result === "sending")
    throw new Error(
      "Too late to take back: this merge was already sent to GitHub. Check the pull request and tell the user how it ended.",
    );
  if (result !== "ended" && !withdrawn) return false;
  storage.coordinators.mergeActivity.noteRefused(runtimeIdOf(caller), {
    url,
    reason: MERGE_TAKEN_BACK,
  });
  log.info("pr.merge-request-ended", { ...caller });
  return true;
}

/**
 * The last step before the merge is written: from here the request cannot be
 * taken back, and one that was taken back until now stops the merge. Call the
 * returned function once GitHub answered.
 */
export async function claimMergeRequest(
  storage: MergeRequestStorage,
  caller: CoordinatorCaller,
  request: CoordinatorMergeRequest,
): Promise<() => void> {
  const release = await changeMergeRequests(storage, caller, (standing) => ({
    result: standing.some((item) => sameMergeRequest(item, request))
      ? storage.coordinators.mergeActivity.beginSending(runtimeIdOf(caller), request.url)
      : null,
  }));
  if (!release)
    throw new Error("Not merged: the user's request ended before the merge was sent to GitHub.");
  return release;
}

/**
 * Holds the merges of one message to its order, for the first try of each. That
 * includes what it names first and an earlier message had asked for. A
 * refusal or a wait counts as a try, so it never holds up the next one. Call it
 * where the merges of the repository run one after another.
 */
export async function assertMergeOrder(
  storage: MergeRequestStorage,
  caller: CoordinatorCaller,
  request: CoordinatorMergeRequest,
): Promise<void> {
  const runtimeId = runtimeIdOf(caller);
  const { mergeActivity } = storage.coordinators;
  if (!mergeActivity.attempted(runtimeId, request)) {
    const rules = await mergeRequestRules(storage, caller, Date.now());
    const workspace = await storage.coordinators.getCoordinatorWorkspaceById(caller.coordinatorId);
    const standing = standingMergeRequests(
      workspace?.conversations.find((item) => item.id === caller.conversationId),
      rules,
    );
    const asked = standing.filter((item) => item.requestedAt === request.requestedAt);
    const before = [
      ...standing.filter((item) =>
        request.after?.some(
          (earlier) =>
            sameMergeUrl(earlier.url, item.url) && earlier.requestedAt === item.requestedAt,
        ),
      ),
      ...asked.slice(
        0,
        asked.findIndex((item) => sameMergeUrl(item.url, request.url)),
      ),
    ].find((item) => !mergeActivity.attempted(runtimeId, item));
    if (before) {
      const number = before.url.split("/").at(-1);
      throw new Error(
        `Not merged yet: the user asked for PR #${number} before this one. Call github_write kind merge for #${number} first, then for this one again.`,
      );
    }
  }
  mergeActivity.noteAttempt(runtimeId, request);
}

/** Where the environment of the pull request is, as far as this machine knows. */
export interface MergeRequestPlace {
  environmentId: string;
  nodeId?: string;
  /** The pull request as that environment spells it, which a follow compares with. */
  prUrl: string;
}

/**
 * What became of a request whose merge has to wait: it is kept and its wake is
 * set up (`followed`), it is kept but nobody may be woken for it
 * (`unfollowed`), or it had `ended` meanwhile.
 */
export type KeptMergeRequest = "followed" | "unfollowed" | "ended";

/** Keeps the request while Orkestrator tests first, and has the coordinator woken afterwards. */
export async function keepMergeRequest(
  context: CommandContext,
  caller: CoordinatorCaller,
  request: CoordinatorMergeRequest,
  { environmentId, nodeId, prUrl }: MergeRequestPlace,
): Promise<KeptMergeRequest> {
  const { url, requestedAt } = request;
  // Asked for a day ago, in a message that waited in the queue since.
  if (Date.now() - Date.parse(requestedAt) >= MERGE_REQUEST_MAX_AGE_MS) {
    await endMergeRequest(context.storage, caller, request);
    return "ended";
  }
  if (!(await changeMergeRequest(context.storage, caller, request, { ...request, waiting: true })))
    return "ended";
  try {
    await context.storage.coordinators.followCoordinatorPullRequest({
      ...caller,
      environmentId,
      ...(nodeId ? { nodeId } : {}),
      prUrl,
      requestId: `merge-wait:${actionHash({ url, requestedAt })}`,
      source: "create-pr",
      // The coordinator knows that it is open.
      seedNoticeKey: `open:${prKeyTag(prUrl)}`,
    });
    context.coordinators?.statusWakes.notePullRequestFollowed(environmentId, nodeId);
    return "followed";
  } catch (error) {
    log.warn("pr.merge-wait-unfollowed", { error: formatLogError(error) });
    return "unfollowed";
  }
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
 * change of that kind: the request then covers the new commit. Answers the
 * request as it stands now.
 */
export async function assertRequestedPull(
  context: CommandContext,
  caller: CoordinatorCaller,
  request: CoordinatorMergeRequest,
  pull: { expectedHeadSha: string; expectedBaseRef: string },
): Promise<CoordinatorMergeRequest> {
  const { url, headSha, baseBranch } = request;
  const ended = async (why: string): Promise<never> => {
    await endMergeRequest(context.storage, caller, request);
    context.storage.coordinators.mergeActivity.noteRefused(runtimeIdOf(caller), {
      url,
      reason: why,
    });
    throw new Error(
      `${why} The user's request ended with that. Tell them and wait for a new direct user message.`,
    );
  };
  if (pull.expectedBaseRef !== baseBranch)
    return ended("This pull request merges into another branch than when the user asked.");
  if (pull.expectedHeadSha === headSha) return request;
  const own = await ownUpdate(context, caller, url, headSha, pull.expectedHeadSha);
  if (own === "unknown")
    throw new Error(
      "Not merged yet: the machine its environment is on did not say whether Orkestrator made the pull request's newest commit. Try again in a few minutes. The user's request stays.",
    );
  if (!own) return ended("Somebody changed this pull request's commits after the user asked.");
  const moved = { ...request, headSha: pull.expectedHeadSha };
  if (!(await changeMergeRequest(context.storage, caller, request, moved)))
    return ended("The request was taken back.");
  return moved;
}

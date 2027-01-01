import {
  COORDINATOR_STATUS_TURN_REFUSAL,
  coordinatorMainConversation,
  coordinatorRuntimeId,
  type CoordinatorMergeRequest,
  type CoordinatorWorkflowAssociation,
} from "@orkestrator/protocol/coordinator";
import { parseGitHubPullRequestLink } from "@orkestrator/protocol/github-pull-requests";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import {
  type CommandContext,
  asNonBlankString,
  withGitHubToken,
  refreshMonitoredPullRequest,
} from "../commands/index.js";
import {
  isChangesRequestedError,
  mergeChecksOf,
  verifyMergeCandidate,
  readMergedPullRequest,
  recheckMergeReviews,
  mergeGitHubPullRequest,
  retryWhileChecksSettle,
  type GitHubFetch,
} from "../git/index.js";
import { actionHash, withCoordinatorReceipt, type CoordinatorCaller } from "./action-scope.js";
import { decideCoordinatorMerge, type CoordinatorMergeDecision } from "./merge-decision.js";
import { mergeRequestRules, standingMergeRequest } from "../merge-requests.js";
import {
  assertMergeOrder,
  assertRequestedPull,
  claimMergeRequest,
  endMergeRequest,
  keepMergeRequest,
} from "./merge-permissions.js";
import { mergeWordings, projectPullUrl } from "./merge-request.js";
import { settleSentMerges, steeredMergeCounted, type UnsettledSentMerge } from "./sent-merges.js";

const log = createLogger("coordinator");

/** Clock difference tolerated between this machine and GitHub's timestamps. */
const GITHUB_CLOCK_SKEW_MS = 60_000;

/**
 * What allows the merge. On request, `request`: the user asked for this PR at
 * that commit and base branch, or `merged`: an earlier call merged it, and this
 * one only reads that answer again. Autonomous, the coordinator raised the PR:
 * - `pipeline`: a build pipeline recorded this exact URL as the PR it shipped;
 * - `proposal`: Orkestrator recorded this exact URL when it opened the PR of an
 *   AGENTS.md proposal of this project, and the user approved merging it. That
 *   covers one commit into one base branch, so the merge checks both on GitHub;
 * - `since`: a publication this coordinator launched (`create_pr`, or a
 *   review's automatic PR) was requested then. Those follows learn the URL from
 *   the PR monitor, which cannot tell who opened it, so the merge also checks
 *   GitHub: the PR must have been opened by the merging account after then.
 */
type Ownership =
  | { kind: "request"; request: CoordinatorMergeRequest }
  | { kind: "merged" }
  | { kind: "pipeline" }
  | { kind: "proposal"; headSha: string; baseBranch: string }
  | { kind: "publication"; since: string };

/** The receipt of a pull request's merge. GitHub merges it once. */
const mergeReceiptId = (url: string): string => "merge-pr:" + actionHash(url);

function sameLogin(a: string | null | undefined, b: string | null | undefined): boolean {
  return !!a && !!b && a.toLowerCase() === b.toLowerCase();
}

function notBefore(at: unknown, since: string, skewMs = GITHUB_CLOCK_SKEW_MS): boolean {
  if (typeof at !== "string") return false;
  const time = Date.parse(at);
  const start = Date.parse(since);
  return Number.isFinite(time) && Number.isFinite(start) && time >= start - skewMs;
}

function autonomousOwnership(
  follows: CoordinatorWorkflowAssociation[],
  coordinatorId: string,
  matches: (value: unknown) => boolean,
  shippedByPipeline: boolean,
): Ownership | null {
  const mine = follows.filter(
    (item) =>
      item.coordinatorId === coordinatorId &&
      item.kind === "pull-request" &&
      !item.pending &&
      item.pullRequest &&
      matches(item.pullRequest.prUrl),
  );
  // A pipeline follow carries the URL its pipeline recorded as shipped.
  if (shippedByPipeline || mine.some((item) => item.pullRequest!.source === "build-pipeline"))
    return { kind: "pipeline" };
  const anchors = mine.flatMap((item) => {
    const follow = item.pullRequest!;
    if (follow.source === "create-pr")
      return follow.publication ? [follow.publication.requestedAt] : [];
    if (follow.source !== "multi-review") return [];
    const review = follows.find(
      (other) =>
        other.id === follow.reviewAssociationId &&
        other.kind === "multi-review" &&
        other.coordinatorId === coordinatorId,
    );
    return review ? [review.createdAt] : [];
  });
  const earliest = anchors
    .filter((at) => Number.isFinite(Date.parse(at)))
    .sort((a, b) => Date.parse(a) - Date.parse(b))[0];
  return earliest ? { kind: "publication", since: earliest } : null;
}

/** What a merge call waited for in vain. The request is on its way, so nobody has to ask again. */
const UNSETTLED: Record<UnsettledSentMerge, string> = {
  reading: "GitHub has not said yet which commit it had when the user asked.",
  unconfirmed: "the user's message that may ask for it is still being delivered.",
  unread: "a message of the user that may ask for it is waiting for you. Read it first.",
};

/**
 * In a turn that answers a status question, only a message of the user that
 * reached it opens a merge or its cancel, and only for the pull requests that
 * message permits: anything else that stands was not asked for in this turn.
 */
export async function assertSteeredMerge(
  storage: CommandContext["storage"],
  caller: CoordinatorCaller,
  url: string,
): Promise<void> {
  const unsettled = await settleSentMerges(storage, caller, url, { always: true });
  if (await steeredMergeCounted(storage, caller, url)) return;
  if (unsettled)
    throw new Error(
      `Nothing was done yet: ${UNSETTLED[unsettled]} Make the same call again in a moment. The user does not have to ask again.`,
    );
  const conversation = (
    await storage.coordinators.getCoordinatorWorkspaceById(caller.coordinatorId)
  )?.conversations.find((item) => item.id === caller.conversationId);
  const refusal = storage.coordinators.mergeActivity.refusal(
    coordinatorRuntimeId(caller.coordinatorId, caller.conversationId),
    conversation?.lastTurnStartedAt,
    url,
  );
  throw new Error(
    refusal
      ? `Nothing was done, although the user sent a merge instruction. ${refusal} Tell the user this reason.`
      : COORDINATOR_STATUS_TURN_REFUSAL,
  );
}

async function authorizeMerge(
  { storage, nodeCoordination, runtime }: CommandContext,
  caller: CoordinatorCaller,
  number: number,
  /** Count what the user sent during this turn first, which can take a moment. */
  { settle }: { settle: boolean },
) {
  const { projectId, coordinatorId, conversationId } = caller;
  const mode = (await storage.getRepositoryConfig(projectId)).authorizedMerge;
  if (mode !== "on-request" && mode !== "autonomous")
    throw new Error("Authorized merge is Off. This project does not allow coordinator merges.");
  const workspace = await storage.coordinators.getCoordinatorWorkspaceById(coordinatorId);
  const conversation = workspace && coordinatorMainConversation(workspace);
  if (
    workspace?.projectId !== projectId ||
    workspace.lifecycleState !== "ready" ||
    conversation?.id !== conversationId ||
    conversation.startupError
  )
    throw new Error("Only this project's main coordinator may merge.");
  const url = await projectPullUrl(storage, projectId, number);
  if (!url) throw new Error("Expected a pull request in this project's GitHub repository.");
  const matches = (value: unknown) =>
    typeof value === "string" && value.toLowerCase() === url.toLowerCase();
  if (mode === "on-request") {
    const unsettled = settle ? await settleSentMerges(storage, caller, url) : undefined;
    const current = (
      await storage.coordinators.getCoordinatorWorkspaceById(coordinatorId)
    )?.conversations.find((item) => item.id === conversationId);
    const rules = await mergeRequestRules(storage, caller, Date.now());
    const request = standingMergeRequest(current, url, rules);
    if (!request) {
      // The merge ended the request. A call repeated because its answer was lost gets that answer.
      const receiptId = mergeReceiptId(url);
      if (
        runtime.coordinatorRequests.unsavedReceipt(`${coordinatorId}\0${receiptId}`) ||
        (await storage.coordinators.getCompletedCoordinatorActionReceipt(coordinatorId, receiptId))
      )
        return { url, mode, ownership: { kind: "merged" } as const };
      if (unsettled)
        throw new Error(
          `Not merged yet: ${UNSETTLED[unsettled]} Call github_write kind merge for #${number} again in a moment. The user does not have to ask again.`,
        );
      const refusal = storage.coordinators.mergeActivity.refusal(
        coordinatorRuntimeId(coordinatorId, conversationId),
        current?.lastTurnStartedAt,
        url,
      );
      if (refusal)
        throw new Error(
          `Not merged, although the user sent a merge instruction. ${refusal} Tell the user this reason.`,
        );
      throw new Error(
        `On request requires a direct user message that is only the instruction: ${mergeWordings(number)}. Tell the user these wordings.`,
      );
    }
    return { url, mode, ownership: { kind: "request", request } as const };
  }
  const approved = await nodeCoordination?.actions.approvedAgentsMdPullRequest(projectId, url);
  if (approved?.covers === "merging") {
    const { headSha, baseBranch } = approved;
    if (!headSha || !baseBranch)
      throw new Error(
        "Orkestrator has no record of the commit the user approved for this AGENTS.md pull request, so Autonomous merge cannot check it. The user merges it, or asks you to directly under On request.",
      );
    return { url, mode, ownership: { kind: "proposal", headSha, baseBranch } as const };
  }
  if (approved?.covers === "opening")
    throw new Error(
      "The user approved opening this AGENTS.md pull request, not merging it. They merge it, or ask you to directly under On request.",
    );
  const follows = await storage.coordinators.listCoordinatorWorkflowAssociations(projectId);
  const shipped = (await storage.listBuildPipelines(projectId)).some((pipeline) => {
    const snapshot = pipeline.snapshot as
      { phase?: string; shippedPullRequestUrl?: string } | undefined;
    return (
      pipeline.projectId === projectId &&
      snapshot?.phase === "complete" &&
      matches(snapshot.shippedPullRequestUrl)
    );
  });
  const ownership = autonomousOwnership(follows, coordinatorId, matches, shipped);
  if (!ownership)
    throw new Error(
      "Autonomous merge requires a PR raised by this project's coordinator or build pipeline.",
    );
  return { url, mode, ownership };
}

interface OwnedPull {
  author: string | null;
  createdAt: unknown;
  expectedHeadSha: string;
  expectedBaseRef: string;
}

/**
 * A request counts only for what the user asked to merge, a proposal's approval
 * only for its commit and base branch, and a monitor-discovered URL only for a
 * PR the merging account opened after the publication was requested. Answers the
 * request as it stands now, when one allows the merge.
 */
async function assertOwnedPull(
  context: CommandContext,
  caller: CoordinatorCaller,
  ownership: Ownership,
  pull: OwnedPull,
  viewerLogin: string,
): Promise<CoordinatorMergeRequest | undefined> {
  if (ownership.kind === "request")
    return assertRequestedPull(context, caller, ownership.request, pull);
  if (ownership.kind === "merged") throw new Error("This pull request was already merged.");
  if (
    ownership.kind === "proposal" &&
    (pull.expectedHeadSha !== ownership.headSha || pull.expectedBaseRef !== ownership.baseBranch)
  )
    throw new Error(
      "This AGENTS.md pull request no longer holds exactly the change the user approved, or targets another branch. Do not retry: the user merges it, or asks you to directly under On request.",
    );
  if (ownership.kind !== "publication") return undefined;
  if (!sameLogin(pull.author, viewerLogin) || !notBefore(pull.createdAt, ownership.since))
    throw new Error(
      "Autonomous merge could not confirm that this coordinator's publication opened this PR: it was opened by another GitHub account or before the publication was requested. Ask the user to merge it.",
    );
  return undefined;
}

/** The opener and time in GitHub's own pull request record. */
function openedBy(pull: Record<string, unknown>): { author: string | null; createdAt: unknown } {
  const login =
    pull.user && typeof pull.user === "object" ? (pull.user as { login?: unknown }).login : null;
  return { author: typeof login === "string" ? login : null, createdAt: pull.created_at };
}

/**
 * After a refusal that ends without this coordinator, the PR's follows hold
 * their ready wake (`CoordinatorStatusWakes`), so it hears once when it can try
 * again instead of never: `reviewBlockedAt` until the requested changes clear,
 * `checksPendingAt` until a reading that began after the check was seen running.
 */
async function holdReadyWake(
  context: CommandContext,
  caller: CoordinatorCaller,
  url: string,
  hold: "reviewBlockedAt" | "checksPendingAt",
): Promise<void> {
  const follows = await context.storage.coordinators.listCoordinatorWorkflowAssociations(
    caller.projectId,
  );
  const heldAt = new Date().toISOString();
  for (const item of follows) {
    const prUrl = item.pullRequest?.prUrl;
    if (
      item.kind !== "pull-request" ||
      item.coordinatorId !== caller.coordinatorId ||
      item.terminalNotifiedAt ||
      !prUrl ||
      prUrl.toLowerCase() !== url.toLowerCase()
    )
      continue;
    await context.storage.coordinators.updateCoordinatorWorkflowAssociation(item.id, (current) => {
      if (!current.pullRequest) return false;
      if (hold === "reviewBlockedAt" && current.pullRequest.reviewBlockedAt) return false;
      current.pullRequest = { ...current.pullRequest, [hold]: heldAt };
      return true;
    });
  }
}

export async function mergeCoordinatorPr(
  context: CommandContext,
  caller: CoordinatorCaller,
  number: number,
  fetchImpl?: GitHubFetch,
  sleep?: (ms: number) => Promise<void>,
) {
  const { url, mode, ownership } = await authorizeMerge(context, caller, number, { settle: true });
  const ref = parseGitHubPullRequestLink(url);
  if (!ref) throw new Error("Invalid project pull request.");
  // The request this call works for. Whatever it does to the stored one applies
  // to this one alone, never to one the user makes meanwhile.
  let request = ownership.kind === "request" ? ownership.request : undefined;
  const watchIfBlocked = async (error: unknown) => {
    if (mode === "autonomous" && isChangesRequestedError(error))
      await holdReadyWake(context, caller, url, "reviewBlockedAt").catch((watchError: unknown) => {
        log.warn("pr.review-watch-failed", { error: formatLogError(watchError) });
      });
  };
  const watchPendingChecks = async (error: unknown) => {
    if (!mergeChecksOf(error)?.pending.length) return;
    // The monitor may still show every check passed, and the job may end before
    // it reads again. Marked first, so that the reading asked for here counts.
    await holdReadyWake(context, caller, url, "checksPendingAt").catch((watchError: unknown) => {
      log.warn("pr.checks-watch-failed", { error: formatLogError(watchError) });
    });
    void refreshMonitoredPullRequest(ref, context);
  };
  // The ready pull requests of one repository merge one after another, each
  // against the target branch the one before left behind. Waiting for a check
  // that may still appear gives the turn back first, and then reads everything again.
  const inTurn = <T>(work: () => Promise<T>): Promise<T> =>
    retryWhileChecksSettle(
      () => context.mergeDecisions?.lanes.run(`${ref.owner}/${ref.repo}`, work) ?? work(),
      sleep,
    );
  // GitHub merges a PR once. Keep its result in the project's coordinator
  // action receipts even when diagnostic logging is disabled.
  const result = await withCoordinatorReceipt(
    context,
    caller,
    {
      requestId: mergeReceiptId(url),
      action: "merge-pr",
      payload: { url },
    },
    (receipt) =>
      inTurn(async () => {
        if (request) await assertMergeOrder(context.storage, caller, request);
        return withGitHubToken(context, async (token) => {
          const options = { fetchImpl, cache: null };
          const merged = (method: string, sha: string, reconciled: boolean) => {
            if (reconciled) log.info("pr.merge-reconciled", { ...caller, number, sha });
            log.info("pr.merged", { ...caller, mode, number, method, sha });
            void refreshMonitoredPullRequest(ref, context);
            return { url, method, sha, ...(decision?.report ? { report: decision.report } : {}) };
          };
          let decision: CoordinatorMergeDecision | undefined;
          try {
            decision = await decideCoordinatorMerge(context, caller, {
              url,
              mode,
              token,
              options,
              ...(sleep ? { sleep } : {}),
              assertOwned: async (pull, viewer) => {
                request = await assertOwnedPull(context, caller, ownership, pull, viewer);
              },
              ...(request
                ? {
                    request: {
                      requestedAt: request.requestedAt,
                      keep: (place) => keepMergeRequest(context, caller, request!, place),
                      end: () => endMergeRequest(context.storage, caller, request!),
                    },
                  }
                : {}),
            });
          } catch (error) {
            // A merge an earlier attempt of this request sent, whose answer or
            // receipt was lost before a restart: the receipt was admitted before
            // the merge, and the same account merged it since.
            const prior = await readMergedPullRequest(token, ref, options).catch(() => null);
            if (
              prior?.method &&
              sameLogin(prior.mergedBy, prior.viewerLogin) &&
              (ownership.kind !== "proposal" || prior.headSha === ownership.headSha) &&
              // GitHub's second precision only; never a merge from before this request.
              notBefore(prior.mergedAt, receipt.createdAt, 1_000)
            )
              return merged(prior.method, prior.sha, true);
            await watchPendingChecks(error);
            await watchIfBlocked(error);
            throw error;
          }
          const { input, requireChecks, environmentId, report } = decision;
          const reports = environmentId && report ? context.mergeDecisions?.reports : undefined;
          const claims: (() => void)[] = [];
          let sent = false;
          let through = false;
          let failure: unknown;
          let answer: Awaited<ReturnType<typeof mergeGitHubPullRequest>> | undefined;
          try {
            try {
              answer = await mergeGitHubPullRequest(
                token,
                ref,
                { ...input, deleteBranch: false },
                {
                  ...options,
                  beforeMerge: async (latest) => {
                    const candidate = verifyMergeCandidate(ref, latest, { requireChecks });
                    if (candidate.expectedHeadSha !== input.expectedHeadSha || !candidate.mergeable)
                      throw new Error("The PR changed or is no longer ready. Check GitHub again.");
                    const current = await authorizeMerge(context, caller, number, {
                      settle: false,
                    });
                    if (
                      current.url !== url ||
                      current.mode !== mode ||
                      (await context.storage.getRepositoryConfig(caller.projectId))
                        .authorizedMerge !== mode
                    )
                      throw new Error("Project or merge permission changed. Check the PR again.");
                    request = await assertOwnedPull(
                      context,
                      caller,
                      current.ownership,
                      { ...openedBy(latest), ...candidate },
                      input.viewerLogin,
                    );
                    // Last read before the write: a review the head pin cannot see.
                    await recheckMergeReviews(token, ref, latest, options);
                    await reports?.write(environmentId!, url, report!);
                    // Nothing waits between this and the write, so a request
                    // taken back during the reads above still stops it.
                    if (request)
                      claims.push(await claimMergeRequest(context.storage, caller, request));
                    sent = true;
                  },
                },
              );
            } catch (error) {
              if (!sent) {
                await watchIfBlocked(error);
                throw error;
              }
              failure = error;
            }
            if (answer?.merged && answer.sha) {
              through = true;
              return merged(input.method, answer.sha, false);
            }
            // The merge was sent but its answer was lost or unconfirmed: GitHub
            // may still have merged it. Read it back before reporting a failure.
            const outcome = await readMergedPullRequest(token, ref, options).catch(() => null);
            if (
              outcome &&
              outcome.headSha === input.expectedHeadSha &&
              sameLogin(outcome.mergedBy, input.viewerLogin)
            ) {
              through = true;
              return merged(input.method, outcome.sha, true);
            }
            if (failure) throw failure;
            throw new Error(
              answer?.message ?? "GitHub did not confirm the merge commit. Check the pull request.",
            );
          } finally {
            // A report describes a merge; without one it would describe the next.
            if (!through)
              await reports?.drop(environmentId!, url).catch((error: unknown) => {
                log.warn("pr.report-drop-failed", { error: formatLogError(error) });
              });
            await decision.release?.();
            for (const release of claims) release();
          }
        });
      }),
    { keepUnsaved: true },
  );
  if (request) {
    context.storage.coordinators.mergeActivity.noteAttempt(
      coordinatorRuntimeId(caller.coordinatorId, caller.conversationId),
      request,
    );
    // Later turns must not hear that a merged pull request still waits. The
    // merge is done whether or not this can be stored.
    await endMergeRequest(context.storage, caller, request).catch((error: unknown) => {
      log.warn("pr.merge-request-kept", { error: formatLogError(error) });
    });
  }
  return {
    url,
    method: asNonBlankString(result.method, "merge method"),
    sha: asNonBlankString(result.sha, "merge commit"),
    ...(Array.isArray(result.report)
      ? { report: result.report.filter((line): line is string => typeof line === "string") }
      : {}),
  };
}

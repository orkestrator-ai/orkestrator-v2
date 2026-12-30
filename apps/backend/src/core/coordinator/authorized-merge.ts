import {
  coordinatorMainConversation,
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
import { projectPullUrl } from "./merge-request.js";

const log = createLogger("coordinator");

/** Clock difference tolerated between this machine and GitHub's timestamps. */
const GITHUB_CLOCK_SKEW_MS = 60_000;

/**
 * How an Autonomous merge proves the coordinator raised the PR:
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
  | { kind: "pipeline" }
  | { kind: "proposal"; headSha: string; baseBranch: string }
  | { kind: "publication"; since: string };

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

async function authorizeMerge(
  { storage, nodeCoordination }: CommandContext,
  caller: CoordinatorCaller,
  number: number,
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
    if (conversation.lastTurnOrigin !== "user" || !matches(conversation.requestedMergeUrl))
      throw new Error(`On request requires a direct user message such as “Merge PR #${number}”.`);
    return { url, mode, ownership: null };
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
 * A proposal's approval counts only for its commit and base branch, and a
 * monitor-discovered URL only for a PR the merging account opened after the
 * publication was requested.
 */
function assertOwnedPull(ownership: Ownership | null, pull: OwnedPull, viewerLogin: string): void {
  if (
    ownership?.kind === "proposal" &&
    (pull.expectedHeadSha !== ownership.headSha || pull.expectedBaseRef !== ownership.baseBranch)
  )
    throw new Error(
      "This AGENTS.md pull request no longer holds exactly the change the user approved, or targets another branch. Do not retry: the user merges it, or asks you to directly under On request.",
    );
  if (ownership?.kind !== "publication") return;
  if (!sameLogin(pull.author, viewerLogin) || !notBefore(pull.createdAt, ownership.since))
    throw new Error(
      "Autonomous merge could not confirm that this coordinator's publication opened this PR: it was opened by another GitHub account or before the publication was requested. Ask the user to merge it.",
    );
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
  const { url, mode, ownership } = await authorizeMerge(context, caller, number);
  const ref = parseGitHubPullRequestLink(url);
  if (!ref) throw new Error("Invalid project pull request.");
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
      requestId: "merge-pr:" + actionHash(url),
      action: "merge-pr",
      payload: { url },
    },
    (receipt) =>
      inTurn(() =>
        withGitHubToken(context, async (token) => {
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
              assertOwned: (pull, viewer) => assertOwnedPull(ownership, pull, viewer),
            });
          } catch (error) {
            // A merge an earlier attempt of this request sent, whose answer or
            // receipt was lost before a restart: the receipt was admitted before
            // the merge, and the same account merged it since.
            const prior = await readMergedPullRequest(token, ref, options).catch(() => null);
            if (
              prior?.method &&
              sameLogin(prior.mergedBy, prior.viewerLogin) &&
              (ownership?.kind !== "proposal" || prior.headSha === ownership.headSha) &&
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
                    const current = await authorizeMerge(context, caller, number);
                    if (
                      current.url !== url ||
                      current.mode !== mode ||
                      (await context.storage.getRepositoryConfig(caller.projectId))
                        .authorizedMerge !== mode
                    )
                      throw new Error("Project or merge permission changed. Check the PR again.");
                    assertOwnedPull(
                      current.ownership,
                      { ...openedBy(latest), ...candidate },
                      input.viewerLogin,
                    );
                    // Last read before the write: a review the head pin cannot see.
                    await recheckMergeReviews(token, ref, latest, options);
                    await reports?.write(environmentId!, url, report!);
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
          }
        }),
      ),
    { keepUnsaved: true },
  );
  return {
    url,
    method: asNonBlankString(result.method, "merge method"),
    sha: asNonBlankString(result.sha, "merge commit"),
    ...(Array.isArray(result.report)
      ? { report: result.report.filter((line): line is string => typeof line === "string") }
      : {}),
  };
}

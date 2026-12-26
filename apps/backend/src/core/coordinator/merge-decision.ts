/**
 * What decides a coordinator's merge: the "Require checks to pass" setting and
 * the pipeline results of the machine the pull request's environment is on.
 */
import {
  parseGitHubPullRequestLink,
  type GitHubPullRequestRef,
} from "@orkestrator/protocol/github-pull-requests";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import type { CommandContext } from "../commands/index.js";
import { coordinatorNodeTarget } from "../commands/registry-coordinator-nodes.js";
import {
  mergeHoldOf,
  readReadyMerge,
  readUnmetRequiredChecks,
  requiredChecksMessage,
  type GitHubFetch,
} from "../git/index.js";
import type { MergeDecision } from "../merge-decisions/index.js";
import type { CoordinatorCaller } from "./action-scope.js";

const log = createLogger("coordinator");

/** GitHub recomputes the next pull request after each merge; it is usually quick. */
const PENDING_RETRY_MS = 2_500;
const PENDING_RETRIES = 6;

type ReadyMerge = Awaited<ReturnType<typeof readReadyMerge>>;
type Decide = (input: { headSha: string; baseRef: string }) => Promise<MergeDecision>;

export interface CoordinatorMergeDecision {
  input: ReadyMerge;
  /** False: only the pipeline's results decide, and GitHub's own rules. */
  requireChecks: boolean;
  /** What the merge leaves open; absent while checks decide. */
  report?: string[];
  /** This machine's environment of the pull request, when it has one. */
  environmentId?: string;
}

const sameUrl = (left: unknown, right: string): boolean =>
  typeof left === "string" && left.toLowerCase() === right.toLowerCase();

/** Where the pull request's environment is, and who answers for it. */
async function decider(
  context: CommandContext,
  caller: CoordinatorCaller,
  prUrl: string,
): Promise<{ environmentId?: string; decide: Decide } | null> {
  const service = context.mergeDecisions;
  if (!service) return null;
  const local = (await context.storage.loadEnvironments()).find(
    (environment) =>
      environment.projectId === caller.projectId &&
      !environment.deletionRequestedAt &&
      sameUrl(environment.prUrl, prUrl),
  );
  if (local) {
    if (await service.requiresChecks()) return null;
    return {
      environmentId: local.id,
      decide: (input) => service.decide({ environmentId: local.id, prUrl: local.prUrl!, ...input }),
    };
  }
  const follow = (
    await context.storage.coordinators.listCoordinatorWorkflowAssociations(caller.projectId)
  ).find((item) => item.nodeId && sameUrl(item.pullRequest?.prUrl, prUrl));
  if (follow?.nodeId) {
    const { nodeId, resourceId } = follow;
    return {
      decide: async (input) => {
        try {
          const remote = await coordinatorNodeTarget(context, caller, nodeId);
          return await remote.call<MergeDecision>("prepare_controller_merge", {
            projectId: remote.projectId,
            environmentId: resourceId,
            prUrl: follow.pullRequest!.prUrl!,
            ...input,
          });
        } catch (error) {
          // An older or unreachable machine: GitHub's checks decide, as before.
          log.warn("pr.merge-decision-unavailable", { nodeId, error: formatLogError(error) });
          return { kind: "checks-required" };
        }
      },
    };
  }
  // No machine has its environment, so the setting here decides alone.
  if (await service.requiresChecks()) return null;
  return {
    decide: async () => ({
      kind: "ready",
      report: [
        "Its environment is gone, so no pipeline or Multi Review results were found. It merged on the setting alone.",
      ],
    }),
  };
}

async function readWithoutChecks(
  token: string,
  ref: GitHubPullRequestRef,
  options: { fetchImpl?: GitHubFetch; cache: null },
  sleep: (ms: number) => Promise<void>,
): Promise<ReadyMerge> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await readReadyMerge(token, ref, options, { requireChecks: false });
    } catch (error) {
      const hold = mergeHoldOf(error);
      if (hold === "pending" && attempt < PENDING_RETRIES) {
        await sleep(PENDING_RETRY_MS);
        continue;
      }
      if (hold !== "blocked") throw error;
      const unmet = await readUnmetRequiredChecks(token, ref, options).catch(() => null);
      const message = unmet && requiredChecksMessage(unmet);
      if (!unmet || !message) throw error;
      throw new Error(
        unmet.failed.length + unmet.missing.length > 0
          ? `${message} Tell the user which they are; trying again does not help.`
          : `${message} Do not retry: you are woken when the pull request can merge.`,
      );
    }
  }
}

/**
 * Reads the pull request and decides whether the coordinator may merge it now.
 * Throws with what stands in the way, and what follows by itself.
 */
export async function decideCoordinatorMerge(
  context: CommandContext,
  caller: CoordinatorCaller,
  input: {
    url: string;
    mode: "on-request" | "autonomous";
    token: string;
    options: { fetchImpl?: GitHubFetch; cache: null };
    sleep?: (ms: number) => Promise<void>;
  },
): Promise<CoordinatorMergeDecision> {
  const ref = parseGitHubPullRequestLink(input.url);
  if (!ref) throw new Error("Invalid project pull request.");
  const { token, options } = input;
  const strict = async (): Promise<CoordinatorMergeDecision> => ({
    input: await readReadyMerge(token, ref, options),
    requireChecks: true,
  });
  const owner = await decider(context, caller, input.url);
  if (!owner) return strict();
  const ready = await readWithoutChecks(token, ref, options, input.sleep ?? Bun.sleep);
  const decision = await owner.decide({
    headSha: ready.expectedHeadSha,
    baseRef: ready.expectedBaseRef,
  });
  if (decision.kind === "checks-required") return strict();
  if (decision.kind !== "ready") {
    log.info("pr.merge-held", { ...caller, number: ref.number, decision: decision.kind });
    if (decision.kind === "refused")
      throw new Error(`This pull request does not merge by itself: ${decision.reason}`);
    throw new Error(
      `Not merged yet: ${decision.reason} The affected tests run by themselves, so do not retry. You are woken when they end; ${
        input.mode === "autonomous" ? "merge it then" : "ask the user to repeat the request then"
      }.`,
    );
  }
  return {
    input: ready,
    requireChecks: false,
    report: [
      ...decision.report,
      ...ready.failedChecks
        .slice(0, 20)
        .map((name) => `GitHub check “${name.slice(0, 200)}” failed. It did not hold the merge.`),
    ],
    ...(owner.environmentId ? { environmentId: owner.environmentId } : {}),
  };
}

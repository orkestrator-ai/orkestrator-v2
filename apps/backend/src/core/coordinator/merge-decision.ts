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
import type { KeptMergeRequest, MergeRequestPlace } from "./merge-permissions.js";

const log = createLogger("coordinator");

/** GitHub recomputes the next pull request after each merge; it is usually quick. */
const PENDING_RETRY_MS = 2_500;
const PENDING_RETRIES = 6;
/** Questions to another machine that did not answer; it is safe to ask again. */
const REMOTE_ATTEMPTS = 3;

type ReadyMerge = Awaited<ReturnType<typeof readReadyMerge>>;
type Decide = (input: { headSha: string; baseRef: string }) => Promise<{
  decision: MergeDecision;
  /** Gives back the turn another machine keeps for this merge. */
  release?: () => Promise<void>;
}>;

export interface CoordinatorMergeDecision {
  input: ReadyMerge;
  /** False: only the pipeline's results decide, and GitHub's own rules. */
  requireChecks: boolean;
  /** What the merge leaves open; absent while checks decide. */
  report?: string[];
  /** This machine's environment of the pull request, when it has one. */
  environmentId?: string;
  /** Call once the merge is through or given up. Never rejects. */
  release?: () => Promise<void>;
}

const sameUrl = (left: unknown, right: string): boolean =>
  typeof left === "string" && left.toLowerCase() === right.toLowerCase();

const codeOf = (error: unknown): unknown =>
  error instanceof Error ? (error as { code?: unknown }).code : undefined;

/** Whether that machine last said that its checks do not decide. */
async function remoteChecksOff(
  context: CommandContext,
  nodeId: string,
  environmentId: string,
): Promise<boolean> {
  const summaries = await context.nodePortal?.summaries([nodeId]).catch(() => null);
  return (
    summaries?.nodes
      .find((node) => node.nodeId === nodeId)
      ?.environments.find((row) => row.ref.environmentId === environmentId)?.prRequireChecks ===
    false
  );
}

/**
 * Asks the machine the environment is on. GitHub's checks decide instead only
 * for one that does not know the question, or that could not be asked and is
 * not known to decide by its pipeline. A lost or failed answer never counts as
 * one: the merge waits.
 */
function remoteDecide(
  context: CommandContext,
  caller: CoordinatorCaller,
  target: { nodeId: string; environmentId: string; prUrl: string; request?: string },
  sleep: (ms: number) => Promise<void>,
): Decide {
  const { nodeId, environmentId, prUrl, request } = target;
  const named = request ? { request } : {};
  const unavailable = (error: unknown): void => {
    log.warn("pr.merge-decision-unavailable", { nodeId, error: formatLogError(error) });
  };
  return async (input) => {
    let remote: Awaited<ReturnType<typeof coordinatorNodeTarget>>;
    try {
      remote = await coordinatorNodeTarget(context, caller, nodeId);
    } catch (error) {
      unavailable(error);
      if (await remoteChecksOff(context, nodeId, environmentId))
        throw new Error(
          "Not merged yet: the machine its environment is on cannot be reached, and its pipeline results decide this merge. Try again once it is connected.",
        );
      return { decision: { kind: "checks-required" } };
    }
    const scope = { projectId: remote.projectId, environmentId };
    for (let attempt = 1; ; attempt += 1) {
      try {
        const { turn, ...decision } = await remote.call<MergeDecision & { turn?: string }>(
          "prepare_controller_merge",
          { ...scope, prUrl, ...input, ...named },
        );
        if (!turn) return { decision };
        return {
          decision,
          // Unanswered, the turn lapses there by itself.
          release: async () => {
            await remote.call("finish_controller_merge", { ...scope, turn }).catch(unavailable);
          },
        };
      } catch (error) {
        unavailable(error);
        if (codeOf(error) === "unknown-command") return { decision: { kind: "checks-required" } };
        if (attempt >= REMOTE_ATTEMPTS)
          throw new Error(
            `Not merged yet: ${remote.nodeName} did not say whether its pipeline results allow this merge. Try again in a few minutes.`,
          );
        await sleep(PENDING_RETRY_MS);
      }
    }
  };
}

/** Where the pull request's environment is, and who answers for it. */
async function decider(
  context: CommandContext,
  caller: CoordinatorCaller,
  prUrl: string,
  mode: "on-request" | "autonomous",
  requestedAt: string | undefined,
  sleep: (ms: number) => Promise<void>,
): Promise<{ environmentId?: string; place?: MergeRequestPlace; decide: Decide } | null> {
  const service = context.mergeDecisions;
  if (!service) return null;
  // Autonomous, one standing permission covers every attempt.
  const request = mode === "autonomous" ? mode : requestedAt;
  const local = (await context.storage.loadEnvironments()).find(
    (environment) =>
      environment.projectId === caller.projectId &&
      !environment.deletionRequestedAt &&
      sameUrl(environment.prUrl, prUrl),
  );
  if (local) {
    if (await service.requiresChecks()) return null;
    const { projectId, coordinatorId } = caller;
    return {
      environmentId: local.id,
      place: { environmentId: local.id, prUrl: local.prUrl! },
      decide: async (input) => ({
        decision: await service.decide({
          environmentId: local.id,
          prUrl: local.prUrl!,
          ...input,
          origin: {
            kind: "coordinator",
            projectId,
            coordinatorId,
            mode,
            ...(request ? { request } : {}),
          },
        }),
      }),
    };
  }
  const follow = (
    await context.storage.coordinators.listCoordinatorWorkflowAssociations(caller.projectId)
  ).find((item) => item.nodeId && sameUrl(item.pullRequest?.prUrl, prUrl));
  if (follow?.nodeId)
    return {
      place: {
        environmentId: follow.resourceId,
        nodeId: follow.nodeId,
        prUrl: follow.pullRequest!.prUrl!,
      },
      decide: remoteDecide(
        context,
        caller,
        {
          nodeId: follow.nodeId,
          environmentId: follow.resourceId,
          prUrl: follow.pullRequest!.prUrl!,
          ...(request ? { request: `${caller.coordinatorId}:${request}` } : {}),
        },
        sleep,
      ),
    };
  // No machine has its environment, so the setting here decides alone.
  if (await service.requiresChecks()) return null;
  return {
    decide: async () => ({
      decision: {
        kind: "ready",
        report: [
          "Its environment is gone, so no pipeline or Multi Review results were found. It merged on the setting alone.",
        ],
      },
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
    /**
     * Refuses a pull request this coordinator may not merge. Runs before the
     * decision, which may start tests and push to the branch.
     */
    assertOwned?: (
      pull: Pick<ReadyMerge, "author" | "createdAt" | "expectedHeadSha" | "expectedBaseRef">,
      viewer: string,
    ) => void | Promise<void>;
    /** The user's request behind an On request merge. */
    request?: {
      /** Tells it from the user's other requests (`CoordinatorMergeRequest.requestedAt`). */
      requestedAt: string;
      /** It stays while Orkestrator tests first, unless it ended meanwhile. */
      keep(place: MergeRequestPlace): Promise<KeptMergeRequest>;
      end(): Promise<unknown>;
    };
  },
): Promise<CoordinatorMergeDecision> {
  const ref = parseGitHubPullRequestLink(input.url);
  if (!ref) throw new Error("Invalid project pull request.");
  const { token, options } = input;
  const strict = async (): Promise<CoordinatorMergeDecision> => ({
    input: await readReadyMerge(token, ref, options),
    requireChecks: true,
  });
  const sleep = input.sleep ?? Bun.sleep;
  const owner = await decider(
    context,
    caller,
    input.url,
    input.mode,
    input.request?.requestedAt,
    sleep,
  );
  if (!owner) return strict();
  const ready = await readWithoutChecks(token, ref, options, sleep);
  await input.assertOwned?.(ready, ready.viewerLogin);
  const { decision, release } = await owner.decide({
    headSha: ready.expectedHeadSha,
    baseRef: ready.expectedBaseRef,
  });
  if (decision.kind === "checks-required") return strict();
  if (decision.kind !== "ready") {
    log.info("pr.merge-held", { ...caller, number: ref.number, decision: decision.kind });
    const waits = decision.kind === "testing" || decision.cause === "held";
    const kept = waits && owner.place ? await input.request?.keep(owner.place) : undefined;
    // Without a follow no notice comes, so the coordinator has to ask itself.
    const unfollowed =
      "The user's request stays, but you could not be set up to be woken for it. Call github_write kind merge again in a few minutes, without asking the user again.";
    if (decision.kind === "refused") {
      if (decision.cause === "failed") await input.request?.end();
      throw new Error(
        `This pull request does not merge by itself: ${decision.reason}${
          kept === "followed"
            ? " The user's request stays: you are woken when it can merge."
            : kept === "unfollowed"
              ? ` ${unfollowed}`
              : ""
        }`,
      );
    }
    if (kept === "unfollowed")
      throw new Error(
        `Not merged yet: ${decision.reason} The affected tests run by themselves. ${unfollowed}`,
      );
    throw new Error(
      `Not merged yet: ${decision.reason} The affected tests run by themselves, so do not retry. You are woken when they end; ${
        input.mode === "autonomous"
          ? "merge it then"
          : kept === "followed"
            ? "the user's request stays, so merge it then without asking again"
            : "the user's request ended, so ask them then"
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
      ...(ready.checksUnreadable
        ? ["GitHub's checks could not be read. They did not hold the merge."]
        : []),
    ],
    ...(release ? { release } : {}),
    ...(owner.environmentId ? { environmentId: owner.environmentId } : {}),
  };
}

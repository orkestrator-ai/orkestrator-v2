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
import { environmentIsDeleting } from "../commands/pr-monitor.js";
import { coordinatorNodeTarget } from "../commands/registry-coordinator-nodes.js";
import {
  mergeHoldOf,
  readPullRequestHeadBranch,
  readReadyMerge,
  readUnmetRequiredChecks,
  requiredChecksMessage,
  type GitHubFetch,
} from "../git/index.js";
import {
  NOT_TESTED_REPORT,
  readPipelineEvidence,
  type MergeDecision,
} from "../merge-decisions/index.js";
import type { Environment } from "../models.js";
import type { CoordinatorCaller } from "./action-scope.js";
import {
  environmentsOnBranch,
  machinesWithProject,
  searchMachines,
  type RemoteEnvironmentMatch,
  type SearchedPullRequest,
} from "./merge-environment-search.js";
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
  /** Whose answer this is, when several environments were asked. */
  place?: MergeRequestPlace;
  /** Gives back the turn another machine keeps for this merge. */
  release?: () => Promise<void>;
}>;

export interface CoordinatorMergeDecision {
  input: ReadyMerge;
  /** False: only the pipeline's results decide, and GitHub's own rules. */
  requireChecks: boolean;
  /** What the merge leaves open; while checks decide, only which machine could not be asked. */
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
  target: {
    nodeId: string;
    environmentId: string;
    prUrl: string;
    request?: string;
    /** Its environment did not record this pull request: tell that machine first. */
    record?: boolean;
    /** Why the merge waits while that machine cannot be reached; absent when unknown. */
    unreachable?: string;
  },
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
      if (target.unreachable) throw new Error(target.unreachable);
      if (await remoteChecksOff(context, nodeId, environmentId))
        throw new Error(
          "Not merged yet: the machine its environment is on cannot be reached, and its pipeline results decide this merge. Try again once it is connected.",
        );
      return { decision: { kind: "checks-required" } };
    }
    const scope = { projectId: remote.projectId, environmentId };
    for (let attempt = 1; ; attempt += 1) {
      try {
        if (target.record)
          await remote.call("set_environment_pr", recordedAs(environmentId, prUrl));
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

/** An open pull request as `set_environment_pr` takes it; the monitor reads the rest. */
const recordedAs = (environmentId: string, prUrl: string) => ({
  environmentId,
  prUrl,
  prState: "open" as const,
  hasMergeConflicts: null,
});

const refused = (reason: string): { decision: MergeDecision } => ({
  decision: { kind: "refused", reason },
});

const hasOther = (url: string): { decision: MergeDecision } =>
  refused(
    `The environment on its branch has another open pull request, ${url}, and its results count for that one.`,
  );

interface Owner {
  environmentId?: string;
  place?: MergeRequestPlace;
  decide: Decide;
}
type Candidate = Owner & { place: MergeRequestPlace };

/**
 * Several environments on one branch, or on the same pull request: each one's
 * results count, so the first that does not allow the merge answers for all.
 */
function allOf(candidates: readonly Candidate[]): Owner {
  const [only, ...others] = candidates;
  if (only && others.length === 0) return only;
  const environmentId = candidates.find((item) => item.environmentId)?.environmentId;
  return {
    ...(environmentId ? { environmentId } : {}),
    decide: async (input) => {
      const releases: Array<() => Promise<void>> = [];
      const release = async (): Promise<void> => {
        for (const giveBack of releases) await giveBack();
      };
      const reports: string[][] = [];
      try {
        for (const { place, decide } of candidates) {
          const answer = await decide(input);
          if (answer.decision.kind !== "ready") {
            await release();
            return { ...answer, place };
          }
          if (answer.release) releases.push(answer.release);
          reports.push(answer.decision.report);
        }
      } catch (error) {
        await release();
        throw error;
      }
      const tested = reports.filter((report) => !report.includes(NOT_TESTED_REPORT));
      const report = [...new Set((tested.length > 0 ? tested : reports).flat())];
      return { decision: { kind: "ready", report }, release };
    },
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
  readHead: () => Promise<Omit<SearchedPullRequest, "url">>,
): Promise<Owner | { unasked: string } | null> {
  const service = context.mergeDecisions;
  if (!service) return null;
  // Autonomous, one standing permission covers every attempt.
  const request = mode === "autonomous" ? mode : requestedAt;
  const here = (await context.storage.loadEnvironments()).filter(
    (environment) => environment.projectId === caller.projectId,
  );
  const { projectId, coordinatorId } = caller;
  const decideHere = (environment: Environment, url: string): Candidate => ({
    environmentId: environment.id,
    place: { environmentId: environment.id, prUrl: url },
    decide: async (input) => ({
      decision: await service.decide({
        environmentId: environment.id,
        prUrl: url,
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
  });
  const local = here.find(
    (environment) => !environment.deletionRequestedAt && sameUrl(environment.prUrl, prUrl),
  );
  if (local) return (await service.requiresChecks()) ? null : decideHere(local, local.prUrl!);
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
  // Nobody here knows the pull request, so its branch says which environment it is from.
  const checksDecide = await service.requiresChecks();
  const machines = await machinesWithProject(context, projectId);
  if (checksDecide && machines.length === 0) return null;
  const pull = { url: prUrl, ...(await readHead()) };
  const own = pull.headBranch ? await environmentsOnBranch(here, pull.headBranch) : [];
  if (own.length > 0 && checksDecide) return null;
  const { found, unasked } = await searchMachines(context, caller, machines, pull);
  const everywhere: Candidate[] = [
    ...own.map((environment): Candidate => {
      const candidate = decideHere(environment, prUrl);
      return {
        ...candidate,
        decide: async (input) =>
          (await recordHere(context, environment.id, prUrl)) ?? candidate.decide(input),
      };
    }),
    ...found.map((match): Candidate => {
      const place = { environmentId: match.environmentId, nodeId: match.nodeId, prUrl };
      const decide = remoteDecide(
        context,
        caller,
        {
          ...place,
          record: !match.recorded,
          ...(request ? { request: `${coordinatorId}:${request}` } : {}),
          ...(checksDecide ? {} : { unreachable: unreachable(match) }),
        },
        sleep,
      );
      return {
        place,
        decide: async (input) => {
          if (match.otherPullRequest) return hasOther(match.otherPullRequest);
          // The pipeline records the pull request itself, once it has checked it.
          if (match.building && !match.recorded && !match.lastKnown)
            return refused("Its build pipeline is still working.");
          return decide(input);
        },
      };
    }),
  ];
  // One that recorded this pull request is its environment; a branch is only the next best sign.
  const recorded = found.filter((match) => match.recorded).map((match) => match.environmentId);
  const owners = recorded.length
    ? everywhere.filter(({ place }) => place.nodeId && recorded.includes(place.environmentId))
    : everywhere;
  if (owners.length > 0) return allOf(owners);
  if (checksDecide) return null;
  if (unasked.length > 0)
    return {
      unasked: `No environment of this pull request was found, but ${unasked.join(" and ")} could not be asked and may have one with pipeline or Multi Review results. GitHub's checks decide this merge instead.`,
    };
  return {
    decide: async () => ({
      decision: {
        kind: "ready",
        report: [
          "No environment has this pull request's branch any more, so no pipeline or Multi Review results were found. It merged on the setting alone.",
        ],
      },
    }),
  };
}

const unreachable = ({ nodeName }: RemoteEnvironmentMatch): string =>
  `Not merged yet: an environment on ${nodeName} is on this pull request's branch, and ${nodeName} cannot be reached to say whether its results allow the merge. Try again once it is connected.`;

/**
 * Records the pull request on this machine's environment of its branch, so its
 * results, its merge check and its row are about the same one. Answers instead
 * when it must not: a pipeline that still works records its own.
 */
async function recordHere(
  context: CommandContext,
  environmentId: string,
  prUrl: string,
): Promise<{ decision: MergeDecision } | null> {
  const { storage, runtime } = context;
  const environment = await storage.getEnvironment(environmentId);
  if (!environment || environmentIsDeleting(environment))
    return refused("Its environment is being deleted. Try again once it is gone.");
  if (!sameUrl(environment.prUrl, prUrl)) {
    if (environment.prUrl && environment.prState === "open") return hasOther(environment.prUrl);
    const evidence = await readPipelineEvidence(storage, { ...environment, prUrl });
    if (evidence?.status === "running")
      return refused(evidence.reason ?? "Its pipeline is still working.");
    await storage.updateEnvironment(environmentId, {
      prUrl,
      prState: "open",
      hasMergeConflicts: null,
    });
    void runtime.prMonitor.sync(context).catch(() => undefined);
  }
  return null;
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
  const strict = async (note?: string): Promise<CoordinatorMergeDecision> => {
    try {
      return {
        input: await readReadyMerge(token, ref, options),
        requireChecks: true,
        ...(note ? { report: [note] } : {}),
      };
    } catch (error) {
      // The same error, because its caller reads which checks it is about.
      if (note && error instanceof Error) error.message = `${error.message} ${note}`;
      throw error;
    }
  };
  const sleep = input.sleep ?? Bun.sleep;
  const owner = await decider(
    context,
    caller,
    input.url,
    input.mode,
    input.request?.requestedAt,
    sleep,
    async () => ({ ref, headBranch: await readPullRequestHeadBranch(token, ref, options) }),
  );
  if (!owner) return strict();
  if ("unasked" in owner) return strict(owner.unasked);
  const ready = await readWithoutChecks(token, ref, options, sleep);
  await input.assertOwned?.(ready, ready.viewerLogin);
  const {
    decision,
    release,
    place = owner.place,
  } = await owner.decide({
    headSha: ready.expectedHeadSha,
    baseRef: ready.expectedBaseRef,
  });
  if (decision.kind === "checks-required") return strict();
  if (decision.kind !== "ready") {
    log.info("pr.merge-held", { ...caller, number: ref.number, decision: decision.kind });
    const waits = decision.kind === "testing" || decision.cause === "held";
    const kept = waits && place ? await input.request?.keep(place) : undefined;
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

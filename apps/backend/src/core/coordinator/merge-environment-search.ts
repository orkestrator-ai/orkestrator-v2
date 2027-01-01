/**
 * Finds the environments a pull request may belong to: those that recorded it
 * and those on its branch, on this machine and on the connected ones that have
 * the project.
 */
import type { GitHubPullRequestRef } from "@orkestrator/protocol/github-pull-requests";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import {
  NODE_SUMMARY_ENVIRONMENT_READ_ARGS,
  repositoryHint,
  type NodeSummary,
} from "@orkestrator/protocol/node-summaries";
import type { CommandContext } from "../commands/index.js";
import { environmentIsDeleting, readCheckoutBranches } from "../commands/pr-monitor.js";
import {
  coordinatorNodeTarget,
  type CoordinatorNodeTarget,
} from "../commands/registry-coordinator-nodes.js";
import type { Environment } from "../models.js";
import { isProjectHomeEnvironment } from "../project-home-environment.js";
import type { CoordinatorCaller } from "./action-scope.js";

const log = createLogger("coordinator");

/** A pull request as the search compares it: one repository, one branch. */
export interface SearchedPullRequest {
  url: string;
  ref: GitHubPullRequestRef;
  /** Its branch in the project's own repository, or null for a fork's. */
  headBranch: string | null;
}

export interface RemoteEnvironmentMatch {
  nodeId: string;
  nodeName: string;
  environmentId: string;
  /** It recorded this pull request, rather than only being on its branch. */
  recorded: boolean;
  /** Another open pull request it recorded, which is not replaced. */
  otherPullRequest?: string;
  /** A build pipeline works in it. */
  building: boolean;
  /** Known from its last summary only: the machine did not answer now. */
  lastKnown: boolean;
}

type RemoteRow = Environment & { buildActive?: boolean; checkoutBranch?: string };

const sameUrl = (left: unknown, right: string): boolean =>
  typeof left === "string" && left.toLowerCase() === right.toLowerCase();

/** The connected machines with a copy of the project; none for a machine in leaf mode. */
export async function machinesWithProject(
  context: CommandContext,
  projectId: string,
): Promise<NodeSummary[]> {
  if (!context.nodePortal || !context.nodes) return [];
  const status = await context.nodes.status();
  if (status.mode === "leaf") return [];
  const hint = repositoryHint((await context.storage.getProject(projectId))?.gitUrl);
  if (!hint) return [];
  const { nodes } = await context.nodePortal.summaries();
  return nodes.filter(
    (node) =>
      node.nodeId !== status.nodeId &&
      (node.projects.some((project) => project.repositoryHint === hint) ||
        // Connected, but nothing was read from it yet: it may have the project.
        (node.available && node.loadedAt === null)),
  );
}

/** This machine's environments of the project whose checkout is on the pull request's branch. */
export async function environmentsOnBranch(
  environments: readonly Environment[],
  headBranch: string,
): Promise<Environment[]> {
  // An agent may have switched a checkout to another branch than the recorded one,
  // so that one alone finds the wrong environment and hides the right one.
  const branches = await readCheckoutBranches(environments);
  return environments.filter((environment) => branches.get(environment.id) === headBranch);
}

/** A connected machine's environments for the pull request, as it says now. */
export interface RemoteReading {
  matches: RemoteEnvironmentMatch[];
  /**
   * It has environments whose checkout could be on the branch, and its version
   * does not say which branch a checkout is on.
   */
  unsure: boolean;
}

/** What that machine says now. Older versions answer with the same rows, without checkouts. */
export async function readRemoteEnvironments(
  remote: CoordinatorNodeTarget,
  nodeId: string,
  pull: SearchedPullRequest,
): Promise<RemoteReading> {
  const rows = await remote.call<unknown>("get_environment_snapshots", {
    projectId: remote.projectId,
    ...NODE_SUMMARY_ENVIRONMENT_READ_ARGS,
    includeCheckoutBranch: true,
  });
  if (!Array.isArray(rows)) throw new Error("Its environments could not be read.");
  let unsure = false;
  const matches = (rows as RemoteRow[]).flatMap((row) => {
    if (environmentIsDeleting(row) || isProjectHomeEnvironment(row)) return [];
    const recorded = sameUrl(row.prUrl, pull.url);
    const other = !recorded && row.prUrl && row.prState === "open" ? row.prUrl : undefined;
    if (!recorded && (!pull.headBranch || (row.checkoutBranch ?? row.branch) !== pull.headBranch)) {
      if (pull.headBranch && row.checkoutBranch === undefined && !other) unsure = true;
      return [];
    }
    return [
      {
        nodeId,
        nodeName: remote.nodeName,
        environmentId: row.id,
        recorded,
        ...(other ? { otherPullRequest: other } : {}),
        building: row.buildActive === true,
        lastKnown: false,
      },
    ];
  });
  return { matches, unsure };
}

/** What its summary last said, for a machine that does not answer. */
function lastKnown(
  node: NodeSummary,
  hint: string | undefined,
  pull: SearchedPullRequest,
): RemoteEnvironmentMatch[] {
  const projects = new Set(
    node.projects
      .filter((project) => hint && project.repositoryHint === hint)
      .map((project) => project.ref.projectId),
  );
  return node.environments.flatMap((row) => {
    if (row.deleting || row.isProjectHome || !projects.has(row.projectId)) return [];
    const { prRef } = row;
    const recorded =
      prRef !== undefined &&
      prRef.number === pull.ref.number &&
      prRef.owner.toLowerCase() === pull.ref.owner.toLowerCase() &&
      prRef.repo.toLowerCase() === pull.ref.repo.toLowerCase();
    if (!recorded && (!pull.headBranch || row.branch !== pull.headBranch)) return [];
    return [
      {
        nodeId: node.nodeId,
        nodeName: node.view.displayName,
        environmentId: row.ref.environmentId,
        recorded,
        building: row.buildActive === true,
        lastKnown: true,
      },
    ];
  });
}

/**
 * Asks every machine with the project. `unasked` names the ones that did not
 * answer and `unsure` those whose answer leaves it open, so nobody claims that
 * no machine has the environment.
 */
export async function searchMachines(
  context: CommandContext,
  caller: CoordinatorCaller,
  machines: readonly NodeSummary[],
  pull: SearchedPullRequest,
): Promise<{ found: RemoteEnvironmentMatch[]; unasked: string[]; unsure: string[] }> {
  const hint = repositoryHint((await context.storage.getProject(caller.projectId))?.gitUrl);
  const unasked: string[] = [];
  const unsure: string[] = [];
  const answers = await Promise.all(
    machines.map(async (node) => {
      try {
        if (!node.available) throw new Error("It is not connected.");
        const remote = await coordinatorNodeTarget(context, caller, node.nodeId);
        const reading = await readRemoteEnvironments(remote, node.nodeId, pull);
        if (reading.unsure) unsure.push(node.view.displayName);
        return reading.matches;
      } catch (error) {
        log.warn("pr.merge-decision-unavailable", {
          nodeId: node.nodeId,
          error: formatLogError(error),
        });
        unasked.push(node.view.displayName);
        return lastKnown(node, hint, pull);
      }
    }),
  );
  return { found: answers.flat(), unasked: unasked.sort(), unsure: unsure.sort() };
}

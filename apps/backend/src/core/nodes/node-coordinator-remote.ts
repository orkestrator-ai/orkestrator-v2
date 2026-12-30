import type { AgentRegistrySnapshot } from "@orkestrator/protocol/agent-registry";
import { joinMultiReviewTesting } from "@orkestrator/protocol/multi-review";
import { nodeWorkerTurnChangedEvent } from "@orkestrator/protocol/contract/domains/events";
import type { NodeSummariesResult } from "@orkestrator/protocol/node-summaries";
import { RESOURCE_CHANGED_EVENT, type ResourceChange } from "@orkestrator/protocol/resource-events";

import { nativeTab } from "../control-shared-actions.js";
import {
  type CoordinatorRemoteAccess,
  type CoordinatorWaiting,
  lastAssistantText,
  type MailCollection,
  type PipelineWorkerReading,
  pipelineWorkerRun,
  prReadingFrom,
  readPipelineWorker,
  type RemotePullRequestReading,
  type RemoteWork,
  type RemoteWorkerState,
  type RemoteWorkflowRecord,
  waitingBlocker,
} from "../coordinator/index.js";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import type { WorkerPlanView } from "@orkestrator/protocol/worker-plans";

const log = createLogger("coordinator");

/**
 * The command node's reads of coordinator work on the nodes it controls,
 * through the node link, and the edges that make them prompt: a node's
 * relayed environment and workflow changes settle remote delegations and
 * observe remote workflows within seconds rather than on the next sweep.
 *
 * Reads only, apart from pausing the countdown of a plan a coordinator has
 * just been told about. A node that is not connected, or a call that fails, reads as
 * `"unavailable"`, which callers treat as no news.
 */

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

export interface NodeCoordinatorRemoteDeps {
  /** Route one read to a node; resolves `{ outcome: "ok", result }` when it answered. */
  invokeOnNode(input: {
    nodeId: string;
    command: string;
    args: Record<string, unknown>;
  }): Promise<{ outcome: string; result?: unknown }>;
  summaries(nodeIds?: string[]): Promise<NodeSummariesResult>;
  /** Collect a node's outbox now (the mail collector); see `CoordinatorRemoteAccess.collectMail`. */
  collectMail?(
    nodeId: string,
    from?: { environmentId: string; tabId: string },
  ): Promise<MailCollection>;
  /** The node registry's controlled node ids (`NodeService.registeredNodeIds`). */
  registeredNodeIds?(): Promise<ReadonlySet<string> | null>;
}

/** A routed read, or `"unavailable"` when the node did not answer. */
async function read<T>(
  deps: NodeCoordinatorRemoteDeps,
  nodeId: string,
  command: string,
  args: Record<string, unknown>,
): Promise<T | "unavailable"> {
  try {
    const routed = await deps.invokeOnNode({ nodeId, command, args });
    return routed.outcome === "ok" ? (routed.result as T) : "unavailable";
  } catch {
    return "unavailable";
  }
}

export class NodeCoordinatorRemote implements CoordinatorRemoteAccess {
  constructor(private readonly deps: NodeCoordinatorRemoteDeps) {}

  async workerState(
    nodeId: string,
    environmentId: string,
    tabId: string,
  ): Promise<RemoteWorkerState> {
    const environment = await read<unknown>(this.deps, nodeId, "get_environment", {
      environmentId,
    });
    if (environment === "unavailable") return "unavailable";
    const run = tabId ? pipelineWorkerRun(tabId) : null;
    const workflow = run ? await this.workflow(nodeId, run.kind, run.id) : "unavailable";
    const pipelineWorker: PipelineWorkerReading | null =
      workflow === "unavailable" ? null : readPipelineWorker(tabId, workflow?.snapshot ?? null);
    const worker = pipelineWorker ? { pipelineWorker } : {};
    if (!isRecord(environment)) return { environment: "missing", tab: "unknown", ...worker };
    const name = typeof environment.name === "string" ? environment.name : undefined;
    const lifecycle =
      environment.deletionRequestedAt || environment.lifecycleOperation === "deleting"
        ? "deleting"
        : environment.status === "error"
          ? "error"
          : environment.status === "stopped"
            ? "stopped"
            : environment.status === "creating"
              ? "creating"
              : "running";
    if (!tabId || (lifecycle !== "running" && lifecycle !== "stopped")) {
      return { environment: lifecycle, tab: "unknown", ...(name ? { name } : {}), ...worker };
    }
    // Its run did not answer, or not in a shape this build reads: no news.
    if (run && !pipelineWorker) return "unavailable";
    if (pipelineWorker?.ended)
      return { environment: lifecycle, tab: "idle", ...(name ? { name } : {}), ...worker };
    const pending = await read<{ requestPending?: unknown; backgroundWorkPending?: unknown }>(
      this.deps,
      nodeId,
      "get_worker_request_state",
      { environmentId, tabId },
    );
    if (pending === "unavailable") return "unavailable";
    const requestPending = pending?.requestPending === true;
    if (lifecycle === "stopped") {
      return { environment: lifecycle, tab: "unknown", ...(name ? { name } : {}), requestPending };
    }
    // The registry lists tabs, and such a worker has none. Between turns it is
    // still its run's live worker, so its idle is no turn end: `unknown`, as the
    // registry says of it on its own node. Only its run says that it ended.
    if (pipelineWorker)
      return {
        environment: lifecycle,
        tab: pipelineWorker.turn === "working" ? "working" : "unknown",
        ...(name ? { name } : {}),
        requestPending,
        ...worker,
      };
    const registry = await read<AgentRegistrySnapshot>(this.deps, nodeId, "get_agent_registry", {
      ...(typeof environment.projectId === "string" ? { projectId: environment.projectId } : {}),
      environmentId,
    });
    if (registry === "unavailable") return "unavailable";
    const entry = (
      isRecord(registry) && Array.isArray(registry.entries) ? registry.entries : []
    ).find((candidate) => candidate.environmentId === environmentId && candidate.tabId === tabId);
    return {
      environment: lifecycle,
      tab: entry?.state ?? "unknown",
      ...(name ? { name } : {}),
      requestPending,
      backgroundWorkPending: pending?.backgroundWorkPending === true,
      goalRunning: entry?.goal?.running === true,
    };
  }

  async collectMail(
    nodeId: string,
    from?: { environmentId: string; tabId: string },
  ): Promise<MailCollection> {
    if (!this.deps.collectMail) return false;
    return from ? this.deps.collectMail(nodeId, from) : this.deps.collectMail(nodeId);
  }

  async lastAssistantExcerpt(
    nodeId: string,
    environmentId: string,
    tabId: string,
  ): Promise<string | undefined> {
    const projection = await this.workerRead(
      nodeId,
      environmentId,
      tabId,
      (logicalSessionKey, agent) => [
        "get_native_agent_projection",
        { environmentId, agent, logicalSessionKey, messageLimit: 5 },
      ],
    );
    return projection ? lastAssistantText(projection.messages) : undefined;
  }

  async waitingBlocker(
    nodeId: string,
    environmentId: string,
    tabId: string,
  ): Promise<CoordinatorWaiting | undefined> {
    // Session state only: the interactions need no transcript read. Every node
    // in the support window serves this command (since #670).
    const update = await this.workerRead(
      nodeId,
      environmentId,
      tabId,
      (logicalSessionKey, agent) => [
        "get_native_agent_session_state_update",
        { environmentId, agent, logicalSessionKey, viewVersion: 1, forceSnapshot: true },
      ],
    );
    const state =
      update?.status === "snapshot" && isRecord(update.value) ? update.value : undefined;
    return state ? waitingBlocker(state.interactions) : undefined;
  }

  async holdWaitingPlan(nodeId: string, environmentId: string, tabId: string): Promise<void> {
    let identity: JsonRecord = {};
    const update = await this.workerRead(
      nodeId,
      environmentId,
      tabId,
      (logicalSessionKey, agent) => {
        identity = { environmentId, agent, logicalSessionKey };
        return [
          "get_native_agent_session_state_update",
          { ...identity, viewVersion: 1, forceSnapshot: true },
        ];
      },
    );
    const interactions =
      update?.status === "snapshot" && isRecord(update.value) ? update.value.interactions : [];
    const plan = (Array.isArray(interactions) ? interactions : []).find(
      (item) => isRecord(item) && item.kind === "plan-approval" && item.state === "pending",
    );
    if (plan && !(isRecord(plan.hold) && plan.hold.heldAt !== undefined))
      await read(this.deps, nodeId, "hold_native_agent_interaction", {
        ...identity,
        interactionId: plan.id,
        held: true,
      });
  }

  async workerPlan(nodeId: string, environmentId: string, tabId: string) {
    const view = await read<unknown>(this.deps, nodeId, "read_worker_plan", {
      environmentId,
      tabId,
    });
    return isRecord(view) ? (view as unknown as WorkerPlanView) : undefined;
  }

  /** One read of the worker tab's native session on its node, or undefined when it cannot be read. */
  private async workerRead(
    nodeId: string,
    environmentId: string,
    tabId: string,
    command: (logicalSessionKey: string, agent: unknown) => [string, JsonRecord],
  ): Promise<JsonRecord | undefined> {
    const layout = await read<unknown>(this.deps, nodeId, "get_pane_layout", { environmentId });
    if (layout === "unavailable") return undefined;
    const native = nativeTab(layout, tabId);
    if (!native) return undefined;
    const [name, args] = command(`env-${environmentId}:${tabId}`, native.agent);
    const result = await read<unknown>(this.deps, nodeId, name, args);
    return result === "unavailable" || !isRecord(result) ? undefined : result;
  }

  async workflow(
    nodeId: string,
    kind: "build-pipeline" | "multi-review",
    id: string,
  ): Promise<RemoteWorkflowRecord | null | "unavailable"> {
    const value = await read<unknown>(
      this.deps,
      nodeId,
      kind === "build-pipeline" ? "get_build_pipeline" : "get_multi_review_workflow",
      kind === "build-pipeline" ? { pipelineId: id } : { workflowId: id },
    );
    if (value === "unavailable") return "unavailable";
    if (!isRecord(value) || !("snapshot" in value)) return null;
    return {
      snapshot: joinMultiReviewTesting(value),
      ...(typeof value.revision === "number" ? { revision: value.revision } : {}),
      ...(typeof value.updatedAt === "string" ? { updatedAt: value.updatedAt } : {}),
      ...(typeof value.environmentId === "string" ? { environmentId: value.environmentId } : {}),
    };
  }

  async environmentPr(
    nodeId: string,
    environmentId: string,
  ): Promise<{ prUrl?: unknown; prState?: unknown }> {
    const environment = await read<unknown>(this.deps, nodeId, "get_environment", {
      environmentId,
    });
    if (!isRecord(environment)) return {};
    return { prUrl: environment.prUrl, prState: environment.prState };
  }

  async pullRequestReading(
    nodeId: string,
    environmentId: string,
  ): Promise<RemotePullRequestReading | null | "unavailable"> {
    const environment = await read<unknown>(this.deps, nodeId, "get_environment", {
      environmentId,
      includeFinalPrState: true,
    });
    if (environment === "unavailable") return "unavailable";
    if (!isRecord(environment)) return null;
    // The node relays its monitor's health in its summaries (#1470); a
    // node that predates it, or summaries that are not current, never vouch.
    const summaries = await this.deps.summaries([nodeId]).catch(() => null);
    const node = summaries?.nodes.find((entry) => entry.nodeId === nodeId);
    const row = node?.environments.find((entry) => entry.ref.environmentId === environmentId);
    const current = node?.available === true && node.freshness === "current";
    return {
      reading: prReadingFrom(environment, {
        prMonitorConfirmed: current && row?.prMonitorConfirmed === true,
        prCheckSummary: row?.prCheckSummary ?? null,
        prViewerCanMerge: row?.prViewerCanMerge ?? null,
        // A node that does not say keeps requiring checks, as it always did.
        ...(typeof row?.prRequireChecks === "boolean"
          ? { prRequireChecks: row.prRequireChecks }
          : {}),
      }),
      ...(typeof environment.name === "string" ? { name: environment.name } : {}),
      ...(environment.finalPrState === true ||
      environment.deletionRequestedAt ||
      environment.lifecycleOperation === "deleting"
        ? { deleting: true }
        : {}),
    };
  }

  async workGone(nodeId: string, work: RemoteWork): Promise<boolean | "unavailable"> {
    let environmentId: unknown = work.id;
    if (work.kind !== "environment") {
      const workflow = await read<unknown>(
        this.deps,
        nodeId,
        work.kind === "build-pipeline" ? "get_build_pipeline" : "get_multi_review_workflow",
        work.kind === "build-pipeline" ? { pipelineId: work.id } : { workflowId: work.id },
      );
      if (workflow === "unavailable") return "unavailable";
      if (workflow === null) return true;
      if (!isRecord(workflow)) return false;
      environmentId =
        workflow.environmentId ??
        (isRecord(workflow.snapshot) ? workflow.snapshot.environmentId : undefined);
    }
    if (typeof environmentId !== "string" || !environmentId) return false;
    const environment = await read<unknown>(this.deps, nodeId, "get_environment", {
      environmentId,
    });
    // Only an explicit null is "no such environment"; any other shape is not evidence.
    return environment === "unavailable" ? "unavailable" : environment === null;
  }

  registeredNodeIds(): Promise<ReadonlySet<string> | null> {
    if (!this.deps.registeredNodeIds) return Promise.reject(new Error("Node registry unavailable"));
    return this.deps.registeredNodeIds();
  }

  async nodeName(nodeId: string): Promise<string> {
    const summaries = await this.deps.summaries([nodeId]);
    return summaries.nodes[0]?.view.displayName ?? nodeId;
  }
}

const SETTLE_DEBOUNCE_MS = 1_500;

/**
 * Turn a node's relayed resource changes and turn edges into prompt coordinator work:
 * settle the delegations an environment answers, and observe a workflow's
 * new state. Debounced per resource, since a running environment saves often.
 *
 * A turn the node reports as completed is handed on with the time it was heard
 * here: the worker may be working again when the debounced read reaches it.
 *
 * The returned function stops listening and drops what is still scheduled.
 */
export function bridgeRemoteCoordinatorEvents(input: {
  onNodeEvent(listener: (event: string, payload: unknown, nodeId: string) => void): () => void;
  /**
   * `completedTurns`: when each tab's latest completed turn was heard of, by tab.
   * Resolves to how long to wait before looking once more, when what it read was
   * too early to tell a quick answer from a request that has not started.
   */
  settleRemoteWorker(
    nodeId: string,
    environmentId: string,
    completedTurns: ReadonlyMap<string, number>,
  ): Promise<number | undefined>;
  noteRemoteWorkflowChange(
    nodeId: string,
    kind: "multi-review" | "build-pipeline",
    id: string,
  ): void;
  /** An environment's record or PR monitor health changed there (followed pull requests). */
  noteRemotePullRequestChange?(nodeId: string, environmentId: string): void;
  /** An environment, review or pipeline was deleted there, so its records may be clearable. */
  noteRemoteWorkDeleted?(nodeId: string, work: RemoteWork): void;
  timers?: {
    setTimeout(callback: () => void, ms: number): unknown;
    clearTimeout(timer: unknown): void;
  };
}): () => void {
  const timers = input.timers ?? {
    setTimeout: (callback: () => void, ms: number): unknown => setTimeout(callback, ms),
    clearTimeout: (timer: unknown) => clearTimeout(timer as ReturnType<typeof setTimeout>),
  };
  let stopped = false;
  const scheduled = new Set<unknown>();
  const schedule = (callback: () => void, ms: number): void => {
    if (stopped) return;
    const timer = timers.setTimeout(() => {
      scheduled.delete(timer);
      if (!stopped) callback();
    }, ms);
    scheduled.add(timer);
    (timer as { unref?: () => void } | null)?.unref?.();
  };
  /** Settles waiting out the debounce, with the completed turns heard meanwhile. */
  const pending = new Map<string, Map<string, number>>();
  /** Workers with one more look scheduled; at most one each. */
  const lookingAgain = new Set<string>();
  const settle = (
    nodeId: string,
    environmentId: string,
    completedTurns: ReadonlyMap<string, number>,
  ): void => {
    input.settleRemoteWorker(nodeId, environmentId, completedTurns).then(
      (lookAgainInMs) => {
        const key = `${nodeId}\0${environmentId}`;
        if (lookAgainInMs === undefined || lookingAgain.has(key)) return;
        lookingAgain.add(key);
        schedule(() => {
          lookingAgain.delete(key);
          settle(nodeId, environmentId, new Map());
        }, lookAgainInMs);
      },
      (error: unknown) => {
        log.warn("remote-worker.settle-failed", { error: formatLogError(error) });
      },
    );
  };
  const settleSoon = (nodeId: string, environmentId: string, completedTabId?: string) => {
    const key = `${nodeId}\0${environmentId}`;
    const waiting = pending.get(key);
    const completedTurns = waiting ?? new Map<string, number>();
    if (completedTabId) completedTurns.set(completedTabId, Date.now());
    if (waiting) return;
    pending.set(key, completedTurns);
    schedule(() => {
      pending.delete(key);
      settle(nodeId, environmentId, completedTurns);
    }, SETTLE_DEBOUNCE_MS);
  };
  const unsubscribe = input.onNodeEvent((event, payload, nodeId) => {
    if (event === nodeWorkerTurnChangedEvent.name) {
      if (isRecord(payload) && typeof payload.environmentId === "string")
        settleSoon(
          nodeId,
          payload.environmentId,
          typeof payload.completedTabId === "string" ? payload.completedTabId : undefined,
        );
      return;
    }
    if (event !== RESOURCE_CHANGED_EVENT || !isRecord(payload)) return;
    const change = payload as Partial<ResourceChange>;
    if (typeof change.id !== "string") return;
    if (change.resource === "multi-review" || change.resource === "build-pipeline") {
      if (change.deleted === true)
        input.noteRemoteWorkDeleted?.(nodeId, { kind: change.resource, id: change.id });
      input.noteRemoteWorkflowChange(nodeId, change.resource, change.id);
      return;
    }
    if (change.resource === "environment-pr-health") {
      input.noteRemotePullRequestChange?.(nodeId, change.id);
      return;
    }
    if (change.resource !== "environment") return;
    if (change.deleted === true)
      input.noteRemoteWorkDeleted?.(nodeId, { kind: "environment", id: change.id });
    input.noteRemotePullRequestChange?.(nodeId, change.id);
    settleSoon(nodeId, change.id);
  });
  return () => {
    stopped = true;
    unsubscribe();
    for (const timer of scheduled) timers.clearTimeout(timer);
    scheduled.clear();
  };
}

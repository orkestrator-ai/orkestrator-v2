import type { AgentTabState } from "@orkestrator/protocol/agent-registry";
import type { WorkerPlanView } from "@orkestrator/protocol/worker-plans";
import type { PipelineWorkerReading } from "./pipeline-worker-runs.js";
import type { CoordinatorPrReading } from "./pr-status.js";
import type { CoordinatorWaiting } from "./status-wakes.js";

/**
 * Whether one sender's mail arrived. When it failed only because agent mail
 * here is full, the last item of the node's outbox that sender waits with.
 */
export type MailCollection = boolean | { noRoomThrough: number };

/**
 * How the coordinator reads work it started on another node.
 *
 * A coordinator's delegations and workflow associations stay on the command
 * node, with the `nodeId` of the node that holds the resource. Settling a
 * delegation and reducing a workflow to a status wake need that resource's
 * state, which only its node has: this is the read side of the node link the
 * coordinator service and status wakes use for it. Every read is bounded and
 * content-free apart from an assistant excerpt, exactly as the local reads.
 *
 * `"unavailable"` means the node cannot be asked right now (not connected, or
 * the call failed). Callers treat it as "no news": a delegation is never
 * closed and a wake never sent on the strength of a node that did not answer.
 */
export type RemoteWorkerState =
  | "unavailable"
  | {
      /** The environment's lifecycle on its node. */
      environment: "missing" | "deleting" | "error" | "stopped" | "running" | "creating";
      /** The worker tab's turn state; `unknown` when its node does not report it. */
      tab: AgentTabState | "unknown";
      name?: string;
      /**
       * Coordinator mail to that tab has not reached a turn yet, so the turn
       * that ends now cannot be its answer (always false for older nodes).
       */
      requestPending?: boolean;
      /** Raw activity continues after the worker's turn ended (absent on older nodes). */
      backgroundWorkPending?: boolean;
      /** A goal will start the tab's next turn, so its idle is the loop's (absent on older nodes). */
      goalRunning?: boolean;
      /** For a build pipeline or Multi Review worker: what its run says about it. */
      pipelineWorker?: PipelineWorkerReading;
    };

/** A workflow's persisted record on its node: what the local status reducers read. */
export interface RemoteWorkflowRecord {
  snapshot: unknown;
  revision?: number;
  updatedAt?: string;
  environmentId?: string;
}

/** A followed pull request on another node, as `CoordinatorRemoteAccess.pullRequestReading` reads it. */
export interface RemotePullRequestReading {
  reading: CoordinatorPrReading;
  name?: string;
  /** The worker is being deleted there: report a final merge, then stop following. */
  deleting?: boolean;
}

/** A piece of work on another node, as `CoordinatorRemoteAccess.workGone` asks about it. */
export interface RemoteWork {
  kind: "environment" | "build-pipeline" | "multi-review";
  id: string;
}

export interface CoordinatorRemoteAccess {
  workerState(nodeId: string, environmentId: string, tabId: string): Promise<RemoteWorkerState>;
  /** The worker's last assistant text, best effort. */
  lastAssistantExcerpt(
    nodeId: string,
    environmentId: string,
    tabId: string,
  ): Promise<string | undefined>;
  /** What the worker's pending interactions block it on, best effort. */
  waitingBlocker?(
    nodeId: string,
    environmentId: string,
    tabId: string,
  ): Promise<CoordinatorWaiting | undefined>;
  /** Pause the countdown of the plan that worker waits on, best effort. */
  holdWaitingPlan?(nodeId: string, environmentId: string, tabId: string): Promise<void>;
  /** Whether that worker is planning or waits on a plan; undefined on an older node. */
  workerPlan?(
    nodeId: string,
    environmentId: string,
    tabId: string,
  ): Promise<Pick<WorkerPlanView, "state" | "ownedByUser"> | undefined>;
  workflow(
    nodeId: string,
    kind: "build-pipeline" | "multi-review",
    id: string,
  ): Promise<RemoteWorkflowRecord | null | "unavailable">;
  /** An environment's PR fields, for a review's auto-PR report. */
  environmentPr(
    nodeId: string,
    environmentId: string,
  ): Promise<{ prUrl?: unknown; prState?: unknown }>;
  /**
   * A worker's pull request reading for a followed PR: its environment record
   * on the node, with the monitor health that node relays in its summaries.
   * Null when the environment is gone there.
   */
  pullRequestReading?(
    nodeId: string,
    environmentId: string,
  ): Promise<RemotePullRequestReading | null | "unavailable">;
  /**
   * Whether the node says it no longer has this work. True only when the node
   * answered that there is no such record: the environment, or for a review or
   * pipeline the workflow itself or the environment it ran in.
   */
  workGone?(nodeId: string, work: RemoteWork): Promise<boolean | "unavailable">;
  nodeName(nodeId: string): Promise<string>;
  /**
   * Collect a node's outbox. Without `from`, true only after a complete drain,
   * including coalesced follow-ups. With it, true once the outbox was read to
   * its end and none of that sender's mail failed to deliver, whatever else
   * did: one undeliverable item must not hold every delegation on the node.
   * `no-room` when that sender's mail failed only because mail here is full.
   */
  collectMail?(
    nodeId: string,
    from?: { environmentId: string; tabId: string },
  ): Promise<MailCollection>;
  /**
   * Every node this command node still controls. A record naming any other
   * node is released on the sweep (`node-release.ts`). `null` when no node
   * registry was ever written; rejects when it cannot be read whole. Neither
   * is evidence that a node is gone.
   */
  registeredNodeIds?(): Promise<ReadonlySet<string> | null>;
}

/**
 * The portal: what the command node this client is connected to knows about
 * its other nodes. Everything here is a call on the window's command scope
 * (`./command-scope`, plan item 5004), whichever node the window shows.
 *
 * The command node keeps the registry, the links and a live read model of
 * every node's projects and environments; this client only reads that model
 * (`get_node_summaries`) and refreshes on `node-summary-changed`. It holds no
 * other node's credential and keeps no per-node runtime of its own. Commands
 * for another node's resources go through the command node
 * (`invoke_on_node`), which routes them to the owner.
 */

import type { AgentsMdChange, AgentsMdSection } from "@orkestrator/protocol/agents-md-orkestrator";
import type { HostRestartImpact } from "@orkestrator/protocol/host-maintenance";
import type { EnvironmentDeletionPreview } from "@orkestrator/protocol/coordinator";
import type { DeletionWait } from "@orkestrator/protocol/environment-deletion-follow";
import type { RootChangeFile } from "@orkestrator/protocol/coordinator-surfaces";
import type { AgentInteractionQuestionAnswer } from "@orkestrator/protocol/agent-interactions";
import type { WorkerQuestionRelay } from "@orkestrator/protocol/worker-question-relay";
import type { ProjectHomeMessage } from "@orkestrator/protocol/project-home-message";
import { createStore, type StoreApi } from "zustand/vanilla";
import {
  isNodeReadCommand,
  NODE_STATUS_CHANGED_EVENT,
  NODES_CHANGED_EVENT,
  type NodeStatus,
} from "@orkestrator/protocol/command-nodes";
import type { BackendId } from "@orkestrator/protocol/federation";
import {
  BACKEND_PROFILE_CHANGED_EVENT,
  parseBackendProfile,
  type BackendProfile,
} from "@orkestrator/protocol/backend-profile";
import {
  isSummaryIconHash,
  MAX_SUMMARY_CHANGED_PROJECTS,
  NODE_SUMMARY_CHANGED_EVENT,
  NODE_OUTCOMES_CHANGED_EVENT,
  type NodeSummary,
} from "@orkestrator/protocol/node-summaries";
import type { MachineRelease } from "@orkestrator/protocol/fleet-currency";
import { invoke } from "@/lib/native/backend";
import { coordinatorApi } from "@/lib/node-scope/domains/coordinator";
import { backendClientOver } from "@/lib/node-scope/domains/invoke-over";
import { domainApi } from "@/lib/node-scope/domains/domain-api";
import { nodeMailClient } from "@orkestrator/protocol/contract/domains/node-mail";
import { NO_ARGS, nodesApiOver, portalNodesApi } from "@/lib/node-scope/domains/nodes";
import { listen, NATIVE_EVENT_STREAM_CONNECTED_EVENT } from "@/lib/native/events";
import { commandScopeInvoke, commandScopeListen } from "./command-scope";

export interface PortalState {
  /** This (command) node's identity, once known. */
  selfId: BackendId | null;
  status: NodeStatus | null;
  nodes: NodeSummary[];
  /**
   * The command node's own version and hello domains, which every machine's
   * is compared with (plan item 5006); null until read, or from a command
   * node that predates them.
   */
  commandRelease: MachineRelease | null;
  loaded: boolean;
  /**
   * A node list has been read at least once. `loaded` is also set by a read
   * that failed, so only this says `nodes` is the command node's roster and a
   * machine missing from it was removed rather than not yet read.
   */
  rosterKnown?: boolean;
  /** The connected backend runs without the command-node portal. */
  unsupported: boolean;
  /** Bumped when a routed write's outcome became unknown (the notices re-read). */
  outcomesRevision: number;
}

const REFRESH_DEBOUNCE_MS = 100;

/** Structural equality of two JSON-shaped values; the portal's state is plain data. */
function sameData(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  return JSON.stringify(left) === JSON.stringify(right);
}

/**
 * `next` with every node whose content equals the held one replaced by the
 * held object, and the held array itself when nothing changed, so a
 * consumer of one node does not re-render for another (R-4 of the
 * 2026-12-05 efficiency review).
 */
function keepEqualNodes(held: NodeSummary[], next: NodeSummary[]): NodeSummary[] {
  const byId = new Map(held.map((node) => [node.nodeId, node]));
  let changed = held.length !== next.length;
  const merged = next.map((node, index) => {
    const previous = byId.get(node.nodeId);
    if (previous && sameData(previous, node)) {
      if (held[index] !== previous) changed = true;
      return previous;
    }
    changed = true;
    return node;
  });
  return changed ? merged : held;
}

function normalizeNodeEnvironments(node: NodeSummary): NodeSummary {
  // Supported command nodes can still omit these fields. Publish the same
  // nullable shape as current producers before the sidebar consumes it.
  if (!Array.isArray(node.environments)) return node;
  return {
    ...node,
    environments: node.environments.map((environment) => ({
      ...environment,
      deleteFailure:
        typeof environment.deleteFailure === "string" ? environment.deleteFailure : null,
      deletingSince:
        typeof environment.deletingSince === "string" ? environment.deletingSince : null,
    })),
  };
}

/**
 * The icon bytes the window holds, by hash: a read lists these hashes so the
 * command node sends their names alone (network-bytes 2003).
 */
function heldIcons(nodes: readonly NodeSummary[]): Map<string, string> {
  const held = new Map<string, string>();
  for (const node of nodes) {
    for (const project of node.projects ?? []) {
      if (project.icon && isSummaryIconHash(project.iconHash))
        held.set(project.iconHash, project.icon);
    }
  }
  return held;
}

/** The read arguments that name held icons, or none when the window holds no named icon. */
function iconArgs(held: ReadonlyMap<string, string>): { knownIconHashes?: string[] } {
  return held.size > 0 ? { knownIconHashes: Array.from(held.keys()).slice(0, 500) } : {};
}

/**
 * `node` with each icon the command node sent by name alone filled in from
 * `held`. A name the window does not hold leaves the project without an
 * icon; the next whole read brings it.
 */
function withHeldIcons(node: NodeSummary, held: ReadonlyMap<string, string>): NodeSummary {
  if (
    !Array.isArray(node.projects) ||
    !node.projects.some((project) => !project.icon && project.iconHash)
  ) {
    return node;
  }
  return {
    ...node,
    projects: node.projects.map((project) => {
      if (project.icon || !project.iconHash) return project;
      const icon = held.get(project.iconHash);
      return icon ? { ...project, icon } : project;
    }),
  };
}

/**
 * A node read for some projects only (`fresh.projectIds`) merged over the
 * held node: those projects' rows are replaced, every other project keeps
 * the rows held for it, in the fresh project order. A whole read replaces.
 */
function mergeProjectRead(held: NodeSummary | undefined, fresh: NodeSummary): NodeSummary {
  const { projectIds, ...node } = fresh;
  if (!Array.isArray(projectIds)) return fresh;
  if (!held) return node;
  const read = new Set(projectIds);
  const rows = new Map<string, NodeSummary["environments"]>();
  for (const environment of [
    ...held.environments.filter((row) => !read.has(row.projectId)),
    ...node.environments,
  ]) {
    const list = rows.get(environment.projectId) ?? [];
    list.push(environment);
    rows.set(environment.projectId, list);
  }
  return {
    ...node,
    environments: node.projects.flatMap((project) => rows.get(project.ref.projectId) ?? []),
  };
}

/** A routed write's answer was lost; the command node recorded it against the node. */
export class OutcomeUnknownError extends Error {
  constructor(
    readonly nodeId: BackendId,
    readonly command: string,
    readonly requestKey: string,
  ) {
    super(
      "The connection was lost before the machine answered. Check its state before trying again; nothing will be resent automatically.",
    );
    this.name = "OutcomeUnknownError";
  }
}

export class PortalStore {
  readonly store: StoreApi<PortalState> = createStore<PortalState>(() => ({
    selfId: null,
    status: null,
    nodes: [],
    commandRelease: null,
    loaded: false,
    unsupported: false,
    outcomesRevision: 0,
  }));
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private refreshing: Promise<void> | null = null;
  /** A whole read is owed: the registry, the status or the stream changed. */
  private fullPending = false;
  /**
   * Nodes whose summary changed since the last read, read on their own: only
   * the named projects' rows when the event named them, else the whole node
   * (`null`).
   */
  private readonly pendingNodes = new Map<BackendId, Set<string> | null>();
  private unlisteners: Array<() => void> = [];
  private started = 0;

  /** Start observing; reference-counted. The last release stops the subscriptions only. */
  start(): () => void {
    this.started += 1;
    if (this.started === 1) {
      void this.refresh();
      const listenFor = (event: string, handler: (payload: unknown) => void) => {
        void commandScopeListen<unknown>(event, ({ payload }) => handler(payload)).then((stop) => {
          if (this.started === 0) stop();
          else this.unlisteners.push(stop);
        });
      };
      // A summary change names its node: only that node is read again. The
      // command node's own summary (announced on every local change once a
      // reader asked for it) is not held here, so it reads nothing.
      // An event that names projects reads only their rows (network-bytes
      // 2003); a missed one is still found by the full read on reconnect.
      listenFor(NODE_SUMMARY_CHANGED_EVENT, (payload) => {
        const change = payload as { nodeId?: unknown; projectIds?: unknown } | null;
        const nodeId = change?.nodeId;
        if (typeof nodeId !== "string") return this.scheduleRefresh();
        const { selfId, nodes } = this.store.getState();
        if (nodeId !== selfId || nodes.some((node) => node.nodeId === nodeId)) {
          const projectIds =
            Array.isArray(change?.projectIds) &&
            change.projectIds.length > 0 &&
            change.projectIds.length <= MAX_SUMMARY_CHANGED_PROJECTS &&
            change.projectIds.every((id) => typeof id === "string")
              ? (change.projectIds as string[])
              : undefined;
          this.scheduleRefresh(nodeId as BackendId, projectIds);
        }
      });
      // The registry, the status, or a stream that may have missed events:
      // everything is read again, which is also how a missed per-node event
      // is reconciled.
      for (const event of [
        NODES_CHANGED_EVENT,
        NODE_STATUS_CHANGED_EVENT,
        NATIVE_EVENT_STREAM_CONNECTED_EVENT,
      ]) {
        listenFor(event, () => this.scheduleRefresh());
      }
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.started -= 1;
      if (this.started > 0) return;
      for (const stop of this.unlisteners) stop();
      this.unlisteners = [];
      if (this.refreshTimer) clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    };
  }

  getState(): PortalState {
    return this.store.getState();
  }

  node(nodeId: string): NodeSummary | null {
    return this.store.getState().nodes.find((node) => node.nodeId === nodeId) ?? null;
  }

  /**
   * Read again soon: only `nodeId` when one is named, else everything; only
   * `projectIds`' rows of that node when they are named.
   */
  scheduleRefresh(nodeId?: BackendId, projectIds?: readonly string[]): void {
    if (nodeId === undefined) this.fullPending = true;
    else {
      const pending = this.pendingNodes.get(nodeId);
      if (!projectIds) this.pendingNodes.set(nodeId, null);
      else if (pending === undefined) this.pendingNodes.set(nodeId, new Set(projectIds));
      else if (pending !== null) for (const projectId of projectIds) pending.add(projectId);
    }
    if (this.refreshTimer) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      void this.flush();
    }, REFRESH_DEBOUNCE_MS);
  }

  /** Read everything now. */
  refresh(): Promise<void> {
    this.fullPending = true;
    return this.flush();
  }

  /** Runs what is owed, one read at a time; anything owed meanwhile runs next. */
  private flush(): Promise<void> {
    if (this.refreshing) return this.refreshing;
    const full = this.fullPending || !this.store.getState().loaded;
    const pending = full ? [] : Array.from(this.pendingNodes);
    this.fullPending = false;
    this.pendingNodes.clear();
    if (!full && pending.length === 0) return Promise.resolve();
    const run = (full ? this.read() : this.readPending(pending)).finally(() => {
      this.refreshing = null;
      if (this.fullPending || this.pendingNodes.size > 0) void this.flush();
    });
    this.refreshing = run;
    return run;
  }

  /**
   * The owed node reads: whole nodes in one read, and the nodes owed only
   * some projects' rows in another, naming the union of those projects (ids
   * are unique, so another node's id selects nothing there).
   */
  private async readPending(pending: Array<[BackendId, Set<string> | null]>): Promise<void> {
    const whole = pending.filter(([, projects]) => projects === null).map(([nodeId]) => nodeId);
    const scoped = pending.filter((entry): entry is [BackendId, Set<string>] => entry[1] !== null);
    const projectIds = Array.from(new Set(scoped.flatMap(([, projects]) => Array.from(projects))));
    if (whole.length > 0) await this.readNodes(whole);
    if (scoped.length === 0) return;
    if (projectIds.length > MAX_SUMMARY_CHANGED_PROJECTS) {
      await this.readNodes(scoped.map(([nodeId]) => nodeId));
      return;
    }
    await this.readNodes(
      scoped.map(([nodeId]) => nodeId),
      projectIds,
    );
  }

  /**
   * Re-read the named nodes alone and merge them in. A node the window does
   * not hold yet, or one the command node no longer lists, changes the
   * registry's shape, so that is read whole instead. With `projectIds`, only
   * those projects' rows are read; a command node that predates that answers
   * whole nodes, which replace the held ones as before.
   */
  private async readNodes(nodeIds: BackendId[], projectIds?: string[]): Promise<void> {
    const icons = heldIcons(this.store.getState().nodes);
    let value: Awaited<ReturnType<ReturnType<typeof portalNodesApi>["get_node_summaries"]>>;
    try {
      value = await portalNodesApi().get_node_summaries({
        nodeIds,
        ...(projectIds ? { projectIds } : {}),
        ...iconArgs(icons),
      });
    } catch {
      // Reconcile once through the full read. A failed full read keeps the
      // last snapshot and waits for the next notification or reconnect.
      this.fullPending = true;
      return;
    }
    if (
      !value ||
      !Array.isArray(value.nodes) ||
      value.nodes.some(
        (node) =>
          !node ||
          typeof node.nodeId !== "string" ||
          !Array.isArray(node.projects) ||
          !Array.isArray(node.environments),
      )
    ) {
      this.fullPending = true;
      return;
    }
    // Only the nodes asked for, even from a command node that answered more.
    const wanted = new Set<string>(nodeIds);
    const read = new Map(
      value.nodes.filter((node) => wanted.has(node.nodeId)).map((node) => [node.nodeId, node]),
    );
    const held = this.store.getState().nodes;
    const known = new Set(held.map((node) => node.nodeId));
    if (nodeIds.some((nodeId) => !read.has(nodeId) || !known.has(nodeId))) {
      this.fullPending = true;
      return;
    }
    const next = held.map((node) => {
      const fresh = read.get(node.nodeId);
      return fresh
        ? normalizeNodeEnvironments(mergeProjectRead(node, withHeldIcons(fresh, icons)))
        : node;
    });
    const nodes = keepEqualNodes(held, next);
    if (nodes !== held) this.store.setState({ nodes });
  }

  private async read(): Promise<void> {
    // Status and summaries are read independently, so a non-command
    // backend still reports its status.
    const icons = heldIcons(this.store.getState().nodes);
    const [status, summaries] = await Promise.allSettled([
      portalNodesApi().get_node_status(NO_ARGS),
      portalNodesApi().get_node_summaries(iconArgs(icons)),
    ]);
    const statusValue = status.status === "fulfilled" ? status.value : null;
    const summariesValue =
      summaries.status === "fulfilled" && summaries.value && Array.isArray(summaries.value.nodes)
        ? summaries.value
        : null;
    const failure = status.status === "rejected" ? status.reason : null;
    const message = failure instanceof Error ? failure.message : failure ? String(failure) : "";
    this.store.setState((state) => {
      const status = statusValue ?? state.status;
      const commandRelease = summariesValue
        ? summariesValue.selfVersion
          ? { version: summariesValue.selfVersion, domains: summariesValue.selfDomains ?? null }
          : null
        : state.commandRelease;
      const next: PortalState = {
        ...state,
        selfId: summariesValue?.selfId ?? statusValue?.nodeId ?? state.selfId,
        // Equal values keep their held objects, so selectors see no change.
        status: sameData(status, state.status) ? state.status : status,
        nodes: summariesValue
          ? keepEqualNodes(
              state.nodes,
              summariesValue.nodes.map((node) =>
                normalizeNodeEnvironments(withHeldIcons(node, icons)),
              ),
            )
          : state.nodes,
        commandRelease: sameData(commandRelease, state.commandRelease)
          ? state.commandRelease
          : commandRelease,
        loaded: true,
        ...(summariesValue && !state.rosterKnown ? { rosterKnown: true } : {}),
        // A backend without the portal; any other failure is a passing one.
        unsupported: /not available in this backend/i.test(message),
      };
      // An unchanged read publishes nothing at all.
      return (Object.keys(next) as Array<keyof PortalState>).every(
        (key) => next[key] === state[key],
      )
        ? state
        : next;
    });
  }

  /**
   * Run a command on another node through the command node. The destination
   * is the reference the caller captured; nothing falls back to this node.
   */
  async invokeOnNode<T>(
    nodeId: BackendId,
    command: string,
    args: Record<string, unknown> = {},
    requestKey: string = crypto.randomUUID(),
  ): Promise<T> {
    // The command node's own resources are its ordinary commands.
    if (nodeId === this.store.getState().selfId) {
      const result = await commandScopeInvoke<T>(command, args);
      if (!isNodeReadCommand(command)) this.scheduleRefresh();
      return result;
    }
    const routed = await portalNodesApi().invoke_on_node({ nodeId, command, args, requestKey });
    if (routed.outcome === "unknown") {
      this.store.setState((state) => ({ outcomesRevision: state.outcomesRevision + 1 }));
      throw new OutcomeUnknownError(nodeId, command, routed.requestKey);
    }
    // The write changed that node: its summary is read again, alone.
    if (!isNodeReadCommand(command)) this.scheduleRefresh(nodeId);
    return routed.result as T;
  }
}

export interface NodeOutcomeRecord {
  outcomeId: string;
  nodeId: string;
  command: string;
  requestKey: string;
  recordedAt: string;
}

/** The profile (name and colour) of the machine the window's workspace is on. */
export async function getWorkspaceProfile(): Promise<BackendProfile> {
  return parseBackendProfile(await nodesApiOver(invoke).get_backend_profile(NO_ARGS));
}

export function listenWorkspaceProfile(
  onProfile: (profile: BackendProfile) => void,
): Promise<() => void> {
  return listen<unknown>(BACKEND_PROFILE_CHANGED_EVENT, ({ payload }) => {
    try {
      onProfile(parseBackendProfile(payload));
    } catch {
      // A malformed event changes nothing.
    }
  });
}

/** Outcome-unknown records the command node keeps for a node. */
export async function listNodeOutcomes(nodeId: string): Promise<NodeOutcomeRecord[]> {
  const value = await portalNodesApi().list_node_outcomes({ nodeId });
  return Array.isArray(value) ? value : [];
}

/** How long outcome and node summary changes are gathered before lists are read again. */
export const NODE_OUTCOMES_REFRESH_DEBOUNCE_MS = 250;

type NodeOutcomesEntry = {
  listeners: Set<(outcomes: NodeOutcomeRecord[]) => void>;
  value: NodeOutcomeRecord[] | null;
  reading: Promise<void> | null;
  dirty: boolean;
  timer: ReturnType<typeof setTimeout> | null;
};

/**
 * One window's view of the outcome-unknown records, shared by every notice
 * that shows them. Each sidebar machine section used to read its own list on
 * every `node-summary-changed` for any node, so N sections cost N reads per
 * event. Here one subscription serves them all: a change re-reads only the
 * node it names, after a short debounce, with one read in flight per node.
 */
export class NodeOutcomesStore {
  private readonly entries = new Map<string, NodeOutcomesEntry>();
  private unlisteners: Array<() => void> = [];
  private listening = false;
  private listeningGeneration = 0;

  constructor(
    private readonly read: (nodeId: string) => Promise<NodeOutcomeRecord[]> = listNodeOutcomes,
    private readonly listenTo: typeof commandScopeListen = commandScopeListen,
  ) {}

  /** Calls `listener` with the node's records now (when held) and on every change. */
  subscribe(nodeId: string, listener: (outcomes: NodeOutcomeRecord[]) => void): () => void {
    let entry = this.entries.get(nodeId);
    if (!entry) {
      entry = { listeners: new Set(), value: null, reading: null, dirty: false, timer: null };
      this.entries.set(nodeId, entry);
    }
    const fresh = entry.listeners.size === 0;
    entry.listeners.add(listener);
    this.startListening();
    if (entry.value) listener(entry.value);
    // A node nobody watched may have changed unobserved; read it once.
    if (fresh) void this.refresh(nodeId);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const current = this.entries.get(nodeId);
      if (!current) return;
      current.listeners.delete(listener);
      if (current.listeners.size > 0) return;
      if (current.timer) clearTimeout(current.timer);
      current.timer = null;
      if (!current.reading) this.entries.delete(nodeId);
      if (![...this.entries.values()].some((other) => other.listeners.size > 0)) {
        this.stopListening();
      }
    };
  }

  /** Re-reads one node's records now, sharing a read already in flight. */
  refresh(nodeId: string): Promise<void> {
    const entry = this.entries.get(nodeId);
    if (!entry || entry.listeners.size === 0) return Promise.resolve();
    if (entry.reading) {
      entry.dirty = true;
      return entry.reading;
    }
    const run = this.read(nodeId)
      .then((outcomes) => {
        entry.value = outcomes;
        for (const listener of Array.from(entry.listeners)) listener(outcomes);
      })
      .catch(() => undefined)
      .finally(() => {
        entry.reading = null;
        if (entry.listeners.size === 0) {
          if (this.entries.get(nodeId) === entry) this.entries.delete(nodeId);
          return;
        }
        if (entry.dirty) {
          entry.dirty = false;
          void this.refresh(nodeId);
        }
      });
    entry.reading = run;
    return run;
  }

  /** Re-reads every watched node. */
  refreshAll(): void {
    for (const nodeId of Array.from(this.entries.keys())) this.scheduleRefresh(nodeId);
  }

  private scheduleRefresh(nodeId: string): void {
    const entry = this.entries.get(nodeId);
    if (!entry || entry.listeners.size === 0 || entry.timer) return;
    entry.timer = setTimeout(() => {
      entry.timer = null;
      void this.refresh(nodeId);
    }, NODE_OUTCOMES_REFRESH_DEBOUNCE_MS);
  }

  private startListening(): void {
    if (this.listening) return;
    this.listening = true;
    const generation = ++this.listeningGeneration;
    const attach = (event: string, handler: (payload: unknown) => void) => {
      void this.listenTo<unknown>(event, ({ payload }) => {
        if (this.listening && generation === this.listeningGeneration) handler(payload);
      })
        .then((stop) => {
          if (this.listening && generation === this.listeningGeneration)
            this.unlisteners.push(stop);
          else stop();
        })
        .catch(() => undefined);
    };
    const refreshChangedNode = (payload: unknown) => {
      const nodeId = (payload as { nodeId?: unknown } | null)?.nodeId;
      if (typeof nodeId === "string") this.scheduleRefresh(nodeId);
      else this.refreshAll();
    };
    attach(NODE_SUMMARY_CHANGED_EVENT, refreshChangedNode);
    attach(NODE_OUTCOMES_CHANGED_EVENT, refreshChangedNode);
    // Records written while the stream was down arrive with no event.
    attach(NATIVE_EVENT_STREAM_CONNECTED_EVENT, () => this.refreshAll());
  }

  private stopListening(): void {
    if (!this.listening) return;
    this.listening = false;
    this.listeningGeneration += 1;
    for (const stop of this.unlisteners) stop();
    this.unlisteners = [];
  }
}

/** One per window, like {@link portalStore}. */
export const nodeOutcomesStore = new NodeOutcomesStore();

export async function dismissNodeOutcome(outcomeId: string): Promise<void> {
  await portalNodesApi().dismiss_node_outcome({ outcomeId });
}

export interface NodeActionRequestView {
  /** Assigned by the window from the subscription, never taken from the wire.
   * Absent for the command node. The target can be a different machine. */
  owner?: BackendId;
  ownerName?: string;
  requestId: string;
  kind:
    | "delete-environment"
    | "delete-environments"
    | "create-project"
    | "update-project-files"
    | "reveal-env-value"
    | "apply-root-changes"
    | "update-agents-md"
    | "switch-agent-account"
    | "answer-worker-question"
    | "message-project-home"
    | "restart-machines";
  targets: Array<{
    nodeId: string;
    nodeName: string;
    environmentId?: string;
    environmentName?: string;
    deletion?: EnvironmentDeletionPreview;
    projectId?: string;
    /** `apply-root-changes` for a worker on another node: that node's copy of the project. */
    nodeProjectId?: string;
    projectName?: string;
    location?: string;
    gitRemote?: string;
    files?: string[];
    keys?: string[];
    /** `switch-agent-account`: the provider and the login to make active. */
    platform?: string;
    accountId?: string;
    accountLabel?: string;
  }>;
  reason?: string;
  /** The coordinator that asked; its project is the one a copy request copies. */
  requestedBy?: { projectId: string };
  /** `update-agents-md`: the proposed changes to the ## Orkestrator section. */
  agentsMd?: { changes: AgentsMdChange[] };
  /** `answer-worker-question`: the worker's question and the coordinator's proposed answer. */
  workerQuestion?: WorkerQuestionRelay;
  /** `message-project-home`: the coordinator's message, held for approval. */
  projectHomeMessage?: ProjectHomeMessage;
  /** `restart-machines`: what it would interrupt on each target, in their order; null when unreadable. */
  machineRestarts?: { machines: Array<{ nodeId: string; impact?: HostRestartImpact | null }> };
  /** Why the user is asked although Settings lets coordinators act without asking. */
  askedBecause?: string;
  /** When its owner stops accepting a decision. */
  expiresAt?: string;
  state: string;
  /**
   * Why the owner cannot carry out an approval now (it no longer reaches a
   * target). The request can only be rejected until that changes.
   */
  approvalUnavailable?: string;
  /** `url`: the pull request an `update-agents-md` approval opened. */
  result?: {
    code: string;
    message: string;
    url?: string;
    /** `delete-environments`: what happened to each target. */
    deletions?: Array<{
      nodeId: string;
      environmentId: string;
      status: "deleted" | "failed" | "outcome-unknown" | "not-attempted";
      reason?: string;
      /** It was sent, and its end is awaited. */
      waiting?: DeletionWait;
    }>;
  };
}

/** Bind all steps of a review to the coordinator that stored it. */
function actionInvoke(owner?: BackendId): typeof commandScopeInvoke {
  return owner
    ? (command, args) => portalStore.invokeOnNode(owner, command, args)
    : commandScopeInvoke;
}

export function remoteAccessApi(owner?: BackendId) {
  return nodesApiOver(actionInvoke(owner));
}
function actionApi(owner?: BackendId) {
  return domainApi(backendClientOver(actionInvoke(owner)), nodeMailClient);
}

/**
 * A node's pending requests as sent: open records, unchecked. The window's
 * watcher checks each row on its own (`action-request-rows.ts`).
 */
export async function listNodeActionRequests(owner?: BackendId): Promise<unknown[]> {
  const value: unknown = await actionApi(owner).actionRequests({ pendingOnly: true });
  if (!Array.isArray(value)) throw new Error("Invalid pending approvals list.");
  return value;
}

/** One request as it stands, answered or not: what a lost answer has to be read from. */
export async function readNodeActionRequest(
  requestId: string,
  owner?: BackendId,
): Promise<(NodeActionRequestView & { approval?: { merge?: boolean } }) | null> {
  const requests: readonly unknown[] = await actionApi(owner).actionRequests({ requestId });
  return (
    (requests as NodeActionRequestView[]).find((entry) => entry.requestId === requestId) ?? null
  );
}

export async function resolveNodeActionRequest(
  requestId: string,
  decision: "approve" | "reject",
  /**
   * A copy request's final location and files, an AGENTS.md request's
   * entries, or a worker question's answers, as the user settled them.
   */
  approval?: {
    location?: string;
    paths?: string[];
    rememberFiles?: boolean;
    changes?: AgentsMdChange[];
    /** An AGENTS.md request: merge the pull request too, not only open it. */
    merge?: boolean;
    answers?: AgentInteractionQuestionAnswer[];
  },
  owner?: BackendId,
  /** The caller reads the end of a deletion that takes longer. */
  detach = false,
): Promise<NodeActionRequestView> {
  // The request is an open record (every key kept); `NodeActionRequestView` is its shape.
  return actionApi(owner).resolveActionRequest({
    requestId,
    decision,
    ...(approval ? { approval } : {}),
    ...(detach ? { detach } : {}),
  }) as Promise<unknown> as Promise<NodeActionRequestView>;
}

/** The ## Orkestrator section on the latest base branch, for an AGENTS.md request's review. */
export interface AgentsMdPreview {
  baseBranch: string;
  baseCommit: string;
  fetched: boolean;
  fetchError?: string;
  fileExists: boolean;
  section: AgentsMdSection;
  nodeName?: string;
}

export async function previewAgentsMdUpdate(
  requestId: string,
  owner?: BackendId,
): Promise<AgentsMdPreview> {
  // The section's own shape is the web's (`AgentsMdSection`); the definition keeps it open.
  return nodesApiOver(actionInvoke(owner)).preview_agents_md_update({
    requestId,
  }) as Promise<AgentsMdPreview>;
}

/**
 * The project checkout's uncommitted changes, for the user to pick which go
 * to a worker when approving an `apply-root-changes` request. Read-only.
 */
export async function listProjectRootChanges(
  projectId: string,
  owner?: BackendId,
): Promise<RootChangesListing> {
  // The listing's own shape is the web's; the definition keeps its records open.
  return coordinatorApi(backendClientOver(actionInvoke(owner))).list_project_root_changes({
    projectId,
  }) as Promise<RootChangesListing>;
}

export interface RootChangesListing {
  files: RootChangeFile[];
  truncated: boolean;
  conflicts: number;
  headCommit: string | null;
}

/** One portal per window: it reads the window's command scope. */
export const portalStore = new PortalStore();

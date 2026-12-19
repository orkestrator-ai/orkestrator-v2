import { AGENT_USAGE_READINGS_CHANGED_EVENT } from "@orkestrator/protocol/agent-account-shared-usage";
import { nodeSummaryChangedEvent } from "@orkestrator/protocol/contract/domains/events";
import type { BackendEmit } from "../backend-emit.js";
import {
  BACKEND_PROFILE_CHANGED_EVENT,
  parseBackendProfile,
  parseBuildCommit,
  type BackendProfile,
} from "@orkestrator/protocol/backend-profile";
import type { NodeListResult, NodeView } from "@orkestrator/protocol/command-nodes";
import type { BackendId } from "@orkestrator/protocol/federation";
import { NATIVE_EVENT_STREAM_CONNECTED_EVENT } from "@orkestrator/protocol/gateway-event-stream";
import {
  MAX_SUMMARY_CHANGED_PROJECTS,
  MAX_SUMMARY_ENVIRONMENTS_PER_PROJECT,
  MAX_SUMMARY_PROJECTS,
  boundedText,
  isSummaryIconHash,
  NODE_SUMMARY_ENVIRONMENT_READ_ARGS,
  toNodeEnvironmentSummary,
  toNodeProjectSummary,
  type NodeEnvironmentSummary,
  type NodeProjectSummary,
  type NodeSummariesResult,
  type NodeSummary,
  type SelfNodeSummary,
  type SummaryFreshness,
} from "@orkestrator/protocol/node-summaries";
import { coordinatorIdFromRuntimeId } from "@orkestrator/protocol/coordinator";
import {
  COORDINATOR_ACTIVITY_COMMAND,
  parseCoordinatorActivitySnapshot,
} from "@orkestrator/protocol/coordinator-activity";
import {
  NATIVE_AGENT_ACTIVITY_EVENT,
  parseNativeAgentActivityAnnouncement,
} from "@orkestrator/protocol/native-agent-observation";
import { RESOURCE_CHANGED_EVENT } from "@orkestrator/protocol/resource-events";
import { TICKET_SYNC_OUTBOX_READY_EVENT } from "@orkestrator/protocol/ticket-sync";
import type { NegotiatedDomains } from "@orkestrator/protocol/node-client";

import {
  boundSummaryIcons,
  MAX_KNOWN_ICON_HASHES,
  summaryIconHash,
  withoutSummaryIcon,
} from "./project-summary-icons.js";

import { BackendActivityJobs } from "../backend-activity-jobs.js";
import type { NodeEventTransport } from "./node-event-stream.js";
import { NodeEventHub, type NodeEventSubscription } from "./node-event-hub.js";

/**
 * The portal's live read model: for every connected node, its projects and
 * environments (names, status, activity), fed by the command node's own
 * subscription to that node's event stream. Ported from the renderer's
 * per-machine runtime, so clients no longer hold one per machine.
 *
 * - Reads are fenced by the link epoch: a late answer from an older
 *   connection never applies.
 * - An unavailable node keeps its last-known summaries, labelled stale;
 *   last-known state survives a command-node restart. Its version and build
 *   commit do not: those are read from the live link, so they are never
 *   reported stale.
 * - Summary reads are bounded and never fetch transcripts or content.
 * - Events keep summaries current; a re-read of every connected node every
 *   {@link SUMMARY_RECONCILE_MS} bounds how long any missed change (an event
 *   lost in transit, a change the node did not announce) can show.
 * - On request it also summarizes the command node itself, for a client
 *   whose workspace (and so whose full stores) is on another node.
 * - Network bytes (plan 2003): a project's rows are read conditionally on the
 *   digest of the rows last read, so an unchanged project answers in a few
 *   bytes; icons travel by hash, their bytes once per hash; an announcement
 *   names the projects whose rows changed, so a reader re-reads those alone;
 *   and a connection costs one hydrate, taken once the event stream is open.
 */

export interface ReadModelLink {
  readonly connected: boolean;
  readonly view: { epoch: number };
  /** The hello of the active route, when connected. */
  readonly hello?: {
    appVersion?: string;
    buildCommit?: string;
    domains?: NegotiatedDomains;
  } | null;
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
  transport(): NodeEventTransport | null;
}

export interface ReadModelNodes {
  selfIdentity(): Promise<BackendId>;
  selfProfile(): Promise<{ displayName: string; colorToken?: string }>;
  listNodes(): Promise<NodeListResult>;
  link(nodeId: BackendId): ReadModelLink | null;
  subscribe(listener: () => void): () => void;
  /** Cache a node's changed profile so its views show the new name and colour. */
  recordProfile(nodeId: BackendId, profile: BackendProfile): Promise<void>;
}

/** The command node's own commands, for its self summary. */
export interface ReadModelLocal {
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
}

type SummaryInvoke = ReadModelLocal["invoke"];

export interface ReadModelPersistence {
  load(): Promise<unknown>;
  save(value: unknown): Promise<void>;
}

/**
 * Event prefixes the read model needs from each node, and those its other
 * consumers (`onNodeEvent`) act on: the mail outbox's `node-outbox-ready`
 * (under `node-`) and ticket sync's `ticket-sync-outbox-ready`. The node's
 * gateway sends nothing outside these, so an announcement left off this list
 * is only noticed by the 60 s reconcile (found live, #2059).
 */
export const NODE_SUMMARY_EVENT_PREFIXES = [
  AGENT_USAGE_READINGS_CHANGED_EVENT,
  RESOURCE_CHANGED_EVENT,
  NATIVE_AGENT_ACTIVITY_EVENT,
  BACKEND_PROFILE_CHANGED_EVENT,
  TICKET_SYNC_OUTBOX_READY_EVENT,
  "node-",
] as const;

const SUMMARY_READ_CONCURRENCY = 4;
const REFRESH_DEBOUNCE_MS = 250;
/**
 * Least time between two `node-summary-changed` events for one node. Every
 * client re-reads its summaries on each one, so a busy node (a pipeline
 * checkpointing, activity timestamps moving) is announced at most this often;
 * the last change in a window is always announced at its end.
 */
export const NODE_SUMMARY_CHANGE_MIN_INTERVAL_MS = 1_000;
const NODE_SUMMARY_CHANGE_BATCH_MS = 50;
/** Last-resort re-read of every connected node's summaries. */
export const SUMMARY_RECONCILE_MS = 60_000;
const PERSIST_DEBOUNCE_MS = 5_000;
const MAX_PERSISTED_BYTES = 2 * 1024 * 1024;
/** The hello's own bound on `appVersion`. */
const MAX_NODE_VERSION_LENGTH = 64;

interface NodeState {
  nodeId: BackendId;
  epoch: number;
  freshness: SummaryFreshness;
  loadedAt: number | null;
  truncated: boolean;
  lastError: string | null;
  projects: NodeProjectSummary[];
  environmentsByProject: Map<string, NodeEnvironmentSummary[]>;
  /**
   * Each project's rows as last serialised, keyed by the very list it was
   * taken from: a list replaced by any other path no longer matches and is
   * serialised afresh, so a stale fingerprint can never hide a change.
   */
  environmentFingerprints: Map<string, { list: NodeEnvironmentSummary[]; json: string }>;
  /**
   * The node's digest of each project's rows as last read, so the next read
   * asks conditionally (plan 2003). Only for a project whose rows are held,
   * and never persisted: a restart reads every project whole once.
   */
  environmentDigests: Map<string, { digest: string; truncated: boolean }>;
  stream: NodeEventSubscription | null;
  streamEpoch: number;
  /** The shared stream is open (network-bytes 2015). */
  streamOpen: boolean;
  /**
   * Counts the stream's breaks in continuity: a fresh open, a reconcile frame
   * or a revision gap. Unchanged while it stays open means every event since
   * was delivered or replayed (network-bytes 2015).
   */
  streamBreaks: number;
  hydrating: Promise<void> | null;
  pendingRead: "full" | "activity" | null;
  dirtyProjects: Set<string>;
  refreshTimer: ReturnType<typeof setTimeout> | null;
  lastRevision: number | null;
  /** Counts the stream's openings; a hydrate records the one it started under. */
  openSeq: number;
  hydrateStartedSeq: number;
}

/** One project's freshly read rows, or the held ones when the node answered `unchanged`. */
interface EnvironmentRead {
  environments: NodeEnvironmentSummary[];
  truncated: boolean;
  digest?: string;
  unchanged?: true;
}

/** Projects whose rows changed, or `null` for "anything may have changed". */
type ChangedProjects = Set<string> | null;

/** The version a node's current connection announced; a dropped link has none. */
function connectedVersion(link: ReadModelLink | null): string | null {
  if (!link?.connected) return null;
  return boundedText(link.hello?.appVersion, MAX_NODE_VERSION_LENGTH) || null;
}

/** The commit a node's current connection announced; a dropped link or an older node has none. */
function connectedBuildCommit(link: ReadModelLink | null): string | null {
  if (!link?.connected) return null;
  return parseBuildCommit(link.hello?.buildCommit);
}

/**
 * The contract domains a node's current connection announced (plan item
 * 5006); `null` for a dropped link and for a hello without them (a release
 * from before domain contracts). The hello parser already bounds them.
 */
function connectedDomains(link: ReadModelLink | null): NegotiatedDomains | null {
  if (!link?.connected) return null;
  return link.hello?.domains ?? null;
}

/**
 * What clients see of one node's summaries apart from its rows, to skip
 * announcing an unchanged re-read. Rows are compared per project
 * ({@link environmentsJson}), so one project's re-read serialises that
 * project alone (G-3 of the 2026-12-05 efficiency review).
 */
function headerFingerprint(state: NodeState): string {
  return JSON.stringify([state.freshness, state.truncated, state.lastError, state.projects]);
}

/** A project's rows as JSON, reused while the same list is held. */
function environmentsJson(state: NodeState, projectId: string): string | null {
  const list = state.environmentsByProject.get(projectId);
  if (!list) return null;
  const cached = state.environmentFingerprints.get(projectId);
  if (cached?.list === list) return cached.json;
  const json = JSON.stringify(list);
  state.environmentFingerprints.set(projectId, { list, json });
  return json;
}

/**
 * Stores a project's freshly read rows; true when they differ from what was
 * held. Only the new list is serialised: the held one's text is cached.
 */
function replaceEnvironments(
  state: NodeState,
  projectId: string,
  list: NodeEnvironmentSummary[],
): boolean {
  const before = environmentsJson(state, projectId);
  const json = JSON.stringify(list);
  state.environmentsByProject.set(projectId, list);
  state.environmentFingerprints.set(projectId, { list, json });
  return json !== before;
}

/** What ticket sync pairs by: each project's id and repository identity. */
function projectListKey(projects: readonly NodeProjectSummary[]): string {
  return JSON.stringify(projects.map((project) => [project.ref.projectId, project.repositoryHint]));
}

export class NodeReadModel {
  private readonly states = new Map<BackendId, NodeState>();
  private readonly views = new Map<BackendId, NodeView>();
  private unsubscribe: (() => void) | null = null;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  /** Nodes to announce, each with the projects whose rows changed (`null`: the whole node). */
  private readonly changed = new Map<BackendId, ChangedProjects>();
  private changeTimer: ReturnType<typeof setTimeout> | null = null;
  private changeTimerDueAt: number | null = null;
  private readonly lastChangeEmittedAt = new Map<BackendId, number>();
  private reconcileJobs: BackendActivityJobs | null = null;
  private started = false;
  private readonly listeners = new Set<
    (event: string, payload: unknown, nodeId: BackendId) => void
  >();
  private readonly locationListeners = new Set<
    (nodeId: BackendId, locations: ReadonlyMap<string, string>) => void
  >();
  private readonly projectListeners = new Set<(nodeId: BackendId) => void>();
  private readonly self: {
    id: BackendId | null;
    summary: SelfNodeSummary | null;
    stale: boolean;
    reading: Promise<SelfNodeSummary | null> | null;
  } = { id: null, summary: null, stale: true, reading: null };

  constructor(
    private readonly options: {
      nodes: ReadModelNodes;
      emit: BackendEmit;
      persistence?: ReadModelPersistence;
      local?: ReadModelLocal;
      /** This node's own version and hello domains, reported beside every node's (5006). */
      selfHello?: () => Promise<{ appVersion: string; domains: NegotiatedDomains }>;
      fetchImpl?: typeof fetch;
      now?: () => number;
      /** Test seam; production uses {@link SUMMARY_RECONCILE_MS}. */
      reconcileMs?: number;
      /** Test seam for the per-node environment refresh debounce (250 ms). */
      refreshDebounceMs?: number;
      /** Test seam for {@link NODE_SUMMARY_CHANGE_MIN_INTERVAL_MS}. */
      changeMinIntervalMs?: number;
      /** The node streams shared with the relay (network-bytes 2015); one of its own otherwise. */
      eventHub?: NodeEventHub;
    },
  ) {
    this.eventHub =
      options.eventHub ??
      new NodeEventHub({
        link: (nodeId) => options.nodes.link(nodeId),
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      });
  }

  private readonly eventHub: NodeEventHub;

  /**
   * A token that stays the same while this node's stream stays open and
   * continuous (no fresh open, reconcile frame or revision gap), or `null`
   * while it is not open. The outbox polls slow down while it holds
   * (network-bytes 2015): the ready events arrive on this stream.
   */
  streamContinuity(nodeId: BackendId): number | null {
    const state = this.states.get(nodeId);
    if (!state?.stream || !state.streamOpen) return null;
    return state.streamBreaks;
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    await this.restore();
    this.unsubscribe = this.options.nodes.subscribe(() => void this.sync());
    await this.sync();
    if (!this.started) return;
    this.reconcileJobs = new BackendActivityJobs([
      {
        name: "node-summary-reconcile",
        kind: "node-summary-reconcile",
        priority: "discovery",
        intervalMs: this.options.reconcileMs ?? SUMMARY_RECONCILE_MS,
        run: () => this.reconcile(),
        onError: () => undefined,
      },
    ]);
    this.reconcileJobs.start();
  }

  /** Re-read every node whose subscription is up; a hydrate already running absorbs it. */
  private async reconcile(): Promise<void> {
    if (!this.started) return;
    const reads: Promise<void>[] = [];
    for (const [nodeId, state] of this.states) {
      if (state.stream && this.options.nodes.link(nodeId)?.connected) {
        reads.push(this.requestHydrate(nodeId));
      }
    }
    await Promise.all(reads);
  }

  stop(): void {
    this.started = false;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.reconcileJobs?.stop();
    this.reconcileJobs = null;
    for (const state of this.states.values()) {
      state.stream?.close();
      state.stream = null;
      state.streamOpen = false;
      if (state.refreshTimer) clearTimeout(state.refreshTimer);
    }
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
      void this.persist();
    }
    if (this.changeTimer) clearTimeout(this.changeTimer);
    this.changeTimer = null;
    this.changeTimerDueAt = null;
  }

  /**
   * A node's project list (ids and repository identities) changed on a read:
   * its first read after it connected, or a copy added or removed there.
   * Ticket sync pairs boards by this list, so it syncs then rather than at its
   * next reconcile. Listeners must not throw.
   */
  onProjectsChanged(listener: (nodeId: BackendId) => void): () => void {
    this.projectListeners.add(listener);
    return () => this.projectListeners.delete(listener);
  }

  /** Private to this backend. Full host paths never enter the portal summaries. */
  onCheckoutLocations(
    listener: (nodeId: BackendId, locations: ReadonlyMap<string, string>) => void,
  ): () => void {
    this.locationListeners.add(listener);
    return () => this.locationListeners.delete(listener);
  }

  /** Other consumers (coordinator mail, outbox collection) of the same streams. */
  onNodeEvent(listener: (event: string, payload: unknown, nodeId: BackendId) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * The summaries clients read. `projectIds` limits each node's rows to those
   * projects and says so on the node (`NodeSummary.projectIds`);
   * `knownIconHashes` leaves out the bytes of icons the reader holds.
   */
  async summaries(
    nodeIds?: readonly string[],
    options: {
      includeSelf?: boolean;
      projectIds?: readonly string[];
      knownIconHashes?: ReadonlySet<string>;
    } = {},
  ): Promise<NodeSummariesResult> {
    const list = await this.options.nodes.listNodes();
    for (const view of list.nodes) this.views.set(view.nodeId, view);
    const wanted = nodeIds ? new Set(nodeIds) : null;
    const onlyProjects =
      options.projectIds && options.projectIds.length <= MAX_SUMMARY_CHANGED_PROJECTS
        ? new Set(options.projectIds)
        : null;
    const knownIcons = options.knownIconHashes;
    const nodes: NodeSummary[] = [];
    for (const view of list.nodes) {
      if (wanted && !wanted.has(view.nodeId)) continue;
      const state = this.states.get(view.nodeId);
      const available = view.connection.state === "connected";
      const link = available ? this.options.nodes.link(view.nodeId) : null;
      const environments = state
        ? onlyProjects
          ? [...onlyProjects].flatMap(
              (projectId) => state.environmentsByProject.get(projectId) ?? [],
            )
          : [...state.environmentsByProject.values()].flat()
        : [];
      const projects = state?.projects ?? [];
      nodes.push({
        nodeId: view.nodeId,
        view,
        available,
        version: connectedVersion(link),
        buildCommit: connectedBuildCommit(link),
        domains: connectedDomains(link),
        freshness: state
          ? available
            ? state.freshness
            : state.loadedAt === null
              ? "initializing"
              : "stale"
          : "initializing",
        loadedAt: state?.loadedAt ?? null,
        truncated: state?.truncated ?? false,
        lastError: state?.lastError ?? null,
        projects: knownIcons?.size
          ? projects.map((project) => withoutKnownIcon(project, knownIcons))
          : projects,
        environments,
        ...(onlyProjects ? { projectIds: [...onlyProjects] } : {}),
      });
    }
    const self = options.includeSelf ? await this.readSelf() : null;
    const hello = await this.options.selfHello?.().catch(() => null);
    return {
      selfId: await this.options.nodes.selfIdentity(),
      ...(hello
        ? {
            selfVersion: boundedText(hello.appVersion, MAX_NODE_VERSION_LENGTH),
            selfDomains: hello.domains,
          }
        : {}),
      nodes,
      ...(self ? { self } : {}),
    };
  }

  /**
   * A local change that may alter the self summary. Announced as a summary
   * change once self summaries have been requested. Notifications are cheap
   * invalidations; reads remain demand-driven and reconnect reads reconcile gaps.
   */
  noteLocalEvent(event: string, payload: unknown): void {
    if (event === RESOURCE_CHANGED_EVENT) {
      const resource = (payload as { resource?: unknown } | null)?.resource;
      if (
        resource !== "project" &&
        resource !== "coordinator-prompt" &&
        resource !== "coordinator" &&
        resource !== "environment" &&
        resource !== "environment-pr-health" &&
        resource !== "build-pipeline" &&
        resource !== "agent-mail-summary" &&
        resource !== "config"
      ) {
        return;
      }
    } else if (event !== BACKEND_PROFILE_CHANGED_EVENT) {
      return;
    }
    this.invalidateSelf();
  }

  invalidateSelf(): void {
    this.self.stale = true;
    if (this.self.id) this.noteChanged(this.self.id);
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private readSelf(): Promise<SelfNodeSummary | null> {
    const local = this.options.local;
    if (!local) return Promise.resolve(null);
    if (this.self.summary && !this.self.stale) return Promise.resolve(this.self.summary);
    if (this.self.reading) return this.self.reading;
    // Cleared before reading, so a change during the read marks it stale again.
    this.self.stale = false;
    const run = (async () => {
      try {
        const [nodeId, profile] = await Promise.all([
          this.options.nodes.selfIdentity(),
          this.options.nodes.selfProfile(),
        ]);
        this.self.id = nodeId;
        const { projects, truncated: projectsTruncated } = await readProjects(nodeId, local.invoke);
        const environments = await this.readEnvironments(
          nodeId,
          local.invoke,
          projects.map((project) => project.ref.projectId),
        );
        let truncated = projectsTruncated;
        const rows: NodeEnvironmentSummary[] = [];
        for (const project of projects) {
          const result = environments.get(project.ref.projectId);
          if (!result) {
            this.self.stale = true;
            truncated = true;
            rows.push(
              ...(this.self.summary?.environments.filter(
                (row) => row.projectId === project.ref.projectId,
              ) ?? []),
            );
            continue;
          }
          truncated ||= result.truncated;
          rows.push(...result.environments);
        }
        this.self.summary = {
          nodeId,
          displayName: profile.displayName,
          ...(profile.colorToken ? { colorToken: profile.colorToken } : {}),
          loadedAt: this.now(),
          truncated,
          projects,
          environments: rows,
        };
      } catch {
        this.self.stale = true;
      }
      return this.self.summary;
    })().finally(() => {
      this.self.reading = null;
    });
    this.self.reading = run;
    return run;
  }

  /** Start, stop or re-read node subscriptions after any registry or connection change. */
  private async sync(): Promise<void> {
    if (!this.started) return;
    let list: NodeListResult;
    try {
      list = await this.options.nodes.listNodes();
    } catch {
      return;
    }
    const known = new Set<BackendId>();
    for (const view of list.nodes) {
      known.add(view.nodeId);
      this.views.set(view.nodeId, view);
      const state = this.stateFor(view.nodeId);
      const link = this.options.nodes.link(view.nodeId);
      if (!link?.connected) {
        state.stream?.close();
        state.stream = null;
        state.streamOpen = false;
        if (state.freshness !== "stale" && state.loadedAt !== null) {
          state.freshness = "stale";
          this.noteChanged(view.nodeId);
        }
        continue;
      }
      const epoch = link.view.epoch;
      if (state.stream && state.streamEpoch === epoch) continue;
      state.stream?.close();
      state.streamOpen = false;
      state.epoch = epoch;
      state.streamEpoch = epoch;
      state.lastRevision = null;
      if (state.loadedAt !== null) state.freshness = "catching-up";
      // One hydrate per connect (plan 2003), taken when the stream opens:
      // its subscription is then live, so a change made during the read is
      // still announced. A reopen that resumed by cursor reads nothing; the
      // node replays what was missed or sends a reconcile frame, which does.
      // The stream is shared with the relay (network-bytes 2015).
      const current = () => this.states.get(view.nodeId) === state && state.epoch === epoch;
      state.stream = this.eventHub.subscribe(view.nodeId, epoch, {
        prefixes: NODE_SUMMARY_EVENT_PREFIXES,
        onOpen: ({ resumed }) => {
          if (!current()) return;
          state.openSeq += 1;
          state.streamOpen = true;
          if (!resumed) {
            state.streamBreaks += 1;
            void this.requestHydrate(view.nodeId);
          }
        },
        onClosed: () => {
          if (current()) state.streamOpen = false;
        },
        onEvent: (event, payload) => void this.handleEvent(view.nodeId, epoch, event, payload),
      });
    }
    for (const [nodeId, state] of this.states) {
      if (known.has(nodeId)) continue;
      // Forgotten: its summaries go too.
      state.stream?.close();
      if (state.refreshTimer) clearTimeout(state.refreshTimer);
      this.states.delete(nodeId);
      this.views.delete(nodeId);
      this.noteChanged(nodeId);
    }
  }

  private stateFor(nodeId: BackendId): NodeState {
    let state = this.states.get(nodeId);
    if (!state) {
      state = {
        nodeId,
        epoch: -1,
        freshness: "initializing",
        loadedAt: null,
        truncated: false,
        lastError: null,
        projects: [],
        environmentsByProject: new Map(),
        environmentFingerprints: new Map(),
        environmentDigests: new Map(),
        stream: null,
        streamEpoch: -1,
        streamOpen: false,
        streamBreaks: 0,
        hydrating: null,
        pendingRead: null,
        dirtyProjects: new Set(),
        refreshTimer: null,
        lastRevision: null,
        openSeq: 0,
        hydrateStartedSeq: -1,
      };
      this.states.set(nodeId, state);
    }
    return state;
  }

  private async handleEvent(
    nodeId: BackendId,
    epoch: number,
    event: string,
    payload: unknown,
  ): Promise<void> {
    const state = this.states.get(nodeId);
    if (!state || state.epoch !== epoch) return;
    for (const listener of this.listeners) {
      try {
        listener(event, payload, nodeId);
      } catch {
        // A consumer's failure never stops the read model.
      }
    }
    if (event === NATIVE_EVENT_STREAM_CONNECTED_EVENT) {
      state.lastRevision = null;
      state.streamBreaks += 1;
      // The first frame of a fresh connection says so too; a hydrate already
      // started since that connection opened covers it.
      if (state.hydrateStartedSeq !== state.openSeq || state.openSeq === 0) {
        void this.requestHydrate(nodeId);
      }
      return;
    }
    if (event === BACKEND_PROFILE_CHANGED_EVENT) {
      // The registry's cached profile feeds every view of this node; refresh
      // it now instead of on the next hello, then tell clients.
      try {
        await this.options.nodes.recordProfile(nodeId, parseBackendProfile(payload));
        if (this.started && this.states.get(nodeId) === state && state.epoch === epoch) {
          this.noteChanged(nodeId);
        }
      } catch {
        // A malformed profile event changes nothing; the next hello reconciles.
      }
      return;
    }
    if (event === NATIVE_AGENT_ACTIVITY_EVENT) {
      const hint = parseNativeAgentActivityAnnouncement(payload);
      // Inline questions change the indicator without changing turn state.
      if (
        hint &&
        (hint.reason !== "content" || hint.cause === "content-revision") &&
        coordinatorIdFromRuntimeId(hint.environmentId)
      ) {
        void this.requestHydrate(nodeId, "activity");
      }
      return;
    }
    if (event !== RESOURCE_CHANGED_EVENT || !payload || typeof payload !== "object") return;
    const change = payload as {
      resource?: unknown;
      id?: unknown;
      projectId?: unknown;
      revision?: unknown;
    };
    if (typeof change.revision === "number") {
      const gap =
        state.lastRevision !== null &&
        (change.revision <= state.lastRevision || change.revision > state.lastRevision + 1);
      state.lastRevision = change.revision;
      if (gap) {
        state.streamBreaks += 1;
        void this.requestHydrate(nodeId);
        return;
      }
    }
    // Repository config owns defaultBranch without advancing the project manifest.
    if (
      change.resource === "project" ||
      change.resource === "config" ||
      change.resource === "coordinator-prompt"
    ) {
      void this.requestHydrate(nodeId);
    } else if (change.resource === "coordinator") {
      void this.requestHydrate(nodeId, "activity");
    } else if (
      change.resource === "environment" ||
      change.resource === "environment-pr-health" ||
      change.resource === "build-pipeline"
    ) {
      const projectId =
        typeof change.projectId === "string"
          ? change.projectId
          : this.projectOfEnvironment(state, change.id);
      if (projectId) this.scheduleProjectRefresh(state, projectId);
      else void this.requestHydrate(nodeId);
    } else if (change.resource === "agent-mail-summary") {
      // The rows' mail badges. A node names the project when one project's
      // mailboxes changed; otherwise (or from an older node) every known
      // project is re-read. Both go through the same debounce as
      // environment changes.
      if (
        typeof change.projectId === "string" &&
        state.projects.some((project) => project.ref.projectId === change.projectId)
      ) {
        this.scheduleProjectRefresh(state, change.projectId);
        return;
      }
      for (const project of state.projects) {
        this.scheduleProjectRefresh(state, project.ref.projectId);
      }
    }
  }

  private projectOfEnvironment(state: NodeState, environmentId: unknown): string | null {
    if (typeof environmentId !== "string") return null;
    for (const [projectId, environments] of state.environmentsByProject) {
      if (environments.some((environment) => environment.ref.environmentId === environmentId)) {
        return projectId;
      }
    }
    return null;
  }

  private scheduleProjectRefresh(state: NodeState, projectId: string): void {
    state.dirtyProjects.add(projectId);
    if (state.refreshTimer) return;
    state.refreshTimer = setTimeout(() => {
      state.refreshTimer = null;
      const projectIds = [...state.dirtyProjects];
      state.dirtyProjects.clear();
      void this.refreshProjects(state.nodeId, projectIds);
    }, this.options.refreshDebounceMs ?? REFRESH_DEBOUNCE_MS);
    state.refreshTimer.unref?.();
  }

  private async refreshProjects(nodeId: BackendId, projectIds: string[]): Promise<void> {
    const state = this.states.get(nodeId);
    const link = this.options.nodes.link(nodeId);
    if (!state || !link?.connected) return;
    const epoch = state.epoch;
    const heldBefore = new Map(
      projectIds.map((projectId) => [projectId, state.environmentsByProject.get(projectId)]),
    );
    const updates = await this.readEnvironments(
      nodeId,
      (command, args) => link.invoke(command, args),
      projectIds,
      state,
    );
    if (this.states.get(nodeId) !== state || state.epoch !== epoch) return;
    const truncatedBefore = state.truncated;
    const changed = new Set<string>();
    for (const [projectId, result] of updates) {
      if (!result) continue;
      if (state.environmentsByProject.get(projectId) !== heldBefore.get(projectId)) {
        // A hydrate replaced these rows meanwhile; its digest no longer
        // matches what this read compared against, so the next read is whole.
        state.environmentDigests.delete(projectId);
        if (result.unchanged) continue;
      } else {
        recordDigest(state, projectId, result);
      }
      if (result.unchanged) continue;
      if (replaceEnvironments(state, projectId, result.environments)) changed.add(projectId);
      state.truncated ||= result.truncated;
    }
    // A node's own change events often leave its summary as it was (a
    // pipeline checkpoint, a mail count elsewhere); clients re-read on every
    // announcement, so only a summary that changed is announced, and only
    // the projects that changed are named.
    if (state.truncated !== truncatedBefore) this.noteChanged(nodeId);
    else if (changed.size > 0) this.noteChanged(nodeId, changed);
  }

  /** Re-read one node's summaries; coalesces concurrent requests. */
  requestHydrate(nodeId: BackendId, kind: "full" | "activity" = "full"): Promise<void> {
    const state = this.states.get(nodeId);
    if (!state) return Promise.resolve();
    if (state.hydrating) {
      if (state.pendingRead !== "full") state.pendingRead = kind;
      return state.hydrating;
    }
    // Serialize both paths so a slower full read cannot overwrite a newer transition.
    const read = kind === "activity" ? this.refreshCoordinatorActivity(state) : this.hydrate(state);
    const run = read.finally(() => {
      state.hydrating = null;
      const pending = state.pendingRead;
      if (pending && this.states.get(nodeId) === state) {
        state.pendingRead = null;
        void this.requestHydrate(nodeId, pending);
      }
    });
    state.hydrating = run;
    return run;
  }

  /** A turn edge needs no icon bytes or environment reads. */
  private async refreshCoordinatorActivity(state: NodeState): Promise<void> {
    const link = this.options.nodes.link(state.nodeId);
    if (!link?.connected) return;
    const epoch = state.epoch;
    try {
      const raw = await link.invoke(COORDINATOR_ACTIVITY_COMMAND, {});
      // A link that dropped or reconnected meanwhile answered for a connection
      // that is gone; the next connection's own hydrate reads it again.
      if (this.states.get(state.nodeId) !== state || state.epoch !== epoch) return;
      const current = this.options.nodes.link(state.nodeId);
      if (!current?.connected || current.view.epoch !== epoch) return;
      const { projects } = parseCoordinatorActivitySnapshot(raw);
      const changed = new Set<string>();
      state.projects = state.projects.map((project) => {
        const activity = projects[project.ref.projectId];
        if (activity === project.coordinatorActivity) return project;
        changed.add(project.ref.projectId);
        const updated = { ...project };
        if (activity) updated.coordinatorActivity = activity;
        else delete updated.coordinatorActivity;
        return updated;
      });
      if (changed.size) this.noteChanged(state.nodeId, changed);
    } catch {
      // Keep the last observation until a later hint or the periodic full read.
    }
  }

  private async hydrate(state: NodeState): Promise<void> {
    const link = this.options.nodes.link(state.nodeId);
    if (!link?.connected) return;
    const epoch = state.epoch;
    state.hydrateStartedSeq = state.openSeq;
    try {
      const invoke: SummaryInvoke = (command, args) => link.invoke(command, args);
      const read = await readProjects(state.nodeId, invoke, heldIcons(state.projects));
      const projectsTruncated = read.truncated;
      const projects = await withSnapshotCoordinatorActivity(read.projects, invoke);
      const environments = await this.readEnvironments(
        state.nodeId,
        invoke,
        projects.map((project) => project.ref.projectId),
        state,
      );
      if (this.states.get(state.nodeId) !== state || state.epoch !== epoch) return;
      const environmentsByProject = new Map<string, NodeEnvironmentSummary[]>();
      const environmentFingerprints = new Map<
        string,
        { list: NodeEnvironmentSummary[]; json: string }
      >();
      const environmentDigests = new Map<string, { digest: string; truncated: boolean }>();
      let truncated = projectsTruncated;
      let failed = false;
      // Projects whose rows changed; `null` once the set of projects itself did.
      let changedProjects: Set<string> | null =
        projects.length !== state.environmentsByProject.size ? null : new Set();
      const noteRowsChanged = (projectId: string) => {
        changedProjects?.add(projectId);
      };
      for (const project of projects) {
        const projectId = project.ref.projectId;
        const before = environmentsJson(state, projectId);
        const result = environments.get(projectId);
        if (!result) {
          failed = true;
          const kept = state.environmentsByProject.get(projectId) ?? [];
          environmentsByProject.set(projectId, kept);
          if (before === null) changedProjects = null;
          else environmentFingerprints.set(projectId, { list: kept, json: before });
          continue;
        }
        truncated ||= result.truncated;
        if (result.digest !== undefined) {
          environmentDigests.set(projectId, { digest: result.digest, truncated: result.truncated });
        }
        if (result.unchanged && before !== null) {
          // The held list, so its cached text is reused and nothing is serialised.
          environmentsByProject.set(projectId, result.environments);
          environmentFingerprints.set(projectId, { list: result.environments, json: before });
          continue;
        }
        const json = JSON.stringify(result.environments);
        if (json !== before) {
          if (before === null) changedProjects = null;
          else noteRowsChanged(projectId);
        }
        environmentsByProject.set(projectId, result.environments);
        environmentFingerprints.set(projectId, { list: result.environments, json });
      }
      const before = headerFingerprint(state);
      const projectsBefore = projectListKey(state.projects);
      state.projects = projects;
      state.environmentsByProject = environmentsByProject;
      state.environmentFingerprints = environmentFingerprints;
      state.environmentDigests = environmentDigests;
      state.loadedAt = (this.options.now ?? Date.now)();
      state.truncated = truncated;
      state.lastError = failed ? "Some environments could not be loaded." : null;
      state.freshness = failed ? "degraded" : "current";
      for (const listener of this.locationListeners) {
        try {
          listener(state.nodeId, read.locations);
        } catch {
          // A copy notification cannot make a successful node read fail.
        }
      }
      if (projectListKey(projects) !== projectsBefore) {
        for (const listener of this.projectListeners) {
          try {
            listener(state.nodeId);
          } catch {
            // A consumer's failure never stops the read model.
          }
        }
      }
      // A periodic re-read that found nothing new tells no client; one that
      // found only some projects' rows changed names those projects.
      const headerChanged = headerFingerprint(state) !== before;
      if (!headerChanged && changedProjects?.size === 0) return;
      this.noteChanged(state.nodeId, headerChanged ? null : changedProjects);
      this.schedulePersist();
    } catch (error) {
      if (this.states.get(state.nodeId) !== state) return;
      state.lastError = safeMessage(error);
      state.freshness = state.loadedAt === null ? "initializing" : "stale";
      this.noteChanged(state.nodeId);
    }
  }

  /**
   * Each project's summary rows. With `held` (another node's state), a
   * project whose rows and digest are held is read conditionally: a node that
   * answers `unchanged` costs no rows, and the held list is returned as is
   * (plan 2003). A node that predates `knownDigest` answers the rows.
   */
  private async readEnvironments(
    nodeId: BackendId,
    invoke: SummaryInvoke,
    projectIds: string[],
    held?: NodeState,
  ): Promise<Map<string, EnvironmentRead | null>> {
    const results = new Map<string, EnvironmentRead | null>();
    let next = 0;
    const worker = async () => {
      while (next < projectIds.length) {
        const projectId = projectIds[next++]!;
        try {
          const heldList = held?.environmentsByProject.get(projectId);
          const known = heldList ? held?.environmentDigests.get(projectId) : undefined;
          const answer = await invoke<unknown>("get_environment_snapshots", {
            projectId,
            ...NODE_SUMMARY_ENVIRONMENT_READ_ARGS,
            // Sent on every read of another node, so a node that supports it
            // answers with a digest even the first time.
            ...(held ? { knownDigest: known?.digest ?? "" } : {}),
          });
          const conditional = parseConditionalRows(answer);
          if (conditional?.unchanged && heldList && known) {
            results.set(projectId, {
              environments: heldList,
              truncated: known.truncated,
              digest: conditional.digest,
              unchanged: true,
            });
            continue;
          }
          const raw = conditional ? conditional.value : answer;
          const list = Array.isArray(raw) ? raw : [];
          const environments = list
            .flatMap((entry, index) => {
              const environment =
                entry && typeof entry === "object"
                  ? toNodeEnvironmentSummary(nodeId, entry as Record<string, unknown>, index)
                  : null;
              return environment ? [environment] : [];
            })
            // The node's own sidebar order; its storage order is creation order.
            .sort((a, b) => a.order - b.order)
            .slice(0, MAX_SUMMARY_ENVIRONMENTS_PER_PROJECT);
          if (conditional && !Array.isArray(conditional.value)) {
            // `unchanged` for rows this reader no longer holds: read again whole.
            throw new Error("The node answered unchanged for rows that are not held.");
          }
          results.set(projectId, {
            environments,
            truncated: list.length > MAX_SUMMARY_ENVIRONMENTS_PER_PROJECT,
            ...(conditional ? { digest: conditional.digest } : {}),
          });
        } catch {
          results.set(projectId, null);
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(SUMMARY_READ_CONCURRENCY, projectIds.length) }, () => worker()),
    );
    return results;
  }

  /**
   * Announce that `nodeId`'s summary changed: only `projects` when named,
   * else the whole node. Announcements batch, and a whole-node one absorbs any
   * named projects.
   */
  private noteChanged(nodeId: BackendId, projects: ReadonlySet<string> | null = null): void {
    const pending = this.changed.get(nodeId);
    if (pending === undefined) {
      this.changed.set(nodeId, projects ? new Set(projects) : null);
    } else if (pending !== null) {
      if (projects) for (const projectId of projects) pending.add(projectId);
      else this.changed.set(nodeId, null);
    }
    const now = (this.options.now ?? Date.now)();
    const last = this.lastChangeEmittedAt.get(nodeId);
    const eligibleAt =
      last === undefined
        ? now
        : last + (this.options.changeMinIntervalMs ?? NODE_SUMMARY_CHANGE_MIN_INTERVAL_MS);
    const dueAt = Math.max(now + NODE_SUMMARY_CHANGE_BATCH_MS, eligibleAt);
    if (this.changeTimerDueAt === null || dueAt < this.changeTimerDueAt) {
      if (this.changeTimer) clearTimeout(this.changeTimer);
      this.scheduleChangeFlush(dueAt - now);
    }
  }

  private scheduleChangeFlush(delayMs: number): void {
    this.changeTimerDueAt = (this.options.now ?? Date.now)() + delayMs;
    this.changeTimer = setTimeout(() => {
      this.changeTimer = null;
      this.changeTimerDueAt = null;
      this.flushChanged();
    }, delayMs);
    this.changeTimer.unref?.();
  }

  /** Announces changed nodes, holding back any announced within the minimum interval. */
  private flushChanged(): void {
    const interval = this.options.changeMinIntervalMs ?? NODE_SUMMARY_CHANGE_MIN_INTERVAL_MS;
    const now = (this.options.now ?? Date.now)();
    let nextDueMs: number | null = null;
    for (const [id, projects] of Array.from(this.changed)) {
      const last = this.lastChangeEmittedAt.get(id);
      if (last !== undefined && now - last < interval) {
        const due = last + interval - now;
        nextDueMs = nextDueMs === null ? due : Math.min(nextDueMs, due);
        continue;
      }
      this.changed.delete(id);
      this.lastChangeEmittedAt.set(id, now);
      this.options.emit(nodeSummaryChangedEvent, {
        nodeId: id,
        epoch: this.states.get(id)?.epoch ?? 0,
        // Named only while there are few: past that a whole read is as cheap.
        ...(projects && projects.size > 0 && projects.size <= MAX_SUMMARY_CHANGED_PROJECTS
          ? { projectIds: [...projects] }
          : {}),
      });
      // A forgotten node's last announcement needs no throttle record.
      if (!this.states.has(id) && id !== this.self.id) this.lastChangeEmittedAt.delete(id);
    }
    if (nextDueMs !== null) this.scheduleChangeFlush(Math.max(1, nextDueMs));
  }

  private schedulePersist(): void {
    if (!this.options.persistence || this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      void this.persist();
    }, PERSIST_DEBOUNCE_MS);
    this.persistTimer.unref?.();
  }

  private async persist(): Promise<void> {
    if (!this.options.persistence) return;
    const value = {
      version: 1,
      nodes: [...this.states.values()]
        .filter((state) => state.loadedAt !== null)
        .map((state) => ({
          nodeId: state.nodeId,
          loadedAt: state.loadedAt,
          truncated: state.truncated,
          projects: state.projects,
          environments: [...state.environmentsByProject.entries()],
        })),
    };
    try {
      if (JSON.stringify(value).length > MAX_PERSISTED_BYTES) {
        // Project icons are the bulkiest optional field; the next read brings them back.
        for (const node of value.nodes) node.projects = node.projects.map(withoutSummaryIcon);
        if (JSON.stringify(value).length > MAX_PERSISTED_BYTES) return;
      }
      await this.options.persistence.save(value);
    } catch {
      // Last-known state is a convenience; losing it only shows "initializing".
    }
  }

  private async restore(): Promise<void> {
    if (!this.options.persistence) return;
    let raw: unknown;
    try {
      raw = await this.options.persistence.load();
    } catch {
      return;
    }
    const root = raw as { version?: unknown; nodes?: unknown } | null;
    if (!root || root.version !== 1 || !Array.isArray(root.nodes)) return;
    for (const entry of root.nodes.slice(0, 64) as Array<Record<string, unknown>>) {
      if (!entry || typeof entry.nodeId !== "string" || typeof entry.loadedAt !== "number")
        continue;
      const nodeId = entry.nodeId as BackendId;
      const projects = Array.isArray(entry.projects)
        ? (entry.projects as NodeProjectSummary[]).filter(
            (project) => project?.ref?.backendId === nodeId,
          )
        : [];
      const environments = Array.isArray(entry.environments)
        ? (entry.environments as Array<[string, NodeEnvironmentSummary[]]>).flatMap((pair) =>
            Array.isArray(pair) && typeof pair[0] === "string" && Array.isArray(pair[1])
              ? [[pair[0], pair[1].filter((row) => row?.ref?.backendId === nodeId)] as const]
              : [],
          )
        : [];
      const state = this.stateFor(nodeId);
      state.projects = boundSummaryIcons(projects.slice(0, MAX_SUMMARY_PROJECTS));
      state.environmentsByProject = new Map(environments);
      state.loadedAt = entry.loadedAt;
      state.truncated = entry.truncated === true;
      state.freshness = "stale";
    }
  }
}

/**
 * A node's projects for its summary. With `heldIconsByHash` (another node's
 * read) the node is told which icons this command node holds and sends only
 * their hashes (plan 2003); the bytes are filled in here. Every icon leaves
 * with its hash, which a node that predates hashes does not send.
 */
async function readProjects(
  nodeId: BackendId,
  invoke: SummaryInvoke,
  heldIconsByHash?: ReadonlyMap<string, string>,
): Promise<{ projects: NodeProjectSummary[]; truncated: boolean; locations: Map<string, string> }> {
  const locations = new Map<string, string>();
  // A node older than `includeDefaultBranch` ignores it and sends none; the
  // search then falls back to "main", as it does for an unconfigured project.
  // Bound icons before transport on current nodes; bound again below for older nodes.
  const raw = await invoke<unknown>("get_projects", {
    includeDefaultBranch: true,
    includeCoordinatorPromptTime: true,
    summaryIcons: true,
    ...(heldIconsByHash
      ? { knownIconHashes: [...heldIconsByHash.keys()].slice(0, MAX_KNOWN_ICON_HASHES) }
      : {}),
  });
  const list = Array.isArray(raw) ? raw : [];
  const projects = list
    .slice(0, MAX_SUMMARY_PROJECTS)
    .flatMap((entry, index) => {
      const project =
        entry && typeof entry === "object"
          ? toNodeProjectSummary(nodeId, entry as Record<string, unknown>, index)
          : null;
      if (project && typeof entry.localPath === "string" && entry.localPath.length <= 4096)
        locations.set(project.ref.projectId, entry.localPath);
      return project ? [withIconBytes(project, heldIconsByHash)] : [];
    })
    .sort((a, b) => a.order - b.order);
  return {
    locations,
    projects: boundSummaryIcons(projects),
    truncated: list.length > MAX_SUMMARY_PROJECTS,
  };
}

/**
 * A node older than summary coordinator activity sends project rows without
 * it, but can still answer `list_coordinator_activity`. A row without activity
 * also means idle, so the rows alone cannot tell the two apart: when no row
 * carries any, the snapshot decides, and an empty snapshot clears a finished
 * turn. A node that answers neither keeps the rows as read (idle).
 */
async function withSnapshotCoordinatorActivity(
  projects: NodeProjectSummary[],
  invoke: SummaryInvoke,
): Promise<NodeProjectSummary[]> {
  if (projects.length === 0 || projects.some((project) => project.coordinatorActivity)) {
    return projects;
  }
  let snapshot: Record<string, NodeProjectSummary["coordinatorActivity"]>;
  try {
    snapshot = parseCoordinatorActivitySnapshot(
      await invoke<unknown>(COORDINATOR_ACTIVITY_COMMAND, {}),
    ).projects;
  } catch {
    return projects;
  }
  return projects.map((project) => {
    const activity = snapshot[project.ref.projectId];
    return activity ? { ...project, coordinatorActivity: activity } : project;
  });
}

/** The icons a node's held projects carry, by hash: what its next read need not resend. */
function heldIcons(projects: readonly NodeProjectSummary[]): Map<string, string> {
  const held = new Map<string, string>();
  for (const project of projects) {
    if (!project.icon) continue;
    held.set(
      isSummaryIconHash(project.iconHash) ? project.iconHash : summaryIconHash(project.icon),
      project.icon,
    );
  }
  return held;
}

/**
 * A project read from a node, with its icon's bytes from `held` when the node
 * sent only the hash, and with the hash when it sent only the bytes. A hash
 * this reader does not hold (it was never listed) leaves the project without
 * an icon until the next read.
 */
function withIconBytes(
  project: NodeProjectSummary,
  held: ReadonlyMap<string, string> | undefined,
): NodeProjectSummary {
  if (project.icon) {
    const iconHash = summaryIconHash(project.icon);
    return project.iconHash === iconHash ? project : { ...project, iconHash };
  }
  if (!project.iconHash) return project;
  const icon = held?.get(project.iconHash);
  if (icon) return { ...project, icon };
  const { iconHash: _iconHash, ...rest } = project;
  return rest;
}

/** A client-facing project without the icon bytes the reader said it holds. */
function withoutKnownIcon(
  project: NodeProjectSummary,
  known: ReadonlySet<string>,
): NodeProjectSummary {
  if (!project.icon || !project.iconHash || !known.has(project.iconHash)) return project;
  const { icon: _icon, ...rest } = project;
  return rest;
}

/** A node's `{ unchanged, digest, value? }` answer to a conditional summary read, else null. */
function parseConditionalRows(
  answer: unknown,
): { unchanged: boolean; digest: string; value?: unknown } | null {
  if (!answer || typeof answer !== "object" || Array.isArray(answer)) return null;
  const record = answer as { unchanged?: unknown; digest?: unknown; value?: unknown };
  if (typeof record.unchanged !== "boolean" || typeof record.digest !== "string") return null;
  if (record.digest.length > 128) return null;
  return {
    unchanged: record.unchanged,
    digest: record.digest,
    ...(record.value !== undefined ? { value: record.value } : {}),
  };
}

/** Keep (or forget) the digest of a project's rows after a read. */
function recordDigest(state: NodeState, projectId: string, result: EnvironmentRead): void {
  if (result.digest === undefined) state.environmentDigests.delete(projectId);
  else
    state.environmentDigests.set(projectId, {
      digest: result.digest,
      truncated: result.truncated,
    });
}

function safeMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .slice(0, 200);
}

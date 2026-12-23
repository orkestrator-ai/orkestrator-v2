import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AgentActivityState } from "@orkestrator/protocol/agent-activity";
import type { AutomationEvent } from "@orkestrator/protocol/automation-events";
import type { GitHubPullRequestDetail } from "@orkestrator/protocol/github-pull-requests";
import type { GraphRun } from "@orkestrator/protocol/graphs/run";
import type { PrMonitorEnvironmentState } from "@orkestrator/protocol/pr-monitor";
import type { CoordinatorPrHealth } from "../../coordinator/index.js";
import type { FailedCheckReport } from "../../git/index.js";
import type {
  Environment,
  PersistedMultiReviewWorkflow,
  PersistedNativeAgentSession,
  PersistedPromptQueue,
  Project,
} from "../../models.js";
import type { BuildPipelineStanding, ResourceChangeListener } from "../../storage/index.js";
import { StorageService } from "../../storage/service.js";
import type { EventLedger } from "../ledger.js";
import type { EventSource } from "../types.js";
import type { EventSourcesHost } from "./index.js";

/** A machine the event sources can read, set up by hand. */

export const PR_URL = "https://github.com/acme/widgets/pull/12";

export function environment(id: string, more: Partial<Environment> = {}): Environment {
  return {
    id,
    projectId: "p1",
    name: `env ${id}`,
    branch: id,
    status: "running",
    environmentType: "local",
    createdAt: "2026-12-01T00:00:00.000Z",
    ...more,
  } as Environment;
}

export function session(
  environmentId: string,
  tabId: string,
  more: Partial<PersistedNativeAgentSession> = {},
): PersistedNativeAgentSession {
  return {
    version: 1,
    key: `${environmentId}:${tabId}`,
    environmentId,
    agent: "codex",
    logicalSessionKey: `env-${environmentId}:${tabId}`,
    providerSessionId: "s1",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...more,
  } as PersistedNativeAgentSession;
}

/** A session whose turn `requestId` ended. */
export const ended = (
  requestId: string,
  outcome: "completed" | "failed" = "completed",
): Partial<PersistedNativeAgentSession> => ({
  dispatchedRequestIds: [requestId],
  turnOutcomes: [{ requestId, outcome, observedAt: "2026-12-01T00:00:00.000Z" }],
});

export class Machine {
  now = Date.parse("2026-12-23T10:00:00Z");
  environments: Environment[] = [];
  projects = [{ id: "p1", name: "Widgets" }] as Project[];
  sessions: PersistedNativeAgentSession[] = [];
  queues = new Map<string, PersistedPromptQueue>();
  activities = new Map<string, AgentActivityState>();
  builds: BuildPipelineStanding[] = [];
  reviews: PersistedMultiReviewWorkflow[] = [];
  runs: GraphRun[] = [];
  monitor = new Map<string, PrMonitorEnvironmentState>();
  health = new Map<string, CoordinatorPrHealth>();
  detail = {} as GitHubPullRequestDetail;
  reports: FailedCheckReport[] = [];
  gitHubReads = 0;
  readonly listeners = new Set<ResourceChangeListener>();
  readonly nudges = new Set<() => void>();

  readonly host: EventSourcesHost & { now: () => number } = {
    now: () => this.now,
    storage: {
      loadEnvironments: async () => this.environments,
      loadProjects: async () => this.projects,
      listNativeAgentSessions: async () => this.sessions,
      getPromptQueue: async (key) => this.queues.get(key) ?? null,
      listBuildPipelineStates: async () => this.builds,
      listAllMultiReviewWorkflows: async () => this.reviews,
      graphRuns: { listAllGraphRuns: async () => this.runs },
      addResourceChangeListener: (listener) => {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
      },
    },
    activity: (item) => this.activities.get(item.logicalSessionKey) ?? "unknown",
    onActivity: (listener) => {
      this.nudges.add(listener);
      return () => this.nudges.delete(listener);
    },
    monitor: {
      announcedStates: () => this.monitor,
      relayedHealth: (item) => this.health.get(item.id) ?? {},
      onEvent: (listener) => {
        this.nudges.add(listener);
        return () => this.nudges.delete(listener);
      },
    },
    github: {
      token: async () => "token",
      pullRequest: async () => {
        this.gitHubReads += 1;
        return this.detail;
      },
      failedChecks: async () => this.reports,
    },
  };

  /** Links a pull request to `id` and says what the monitor last read. */
  pullRequest(
    id: string,
    reading: {
      state?: "open" | "merged" | "closed";
      head?: string;
      conflicts?: boolean;
      failed?: number;
      pending?: number;
      ready?: boolean;
      confirmed?: boolean;
      errors?: number;
    } = {},
  ): void {
    const item = this.environments.find((candidate) => candidate.id === id)!;
    const { failed = 0, pending = 0 } = reading;
    item.prUrl ??= PR_URL;
    item.prState = reading.state ?? "open";
    item.hasMergeConflicts = reading.conflicts ?? false;
    item.prMergeability = reading.conflicts ? "dirty" : reading.ready ? "clean" : "blocked";
    const checkSummary = {
      total: 5,
      pending,
      passed: 5 - failed - pending,
      requiredFailed: failed,
    };
    this.detail = { headSha: reading.head ?? "sha1" } as GitHubPullRequestDetail;
    this.monitor.set(id, {
      environmentId: id,
      headSha: reading.head ?? "sha1",
      consecutiveErrors: reading.errors ?? 0,
      checkSummary,
    } as PrMonitorEnvironmentState);
    this.health.set(id, {
      prMonitorConfirmed: reading.confirmed ?? true,
      prCheckSummary: checkSummary,
      prViewerCanMerge: true,
    });
  }
}

/** Reads `source` through a real ledger. `cleanup` belongs in `afterEach`. */
export function useLedgers() {
  const opened: Array<{ storage: StorageService; dir: string }> = [];
  return {
    async follow(source: EventSource) {
      const dir = await mkdtemp(path.join(os.tmpdir(), "ork-event-sources-"));
      const storage = new StorageService(dir);
      await storage.init();
      opened.push({ storage, dir });
      const ledger: EventLedger = storage.automationEventLedger();
      const read = () =>
        source.read({ previous: (subject) => ledger.previous(source.id, subject) });
      return {
        ledger,
        read,
        /** One sweep; returns what it published. */
        async sweep(now = Date.now()): Promise<AutomationEvent[]> {
          const before = ledger.head();
          ledger.apply(source.id, await read(), now);
          return ledger.since(before).events;
        },
      };
    },
    async cleanup() {
      for (const { storage, dir } of opened.splice(0)) {
        storage.close();
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}

export const types = (events: readonly AutomationEvent[]) => events.map((event) => event.type);
